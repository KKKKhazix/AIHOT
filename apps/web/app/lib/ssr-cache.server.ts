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
import { selectContentEncoding, shouldEvictPath } from "@aihot/contracts/http-cache";

const compressBr = promisify(brotliCompress);
const compressGzip = promisify(gzip);

const MAX_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 4_000;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MIN_COMPRESS_BYTES = 1_024;

export interface SsrCacheEntry {
  pathname: string;
  contentType: string;
  etag: string;
  deadlineSec: number;
  browserDeadlineSec: number;
  extraHeaders: Array<[string, string | string[]]>;
  raw: Buffer;
  br: Buffer | null;
  gzip: Buffer | null;
  sizeBytes: number;
}

const SKIP_STORED_HEADERS = new Set([
  "date",
  "cache-control",
  "content-type",
  "content-length",
  "content-encoding",
  "etag",
  "vary",
  "x-accel-expires",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
]);

export class SsrCache {
  private readonly store = new Map<string, SsrCacheEntry>();
  private readonly inflight = new Map<string, { pathname: string; promise: Promise<SsrCacheEntry | null> }>();
  private totalBytes = 0;
  private generation = 0;
  private connected = false;
  private stopped = false;
  private activeReq: ClientRequest | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoffMs = 500;
  private readonly apiBaseUrl: string;

  constructor(apiBaseUrl: string) {
    this.apiBaseUrl = apiBaseUrl;
  }

  isConnected(): boolean {
    return this.connected;
  }

  currentGeneration(): number {
    return this.generation;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.activeReq) {
      this.activeReq.destroy();
      this.activeReq = null;
    }
    this.clear();
  }

  private scheduleReconnect(delayMs?: number): void {
    if (this.stopped || this.reconnectTimer) return;
    const wait = delayMs ?? this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 10_000);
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
      url = new URL("/api/internal/cache-events", this.apiBaseUrl);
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
        if (res.statusCode !== 200) {
          res.resume();
          if (this.connected) {
            this.connected = false;
            this.clear();
          }
          // Non-200 (e.g. an older API or test stub without /api/internal/cache-events): poll gently.
          this.scheduleReconnect(30_000);
          return;
        }
        this.backoffMs = 500;
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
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
              this.connected = true;
            } else if (eventName === "paused") {
              this.connected = false;
              this.clear();
            } else if (dataLines.length > 0) {
              this.invalidate(dataLines.join("\n"));
            }
          }
        });
        const onDrop = () => {
          if (this.activeReq === req) this.activeReq = null;
          if (this.connected) {
            this.connected = false;
            this.clear();
          }
          this.scheduleReconnect();
        };
        res.on("end", onDrop);
        res.on("close", onDrop);
        res.on("error", onDrop);
      },
    );
    this.activeReq = req;
    req.on("error", () => {
      if (this.activeReq === req) this.activeReq = null;
      if (this.connected) {
        this.connected = false;
        this.clear();
      }
      this.scheduleReconnect();
    });
    req.end();
  }

  clear(): void {
    this.generation++;
    this.store.clear();
    this.inflight.clear();
    this.totalBytes = 0;
  }

  invalidate(scope: string): void {
    this.generation++;
    if (!scope || scope === "all") {
      this.store.clear();
      this.inflight.clear();
      this.totalBytes = 0;
      return;
    }
    for (const [key, entry] of this.store) {
      if (shouldEvictPath(entry.pathname, scope)) {
        this.totalBytes -= entry.sizeBytes;
        this.store.delete(key);
      }
    }
    for (const [key, pending] of this.inflight) {
      if (shouldEvictPath(pending.pathname, scope)) {
        this.inflight.delete(key);
      }
    }
  }

  getFresh(key: string, nowMs: number): { entry: SsrCacheEntry; remainingSec: number } | null {
    if (!this.connected) return null;
    const entry = this.store.get(key);
    if (!entry) return null;
    const remainingSec = entry.deadlineSec - Math.floor(nowMs / 1000);
    if (remainingSec <= 0) {
      this.totalBytes -= entry.sizeBytes;
      this.store.delete(key);
      return null;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return { entry, remainingSec };
  }

  getInflight(key: string): Promise<SsrCacheEntry | null> | undefined {
    return this.inflight.get(key)?.promise;
  }

  beginInflight(key: string, pathname: string): (entry: SsrCacheEntry | null) => void {
    let resolve!: (entry: SsrCacheEntry | null) => void;
    let settled = false;
    const promise = new Promise<SsrCacheEntry | null>((r) => { resolve = r; });
    this.inflight.set(key, { pathname, promise });
    return (entry: SsrCacheEntry | null) => {
      if (settled) return;
      settled = true;
      if (this.inflight.get(key)?.promise === promise) {
        this.inflight.delete(key);
      }
      resolve(entry);
    };
  }

  async buildEntry(params: {
    key: string;
    pathname: string;
    contentType: string;
    etag: string;
    deadlineSec: number;
    browserDeadlineSec: number;
    headers: ReturnType<ServerResponse["getHeaders"]>;
    raw: Buffer;
    startGeneration: number;
  }): Promise<{ entry: SsrCacheEntry; fresh: boolean }> {
    let br: Buffer | null = null;
    let gz: Buffer | null = null;
    if (this.connected && params.raw.length >= MIN_COMPRESS_BYTES && params.raw.length <= MAX_ENTRY_BYTES) {
      const brQuality = params.pathname.includes("free-tokens") ? 9 : 5;
      const [brBuf, gzBuf] = await Promise.all([
        compressBr(params.raw, {
          params: {
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_QUALITY]: brQuality,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: params.raw.length,
          },
        }),
        compressGzip(params.raw, { level: 6 }),
      ]);
      if (brBuf.length < params.raw.length) br = brBuf;
      if (gzBuf.length < params.raw.length) gz = gzBuf;
    }
    const extraHeaders: Array<[string, string | string[]]> = [];
    for (const [k, v] of Object.entries(params.headers)) {
      if (v === undefined || SKIP_STORED_HEADERS.has(k.toLowerCase())) continue;
      extraHeaders.push([k, Array.isArray(v) ? v.map(String) : String(v)]);
    }
    const entry: SsrCacheEntry = {
      pathname: params.pathname,
      contentType: params.contentType,
      etag: params.etag,
      deadlineSec: params.deadlineSec,
      browserDeadlineSec: params.browserDeadlineSec,
      extraHeaders,
      raw: params.raw,
      br,
      gzip: gz,
      sizeBytes: params.raw.length + (br?.length ?? 0) + (gz?.length ?? 0) + 512,
    };
    const fresh = params.startGeneration === this.generation;
    if (this.connected && fresh && params.raw.length <= MAX_ENTRY_BYTES) {
      this.put(params.key, entry);
    }
    return { entry, fresh };
  }

  private put(key: string, entry: SsrCacheEntry): void {
    const existing = this.store.get(key);
    if (existing) {
      this.totalBytes -= existing.sizeBytes;
      this.store.delete(key);
    }
    if (entry.sizeBytes > MAX_CACHE_BYTES) return;
    while (this.store.size >= MAX_CACHE_ENTRIES || this.totalBytes + entry.sizeBytes > MAX_CACHE_BYTES) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      const old = this.store.get(oldest)!;
      this.totalBytes -= old.sizeBytes;
      this.store.delete(oldest);
    }
    this.store.set(key, entry);
    this.totalBytes += entry.sizeBytes;
  }
}

/** Writes a cached or freshly rendered SSR entry as 304 or pre-compressed 200. */
export function writeSsrEntry(
  req: IncomingMessage,
  res: ServerResponse,
  entry: SsrCacheEntry,
  allowCompression: boolean,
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
  const enc = allowCompression ? selectContentEncoding(req.headers["accept-encoding"]) : null;
  const body = enc === "br" && entry.br ? entry.br : enc === "gzip" && entry.gzip ? entry.gzip : entry.raw;
  const chosenEnc = enc === "br" && entry.br ? "br" : enc === "gzip" && entry.gzip ? "gzip" : null;
  if (chosenEnc) res.setHeader("Content-Encoding", chosenEnc);
  else res.removeHeader("Content-Encoding");
  res.setHeader("Content-Length", body.length);
  res.writeHead(200);
  res.end(req.method === "HEAD" ? undefined : body);
  return 200;
}
