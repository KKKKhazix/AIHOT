// In-process React Router SSR and static client asset handler mounted inside Fastify.
// Eliminates the separate web HTTP process, loopback JSON serialization, duplicate LRU cache,
// SSE invalidation stream, and internal bot-read HTTP batching.
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createRequestHandler, type ServerBuild } from "react-router";
import { etagMatches, isApiOwned, isPrivatePage } from "@aihot/contracts/http-policy";
import { notifyServerError } from "@aihot/backend/modules";

const WEB_BUILD_DIR = path.resolve(import.meta.dirname, "../../../web/build");
const CLIENT_DIR = path.join(WEB_BUILD_DIR, "client");
const SERVER_BUILD_FILE = path.join(WEB_BUILD_DIR, "server/index.js");

/** Browsers keep a page at most this long, so a withdrawal reaches them within minutes. */
const BROWSER_MAX_SECONDS = 300;
const GONE_EDGE_SECONDS = 3600;
// Clock values in navigation data move on each render without changing content.
// Signed /api/img-proxy exp/sig parameters stay constant for each 30-day window and MUST change the
// ETag when the window rotates so browsers/crawlers do not receive 304 for pages holding expired links.
const CLOCK_VALUES = /((?:expiresAt|serverNow)\\?"),\d+/g;

const STATIC_TYPES: Record<string, string> = {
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

export function hasWebBuild(): boolean {
  return existsSync(SERVER_BUILD_FILE);
}

export type LocalApiTransport = (reqPath: string, init: RequestInit & { timeoutMs: number }) => Promise<Response>;

export interface WebSsrOptions {
  /**
   * Controls how SSR loaders reach the API:
   * - omitted: in-process `app.inject()` (production default, zero loopback TCP)
   * - `null`: falls back to `globalThis.fetch` (for unit tests that mock `globalThis.fetch`)
   * - function: custom transport (for isolated synthetic-API fixtures)
   */
  apiTransport?: LocalApiTransport | null;
  /** Marks requests that must skip `requestAnswered` analytics (static assets or unmatched 404s). */
  onSkipAnalytics?: (raw: IncomingMessage) => void;
}

type BuiltEntryModule = ServerBuild["entry"]["module"] & {
  setWebErrorReporter: (report: ((error: unknown, context: { msg: string; method?: string; path?: string; status?: number }) => void) | null) => void;
  setLocalApiTransport?: (transport: LocalApiTransport | null) => void;
  takeMatchedDocument?: (matchId: string) => boolean;
}

interface LoadedWebBuild {
  render: ReturnType<typeof createRequestHandler>;
  entry: BuiltEntryModule;
  staticFiles: Set<string>;
}

let cachedBuild: Promise<LoadedWebBuild> | null = null;
let activeTransport: LocalApiTransport | null = null;
let matchSeq = 0;

async function loadWebBuild(): Promise<LoadedWebBuild> {
  if (!existsSync(SERVER_BUILD_FILE)) {
    throw new Error(`Web server build missing at ${SERVER_BUILD_FILE}; run: npm run build -w @aihot/web`);
  }
  // A file URL, not a path: on Windows import() reads "C:\..." as a URL with the scheme "c:".
  const build: ServerBuild = await import(pathToFileURL(SERVER_BUILD_FILE).href);
  // Keep an empty result for pages without a loader so already-open tabs can finish release recovery.
  const routes = Object.fromEntries(Object.entries(build.routes).map(([id, route]) => [id,
    route?.module.default && !route.module.loader ? { ...route, module: { ...route.module, loader: () => null } } : route,
  ]));
  const render = createRequestHandler({ ...build, routes }, "production");
  const staticFiles = new Set<string>();
  if (existsSync(CLIENT_DIR)) {
    for (const file of await readdir(CLIENT_DIR, { recursive: true, withFileTypes: true })) {
      if (file.isFile()) staticFiles.add(path.join(file.parentPath, file.name));
    }
  }
  return { render, entry: build.entry.module as BuiltEntryModule, staticFiles };
}

function getWebBuild(): Promise<LoadedWebBuild> {
  cachedBuild ??= loadWebBuild().catch((err) => {
    cachedBuild = null;
    throw err;
  });
  return cachedBuild;
}

function normalizeForEtag(text: string): string {
  return text.replace(CLOCK_VALUES, "$1,0");
}

function toFetchHeaders(incoming: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined || name.startsWith(":")) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, value);
  }
  return headers;
}

function copyHeadersToReply(headers: Headers, reply: FastifyReply, skip?: Set<string>): void {
  const cookies = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  if (cookies.length && !skip?.has("set-cookie")) {
    reply.header("set-cookie", cookies.length === 1 ? cookies[0]! : cookies);
  }
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower === "set-cookie" || lower === "transfer-encoding" || lower === "connection" || lower === "keep-alive") return;
    if (skip?.has(lower)) return;
    reply.header(name, value);
  });
}

function createInjectTransport(app: FastifyInstance): LocalApiTransport {
  return async (reqPath, { timeoutMs, signal, ...init }) => {
    const headers: Record<string, string> = {};
    if (init.headers) {
      new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const method = (init.method ?? "GET").toUpperCase();
    const payload = typeof init.body === "string" || Buffer.isBuffer(init.body) ? init.body : undefined;
    const injected = await app.inject({
      method: method as "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS",
      url: reqPath,
      headers,
      remoteAddress: "127.0.0.1",
      ...(payload !== undefined ? { payload } : {}),
      signal: combined,
    });
    const resHeaders = new Headers();
    for (const [k, v] of Object.entries(injected.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) for (const item of v) resHeaders.append(k, String(item));
      else resHeaders.set(k, String(v));
    }
    const status = injected.statusCode;
    const nullBody = status === 101 || status === 204 || status === 205 || status === 304;
    return new Response(nullBody ? null : new Uint8Array(injected.rawPayload), { status, headers: resHeaders });
  };
}

/**
 * Creates a Fastify fallback handler that serves built client static assets and React Router SSR
 * in-process. Install via `app.setNotFoundHandler(...)` after registering all API routes.
 */
export async function createWebSsrHandler(
  app: FastifyInstance,
  options: WebSsrOptions = {},
): Promise<(req: FastifyRequest, reply: FastifyReply) => Promise<unknown>> {
  const { render, entry, staticFiles } = await getWebBuild();
  const transport = options.apiTransport === undefined ? createInjectTransport(app) : options.apiTransport;
  activeTransport = transport;
  entry.setLocalApiTransport?.(transport);
  entry.setWebErrorReporter((error, { msg, method, path, status }) =>
    notifyServerError({ source: "web", phase: "request", error, msg, method, path, status }));
  app.addHook("onClose", async () => {
    if (activeTransport === transport) {
      activeTransport = null;
      entry.setLocalApiTransport?.(null);
      entry.setWebErrorReporter(null);
    }
  });

  async function serveStatic(pathname: string, method: string, req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (pathname.includes("..") || pathname.endsWith("/") || pathname.endsWith(".map")) return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      reply.code(400).type("text/plain; charset=utf-8").header("Cache-Control", "no-store").send("Bad request");
      return true;
    }
    const file = path.join(CLIENT_DIR, decoded);
    if (!staticFiles.has(file)) return false;
    options.onSkipAnalytics?.(req.raw);
    const info = await stat(file);
    const immutable = pathname.startsWith("/assets/");
    reply
      .code(200)
      .header("Content-Type", STATIC_TYPES[path.extname(file)] ?? "application/octet-stream")
      .header("Content-Length", info.size)
      .header("Cache-Control", immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600")
      .header("X-Content-Type-Options", "nosniff");
    if (method === "HEAD") {
      reply.send();
      return true;
    }
    reply.send(createReadStream(file));
    return true;
  }

  return async function handleWebRequest(req: FastifyRequest, reply: FastifyReply) {
    const rawTarget = req.raw.url ?? "/";
    const qi = rawTarget.indexOf("?");
    const rawPathname = qi >= 0 ? rawTarget.slice(0, qi) : rawTarget;
    if (isApiOwned(rawPathname)) {
      return reply.code(404).type("text/plain; charset=utf-8").header("Cache-Control", "public, max-age=60").send("Not found");
    }

    const method = req.method.toUpperCase();
    // All site writes are registered API routes. The web fallback only serves reads, so
    // refuse other methods before the router can report a rejected form action as a crash.
    if (method !== "GET" && method !== "HEAD") {
      options.onSkipAnalytics?.(req.raw);
      if (rawPathname.endsWith(".data")) reply.header("X-Robots-Tag", "noindex");
      return reply.code(405).type("text/plain; charset=utf-8")
        .header("Allow", "GET, HEAD")
        .header("Cache-Control", "private, no-store")
        .header("X-Accel-Expires", "0").send("Method not allowed");
    }
    if (rawPathname.includes(".") && await serveStatic(rawPathname, method, req, reply)) {
      return reply;
    }

    let url: URL;
    let normalizedPath: string;
    try {
      // An origin-form target is a path even when it starts with //, not a new URL authority.
      url = new URL(rawTarget.startsWith("/") ? `http://web.local${rawTarget}` : rawTarget, "http://web.local");
      normalizedPath = decodeURIComponent(url.pathname).replace(/\.data$/, "");
    } catch {
      return reply.code(400).type("text/plain; charset=utf-8").header("Cache-Control", "no-store").send("Bad request");
    }

    const publicRead = !isPrivatePage(normalizedPath);
    if (publicRead && url.pathname.endsWith(".data")) {
      url.searchParams.delete("_routes");
    }

    const matchId = String(++matchSeq);
    const headers = toFetchHeaders(req.headers);
    headers.set("x-request-id", String(req.id));
    headers.set("x-aihot-match-id", matchId);
    // Anonymous cacheable public GETs finish independently of the first reader's socket so
    // coalesced followers and origin-cache writes are never aborted by a client disconnect.
    // Private and cookie/auth-bearing requests abort promptly when the response socket closes.
    const sharedPublicGet = publicRead && method === "GET" && !req.headers.cookie && !req.headers.authorization;
    let abortController: AbortController | null = null;
    let onClose: (() => void) | null = null;
    if (!sharedPublicGet) {
      abortController = new AbortController();
      onClose = () => {
        if (!reply.raw.writableEnded) abortController?.abort();
      };
      reply.raw.once("close", onClose);
    }

    try {
      const request = new Request(url.href, {
        method,
        headers,
        ...(abortController ? { signal: abortController.signal } : {}),
      });

      const response = await render(request);
      if (!entry.takeMatchedDocument?.(matchId)) {
        options.onSkipAnalytics?.(req.raw);
      }

      const resHeaders = response.headers;
      if (url.pathname.endsWith(".data")) {
        resHeaders.set("X-Robots-Tag", "noindex");
        if (resHeaders.get("Content-Type") === "text/x-script") {
          resHeaders.set("Content-Type", "text/plain; charset=utf-8");
        }
      }

      const cc = resHeaders.get("Cache-Control");
      // Confirmed withdrawn items (410 Gone) carry a bounded edge TTL (instantly purgeable on republish),
      // while 404/5xx and private answers remain uncacheable.
      if (publicRead && response.status === 410 && !resHeaders.has("Set-Cookie")) {
        const nowSec = Math.floor(Date.now() / 1000);
        resHeaders.delete("Expires");
        resHeaders.set("Cache-Control", `public, max-age=60, s-maxage=${GONE_EDGE_SECONDS}`);
        resHeaders.set("X-Accel-Expires", `@${nowSec + GONE_EDGE_SECONDS}`);
        copyHeadersToReply(resHeaders, reply);
        const bodyBuf = method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer());
        return reply.code(410).send(bodyBuf);
      }

      if (!publicRead || response.status !== 200 || resHeaders.has("Set-Cookie") || !cc || /(?:private|no-store)/i.test(cc)) {
        resHeaders.delete("Expires");
        resHeaders.set("Cache-Control", "private, no-store");
        resHeaders.set("X-Accel-Expires", "0");
        copyHeadersToReply(resHeaders, reply);
        if (method === "HEAD" || !response.body) {
          await response.body?.cancel();
          return reply.code(response.status).send();
        }
        const bodyBuf = Buffer.from(await response.arrayBuffer());
        return reply.code(response.status).send(bodyBuf);
      }

      const now = Date.now();
      const nowSec = Math.floor(now / 1000);
      const shared = Number(cc.match(/(?:^|,)\s*s-maxage=(\d+)/i)?.[1] ?? 0);
      const expires = resHeaders.get("X-Accel-Expires");
      const hasDeadline = Boolean(expires?.startsWith("@"));
      const deadlineSec = hasDeadline ? Number(expires!.slice(1)) : nowSec + shared;
      const remaining = Number.isFinite(deadlineSec) ? deadlineSec - nowSec : 0;
      resHeaders.set("Date", new Date(now).toUTCString());

      if (remaining <= 0 || expires === "0" || /(?:^|,)\s*no-cache(?:,|$)/i.test(cc)) {
        resHeaders.set("Cache-Control", "no-cache");
        resHeaders.set("X-Accel-Expires", "0");
        copyHeadersToReply(resHeaders, reply);
        if (method === "HEAD" || !response.body) {
          await response.body?.cancel();
          return reply.code(200).send();
        }
        const bodyBuf = Buffer.from(await response.arrayBuffer());
        return reply.code(200).send(bodyBuf);
      }

      const browser = Math.min(remaining, BROWSER_MAX_SECONDS);
      resHeaders.set("Cache-Control", `public, max-age=${browser}, s-maxage=${remaining}, must-revalidate`);
      resHeaders.set("X-Accel-Expires", `@${deadlineSec}`);
      if (method === "HEAD") {
        await response.body?.cancel();
        copyHeadersToReply(resHeaders, reply);
        return reply.code(200).send();
      }

      const raw = Buffer.from(await response.arrayBuffer());
      const tag = createHash("sha256").update(normalizeForEtag(raw.toString("utf8"))).digest("hex").slice(0, 16);
      const etag = `W/"p-${tag}"`;
      resHeaders.set("ETag", etag);
      resHeaders.set("Vary", "Accept-Encoding");

      if (etagMatches(req.headers["if-none-match"], etag)) {
        copyHeadersToReply(resHeaders, reply, new Set(["content-type", "content-length", "content-encoding"]));
        return reply.code(304).send();
      }

      copyHeadersToReply(resHeaders, reply, new Set(["content-length", "content-encoding"]));
      reply.header("content-length", raw.length);
      return reply.code(200).send(raw);
    } catch (error) {
      if (abortController?.signal.aborted) return reply;
      notifyServerError({ source: "web", phase: "request", error, msg: "web request failed", method: req.method, path: rawPathname, status: 500 });
      req.log.error({ err: error, path: rawPathname.slice(0, 200) }, "web request failed");
      if (reply.sent) return reply;
      return reply.code(500).type("text/plain; charset=utf-8").header("Cache-Control", "no-store").send("Internal error");
    } finally {
      entry.takeMatchedDocument?.(matchId);
      if (onClose) reply.raw.removeListener("close", onClose);
    }
  };
}
