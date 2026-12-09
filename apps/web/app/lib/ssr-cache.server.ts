// Pre-compressed SSR response cache for apps/web:
// - Activates persistent caching only while connected to api's loopback SSE invalidation stream
//   (/api/internal/cache-events), guaranteeing instant cross-process eviction on content changes or withdrawals
//   and automatic cache clear if the stream drops.
// - Always provides in-flight singleflight coalescing for concurrent identical public GET requests.
// - Serves pre-compressed Brotli/Gzip buffers and sub-millisecond 304s while strictly honoring the
//   original absolute X-Accel-Expires deadline (never restarting edge or browser TTL).
import { request as httpRequest, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { etagMatches } from "@aihot/contracts/http-policy";
import { dueForRefresh, ResponseStore, type CachedResponse } from "@aihot/contracts/response-cache";
import { isFailOpenReadPath, selectContentEncoding, type PrecompressedEncoding } from "@aihot/contracts/http-cache";

const compressBr = promisify(brotliCompress);
const compressGzip = promisify(gzip);

const MAX_CACHE_BYTES = 96 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 4_000;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MIN_COMPRESS_BYTES = 1_024;

export interface SsrCacheEntry extends CachedResponse {
  contentType: string;
  etag: string;
  browserDeadlineSec: number;
  extraHeaders: Array<[string, string]>;
}

interface Options {
  idleTimeoutMs?: number;
  prefreshMinTtlSec?: number;
  refresh?: (old: SsrCacheEntry, signal: AbortSignal) => Promise<SsrCacheEntry | null>;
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

export class SsrCache {
  readonly store = new ResponseStore<SsrCacheEntry>(MAX_CACHE_BYTES, MAX_CACHE_ENTRIES);
  private readonly prefreshing = new Map<string, AbortController>();
  private readonly options: Options;
  private connected = false;
  private stopped = false;
  private activeReq: ClientRequest | null = null;
  private idleTimer?: NodeJS.Timeout;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoffMs = 500;
  private readonly apiBaseUrls: readonly string[];
  private upstreamIndex = 0;
  private consecutiveDrops = 0;
  private readonly snapshotVersions = new Map<string, string>();

  constructor(apiBaseUrl: string | readonly string[], options: Options = {}) {
    this.options = options;
    this.apiBaseUrls = typeof apiBaseUrl === "string" ? [apiBaseUrl] : apiBaseUrl;
  }

  isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    for (const work of this.prefreshing.values()) work.abort();
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.activeReq) {
      clearTimeout(this.idleTimer);
      this.activeReq.destroy();
      this.activeReq = null;
    }
    this.store.invalidate("all");
  }

  private scheduleReconnect(singleUpstreamDelay?: number): void {
    if (this.stopped || this.reconnectTimer) return;
    const count = this.apiBaseUrls.length;
    this.upstreamIndex = (this.upstreamIndex + 1) % count;
    this.consecutiveDrops++;
    let wait = 100;
    if (this.consecutiveDrops % count === 0) {
      wait = count === 1 ? singleUpstreamDelay ?? this.backoffMs : this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, 10_000);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
    this.reconnectTimer.unref();
  }

  private connect(): void {
    if (this.stopped) return;
    let url: URL;
    try {
      url = new URL("/api/internal/cache-events", this.apiBaseUrls[this.upstreamIndex]);
    } catch {
      return;
    }
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname,
        method: "GET",
        headers: { accept: "text/event-stream" },
      },
      (res) => {
        if (this.activeReq !== req || this.stopped) { res.destroy(); return; }
        if (res.statusCode !== 200) {
          clearTimeout(this.idleTimer);
          this.activeReq = null;
          res.destroy();
          if (this.connected) {
            this.connected = false;
            this.store.invalidate("all", { preserve: isFailOpenReadPath });
          }
          // A lone older API may lack this endpoint. With siblings, try the next one first.
          this.scheduleReconnect(30_000);
          return;
        }
        if (this.apiBaseUrls.length === 1) this.backoffMs = 500;
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (this.activeReq !== req || this.stopped) return;
          resetWatchdog();
          buffer += chunk;
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) >= 0) {
            const rawEvent = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let eventName = "message";
            const dataLines: string[] = [];
            for (const line of rawEvent.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (eventName === "ready") {
              this.backoffMs = 500;
              this.consecutiveDrops = 0;
              this.connected = true;
            } else if (eventName === "paused") {
              this.connected = false;
              this.store.invalidate("all", { preserve: isFailOpenReadPath });
            } else if (eventName === "snapshot") {
              const payload = dataLines.join("\n");
              const sep = payload.indexOf(":");
              if (sep > 0) {
                const scope = payload.slice(0, sep);
                const version = payload.slice(sep + 1);
                const prev = this.snapshotVersions.get(scope);
                this.snapshotVersions.set(scope, version);
                if (prev !== undefined && prev !== version) {
                  this.store.invalidate(scope);
                }
              }
            } else if (dataLines.length > 0) {
              this.store.invalidate(dataLines.join("\n"));
            }
          }
        });
        res.on("end", onDrop);
        res.on("close", onDrop);
        res.on("error", onDrop);
      },
    );
    const onDrop = () => {
      if (this.activeReq !== req) return;
      clearTimeout(this.idleTimer);
      this.activeReq = null;
      this.connected = false;
      this.store.invalidate("all", { preserve: isFailOpenReadPath });
      this.scheduleReconnect();
    };
    this.activeReq = req;
    const resetWatchdog = () => {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        onDrop();
        req.destroy();
      }, this.options.idleTimeoutMs ?? 60_000).unref();
    };
    resetWatchdog();
    req.on("error", onDrop);
    req.end();
  }

  private canCachePath(pathname: string): boolean {
    return this.connected || isFailOpenReadPath(pathname);
  }

  getFresh(key: string, nowMs = Date.now()) {
    const qi = key.indexOf("?");
    const pathname = qi >= 0 ? key.slice(0, qi) : key;
    return this.canCachePath(pathname) ? this.store.getFresh(key, nowMs) : null;
  }

  served(entry: SsrCacheEntry, nowMs = Date.now()) {
    entry.hits++;
    const refresh = this.options.refresh;
    const key = entry.refreshUrl;
    if (!this.canCachePath(entry.pathname) || this.stopped || !refresh || !dueForRefresh(entry, nowMs, this.options.prefreshMinTtlSec ?? 15)
      || this.prefreshing.size >= 4 || this.prefreshing.has(key)) return;
    const work = new AbortController();
    this.prefreshing.set(key, work);
    void refresh(entry, work.signal).then(async (next) => {
      if (!next || next.raw.length > MAX_ENTRY_BYTES) return;
      for (const enc of ["br", "gzip"] as const) {
        if (!this.store.current(key, entry)) return;
        if (entry[enc] && next.raw.length >= MIN_COMPRESS_BYTES) await this.store.encode(next, enc, compress);
      }
      if (this.store.current(key, entry) && next.deadlineSec > Math.floor(Date.now() / 1000)) this.store.put(key, next);
    }).catch((error: unknown) => {
      if (!work.signal.aborted) console.error("SSR cache refresh failed", error);
    }).finally(() => this.prefreshing.delete(key));
  }

  put(entry: SsrCacheEntry) {
    if (this.canCachePath(entry.pathname) && entry.raw.length <= MAX_ENTRY_BYTES && entry.deadlineSec > Math.floor(Date.now() / 1000)) {
      this.store.put(entry.refreshUrl, entry);
    }
  }

  async representation(entry: SsrCacheEntry, req: IncomingMessage) {
    const enc = this.canCachePath(entry.pathname) && entry.raw.length >= MIN_COMPRESS_BYTES && entry.raw.length <= MAX_ENTRY_BYTES
      && !etagMatches(req.headers["if-none-match"], entry.etag) ? selectContentEncoding(req.headers["accept-encoding"]) : null;
    const body = enc ? entry[enc] ?? await this.store.encode(entry, enc, compress) : null;
    return { enc, body };
  }
}

/** Writes a cached or freshly rendered SSR entry as 304 or pre-compressed 200. */
export function writeSsrEntry(
  req: IncomingMessage,
  res: ServerResponse,
  entry: SsrCacheEntry,
  variant: { enc: PrecompressedEncoding | null; body: Buffer | null },
  opts: { forceNoStore?: boolean; nowMs?: number } = {},
): number {
  const nowMs = opts.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const remainingShared = entry.deadlineSec - nowSec;
  for (const [k, v] of entry.extraHeaders) res.setHeader(k, v);
  res.setHeader("Date", new Date(nowMs).toUTCString());
  if (opts.forceNoStore) {
    res.setHeader("X-Accel-Expires", "0");
    res.setHeader("Cache-Control", "private, no-store");
  } else if (remainingShared <= 0) {
    res.setHeader("X-Accel-Expires", "0");
    res.setHeader("Cache-Control", "no-cache");
  } else {
    const remainingBrowser = Math.max(0, Math.min(remainingShared, entry.browserDeadlineSec - nowSec));
    res.setHeader("X-Accel-Expires", `@${entry.deadlineSec}`);
    res.setHeader("Cache-Control", `public, max-age=${remainingBrowser}, s-maxage=${remainingShared}, must-revalidate`);
  }
  res.setHeader("ETag", entry.etag);
  res.setHeader("Vary", "Accept-Encoding");

  if (!opts.forceNoStore) {
    const asked = req.headers["if-none-match"];
    if (etagMatches(Array.isArray(asked) ? asked.join(", ") : asked, entry.etag)) {
      res.removeHeader("Content-Type");
      res.removeHeader("Content-Length");
      res.removeHeader("Content-Encoding");
      res.writeHead(304);
      res.end();
      return 304;
    }
  }

  res.setHeader("Content-Type", entry.contentType);
  const body = variant.body ?? entry.raw;
  if (variant.body && variant.enc) res.setHeader("Content-Encoding", variant.enc);
  else res.removeHeader("Content-Encoding");
  res.setHeader("Content-Length", body.length);
  res.writeHead(200);
  res.end(req.method === "HEAD" ? undefined : body);
  return 200;
}
