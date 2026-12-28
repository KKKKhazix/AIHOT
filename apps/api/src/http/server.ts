import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isApiOwned, OAUTH_PROBE_PATHS, resolveRedirect } from "@aihot/contracts/http-policy";
import { sql } from "@aihot/backend/db";
import { errorSignature, logError } from "@aihot/backend/lib/log-error";
import { notifyServerError, serverModules } from "@aihot/backend/modules";
import { sendProblem } from "./respond.ts";

const oauthProbes = new Set(OAUTH_PROBE_PATHS);

/** Quiet ordinary access logs, while keeping errors that happen after the route has returned. */
class RequestLogs extends LogController {
  readonly failures = new WeakSet<IncomingMessage>();
  override incomingRequest() {}
  override routeNotFound() {}
  override requestCompleted(error: Error | null | undefined, request: FastifyRequest, reply: FastifyReply) {
    if (error && !this.failures.has(request.raw)) super.requestCompleted(error, request, reply);
  }
}

/** Both processes serve media. Only the API has web routes, internal cache traffic and large ingest bodies. */
export function createHttpServer(svc: "api" | "media", isInternal?: (req: FastifyRequest) => boolean) {
  const api = svc === "api";
  const logs = new RequestLogs();
  const skipAnalytics = new WeakSet<IncomingMessage>();
  const app = Fastify({
    // Access logs never record query strings (tokens).
    logger: {
      level: process.env.LOG_LEVEL || "info",
      base: { svc, release: process.env.AIHOT_RELEASE ?? "dev" },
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
    ...(api ? { bodyLimit: 10 * 1024 * 1024 } : {}),
    routerOptions: { ignoreTrailingSlash: false, maxParamLength: 300 },
  });

  app.server.headersTimeout = 66_000;

  app.setChildLoggerFactory((logger, bindings, options, request) => {
    const child = logger.child({ ...bindings, method: request.method, path: (request.url ?? "/").split("?")[0] }, options);
    // A route's root-cause error already explains this request; the completion hook need not repeat it.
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
    // The reverse proxy logs every request; the process only notes the slow and the failed.
    const ms = Math.round(reply.elapsedTime);
    const slow = ms >= 1000 && !(api && path === "/api/mcp") && !path.startsWith("/api/img-proxy");
    if (!logs.failures.has(req.raw) && (reply.statusCode >= 500 || slow)) {
      req.log.warn({ reqId: req.id, route: req.routeOptions.url, method: req.method, path, status: reply.statusCode, ms }, api ? "request" : "media request");
    }
    if (skipAnalytics.has(req.raw) || isInternal?.(req)) return;
    for (const m of serverModules()) {
      try {
        m.on?.requestAnswered?.(req, reply, path);
      } catch (error) {
        req.log.warn({ err: error, module: m.name }, "requestAnswered hook failed");
      }
    }
  });

  // Central redirect table (shared across API and embedded Web SSR).
  app.addHook("onRequest", async (req, reply) => {
    const raw = req.raw.url ?? "/";
    const qi = raw.indexOf("?");
    const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
    const search = qi >= 0 ? raw.slice(qi) : "";
    if (api && oauthProbes.has(pathname)) {
      return reply.code(404).header("Cache-Control", "public, max-age=3600").type("application/json").send('{"error":"not_found"}');
    }
    const decision = resolveRedirect(pathname, search);
    if (decision) {
      if (api && !isApiOwned(pathname)) skipAnalytics.add(req.raw);
      for (const [k, v] of Object.entries(decision.headers)) reply.header(k, v);
      if (api && pathname.endsWith(".data")) reply.header("X-Robots-Tag", "noindex");
      if (decision.location) return reply.code(decision.status).header("Location", decision.location).send();
      return reply.code(decision.status).type("text/plain; charset=utf-8").send(decision.status === 410 ? "Gone" : "Not found");
    }
  });

  app.get("/api/health", async (req, reply) => {
    const started = performance.now();
    await sql`SELECT 1`;
    const ms = Math.round(performance.now() - started);
    // Piggyback public schedules only on the duty probe. They confer no privileges
    // and an unavailable module must not turn a healthy service into an outage.
    const watchdog: Record<string, unknown> = {};
    if (api && req.headers["user-agent"] === "aihot-watchdog-probe/1.0") {
      for (const m of serverModules()) {
        if (!m.watchdog) continue;
        try { watchdog[m.name] = await m.watchdog(Date.now()); }
        catch (err) { req.log.warn({ module: m.name, err }, "watchdog schedule unavailable"); }
      }
    }
    return reply.header("Cache-Control", "no-store").send({
      ok: true,
      ...(!api && { role: svc }),
      db: "ok",
      ms,
      ...(Object.keys(watchdog).length ? { watchdog } : {}),
      release: process.env.AIHOT_RELEASE ?? "dev",
    });
  });

  app.setErrorHandler((error, req, reply) => {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status === 400 || status === 413 || status === 415) {
      // A malformed or oversized request is the client's: one line, no stack trace in the error log.
      if (api) req.log.info({ status, code: (error as { code?: string }).code }, "request refused");
      return sendProblem(req, reply, { status, code: "invalid_request", detail: "The request could not be processed." });
    }
    const path = (req.raw.url ?? "").split("?")[0] ?? "/";
    const ms = Math.round(reply.elapsedTime);
    const logged = logError(error);
    const sig = errorSignature({ scope: svc, type: logged.type, message: logged.message, top: logged.top });
    const msg = api ? "unhandled" : "media unhandled";
    logs.failures.add(req.raw);
    req.log.error({ route: req.routeOptions.url, status: 503, ms, sig, err: error }, msg);
    notifyServerError({
      source: svc,
      phase: "request",
      msg,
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

  return { app, skipAnalytics };
}

export function registerFallback(app: FastifyInstance, webHandler?: ((req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) | null) {
  app.setNotFoundHandler((req, reply) => {
    if ((req.raw.url ?? "").startsWith("/api/")) {
      return sendProblem(req, reply, { status: 404, code: "not_found", detail: "No such endpoint." });
    }
    if (webHandler) return webHandler(req, reply);
    return reply.code(404).type("text/plain; charset=utf-8").header("Cache-Control", "public, max-age=60").send("Not found");
  });
}
