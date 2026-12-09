// Production web server: built client assets, the shared redirect table and SSR. Api-owned paths are
// proxied to the api process, so one port serves the whole site; a reverse proxy in front may also send
// them to the api directly.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHeaders, createRequest, sendResponse } from "@remix-run/node-fetch-server";
import { createRequestHandler, type ServerBuild } from "react-router";
import { pageCacheKey } from "@aihot/contracts/http-cache";
import { isApiOwned, isPrivatePage, resolveRedirect } from "@aihot/contracts/http-policy";
import { API_UPSTREAMS, BROWSER_MAX_SECONDS } from "./app/lib/api.server.ts";
import { logError } from "./app/lib/errors.server.ts";
import { SsrCache, writeSsrEntry, type SsrCacheEntry } from "./app/lib/ssr-cache.server.ts";

const PORT = Number(process.env.WEB_PORT || 3000);
const HOST = process.env.WEB_HOST || "127.0.0.1";
/**
 * Whether a reverse proxy in front (Caddy, nginx) records the visitor in X-Forwarded-For. Without one
 * the header is never believed: a visitor could name any address and slip past the api's per-visitor
 * limits (sign-in attempts, feedback).
 */
const TRUST_PROXY = process.env.TRUST_PROXY === "true";
const CLIENT_DIR = path.resolve(import.meta.dirname, "build/client");

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
};

// A file URL, not a path: on Windows import() reads "C:\..." as a URL with the scheme "c:".
const build: ServerBuild = await import(pathToFileURL(path.resolve(import.meta.dirname, "build/server/index.js")).href);
// Keep an empty result for pages without a loader. A tab opened before a page lost its loader still asks
// for that result, and its router rejects a missing one before React's release recovery can run; an empty
// one reaches the component instead. The client manifest declares no loader, so current documents make no
// such request. A tab updates only when its reader reloads it, so no date says when the last old one is
// gone: remove this once such requests stop arriving.
const routes = Object.fromEntries(Object.entries(build.routes).map(([id, route]) => [id,
  route?.module.default && !route.module.loader ? { ...route, module: { ...route.module, loader: () => null } } : route,
]));
const render = createRequestHandler({ ...build, routes }, "production");
const { reportDocumentRead, prefreshRequest, flushDocumentReads, proxyToApi } = build.entry.module as typeof build.entry.module & {
  proxyToApi: typeof import("./app/lib/api-proxy.server.ts").proxyToApi;
  reportDocumentRead(pathname: string, userAgent: string | undefined, status: number): void;
  prefreshRequest(url: string, signal: AbortSignal): Request;
  flushDocumentReads(): Promise<void>;
};
async function refreshPage(old: SsrCacheEntry, signal: AbortSignal) {
  const request = prefreshRequest("http://web.local" + old.refreshUrl, signal);
  const result = await renderPage(request, old.pathname, old.refreshUrl, true);
  if (result instanceof Response) {
    await result.body?.cancel();
    return null;
  }
  return result;
}

const staticFiles = new Set<string>();
for (const file of await readdir(CLIENT_DIR, { recursive: true, withFileTypes: true })) {
  if (file.isFile()) staticFiles.add(path.join(file.parentPath, file.name));
}

class BadRequest extends Error {}

/** Hashed build assets are immutable; anything else from the client build gets a short cache. */
async function serveStatic(pathname: string, res: import("node:http").ServerResponse): Promise<boolean> {
  if (pathname.includes("..") || pathname.endsWith("/") || pathname.endsWith(".map")) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new BadRequest("malformed percent-encoding");
  }
  const file = path.join(CLIENT_DIR, decoded);
  if (!staticFiles.has(file)) return false;
  const info = await stat(file);
  const immutable = pathname.startsWith("/assets/");
  res.writeHead(200, {
    "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "Content-Length": info.size,
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  createReadStream(file).pipe(res);
  return true;
}

// One bad request must never take the process down: answer it and keep serving.
export function createWebServer() {
  const cache = new SsrCache(API_UPSTREAMS, { refresh: refreshPage });
  const server = createServer((req, res) => {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(req.headers["x-request-id"] ?? ""))) {
      req.headers["x-request-id"] = randomUUID();
    }
    const reqId = String(req.headers["x-request-id"]);
    handle(req, res, cache).catch((error: unknown) => {
      const bad = error instanceof BadRequest || error instanceof URIError;
      if (!bad) logError(error, { msg: "web request failed", reqId, method: req.method, path: (req.url ?? "").split("?")[0]!.slice(0, 200) });
      if (res.headersSent) return res.destroy();
      res.writeHead(bad ? 400 : 500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end(bad ? "Bad request" : "Internal error");
    });
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 65_000;
  return { server, cache };
}

// Clock values in navigation data move on each render without changing content.
// Signed /api/img-proxy exp/sig parameters stay constant for each 30-day window and MUST change the
// ETag when the window rotates so browsers/crawlers do not receive 304 for pages holding expired links.
const CLOCK_VALUES = /((?:expiresAt|serverNow)\\?"),\d+/g;
const GONE_EDGE_SECONDS = 3600;
const MANAGED_HEADERS = new Set(["date", "cache-control", "content-type", "content-length", "content-encoding",
  "etag", "vary", "x-accel-expires", "transfer-encoding", "connection", "keep-alive", "set-cookie"]);

function normalizeForEtag(text: string): string {
  return text.replace(CLOCK_VALUES, "$1,0");
}

async function renderPage(request: Request, pathname: string, key: string, publicRead: boolean): Promise<Response | SsrCacheEntry> {
  const response = await render(request);
  const headers = response.headers;
  if (pathname.endsWith(".data")) {
    headers.set("X-Robots-Tag", "noindex");
    if (headers.get("Content-Type") === "text/x-script") {
      headers.set("Content-Type", "text/plain; charset=utf-8");
    }
  }
  const cc = headers.get("Cache-Control");
  // Confirmed withdrawn items (410 Gone) carry a bounded edge TTL (instantly purgeable on republish),
  // while 404/5xx and private answers remain uncacheable.
  if (publicRead && response.status === 410 && !headers.has("Set-Cookie")) {
    const nowSec = Math.floor(Date.now() / 1000);
    headers.delete("Expires");
    headers.set("Cache-Control", `public, max-age=60, s-maxage=${GONE_EDGE_SECONDS}`);
    headers.set("X-Accel-Expires", `@${nowSec + GONE_EDGE_SECONDS}`);
    return response;
  }
  if (!publicRead || response.status !== 200 || headers.has("Set-Cookie") || !cc || /(?:private|no-store)/i.test(cc)) {
    headers.delete("Expires");
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Accel-Expires", "0");
    return response;
  }
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const shared = Number(cc.match(/(?:^|,)\s*s-maxage=(\d+)/i)?.[1] ?? 0);
  const expires = headers.get("X-Accel-Expires");
  const deadlineSec = expires?.startsWith("@") ? Number(expires.slice(1)) : nowSec + shared;
  const remaining = Math.min(shared, deadlineSec - nowSec);
  headers.set("Date", new Date(now).toUTCString());
  if (remaining <= 0 || expires === "0" || /(?:^|,)\s*no-cache(?:,|$)/i.test(cc)) {
    headers.set("Cache-Control", "no-cache");
    headers.set("X-Accel-Expires", "0");
    return response;
  }
  const browser = Math.min(remaining, BROWSER_MAX_SECONDS);
  if (request.method === "HEAD") {
    headers.set("Cache-Control", `public, max-age=${browser}, s-maxage=${remaining}, must-revalidate`);
    headers.set("X-Accel-Expires", `@${deadlineSec}`);
    return response;
  }
  const raw = Buffer.from(await response.arrayBuffer());
  const tag = createHash("sha256").update(normalizeForEtag(raw.toString("utf8"))).digest("hex").slice(0, 16);
  return {
    refreshUrl: key, pathname, hits: 0, origSharedSec: shared, deadlineSec,
    browserDeadlineSec: Math.min(deadlineSec, nowSec + BROWSER_MAX_SECONDS), contentType: headers.get("content-type") ?? "text/html; charset=utf-8",
    etag: `W/"p-${tag}"`, extraHeaders: Array.from(headers).filter(([name]) => !MANAGED_HEADERS.has(name)),
    raw, br: null, gzip: null, sizeBytes: raw.length + 512,
  };
}

async function serveHit(cache: SsrCache, req: IncomingMessage, res: ServerResponse, entry: SsrCacheEntry): Promise<boolean> {
  const variant = await cache.representation(entry, req);
  if (!cache.store.current(entry.refreshUrl, entry) || entry.deadlineSec <= Math.floor(Date.now() / 1000)) return false;
  const status = writeSsrEntry(req, res, entry, variant);
  reportDocumentRead(entry.pathname, req.headers["user-agent"], status);
  cache.served(entry);
  return true;
}

async function handle(req: IncomingMessage, res: ServerResponse, cache: SsrCache) {
  const raw = req.url ?? "/";
  const qi = raw.indexOf("?");
  const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
  const search = qi >= 0 ? raw.slice(qi) : "";

  const reading = req.method === "GET" || req.method === "HEAD";
  const anonymous = reading && !req.headers.cookie && !req.headers.authorization;
  // Only an exact wire path that previously passed redirects, routing and privacy checks can hit.
  const key = anonymous && pathname.startsWith("/") ? pageCacheKey(pathname, search) : null;
  const hit = key && cache.getFresh(key);
  if (hit && await serveHit(cache, req, res, hit)) return;

  const decision = resolveRedirect(pathname, search);
  if (decision) {
    for (const [k, v] of Object.entries(decision.headers)) res.setHeader(k, v);
    if (pathname.endsWith(".data")) res.setHeader("X-Robots-Tag", "noindex");
    if (decision.location) res.setHeader("Location", decision.location);
    res.statusCode = decision.status;
    return res.end(decision.location ? undefined : decision.status === 410 ? "Gone" : "Not found");
  }

  if (isApiOwned(pathname)) {
    // The visitor's address, decided here: the one the trusted proxy saw (the last X-Forwarded-For
    // entry), or this connection's own. Both headers carry only that.
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((v) => v.trim()).filter(Boolean);
    const client = TRUST_PROXY && forwarded.length ? forwarded[forwarded.length - 1]! : (req.socket.remoteAddress ?? "");
    return proxyToApi(req, res, { "x-forwarded-for": client, "x-real-ip": client });
  }

  if ((req.method === "GET" || req.method === "HEAD") && pathname.includes(".") && (await serveStatic(pathname, res))) return;

  const target = req.url ?? "/";
  // An origin-form target is a path even when it starts with //, not a new URL authority.
  const url = new URL(target.startsWith("/") ? `http://web.local${target}` : target, "http://web.local");
  const normalizedPath = decodeURIComponent(url.pathname).replace(/\.data$/, "");
  const publicRead = (req.method === "GET" || req.method === "HEAD") && !isPrivatePage(normalizedPath);
  if (publicRead && url.pathname.endsWith(".data")) {
    url.searchParams.delete("_routes");
    req.url = url.pathname + url.search;
  }

  // The home loader forwards the reader's entire search to /all, including its original spelling.
  const homeSearch = search && /^\/(?:_\.data|en(?:\/|\.data)?)?$/.test(pathname) && url.searchParams.get("q")?.trim();
  const cacheKey = publicRead && pathname === url.pathname && !homeSearch ? key : null;
  let pending;
  if (cacheKey) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const other = cache.store.inflight.get(cacheKey);
      if (!other) {
        if (req.method === "GET") pending = cache.store.begin(cacheKey, pathname);
        break;
      }
      const entry = await other.promise;
      const fresh = cache.getFresh(cacheKey);
      if (fresh && await serveHit(cache, req, res, fresh)) return;
      if (entry && !cache.isConnected() && cache.store.valid(other) && entry.deadlineSec > Math.floor(Date.now() / 1000)) {
        const status = writeSsrEntry(req, res, entry, { enc: null, body: null });
        reportDocumentRead(pathname, req.headers["user-agent"], status);
        return;
      }
    }
  }

  // A shared GET finishes independently of its first reader's socket. Private actions and
  // non-shared requests retain the adapter's disconnect signal and streaming request body.
  try {
    const request = pending
      ? new Request(`http://web.local${cacheKey}`, { headers: createHeaders(req) })
      : createRequest(req, res, publicRead ? { host: "web.local" } : undefined);
    const result = await renderPage(request, url.pathname, cacheKey ?? url.pathname, publicRead);
    if (result instanceof Response) {
      if (pending) cache.store.settle(cacheKey!, pending, null);
      if (!res.destroyed) await sendResponse(res, result);
      else await result.body?.cancel();
      return;
    }
    const variant = pending ? await cache.representation(result, req) : { enc: null, body: null };
    const fresh = pending ? cache.store.valid(pending) : !cacheKey || req.method === "HEAD";
    if (pending) {
      if (fresh) cache.put(result);
      cache.store.settle(cacheKey!, pending, fresh ? result : null);
    }
    if (!res.destroyed) writeSsrEntry(req, res, result, variant, { forceNoStore: !fresh });
  } catch (error) {
    if (pending) cache.store.settle(cacheKey!, pending, null);
    throw error;
  }
}

process.on("unhandledRejection", (reason) => {
  logError(reason, { msg: "unhandled rejection" });
});

if (import.meta.main) {
  const { server, cache } = createWebServer();
  server.listen(PORT, HOST, () => {
    const port = (server.address() as import("node:net").AddressInfo).port;
    // An ephemeral local site learns its canonical origin only after the listener owns the port.
    if (process.env.SITE_URL) {
      const site = new URL(process.env.SITE_URL);
      if (site.port === "0") { site.port = String(port); process.env.SITE_URL = site.origin; }
    }
    cache.start();
    console.log(JSON.stringify({ level: "info", msg: "web started", port, pid: process.pid }));
  });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 10_000).unref();
    cache.stop();
    await flushDocumentReads();
    server.close(async () => { await flushDocumentReads(); process.exit(0); });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
