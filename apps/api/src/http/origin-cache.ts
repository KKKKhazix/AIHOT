// Unified pre-compressed origin HTTP response cache for apps/api (API routes + embedded Web SSR):
// - Bounded LRU with on-demand Brotli and Gzip representations
// - In-flight singleflight coalescing (including when the first caller sends If-None-Match)
// - Sub-millisecond 304 short-circuit without DB, SSR, serialization or hashing
// - Exact remaining TTL preservation (recomputes Date, s-maxage, max-age on every hit; never restarts edge TTL)
// - Instant invalidation via PostgreSQL LISTEN/NOTIFY and local disk-snapshot broadcasts in the same process
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { ResponseStore, dueForRefresh, type CachedResponse, type PendingResponse } from "@aihot/contracts/response-cache";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import {
  canonicalCachePath,
  isFailOpenReadPath,
  originCacheKey,
  pageCacheKey,
  parseCacheLifetime,
  rewriteCacheControl,
  selectContentEncoding,
  type ParsedCacheLifetime,
  type PrecompressedEncoding,
} from "@aihot/contracts/http-cache";
import { isApiOwned, isPrivatePage } from "@aihot/contracts/http-policy";
import {
  dispatchLocalCacheInvalidation,
  listenPublicCache,
  registerLocalCacheBroadcaster,
} from "@aihot/backend/lib/cache-notify";
import { requestJsonNotice, serverModules } from "@aihot/backend/modules";
import { isInternalL0Warmup, isServedByL0 } from "./l0-snapshots.ts";
import { etagMatches, takeIfNoneMatch } from "./respond.ts";

const compressBr = promisify(brotliCompress);
const compressGzip = promisify(gzip);

const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 8_000;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MIN_COMPRESS_BYTES = 1_024;

const SKIP_PREFIXES = [
  "/api/admin/",
  "/api/ingest/",
  "/api/health",
  "/api/img-proxy",
  "/api/internal/",
  "/og/",
  "/api/mcp",
  "/assets/",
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

const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:json|x-sh|rss\+xml|xml|javascript|problem\+json)|image\/svg\+xml)/i;

const PREFRESH_TOKEN = randomUUID();
export function isInternalPrefresh(req: FastifyRequest): boolean {
  return req.headers["x-aihot-internal-prefresh"] === PREFRESH_TOKEN;
}

function compress(raw: Buffer, enc: PrecompressedEncoding) {
  return enc === "gzip" ? compressGzip(raw, { level: 6 }) : compressBr(raw, {
    params: {
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    },
  });
}

interface CacheEntry extends CachedResponse {
  headers: Array<[string, string | string[]]>;
  etag: string | null;
  lifetime: ParsedCacheLifetime;
  compressible: boolean;
}

interface MissState {
  key: string;
  pathname: string;
  pending?: PendingResponse<CacheEntry>;
  refreshing?: CacheEntry;
  matchesClientEtag: (etag: string) => boolean;
}

export interface OriginCacheOptions {
  maxBytes?: number;
  maxEntries?: number;
  listenDb?: boolean;
  prefreshMinTtlSec?: number;
  databaseUrl?: string;
  onInvalidate?: (scope: string) => void;
  onActiveChange?: (active: boolean, reconnected: boolean) => void;
}

export interface OriginCacheHandle {
  invalidate(scope: string): void;
  setActive(active: boolean): void;
  stats(): { entries: number; bytes: number; active: boolean };
}

export function isLoopbackDirect(req: FastifyRequest): boolean {
  if ("x-forwarded-for" in req.headers || "x-real-ip" in req.headers) return false;
  return /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress ?? "");
}

function normalizeUrl(rawUrl: string): { key: string | null; pathname: string; actorExit: "rss" | "skill" | null } {
  const qi = rawUrl.indexOf("?");
  const rawPathname = qi >= 0 ? rawUrl.slice(0, qi) : rawUrl;
  const search = qi < 0 ? "" : rawUrl.slice(qi);
  const pathname = canonicalCachePath(rawPathname);
  const actorExit: "rss" | "skill" | null = /^\/(?:en\/)?feed(?:\.xml|\/|$)/.test(pathname)
    ? "rss"
    : pathname.startsWith("/aihot-skill/")
      ? "skill"
      : null;

  if (!rawPathname.startsWith("/") || rawPathname.startsWith("//")) {
    return { key: null, pathname, actorExit };
  }
  // Reject non-canonical paths (`.`, `..`, `%2e`, `\`, `#`, etc. that URL parsing normalizes) so
  // aliased spellings can neither bypass scope-anchored invalidation nor flood the cache.
  let normalizedPathname: string;
  try {
    normalizedPathname = new URL(`http://web.local${rawPathname}`).pathname;
  } catch {
    return { key: null, pathname, actorExit };
  }
  if (normalizedPathname !== rawPathname) {
    return { key: null, pathname, actorExit };
  }
  if (isApiOwned(pathname)) {
    return { key: originCacheKey(rawPathname, search), pathname, actorExit };
  }
  if (rawPathname.includes("%")) {
    try {
      decodeURIComponent(rawPathname);
    } catch {
      return { key: null, pathname, actorExit };
    }
  }
  const routePath = pathname.replace(/\.data$/, "");
  if (isPrivatePage(routePath)) {
    return { key: null, pathname, actorExit };
  }
  // The home loader forwards the reader's entire search to /all, including its original spelling.
  if (search && /^\/(?:_\.data|en(?:\/|\.data)?)?$/.test(rawPathname) && new URLSearchParams(search).get("q")?.trim()) {
    return { key: null, pathname, actorExit };
  }
  return { key: pageCacheKey(rawPathname, search), pathname, actorExit };
}

function isCacheableRequest(req: FastifyRequest, pathname: string): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (req.headers.cookie || req.headers.authorization) return false;
  for (const prefix of SKIP_PREFIXES) {
    if (pathname.startsWith(prefix)) return false;
  }
  const accept = headerString(req.headers.accept);
  if (accept && !isApiOwned(pathname) && /text\/markdown|application\/json/i.test(accept)) return false;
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
 * Attaches the unified pre-compressed origin response cache to `app`.
 * Call from `apps/api/src/app.ts` before `app.listen()` / `app.ready()`.
 */
export function attachOriginCache(app: FastifyInstance, opts: OriginCacheOptions = {}): OriginCacheHandle {
  const store = new ResponseStore<CacheEntry>(opts.maxBytes ?? DEFAULT_MAX_BYTES, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
  // light-my-request keeps its abort listener for the signal's whole life, and that listener holds the rendered page.
  // One signal per refresh is collected with it; a process-wide signal kept every page until the heap ran out.
  const prefreshing = new Map<string, { entry: CacheEntry; abort: AbortController }>();
  const missStates = new WeakMap<IncomingMessage, MissState>();
  const servedFromCache = new WeakSet<IncomingMessage>();
  let cacheActive = opts.listenDb === false;
  let everConnected = false;
  let closing = false;
  let unlisten: (() => Promise<void>) | null = null;
  const canCachePath = (pathname: string) => cacheActive || isFailOpenReadPath(pathname);

  const unbroadcast = registerLocalCacheBroadcaster((scope) => {
    store.invalidate(scope || "all");
  });

  function maybeRefresh(key: string, entry: CacheEntry, nowMs: number) {
    entry.hits++;
    if (!canCachePath(entry.pathname) || closing || !dueForRefresh(entry, nowMs, opts.prefreshMinTtlSec ?? 15)
      || prefreshing.has(key) || prefreshing.size >= 4) return;
    const abort = new AbortController();
    prefreshing.set(key, { entry, abort });
    void app.inject({
      method: "GET", url: entry.refreshUrl, signal: abort.signal,
      headers: { "accept-encoding": "identity", "x-aihot-internal-prefresh": PREFRESH_TOKEN },
    }).catch((err: unknown) => {
      if (!closing) app.log.warn({ err }, "origin cache refresh failed");
    }).finally(() => prefreshing.delete(key));
  }

  function stopPrefreshes() {
    for (const { abort } of prefreshing.values()) abort.abort();
    prefreshing.clear();
  }

  function invalidate(scope: string): void {
    const normalized = scope || "all";
    if (normalized !== "media-revocations") store.invalidate(normalized);
    opts.onInvalidate?.(normalized);
    dispatchLocalCacheInvalidation(normalized);
  }

  function setActive(active: boolean): void {
    if (active) {
      const wasInactive = !cacheActive;
      cacheActive = true;
      opts.onActiveChange?.(true, wasInactive);
      if (wasInactive) {
        store.invalidate("all", { preserve: isFailOpenReadPath });
        dispatchLocalCacheInvalidation("all");
      }
    } else {
      cacheActive = false;
      opts.onActiveChange?.(false, false);
      store.invalidate("all", { preserve: isFailOpenReadPath });
      dispatchLocalCacheInvalidation("all");
    }
  }

  function settleMiss(state: MissState, entry: CacheEntry | null): void {
    if (state.pending) store.settle(state.key, state.pending, entry);
  }

  async function sendCached(
    req: FastifyRequest,
    reply: FastifyReply,
    entry: CacheEntry,
    actorExit: "rss" | "skill" | null,
  ): Promise<boolean> {
    const notModified = entry.etag && etagMatches(headerString(req.headers["if-none-match"]), entry.etag);
    const enc = !notModified && entry.compressible && entry.raw.length >= MIN_COMPRESS_BYTES
      ? selectContentEncoding(req.headers["accept-encoding"]) : null;
    const encoded = enc ? entry[enc] ?? await store.encode(entry, enc, compress) : null;
    const nowMs = Date.now();
    if (!store.current(entry.refreshUrl, entry) || entry.deadlineSec <= Math.floor(nowMs / 1000)) return false;
    maybeRefresh(entry.refreshUrl, entry, nowMs);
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

    if (notModified) {
      reply.removeHeader("Content-Type");
      reply.removeHeader("Content-Length");
      reply.removeHeader("Content-Encoding");
      reply.code(304).send();
      return true;
    }

    const body = encoded ?? entry.raw;
    if (encoded) reply.header("Content-Encoding", enc!);
    reply.header("Content-Length", body.length);
    reply.code(200).send(req.method === "HEAD" ? undefined : body);
    return true;
  }

  app.addHook("preHandler", async (req, reply) => {
    if (isInternalL0Warmup(req) || isServedByL0(req)) return;
    const routeConfig = req.routeOptions.config as { bypassOriginCache?: () => boolean | Promise<boolean> } | undefined;
    if (await routeConfig?.bypassOriginCache?.()) return;
    const rawUrl = req.raw.url ?? "/";
    const { key, pathname, actorExit } = normalizeUrl(rawUrl);
    if (key === null || !isCacheableRequest(req, pathname)) return;

    if (isInternalPrefresh(req)) {
      const old = prefreshing.get(key)?.entry;
      if (!old || closing || !store.current(key, old)) return reply.code(204).send();
      missStates.set(req.raw, { key, pathname, refreshing: old, matchesClientEtag: () => false });
      return;
    }

    for (let attempt = 0; ; attempt++) {
      const hit = canCachePath(pathname) && store.getFresh(key, Date.now());
      if (hit && await sendCached(req, reply, hit, actorExit)) return reply;
      const pending = store.inflight.get(key);
      if (!pending) break;
      const entry = await pending.promise;
      if (entry && canCachePath(pathname) && await sendCached(req, reply, entry, actorExit)) return reply;
      if (attempt === 1) {
        // Both coalesced reads failed. This last independent render cannot publish a shared snapshot.
        missStates.set(req.raw, { key, pathname, matchesClientEtag: takeIfNoneMatch(req) });
        return;
      }
    }
    if (req.method === "GET") {
      missStates.set(req.raw, { key, pathname, pending: store.begin(key, pathname), matchesClientEtag: takeIfNoneMatch(req) });
    }
  });

  app.addHook("onSend", async (req, reply, payload) => {
    if (isServedByL0(req)) {
      const state = missStates.get(req.raw);
      if (state) {
        missStates.delete(req.raw);
        settleMiss(state, null);
      }
      return payload;
    }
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

      const wasInvalidated = () =>
        (state.pending !== undefined && !store.valid(state.pending))
        || (state.refreshing !== undefined && !store.current(state.key, state.refreshing));
      const canPublish = () => !closing && (state.pending ? store.valid(state.pending)
        : !!state.refreshing && store.current(state.key, state.refreshing));
      const invalidatedNow = wasInvalidated();
      if (!raw || !lifetime || raw.length > MAX_ENTRY_BYTES || invalidatedNow) {
        settleMiss(state, null);
        if (invalidatedNow && status === 200 && !hasCookie) {
          reply.header("Cache-Control", "private, no-store").header("X-Accel-Expires", "0");
          return payload;
        }
        // Preserve 304 semantics even if a non-cacheable 200 response had an ETag matching the leader.
        if (status === 200 && etag && state.matchesClientEtag(etag)) {
          reply.removeHeader("content-type");
          reply.removeHeader("content-length");
          reply.removeHeader("content-encoding");
          reply.code(304);
          return "";
        }
        return payload;
      }

      const contentType = headerString(reply.getHeader("content-type")) ?? "application/octet-stream";
      const compressible = COMPRESSIBLE_TYPE.test(contentType);
      const storedHeaders: Array<[string, string | string[]]> = [];
      for (const [k, v] of Object.entries(reply.getHeaders())) {
        if (v === undefined || HOP_BY_HOP_OR_MANAGED.has(k.toLowerCase())) continue;
        storedHeaders.push([k, Array.isArray(v) ? v.map(String) : String(v)]);
      }

      const entry: CacheEntry = {
        pathname: state.pathname,
        headers: storedHeaders,
        refreshUrl: state.key,
        hits: 0,
        deadlineSec: lifetime.expiresAtMs / 1000,
        origSharedSec: lifetime.origSMaxAge ?? lifetime.origMaxAge!,
        etag,
        lifetime,
        compressible,
        raw,
        br: null,
        gzip: null,
        sizeBytes: raw.length + 512,
      };
      const canCache = canCachePath(state.pathname);
      const notModified = etag && state.matchesClientEtag(etag);
      const enc = canCache && compressible && raw.length >= MIN_COMPRESS_BYTES && !notModified
        ? selectContentEncoding(req.headers["accept-encoding"]) : null;
      const encoded = enc ? await store.encode(entry, enc, compress) : null;
      if (canCache && state.refreshing && compressible && raw.length >= MIN_COMPRESS_BYTES) {
        for (const variant of ["br", "gzip"] as const) {
          if (canPublish() && state.refreshing[variant]) await store.encode(entry, variant, compress);
        }
      }
      const invalidatedInFlight = wasInvalidated();
      if (canPublish() && canCache && entry.deadlineSec > Math.floor(Date.now() / 1000)) {
        store.put(state.key, entry);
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

      if (!invalidatedInFlight && notModified) {
        reply.removeHeader("content-type");
        reply.removeHeader("content-length");
        reply.removeHeader("content-encoding");
        reply.code(304);
        return "";
      }

      if (encoded) reply.header("Content-Encoding", enc!);
      const body = encoded ?? entry.raw;
      reply.header("Content-Length", body.length);
      return body;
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
    let startedDegraded = false;
    app.addHook("onReady", async () => {
      unlisten = await listenPublicCache(
        (scope) => invalidate(scope),
        {
          databaseUrl: opts.databaseUrl,
          allowDegradedStart: true,
          onConnectError: (err) => {
            startedDegraded = true;
            opts.onActiveChange?.(false, false);
            app.log.warn({ err }, "origin cache LISTEN unavailable at startup; starting paused while reconnecting");
          },
          onConnect: () => {
            const reconnected = everConnected || startedDegraded;
            everConnected = true;
            startedDegraded = false;
            cacheActive = true;
            opts.onActiveChange?.(true, reconnected);
            if (reconnected) {
              store.invalidate("all", { preserve: isFailOpenReadPath });
              dispatchLocalCacheInvalidation("all");
            }
          },
          onDisconnect: () => {
            cacheActive = false;
            opts.onActiveChange?.(false, false);
            store.invalidate("all", { preserve: isFailOpenReadPath });
            dispatchLocalCacheInvalidation("all");
          },
        },
      );
    });
  }

  app.addHook("preClose", async () => {
    closing = true;
    stopPrefreshes();
  });

  app.addHook("onClose", async () => {
    closing = true;
    stopPrefreshes();
    unbroadcast();
    if (unlisten) {
      const stop = unlisten;
      unlisten = null;
      await stop().catch(() => {});
    }
  });

  return {
    invalidate,
    setActive,
    stats: () => ({ entries: store.size, bytes: store.bytes, active: cacheActive }),
  };
}
