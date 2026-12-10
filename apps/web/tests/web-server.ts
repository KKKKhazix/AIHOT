// Runs the merged Fastify + React Router SSR handler (apps/api/src/http/web.ts, after `npm run build -w @aihot/web`)
// in front of a synthetic api, for tests that read pages over HTTP or in a browser; and provides an in-process
// merged Fastify builder for unit tests of caching and bot-read accounting.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import type { Page } from "@playwright/test";
import type { DataRouter } from "react-router";
import { isApiOwned, OAUTH_PROBE_PATHS, resolveRedirect } from "@aihot/contracts/http-policy";
import type { FeedItemSummary, SiteItemDetail } from "@aihot/contracts/site";
import { serverModules } from "@aihot/backend/modules";
import { attachOriginCache, isInternalPrefresh, type OriginCacheHandle, type OriginCacheOptions } from "../../api/src/http/origin-cache.ts";
import { createWebSsrHandler, type WebSsrOptions } from "../../api/src/http/web.ts";

/** When the synthetic reports were published. */
export const FIXTURE_AT = "2026-10-04T08:00:00.000Z";

/** A report as list cards show it; the fields a test does not name are fixed. */
export function feedItem(fields: Partial<FeedItemSummary> & Pick<FeedItemSummary, "id" | "title">): FeedItemSummary {
  return {
    summary: "固定摘要", reason: "固定推荐理由", source: { name: "Fixture" }, publishedAt: FIXTURE_AT, timelineAt: FIXTURE_AT,
    category: "ai-models", tags: [], score: 80, selected: true, channel: "news", x: null, ...fields,
  };
}

/** A report as its article page shows it; the fields a test does not name are fixed. */
export function itemDetail(fields: Partial<SiteItemDetail> & Pick<SiteItemDetail, "id" | "title">): SiteItemDetail {
  return {
    publishedDay: null,
    ...feedItem({ id: fields.id, title: fields.title }), x: null, originalTitle: null, links: { original: "https://example.org/article" },
    discoveredAt: FIXTURE_AT, story: null, readingMode: "full", author: null,
    body: { zh: "<p>固定正文</p>", original: null, zhKind: "translation", complete: true },
    outline: [], relatedStories: [], topics: [], tagTopics: {}, daily: null, indexable: true, googleNoindex: false, markdownAvailable: true, group: null, hasTranslation: true, bodyLanguage: "zh", mentions: [],
    ...fields,
  };
}

/**
 * A synthetic api. `route` answers first: a value it returns is sent as JSON (with any status it set), and
 * a response it ends itself is left alone. What it leaves unanswered gets the reads every page makes (site
 * metadata, the analytics beacon, health), and anything else a 404.
 */
export function fakeApi(route: (url: URL, res: ServerResponse, req: IncomingMessage) => unknown = () => undefined): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    res.setHeader("Content-Type", "application/json");
    const body = await route(url, res, req);
    if (res.writableEnded) return;
    if (body !== undefined) return res.end(JSON.stringify(body));
    if (url.pathname === "/api/site/meta") return res.end(JSON.stringify({ changelogVersion: "fixture" }));
    if (url.pathname === "/api/site/track") { res.statusCode = 204; return res.end(); }
    if (url.pathname === "/api/health") return res.end("{}");
    res.statusCode = 404;
    res.end(JSON.stringify({ code: "not_found" }));
  });
}

const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "te", "transfer-encoding", "upgrade"];
function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const drop = new Set([...HOP_BY_HOP, ...String(headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim())]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !drop.has(name)));
}

function forwardApi(req: IncomingMessage, res: ServerResponse, baseUrl: string, trustProxy: boolean): void {
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  const client = trustProxy && forwarded.length ? forwarded[forwarded.length - 1]! : (req.socket.remoteAddress ?? "");
  const headers: OutgoingHttpHeaders = { ...endToEnd(req.headers), "x-forwarded-for": client, "x-real-ip": client };
  if (req.headers["transfer-encoding"] && req.headers["content-length"] === undefined) headers["transfer-encoding"] = "chunked";
  const url = new URL(baseUrl);
  const upstream = httpRequest({ hostname: url.hostname, port: url.port, path: req.url, method: req.method, headers }, (up) => {
    res.writeHead(up.statusCode ?? 502, endToEnd(up.headers));
    up.on("error", () => res.destroy());
    up.pipe(res);
  });
  upstream.on("error", () => {
    if (res.headersSent) res.destroy();
    else { res.statusCode = 502; res.end("api unavailable"); }
  });
  req.pipe(upstream);
}

const oauthProbes = new Set(OAUTH_PROBE_PATHS);

/** Builds an in-process Fastify server mounting redirects, optional originCache, and real Web SSR. */
export async function createMergedTestApp(options: {
  originCache?: boolean | OriginCacheOptions;
  apiBaseUrl?: string;
  trustProxy?: boolean;
  web?: WebSsrOptions;
} = {}): Promise<{ app: FastifyInstance; originCache: OriginCacheHandle | null }> {
  const skipAnalytics = new WeakSet<IncomingMessage>();
  const app = Fastify({
    logger: false,
    trustProxy: options.trustProxy ?? false,
    genReqId: (req) => {
      const incoming = req.headers["x-request-id"];
      return typeof incoming === "string" && /^[A-Za-z0-9._-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    },
    routerOptions: { ignoreTrailingSlash: false, maxParamLength: 300 },
  });

  app.addHook("onResponse", async (req, reply) => {
    const pathname = (req.raw.url ?? "").split("?")[0] ?? "/";
    if (skipAnalytics.has(req.raw) || isInternalPrefresh(req)) return;
    for (const m of serverModules()) {
      m.on?.requestAnswered?.(req, reply, pathname);
    }
  });

  app.addHook("onRequest", async (req, reply) => {
    const raw = req.raw.url ?? "/";
    const qi = raw.indexOf("?");
    const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
    const search = qi >= 0 ? raw.slice(qi) : "";
    if (oauthProbes.has(pathname)) {
      return reply.code(404).header("Cache-Control", "public, max-age=3600").type("application/json").send('{"error":"not_found"}');
    }
    const decision = resolveRedirect(pathname, search);
    if (decision) {
      if (!isApiOwned(pathname)) skipAnalytics.add(req.raw);
      for (const [k, v] of Object.entries(decision.headers)) reply.header(k, v);
      if (pathname.endsWith(".data")) reply.header("X-Robots-Tag", "noindex");
      if (decision.location) return reply.code(decision.status).header("Location", decision.location).send();
      return reply.code(decision.status).type("text/plain; charset=utf-8").send(decision.status === 410 ? "Gone" : "Not found");
    }
    if (options.apiBaseUrl && isApiOwned(pathname)) {
      reply.hijack();
      forwardApi(req.raw, reply.raw, options.apiBaseUrl, options.trustProxy ?? false);
      return reply;
    }
  });

  const originCache = options.originCache
    ? attachOriginCache(app, options.originCache === true ? { listenDb: false } : { listenDb: false, ...options.originCache })
    : null;

  const webHandler = await createWebSsrHandler(app, {
    apiTransport: options.web?.apiTransport !== undefined ? options.web.apiTransport : null,
    onSkipAnalytics: (raw) => {
      skipAnalytics.add(raw);
      options.web?.onSkipAnalytics?.(raw);
    },
  });

  app.setNotFoundHandler((req, reply) => webHandler(req, reply));
  return { app, originCache };
}

export interface WebServer {
  origin: string;
  port: number;
  /** What the server wrote to stderr so far: its error lines. */
  logs: () => string;
  /** Stops the web server and the api. */
  stop: () => Promise<void>;
}

/** Starts `api` and a merged Fastify+SSR child process that reads it. */
export async function startWebServer(api: Server, env: NodeJS.ProcessEnv = {}): Promise<WebServer> {
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  let logs = "";
  const web = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    env: {
      ...process.env,
      API_PORT: "0",
      SITE_URL: "http://127.0.0.1:0",
      API_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= shutdown();
  async function shutdown() {
    if (web.exitCode === null && web.signalCode === null) {
      const exited = once(web, "exit");
      web.kill("SIGTERM");
      await exited;
    }
    api.closeAllConnections();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  }
  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`web did not start: ${logs}`)), 15_000);
      web.once("exit", () => { clearTimeout(timeout); reject(new Error(`web exited: ${logs}`)); });
      web.stderr!.on("data", (chunk) => { logs += String(chunk); });
      const output = createInterface({ input: web.stdout! });
      output.on("line", line => {
        const record = JSON.parse(line);
        if (record.msg === "web started") { clearTimeout(timeout); output.close(); web.stdout!.resume(); resolve(record.port); }
      });
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return { origin: `http://127.0.0.1:${port}`, port, logs: () => logs, stop };
}

/**
 * Opens `url` for a test that acts on the page; reading the server's HTML needs only `goto`.
 */
export async function visit(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await page.waitForFunction(() => (globalThis as { __reactRouterDataRouter?: DataRouter }).__reactRouterDataRouter?.state.initialized);
}

if (import.meta.main) {
  const { app } = await createMergedTestApp({
    apiBaseUrl: process.env.API_BASE_URL || "http://127.0.0.1:3001",
    trustProxy: false,
    originCache: process.env.WEB_TEST_ORIGIN_CACHE === "true",
  });
  const address = await app.listen({ port: Number(process.env.API_PORT || 0), host: "127.0.0.1" });
  const port = Number(new URL(address).port);
  if (process.env.SITE_URL) {
    const site = new URL(process.env.SITE_URL);
    if (site.port === "0") { site.port = String(port); process.env.SITE_URL = site.origin; }
  }
  console.log(JSON.stringify({ level: "info", msg: "web started", port, pid: process.pid }));

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 10_000).unref();
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
