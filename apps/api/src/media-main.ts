// Dedicated media process: serves only /api/img-proxy, /og/* and /api/health
// so sharp/satori rendering and slow upstream image fetches never compete with core API, SSR or MCP, and
// without loading the in-memory article search index.
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { resolveRedirect } from "@aihot/contracts/http-policy";
import { DEPLOYMENT } from "@aihot/site";
import { assertProductionSecrets, config } from "@aihot/backend/config";
import { closeDb, setDbSessionTimeouts, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { dispatchLocalCacheInvalidation, listenPublicCache } from "@aihot/backend/lib/cache-notify";
import { errorSignature, logError } from "@aihot/backend/lib/log-error";
import { installModules, notifyServerError, serverModules, stopModules } from "@aihot/backend/modules";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { registerMedia } from "./routes/media.ts";
import { registerOg } from "./routes/og.ts";
import { sendProblem } from "./http/respond.ts";

class MediaRequestLogs extends LogController {
  readonly failures = new WeakSet<IncomingMessage>();
  override incomingRequest() {}
  override routeNotFound() {}
  override requestCompleted(error: Error | null | undefined, request: FastifyRequest, reply: FastifyReply) {
    if (error && !this.failures.has(request.raw)) super.requestCompleted(error, request, reply);
  }
}

export async function buildMediaApp(): Promise<FastifyInstance> {
  const logs = new MediaRequestLogs();
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL || "info",
      base: { svc: "media", release: process.env.AIHOT_RELEASE ?? "dev" },
      redact: ["req.headers.authorization", "req.headers.cookie"],
      serializers: { err: logError, req: (req) => ({ method: req.method, path: req.url.split("?")[0] }) },
    },
    logController: logs,
    trustProxy: true,
    keepAliveTimeout: 65_000,
    requestTimeout: 65_000,
    genReqId: (req) => {
      const incoming = req.headers["x-request-id"];
      return typeof incoming === "string" && /^[A-Za-z0-9._-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    },
    routerOptions: { ignoreTrailingSlash: false, maxParamLength: 300 },
  });

  app.server.headersTimeout = 66_000;

  app.setChildLoggerFactory((logger, bindings, options, request) => {
    const child = logger.child({ ...bindings, method: request.method, path: (request.url ?? "/").split("?")[0] }, options);
    for (const level of ["warn", "error", "fatal"] as const) {
      const write = child[level];
      child[level] = function (this: typeof child, ...args: unknown[]) {
        if (args[0] && typeof args[0] === "object" && "err" in args[0]) logs.failures.add(request);
        return Reflect.apply(write, this, args);
      } as typeof write;
    }
    return child;
  });

  app.addHook("onResponse", async (req, reply) => {
    const path = (req.raw.url ?? "").split("?")[0] ?? "/";
    const ms = Math.round(reply.elapsedTime);
    if (!logs.failures.has(req.raw) && (reply.statusCode >= 500 || (ms >= 1000 && !path.startsWith("/api/img-proxy")))) {
      req.log.warn({ reqId: req.id, route: req.routeOptions.url, method: req.method, path, status: reply.statusCode, ms }, "media request");
    }
    for (const m of serverModules()) {
      try {
        m.on?.requestAnswered?.(req, reply, path);
      } catch (error) {
        req.log.warn({ err: error, module: m.name }, "requestAnswered hook failed");
      }
    }
  });

  app.addHook("onRequest", async (req, reply) => {
    const raw = req.raw.url ?? "/";
    const qi = raw.indexOf("?");
    const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
    const search = qi >= 0 ? raw.slice(qi) : "";
    const decision = resolveRedirect(pathname, search);
    if (decision) {
      for (const [k, v] of Object.entries(decision.headers)) reply.header(k, v);
      if (decision.location) return reply.code(decision.status).header("Location", decision.location).send();
      return reply.code(decision.status).type("text/plain; charset=utf-8").send(decision.status === 410 ? "Gone" : "Not found");
    }
  });

  app.get("/api/health", async (_req, reply) => {
    const started = performance.now();
    await sql`SELECT 1`;
    return reply.header("Cache-Control", "no-store").send({
      ok: true,
      role: "media",
      db: "ok",
      ms: Math.round(performance.now() - started),
      release: process.env.AIHOT_RELEASE ?? "dev",
    });
  });

  registerMedia(app);
  registerOg(app);

  app.setNotFoundHandler((req, reply) => {
    if ((req.raw.url ?? "").startsWith("/api/")) {
      return sendProblem(req, reply, { status: 404, code: "not_found", detail: "No such endpoint." });
    }
    return reply.code(404).type("text/plain; charset=utf-8").header("Cache-Control", "public, max-age=60").send("Not found");
  });

  app.setErrorHandler((error, req, reply) => {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status === 400 || status === 413 || status === 415) {
      return sendProblem(req, reply, { status, code: "invalid_request", detail: "The request could not be processed." });
    }
    const path = (req.raw.url ?? "").split("?")[0] ?? "/";
    const ms = Math.round(reply.elapsedTime);
    const logged = logError(error);
    const sig = errorSignature({ scope: "media", type: logged.type, message: logged.message, top: logged.top });
    logs.failures.add(req.raw);
    req.log.error({ route: req.routeOptions.url, status: 503, ms, sig, err: error }, "media unhandled");
    notifyServerError({
      source: "media",
      phase: "request",
      msg: "media unhandled",
      error,
      reqId: req.id,
      method: req.method,
      path,
      route: req.routeOptions.url,
      status: 503,
      ms,
      ua: String(req.headers["user-agent"] ?? ""),
    });
    return sendProblem(req, reply, { status: 503, code: "temporarily_unavailable", detail: "Temporarily unavailable.", retryAfter: 30 });
  });

  return app;
}

if (import.meta.main) {
  setDbSessionTimeouts({ statementTimeoutMs: 15_000, idleInTransactionTimeoutMs: 30_000 });
  installModules(SERVER_MODULES);
  assertProductionSecrets([
    ["auth", "SESSION_SECRET"],
    ["auth", "IMG_PROXY_SIGN_SECRET"],
    ...DEPLOYMENT.requiredSecrets,
  ]);
  const app = await buildMediaApp();
  const stopCacheListen = await listenPublicCache(
    (scope) => dispatchLocalCacheInvalidation(scope),
    {
      onConnect: () => dispatchLocalCacheInvalidation("media-revocations"),
      onDisconnect: () => dispatchLocalCacheInvalidation("media-revocations"),
    },
  ).catch((error) => {
    app.log.warn({ err: error }, "media cache LISTEN unavailable; checking revocations directly against DB");
    return null;
  });
  await app.listen({ port: config.apiPort, host: process.env.API_HOST || "127.0.0.1" });

  process.on("unhandledRejection", (reason) => {
    console.error(JSON.stringify({ level: "error", msg: "unhandled rejection", err: logError(reason) }));
  });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 10_000).unref();
    await stopCacheListen?.();
    await app.close();
    await stopModules();
    await stopBoss();
    await closeDb();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
