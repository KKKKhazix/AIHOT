// Free listing reads: one retry for transient transport/upstream failures within the original deadline,
// plus shared HTTP conditional validation (ETag / Last-Modified -> 304 Not Modified).
import { setTimeout } from "node:timers/promises";
import { guardedFetch, type GuardedFetchOptions, type GuardedResponse } from "../lib/http-fetch.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import type { Candidate, SourceRow } from "./types.ts";

const TRANSIENT_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

function transientTransport(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || TRANSIENT_CODES.has((error as NodeJS.ErrnoException).code ?? "")) return true;
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(transientTransport);
  return transientTransport(error.cause);
}

function youtubeFeed(input: string): boolean {
  const url = new URL(input);
  return url.protocol === "https:" && ["youtube.com", "www.youtube.com"].includes(url.hostname)
    && url.pathname === "/feeds/videos.xml" && /^UC[\w-]{22}$/.test(url.searchParams.get("channel_id") ?? "");
}

function transientResponse(input: string, res: GuardedResponse): boolean {
  // A working YouTube channel feed can intermittently return 404. Other missing URLs stay errors.
  return [500, 502, 503, 504].includes(res.status) || res.status === 404 && youtubeFeed(input) && youtubeFeed(res.url);
}

export async function fetchListing(input: string, opts: GuardedFetchOptions = {}): Promise<GuardedResponse> {
  const repeatable = (opts.method ?? "GET").toUpperCase() === "GET" && opts.body === undefined;
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  const delay = 750 + Math.floor(Math.random() * 750);
  for (let attempt = 0; ; attempt++) {
    const canRetry = () => repeatable && attempt === 0 && deadline - Date.now() > delay;
    try {
      // Listing addresses come from the source configuration, so a listed private feed host may serve them.
      const remaining = Math.max(1, deadline - Date.now());
      const res = await guardedFetch(input, { ...opts, privateFeedHost: true, timeoutMs: remaining });
      if (!canRetry() || !transientResponse(input, res)) return res;
    } catch (error) {
      if (!canRetry() || !transientTransport(error)) throw error;
    }
    await setTimeout(delay);
  }
}

export interface ListingValidator {
  configHash: string;
  responseUrl: string;
  etag: string | null;
  lastModified: string | null;
}

export interface ListingRead {
  candidates: Candidate[];
  validator: ListingValidator | null;
  notModified: boolean;
}

export async function fetchConditionalListing(
  url: string,
  source: SourceRow,
  plainHeaders: Record<string, string>,
  opts: GuardedFetchOptions & { force?: boolean; cursorKey?: "rss" | "listing" } = {},
): Promise<{ res: GuardedResponse; validator: ListingValidator; notModified: boolean }> {
  const { force = false, cursorKey = source.kind === "rss" ? "rss" : "listing", ...fetchOpts } = opts;
  // Config changes can alter parsing or filtering even when the upstream bytes did not change.
  const configHash = sha256(stableJson(source.config));
  const stored = (source.cursor?.[cursorKey] ?? source.cursor?.rss ?? source.cursor?.listing) as ListingValidator | undefined;
  const previous = !force && stored?.configHash === configHash ? stored : null;
  const headers: Record<string, string> = { ...plainHeaders };
  if (previous?.etag) headers["if-none-match"] = previous.etag;
  if (previous?.lastModified) headers["if-modified-since"] = previous.lastModified;
  let res = await fetchListing(url, { ...fetchOpts, headers });
  // A redirect may have changed destinations, whose ETag namespace is unrelated to the old one.
  if (res.status === 304 && previous && res.url !== previous.responseUrl) {
    res = await fetchListing(url, { ...fetchOpts, headers: plainHeaders });
  }
  const validator: ListingValidator = {
    configHash,
    responseUrl: res.url,
    etag: res.headers.get("etag") ?? (res.status === 304 ? previous?.etag ?? null : null),
    lastModified: res.headers.get("last-modified") ?? (res.status === 304 ? previous?.lastModified ?? null : null),
  };
  const notModified = Boolean(res.status === 304 && previous && (previous.etag || previous.lastModified) && res.url === previous.responseUrl);
  return { res, validator, notModified };
}
