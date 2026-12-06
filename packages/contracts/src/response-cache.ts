// Shared in-memory bookkeeping. The two servers supply their own compressor and render requests.
import { shouldEvictPath, type PrecompressedEncoding } from "./http-cache.ts";

export interface CachedResponse {
  pathname: string;
  refreshUrl: string;
  deadlineSec: number;
  origSharedSec: number;
  hits: number;
  raw: Buffer;
  br: Buffer | null;
  gzip: Buffer | null;
  brPending?: Promise<Buffer | null>;
  gzipPending?: Promise<Buffer | null>;
  sizeBytes: number;
}

export interface PendingResponse<T> {
  pathname: string;
  epoch: number;
  invalidated: boolean;
  promise: Promise<T | null>;
  resolve(entry: T | null): void;
}

export class ResponseStore<T extends CachedResponse> {
  private readonly entries = new Map<string, T>();
  readonly inflight = new Map<string, PendingResponse<T>>();
  bytes = 0;
  private epoch = 0;
  readonly maxBytes: number;
  readonly maxEntries: number;

  constructor(maxBytes: number, maxEntries: number) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
  }

  get size() { return this.entries.size; }

  current(key: string, entry: T) { return this.entries.get(key) === entry; }

  getFresh(key: string, nowMs: number): T | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.deadlineSec <= Math.floor(nowMs / 1000)) {
      this.remove(key, entry);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  private remove(key: string, entry: T) {
    this.bytes -= entry.sizeBytes;
    this.entries.delete(key);
  }

  put(key: string, entry: T) {
    const old = this.entries.get(key);
    if (old) this.remove(key, old);
    if (entry.sizeBytes > this.maxBytes || this.maxEntries < 1) return;
    this.entries.set(key, entry);
    this.bytes += entry.sizeBytes;
    this.trim();
  }

  private trim() {
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const [key, oldest] = this.entries.entries().next().value!;
      this.remove(key, oldest);
    }
  }

  begin(key: string, pathname: string): PendingResponse<T> {
    const { promise, resolve } = Promise.withResolvers<T | null>();
    const pending = { pathname, epoch: this.epoch, invalidated: false, promise, resolve };
    this.inflight.set(key, pending);
    return pending;
  }

  valid(pending: PendingResponse<T>) {
    return !pending.invalidated && pending.epoch === this.epoch;
  }

  settle(key: string, pending: PendingResponse<T>, entry: T | null) {
    if (this.inflight.get(key) === pending) this.inflight.delete(key);
    pending.resolve(entry);
  }

  invalidate(scope: string) {
    if (!scope || scope === "all") {
      this.epoch++;
      this.entries.clear();
      this.inflight.clear();
      this.bytes = 0;
      return;
    }
    for (const [key, entry] of this.entries) {
      if (shouldEvictPath(entry.pathname, scope)) this.remove(key, entry);
    }
    for (const [key, pending] of this.inflight) {
      if (shouldEvictPath(pending.pathname, scope)) {
        pending.invalidated = true;
        this.inflight.delete(key);
      }
    }
  }

  encode(entry: T, enc: PrecompressedEncoding, compress: (raw: Buffer, enc: PrecompressedEncoding) => Promise<Buffer>): Promise<Buffer | null> {
    if (entry[enc]) return Promise.resolve(entry[enc]);
    const pending = enc === "br" ? "brPending" : "gzipPending";
    return entry[pending] ??= compress(entry.raw, enc).then((body) => {
      // Remember an unprofitable encoding too, so the next hit doesn't try the same work.
      if (body.length >= entry.raw.length) return null;
      if (entry.sizeBytes + body.length <= this.maxBytes) {
        entry[enc] = body;
        entry.sizeBytes += body.length;
        const key = entry.refreshUrl;
        if (this.current(key, entry)) {
          this.bytes += body.length;
          this.entries.delete(key);
          this.entries.set(key, entry);
          this.trim();
        }
      }
      delete entry[pending];
      return body;
    }, (err: unknown) => {
      delete entry[pending];
      throw err;
    });
  }
}

export function dueForRefresh(entry: CachedResponse, nowMs: number, minTtlSec: number): boolean {
  const left = entry.deadlineSec - Math.floor(nowMs / 1000);
  return entry.hits >= 2 && entry.origSharedSec >= minTtlSec && left > 0 && left <= Math.ceil(entry.origSharedSec * 0.2);
}
