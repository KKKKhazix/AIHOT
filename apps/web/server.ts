// Production web server: built client assets, the shared redirect table and SSR. Api-owned paths are
// proxied to the api process, so one port serves the whole site; a reverse proxy in front may also send
// them to the api directly.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequestListener } from "@react-router/node";
import type { ServerBuild } from "react-router";
import { etagMatches, isApiOwned, isPrivatePage, resolveRedirect } from "@aihot/contracts/http-policy";
import { API_BASE_URL, BROWSER_MAX_SECONDS } from "./app/lib/api.server.ts";
import { proxyToApi } from "./app/lib/api-proxy.server.ts";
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
  ".map": "application/json",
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
const ssr = createRequestListener({ build: { ...build, routes }, mode: "production" });
const ssrCache = new SsrCache(API_BASE_URL);
const reportDocumentRead = (build.entry.module as { reportDocumentRead?: (pathname: string, ua: string | undefined, status: number) => void }).reportDocumentRead;

class BadRequest extends Error {}

/** Hashed build assets are immutable; anything else from the client build gets a short cache. */
async function serveStatic(pathname: string, res: import("node:http").ServerResponse): Promise<boolean> {
  if (pathname.includes("..") || pathname.endsWith("/")) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new BadRequest("malformed percent-encoding");
  }
  const file = path.join(CLIENT_DIR, decoded);
  if (!file.startsWith(CLIENT_DIR)) return false;
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return false;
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
const server = createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    const bad = error instanceof BadRequest || error instanceof URIError;
    if (!bad) logError(error, { msg: "web request failed", method: req.method, path: (req.url ?? "").split("?")[0]!.slice(0, 200) });
    if (res.headersSent) return res.destroy();
    res.writeHead(bad ? 400 : 500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end(bad ? "Bad request" : "Internal error");
  });
});

interface PageCacheContext {
  url: URL;
  publicRead: boolean;
  cacheKey: string | null;
  startGeneration: number;
  settle?: (entry: SsrCacheEntry | null) => void;
}

/**
 * The one writer of page response headers: a route only says how long shared caches may keep it (cachedPage, edgeTtl).
 * Public navigation returns all matched loaders, so `_routes` never changes a cached answer.
 */
function pageResponse(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, ctx: PageCacheContext) {
  const { url, publicRead } = ctx;

  // React Router uses the same route headers for HTML and single-fetch data. Apply the final
  // status here: a route's successful cache policy must never cache its error or action result.
  const writeHead = res.writeHead.bind(res);
  res.writeHead = ((status: number, messageOrHeaders?: string | import("node:http").OutgoingHttpHeaders, headers?: import("node:http").OutgoingHttpHeaders) => {
    const outgoing = typeof messageOrHeaders === "string" ? headers : messageOrHeaders;
    for (const [name, value] of Object.entries(outgoing ?? {})) if (value !== undefined) res.setHeader(name, value);
    // Download managers can treat prefetched .data with the unknown text/x-script type as a file.
    // Turbo-stream is text decoded from the response body; its client does not depend on the MIME.
    if (url.pathname.endsWith(".data") && res.getHeader("Content-Type") === "text/x-script") {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
    }
    const cc = String(res.getHeader("Cache-Control") ?? "");
    if (!publicRead || status !== 200 || res.hasHeader("Set-Cookie") || !cc || /(?:private|no-store)/i.test(cc)) {
      ctx.settle?.(null);
      res.removeHeader("Expires");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Accel-Expires", "0");
    } else {
      const now = new Date();
      const nowSeconds = Math.floor(now.getTime() / 1000);
      const sharedSeconds = Number(cc.match(/(?:^|,)\s*s-maxage=(\d+)/i)?.[1] ?? 0);
      const expires = String(res.getHeader("X-Accel-Expires") ?? `@${nowSeconds + sharedSeconds}`);
      const deadlineSec = expires.startsWith("@") ? Number(expires.slice(1)) : nowSeconds + sharedSeconds;
      // A sibling loader may have delayed this response after the selected loader set its TTL.
      const seconds = /(?:^|,)\s*no-cache(?:,|$)/i.test(cc) || expires === "0" ? 0
        : Math.max(0, Math.min(sharedSeconds, deadlineSec - nowSeconds));
      res.setHeader("Date", now.toUTCString());
      res.setHeader("X-Accel-Expires", seconds > 0 ? `@${deadlineSec}` : "0");
      // Reuse intent-prefetched data in the browser within the same shared-cache deadline (capped).
      // Never serve it beyond that deadline, including while revalidating or on an error.
      res.setHeader("Cache-Control", seconds > 0
        ? `public, max-age=${Math.min(seconds, BROWSER_MAX_SECONDS)}, s-maxage=${seconds}, must-revalidate`
        : "no-cache");
      if (seconds > 0 && req.method === "GET") {
        const browserDeadlineSec = Math.min(deadlineSec, nowSeconds + BROWSER_MAX_SECONDS);
        return holdForValidation(req, res, status, writeHead, deadlineSec, browserDeadlineSec, ctx);
      }
      ctx.settle?.(null);
    }
    return typeof messageOrHeaders === "string" ? writeHead(status, messageOrHeaders) : writeHead(status);
  }) as typeof res.writeHead;
}

/**
 * The values a page takes from the clock rather than its content: when the browser may stop reusing it
 * (cachedPage's expiresAt) and the server's now for a page's first paint (serverNow). Raw in navigation data,
 * escaped inside the HTML's inline data.
 */
const CLOCK_VALUES = /((?:expiresAt|serverNow)\\?"),\d+/g;

/**
 * A shared page is held until complete and tagged with a fingerprint of everything but its clock values.
 * A CDN in front revalidates each copy as it expires (every minute for the busiest pages), so a page whose content
 * has not changed costs a 304 instead of the whole page again. The CDN keeps serving its copy, clock values and all:
 * a past expiresAt only means the browser fetches the page again instead of reusing it in the same document.
 */
function holdForValidation(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
  status: number,
  writeHead: (status: number) => import("node:http").ServerResponse,
  deadlineSec: number,
  browserDeadlineSec: number,
  ctx: PageCacheContext,
) {
  const chunks: Buffer[] = [];
  const write = res.write.bind(res);
  const end = res.end.bind(res);
  const release = () => {
    res.write = write;
    res.end = end;
  };
  // An error answer after this (server.ts's catch) replaces the page: let it through untouched.
  const writeHeadAgain = res.writeHead;
  res.writeHead = ((...args: Parameters<typeof res.writeHead>) => {
    ctx.settle?.(null);
    release();
    res.writeHead = writeHeadAgain;
    return res.writeHead(...args);
  }) as typeof res.writeHead;
  const take = (chunk: unknown, encoding?: unknown) => {
    if (chunk === undefined || chunk === null || typeof chunk === "function") return;
    chunks.push(Buffer.isBuffer(chunk) ? chunk : typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding as BufferEncoding : "utf8") : Buffer.from(chunk as Uint8Array));
  };
  res.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
    take(chunk, encoding);
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") queueMicrotask(() => done());
    return true;
  }) as typeof res.write;
  res.end = ((chunk?: unknown, encoding?: unknown, callback?: unknown) => {
    take(chunk, encoding);
    release();
    res.writeHead = writeHead;
    const done = [chunk, encoding, callback].find((x) => typeof x === "function") as (() => void) | undefined;
    const body = Buffer.concat(chunks);
    const tag = `W/"p-${createHash("sha256").update(body.toString("utf8").replace(CLOCK_VALUES, "$1,0")).digest("hex").slice(0, 16)}"`;
    const contentType = String(res.getHeader("Content-Type") ?? "text/html; charset=utf-8");

    if (ctx.cacheKey) {
      const headersSnapshot = res.getHeaders();
      void ssrCache.buildEntry({
        key: ctx.cacheKey,
        pathname: ctx.url.pathname,
        contentType,
        etag: tag,
        deadlineSec,
        browserDeadlineSec,
        headers: headersSnapshot,
        raw: body,
        startGeneration: ctx.startGeneration,
      }).then(({ entry, fresh }) => {
        ctx.settle?.(fresh ? entry : null);
        if (res.writableEnded || res.destroyed) return;
        writeSsrEntry(req, res, entry, ssrCache.isConnected(), { forceNoStore: !fresh });
        done?.();
      }).catch(() => {
        ctx.settle?.(null);
        if (res.writableEnded || res.destroyed) return;
        res.setHeader("ETag", tag);
        const asked = req.headers["if-none-match"];
        if (etagMatches(Array.isArray(asked) ? asked.join(", ") : asked, tag)) {
          res.removeHeader("Content-Length");
          res.removeHeader("Content-Type");
          writeHead(304);
          end(done);
          return;
        }
        res.setHeader("Content-Length", body.length);
        writeHead(status);
        end(body, done);
      });
      return res;
    }

    res.setHeader("ETag", tag);
    const asked = req.headers["if-none-match"];
    if (etagMatches(Array.isArray(asked) ? asked.join(", ") : asked, tag)) {
      res.removeHeader("Content-Length");
      res.removeHeader("Content-Type");
      writeHead(304);
      return end(done);
    }
    res.setHeader("Content-Length", body.length);
    writeHead(status);
    return end(body, done);
  }) as typeof res.end;
  return res;
}

async function handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  const raw = req.url ?? "/";
  const qi = raw.indexOf("?");
  const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
  const search = qi >= 0 ? raw.slice(qi) : "";

  const decision = resolveRedirect(pathname, search);
  if (decision) {
    for (const [k, v] of Object.entries(decision.headers)) res.setHeader(k, v);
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

  const anonymousPublic = publicRead && !req.headers.cookie;
  const cacheKey = anonymousPublic ? `${url.pathname}${url.search}` : null;
  if (cacheKey) {
    const hit = ssrCache.getFresh(cacheKey, Date.now());
    if (hit) {
      const status = writeSsrEntry(req, res, hit.entry, true);
      reportDocumentRead?.(url.pathname, req.headers["user-agent"], status);
      return;
    }
    const pending = ssrCache.getInflight(cacheKey);
    if (pending) {
      const entry = await pending;
      if (entry && entry.deadlineSec > Math.floor(Date.now() / 1000)) {
        const status = writeSsrEntry(req, res, entry, ssrCache.isConnected());
        reportDocumentRead?.(url.pathname, req.headers["user-agent"], status);
        return;
      }
    }
  }

  const settle = cacheKey && req.method === "GET" ? ssrCache.beginInflight(cacheKey, url.pathname) : undefined;
  const ctx: PageCacheContext = {
    url,
    publicRead,
    cacheKey: settle ? cacheKey : null,
    startGeneration: ssrCache.currentGeneration(),
    settle,
  };
  if (settle) {
    res.once("close", () => settle(null));
  }
  pageResponse(req, res, ctx);
  try {
    return await ssr(req, res);
  } catch (error) {
    settle?.(null);
    throw error;
  }
}

process.on("unhandledRejection", (reason) => {
  logError(reason, { msg: "unhandled rejection" });
});

server.keepAliveTimeout = 65_000;
server.listen(PORT, HOST, () => {
  const port = (server.address() as import("node:net").AddressInfo).port;
  // An ephemeral local site learns its canonical origin only after the listener owns the port.
  if (process.env.SITE_URL) {
    const site = new URL(process.env.SITE_URL);
    if (site.port === "0") { site.port = String(port); process.env.SITE_URL = site.origin; }
  }
  ssrCache.start();
  console.log(JSON.stringify({ level: "info", msg: "web started", port, pid: process.pid }));
});

const shutdown = () => {
  ssrCache.stop();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
