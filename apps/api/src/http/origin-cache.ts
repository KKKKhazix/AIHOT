// Pre-compressed origin HTTP response cache for apps/api:
// - Bounded LRU memory cache with pre-computed Brotli + Gzip buffers (skips dynamic nginx compression CPU)
// - In-flight singleflight coalescing (including when the first caller sends If-None-Match)
// - Sub-millisecond 304 short-circuit without DB, serialization or hashing
// - Exact remaining TTL preservation (recomputes Date, s-maxage, max-age on every hit; never restarts edge TTL)
// - Instant cross-process invalidation via PostgreSQL LISTEN/NOTIFY + loopback SSE push to apps/web
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import {
  canonicalCachePath,
  parseCacheLifetime,
  rewriteCacheControl,
  selectContentEncoding,
  shouldEvictPath,
  type ParsedCacheLifetime,
} from "@aihot/contracts/http-cache";
import { dispatchLocalCacheInvalidation, listenPublicCache } from "@aihot/backend/lib/cache-notify";
import { requestJsonNotice, serverModules } from "@aihot/backend/modules";
import { etagMatches, takeIfNoneMatch } from "./respond.ts";

const compressBr = promisify(brotliCompress);
const compressGzip = promisify(gzip);

const DEFAULT_MAX_BYTES = 192 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 8_000;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MIN_COMPRESS_BYTES = 1_024;
const SSE_HEARTBEAT_MS = 25_000;

const SKIP_PREFIXES = [
  "/api/admin/",
  "/api/ingest/",
  "/api/health",
  "/api/img-proxy",
  "/api/internal/",
  "/og/",
  "/api/mcp",
];

const HOP_BY_HOP_OR_MANAGED = new Set([
  "date",
  "cache-control",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
  "x-accel-expires",
  "x-request-id",
]);

const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:json|rss\+xml|xml|javascript|problem\+json)|image\/svg\+xml)/i;

interface CacheEntry {
  pathname: string;
  headers: Array<[string, string | string[]]>;
  contentType: string;
  etag: string | null;
  lifetime: ParsedCacheLifetime;
  compressible: boolean;
  raw: Buffer;
  br: Buffer | null;
  gzip: Buffer | null;
  sizeBytes: number;
}

interface MissState {
  key: string;
  pathname: string;
  promise: Promise<CacheEntry | null>;
  matchesClientEtag: (etag: string) => boolean;
  generation: number;
  resolve: (entry: CacheEntry | null) => void;
  settled: boolean;
}

export interface OriginCacheOptions {
  maxBytes?: number;
  maxEntries?: number;
  listenDb?: boolean;
}

export interface OriginCacheHandle {
  invalidate(scope: string): void;
  stats(): { entries: number; bytes: number; sseClients: number; active: boolean };
}

function isLoopbackDirect(req: FastifyRequest): boolean {
  if (req.headers["x-forwarded-for"] || req.headers["x-real-ip"]) return false;
  return /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress ?? "");
}

function normalizeUrl(rawUrl: string): { key: string; pathname: string; actorExit: "rss" | "skill" | null } {
  const qi = rawUrl.indexOf("?");
  const rawPathname = qi >= 0 ? rawUrl.slice(0, qi) : rawUrl;
  const pathname = canonicalCachePath(rawPathname);
  const actorExit: "rss" | "skill" | null = /^\/(?:en\/)?feed(?:\.xml|\/|$)/.test(pathname)
    ? "rss"
    : pathname.startsWith("/aihot-skill/")
      ? "skill"
      : null;
  if (!actorExit || qi < 0) return { key: rawUrl, pathname, actorExit };
  // Feeds and Skill files never vary by aihot_actor; keep one cache entry across actors.
  const params = new URLSearchParams(rawUrl.slice(qi + 1));
  if (!params.has("aihot_actor")) return { key: rawUrl, pathname, actorExit };
  params.delete("aihot_actor");
  const qs = params.toString();
  return { key: qs ? `${rawPathname}?${qs}` : rawPathname, pathname, actorExit };
}

function isCacheableRequest(req: FastifyRequest, pathname: string): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (req.headers.cookie || req.headers.authorization) return false;
  for (const prefix of SKIP_PREFIXES) {
    if (pathname.startsWith(prefix)) return false;
  }
  if (requestJsonNotice(req) !== null) return false;
  return true;
}

function headerString(val: unknown): string | undefined {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val.join(", ");
  if (typeof val === "number") return String(val);
  return undefined;
}

function payloadToBuffer(payload: unknown): Buffer | null {
  if (Buffer.isBuffer(payload)) return payload;
  if (typeof payload === "string") return Buffer.from(payload, "utf8");
  if (payload instanceof Uint8Array) return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  return null;
}

/**
 * Attaches the pre-compressed origin response cache and loopback SSE invalidation endpoint to `app`.
 * Call from `apps/api/src/main.ts` (and dedicated cache tests) before `app.listen()` / `app.ready()`.
 */
export function attachOriginCache(app: FastifyInstance, opts: OriginCacheOptions = {}): OriginCacheHandle {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const store = new Map<string, CacheEntry>();
  const inflight = new Map<string, { pathname: string; promise: Promise<CacheEntry | null> }>();
  const missStates = new WeakMap<IncomingMessage, MissState>();
  const servedFromCache = new WeakSet<IncomingMessage>();
  const sseClients = new Set<ServerResponse>();
  let totalBytes = 0;
  let generation = 0;
  let cacheActive = opts.listenDb === false;
  let everConnected = false;
  let closing = false;
  let unlisten: (() => Promise<void>) | null = null;

  function deleteEntry(key: string): void {
    const existing = store.get(key);
    if (!existing) return;
    totalBytes -= existing.sizeBytes;
    store.delete(key);
  }

  function putEntry(key: string, entry: CacheEntry): void {
    deleteEntry(key);
    if (entry.sizeBytes > maxBytes) return;
    while (store.size >= maxEntries || totalBytes + entry.sizeBytes > maxBytes) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      deleteEntry(oldest);
    }
    store.set(key, entry);
    totalBytes += entry.sizeBytes;
  }

  function getFresh(key: string, nowMs: number): CacheEntry | null {
    if (!cacheActive) return null;
    const entry = store.get(key);
    if (!entry) return null;
    if (Math.floor(entry.lifetime.expiresAtMs / 1000) - Math.floor(nowMs / 1000) <= 0) {
      deleteEntry(key);
      return null;
    }
    // LRU touch
    store.delete(key);
    store.set(key, entry);
    return entry;
  }

  function broadcastRaw(frame: string): void {
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      res.write(frame);
    }
  }

  function evictMatching(scope: string): void {
    generation++;
    if (!scope || scope === "all") {
      store.clear();
      totalBytes = 0;
      inflight.clear();
    } else {
      for (const [key, entry] of store) {
        if (shouldEvictPath(entry.pathname, scope)) deleteEntry(key);
      }
      for (const [key, pending] of inflight) {
        if (shouldEvictPath(pending.pathname, scope)) inflight.delete(key);
      }
    }
  }

  function invalidate(scope: string): void {
    const normalized = scope || "all";
    evictMatching(normalized);
    dispatchLocalCacheInvalidation(normalized);
    broadcastRaw(`data: ${normalized}\n\n`);
  }

  function closeSseClients(): void {
    closing = true;
    clearInterval(heartbeat);
    for (const res of sseClients) {
      if (!res.writableEnded && !res.destroyed) res.end();
    }
    sseClients.clear();
  }

  function settleMiss(state: MissState, entry: CacheEntry | null): void {
    if (state.settled) return;
    state.settled = true;
    if (inflight.get(state.key)?.promise === state.promise) {
      inflight.delete(state.key);
    }
    state.resolve(entry);
  }

  function sendCached(
    req: FastifyRequest,
    reply: FastifyReply,
    entry: CacheEntry,
    nowMs: number,
    actorExit: "rss" | "skill" | null,
  ) {
    servedFromCache.add(req.raw);
    if (actorExit) {
      for (const m of serverModules()) m.on?.exitServed?.(actorExit, req);
    }
    for (const [k, v] of entry.headers) reply.header(k, v);
    reply.header("Date", new Date(nowMs).toUTCString());
    reply.header("Cache-Control", rewriteCacheControl(entry.lifetime, nowMs));
    if (entry.lifetime.hasAbsoluteDeadline) {
      reply.header("X-Accel-Expires", `@${Math.floor(entry.lifetime.expiresAtMs / 1000)}`);
    }
    if (entry.compressible) reply.header("Vary", "Accept-Encoding");

    if (entry.etag && etagMatches(headerString(req.headers["if-none-match"]), entry.etag)) {
      reply.removeHeader("Content-Type");
      reply.removeHeader("Content-Length");
      reply.removeHeader("Content-Encoding");
      return reply.code(304).send();
    }

    const enc = entry.compressible ? selectContentEncoding(req.headers["accept-encoding"]) : null;
    const body = enc === "br" && entry.br ? entry.br : enc === "gzip" && entry.gzip ? entry.gzip : entry.raw;
    const chosenEnc = enc === "br" && entry.br ? "br" : enc === "gzip" && entry.gzip ? "gzip" : null;
    if (chosenEnc) reply.header("Content-Encoding", chosenEnc);
    reply.header("Content-Length", body.length);
    if (req.method === "HEAD") return reply.code(200).send();
    return reply.code(200).send(body);
  }

  // Loopback-only SSE invalidation stream consumed by apps/web processes.
  app.get("/api/internal/cache-events", async (req, reply) => {
    if (!isLoopbackDirect(req)) {
      return reply.code(404).type("text/plain; charset=utf-8").header("Cache-Control", "no-store").send("Not found");
    }
    if (closing) {
      return reply.code(503).type("text/plain; charset=utf-8").header("Cache-Control", "no-store").send("Shutting down");
    }
    reply.hijack();
    const raw = reply.raw;
    // Connection: close tells Node to close the socket immediately when preClose ends the stream,
    // so server.close() never hangs waiting on an idle keep-alive socket during blue/green deploys.
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "close",
      "X-Accel-Buffering": "no",
    });
    raw.write(cacheActive ? ": connected\n\nevent: ready\ndata: 1\n\n" : ": connected\n\nevent: paused\ndata: 1\n\n");
    sseClients.add(raw);
    req.raw.on("close", () => {
      sseClients.delete(raw);
    });
  });

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) sseClients.delete(res);
      else res.write(": ping\n\n");
    }
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref();

  app.addHook("preHandler", async (req, reply) => {
    const rawUrl = req.raw.url ?? "/";
    const { key, pathname, actorExit } = normalizeUrl(rawUrl);
    if (!isCacheableRequest(req, pathname)) return;

    const nowMs = Date.now();
    const hit = getFresh(key, nowMs);
    if (hit) return sendCached(req, reply, hit, nowMs, actorExit);

    const pending = inflight.get(key);
    if (pending) {
      const entry = await pending.promise;
      if (entry && cacheActive) {
        const afterMs = Date.now();
        if (Math.floor(entry.lifetime.expiresAtMs / 1000) - Math.floor(afterMs / 1000) > 0) {
          return sendCached(req, reply, entry, afterMs, actorExit);
        }
      }
      return;
    }

    if (req.method !== "GET") return;

    // Singleflight leader: temporarily strip If-None-Match so the route builds the full 200 once.
    // We check the leader's original If-None-Match in onSend before responding.
    let resolve!: (entry: CacheEntry | null) => void;
    const promise = new Promise<CacheEntry | null>((r) => { resolve = r; });
    inflight.set(key, { pathname, promise });
    const matchesClientEtag = takeIfNoneMatch(req);
    missStates.set(req.raw, {
      key,
      pathname,
      promise,
      matchesClientEtag,
      generation,
      resolve,
      settled: false,
    });
  });

  app.addHook("onSend", async (req, reply, payload) => {
    if (servedFromCache.has(req.raw)) return payload;
    const state = missStates.get(req.raw);
    if (!state) return payload;
    missStates.delete(req.raw);

    try {
      const nowMs = Date.now();
      const status = reply.statusCode;
      const etag = headerString(reply.getHeader("etag")) ?? null;
      const cc = headerString(reply.getHeader("cache-control"));
      const xAccel = headerString(reply.getHeader("x-accel-expires"));
      const existingEnc = headerString(reply.getHeader("content-encoding"));
      const hasCookie = reply.getHeader("set-cookie") !== undefined;
      const raw = status === 200 && !existingEnc ? payloadToBuffer(payload) : null;
      const lifetime = status === 200 && !hasCookie && !existingEnc ? parseCacheLifetime(cc, xAccel, nowMs) : null;

      if (!raw || !lifetime || raw.length > MAX_ENTRY_BYTES) {
        settleMiss(state, null);
        // Preserve 304 semantics even if a non-cacheable 200 response had an ETag matching the leader.
        if (status === 200 && etag && state.matchesClientEtag(etag)) {
          reply.removeHeader("content-type");
          reply.removeHeader("content-length");
          reply.code(304);
          return "";
        }
        return payload;
      }

      const contentType = headerString(reply.getHeader("content-type")) ?? "application/octet-stream";
      const compressible = COMPRESSIBLE_TYPE.test(contentType);
      let br: Buffer | null = null;
      let gz: Buffer | null = null;
      if (compressible && raw.length >= MIN_COMPRESS_BYTES) {
        const brQuality = state.pathname.includes("free-tokens") ? 9 : 5;
        const [brBuf, gzBuf] = await Promise.all([
          compressBr(raw, {
            params: {
              [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
              [zlibConstants.BROTLI_PARAM_QUALITY]: brQuality,
              [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
            },
          }),
          compressGzip(raw, { level: 6 }),
        ]);
        if (brBuf.length < raw.length) br = brBuf;
        if (gzBuf.length < raw.length) gz = gzBuf;
      }

      const storedHeaders: Array<[string, string | string[]]> = [];
      for (const [k, v] of Object.entries(reply.getHeaders())) {
        if (v === undefined || HOP_BY_HOP_OR_MANAGED.has(k.toLowerCase())) continue;
        storedHeaders.push([k, Array.isArray(v) ? v.map(String) : String(v)]);
      }

      const entry: CacheEntry = {
        pathname: state.pathname,
        headers: storedHeaders,
        contentType,
        etag,
        lifetime,
        compressible,
        raw,
        br,
        gzip: gz,
        sizeBytes: raw.length + (br?.length ?? 0) + (gz?.length ?? 0) + 512,
      };

      const invalidatedInFlight = state.generation !== generation;
      if (!invalidatedInFlight && cacheActive) {
        putEntry(state.key, entry);
        settleMiss(state, entry);
      } else {
        settleMiss(state, null);
      }

      const sendNowMs = Date.now();
      reply.header("Date", new Date(sendNowMs).toUTCString());
      if (invalidatedInFlight) {
        // Content changed or was withdrawn mid-render: never authorize public caching of this snapshot.
        reply.header("Cache-Control", "private, no-store");
        reply.header("X-Accel-Expires", "0");
      } else {
        const rewrittenCc = rewriteCacheControl(entry.lifetime, sendNowMs);
        reply.header("Cache-Control", rewrittenCc);
        if (rewrittenCc === "no-cache") {
          reply.header("X-Accel-Expires", "0");
        }
      }
      if (entry.compressible) reply.header("Vary", "Accept-Encoding");

      if (!invalidatedInFlight && etag && state.matchesClientEtag(etag)) {
        reply.removeHeader("content-type");
        reply.removeHeader("content-length");
        reply.removeHeader("content-encoding");
        reply.code(304);
        return "";
      }

      const enc = entry.compressible ? selectContentEncoding(req.headers["accept-encoding"]) : null;
      if (enc === "br" && entry.br) {
        reply.header("Content-Encoding", "br");
        reply.header("Content-Length", entry.br.length);
        return entry.br;
      }
      if (enc === "gzip" && entry.gzip) {
        reply.header("Content-Encoding", "gzip");
        reply.header("Content-Length", entry.gzip.length);
        return entry.gzip;
      }
      reply.header("Content-Length", entry.raw.length);
      return entry.raw;
    } catch (error) {
      settleMiss(state, null);
      throw error;
    }
  });

  app.addHook("onError", async (req) => {
    const state = missStates.get(req.raw);
    if (state) {
      missStates.delete(req.raw);
      settleMiss(state, null);
    }
  });

  app.addHook("onResponse", async (req) => {
    const state = missStates.get(req.raw);
    if (state) {
      missStates.delete(req.raw);
      settleMiss(state, null);
    }
  });

  if (opts.listenDb !== false) {
    app.addHook("onReady", async () => {
      unlisten = await listenPublicCache(
        (scope) => invalidate(scope),
        {
          onConnect: () => {
            const reconnected = everConnected;
            everConnected = true;
            cacheActive = true;
            if (reconnected) {
              evictMatching("all");
              dispatchLocalCacheInvalidation("all");
              broadcastRaw("data: all\n\n");
            }
            broadcastRaw("event: ready\ndata: 1\n\n");
          },
          onDisconnect: () => {
            cacheActive = false;
            evictMatching("all");
            dispatchLocalCacheInvalidation("all");
            broadcastRaw("event: paused\ndata: 1\n\n");
          },
        },
      );
    });
  }

  // preClose runs BEFORE Fastify waits for active HTTP connections in server.close(),
  // so closing long-lived SSE streams here unblocks graceful deploys and downstream onClose hooks.
  app.addHook("preClose", async () => {
    closeSseClients();
  });

  app.addHook("onClose", async () => {
    closeSseClients();
    if (unlisten) {
      const stop = unlisten;
      unlisten = null;
      await stop().catch(() => {});
    }
  });

  return {
    invalidate,
    stats: () => ({ entries: store.size, bytes: totalBytes, sseClients: sseClients.size, active: cacheActive }),
  };
}
