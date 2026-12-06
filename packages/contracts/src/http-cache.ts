// Pure HTTP origin-cache helpers shared by apps/api and apps/web: Accept-Encoding selection,
// remaining-TTL rewriting (so origin caching never restarts an edge or browser lifetime), and
// scope-based invalidation matching.

export type PrecompressedEncoding = "br" | "gzip";

/** Parse an Accept-Encoding header and pick the best supported pre-compressed encoding (or null for identity). */
export function selectContentEncoding(header: string | string[] | undefined): PrecompressedEncoding | null {
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (!raw) return null;
  let brQ = -1;
  let gzipQ = -1;
  let starQ = -1;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const semi = trimmed.indexOf(";");
    const token = (semi >= 0 ? trimmed.slice(0, semi) : trimmed).trim().toLowerCase();
    let q = 1;
    if (semi >= 0) {
      const m = /(?:^|;)\s*q=([0-9.]+)/i.exec(trimmed.slice(semi + 1));
      if (m) {
        const parsed = Number(m[1]);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (token === "br") brQ = q;
    else if (token === "gzip") gzipQ = q;
    else if (token === "*") starQ = q;
  }
  const br = brQ >= 0 ? brQ : starQ > 0 ? starQ : 0;
  const gzip = gzipQ >= 0 ? gzipQ : starQ > 0 ? starQ : 0;
  if (br > 0 && br >= gzip) return "br";
  if (gzip > 0) return "gzip";
  return null;
}

export interface ParsedCacheLifetime {
  /** Absolute wall-clock expiry in ms for shared caches (CDN/origin). Never serve after this instant. */
  expiresAtMs: number;
  /** Absolute wall-clock expiry in ms for browser caches. Never renewed past original max-age deadline. */
  browserExpiresAtMs: number;
  /** Original max-age in seconds (null if absent). */
  origMaxAge: number | null;
  /** Original s-maxage in seconds (null if absent). */
  origSMaxAge: number | null;
  /** Original Cache-Control header value. */
  origCacheControl: string;
  /** True if X-Accel-Expires carried an absolute @timestamp deadline. */
  hasAbsoluteDeadline: boolean;
}

const PRIVATE_OR_NOCACHE = /(?:^|,)\s*(?:private|no-store|no-cache)(?:,|$|=)/i;

/** Decodes percent-encoding in a URL pathname safely so cache eviction matches routed paths. */
export function canonicalCachePath(pathname: string): string {
  if (!pathname.includes("%")) return pathname;
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/**
 * Computes the absolute expiry of a cacheable 200 response from Cache-Control and optional X-Accel-Expires.
 * Returns null when the response must not enter the shared origin cache (or has < 2 s left).
 */
export function parseCacheLifetime(
  cacheControl: string | undefined,
  xAccelExpires: string | undefined,
  nowMs: number,
): ParsedCacheLifetime | null {
  if (!cacheControl || PRIVATE_OR_NOCACHE.test(cacheControl)) return null;
  const sMaxMatch = /(?:^|,)\s*s-maxage=(\d+)/i.exec(cacheControl);
  const maxMatch = /(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl);
  const origSMaxAge = sMaxMatch ? Number(sMaxMatch[1]) : null;
  const origMaxAge = maxMatch ? Number(maxMatch[1]) : null;
  const ttlSec = origSMaxAge ?? origMaxAge ?? 0;
  if (!Number.isFinite(ttlSec) || ttlSec < 2) return null;

  const baseSec = Math.floor(nowMs / 1000);
  let expiresAtSec = baseSec + ttlSec;
  let hasAbsoluteDeadline = false;
  if (xAccelExpires) {
    const trimmed = xAccelExpires.trim();
    if (trimmed === "0") return null;
    if (trimmed.startsWith("@")) {
      const deadlineSec = Number(trimmed.slice(1));
      if (!Number.isFinite(deadlineSec)) return null;
      expiresAtSec = Math.min(expiresAtSec, deadlineSec);
      hasAbsoluteDeadline = true;
    }
  }
  if (expiresAtSec - baseSec < 2) return null;
  const browserExpiresAtSec = origMaxAge !== null
    ? Math.min(expiresAtSec, baseSec + origMaxAge)
    : expiresAtSec;
  return {
    expiresAtMs: expiresAtSec * 1000,
    browserExpiresAtMs: browserExpiresAtSec * 1000,
    origMaxAge,
    origSMaxAge,
    origCacheControl: cacheControl,
    hasAbsoluteDeadline,
  };
}

/**
 * Rewrites Cache-Control for a cached response served at `nowMs`.
 * Uses HTTP integer-second alignment (matching the Date header) so cold responses preserve
 * their exact configured TTL while subsequent hits strictly tick down without restarting either deadline.
 */
export function rewriteCacheControl(lifetime: ParsedCacheLifetime, nowMs: number): string {
  const nowSec = Math.floor(nowMs / 1000);
  const remainingShared = Math.floor(lifetime.expiresAtMs / 1000) - nowSec;
  if (remainingShared <= 0) return "no-cache";
  const remainingBrowser = Math.max(0, Math.min(remainingShared, Math.floor(lifetime.browserExpiresAtMs / 1000) - nowSec));
  let out = lifetime.origCacheControl;
  if (lifetime.origSMaxAge !== null) {
    out = out.replace(/((?:^|,)\s*s-maxage=)\d+/i, `$1${Math.min(lifetime.origSMaxAge, remainingShared)}`);
  }
  if (lifetime.origMaxAge !== null) {
    out = out.replace(/((?:^|,)\s*max-age=)\d+/i, `$1${Math.min(lifetime.origMaxAge, remainingBrowser)}`);
  }
  return out;
}

const LIST_AND_STORY_PATH = /^\/(?:en\/)?(?:$|_\.data$|en\.data$|all(?:\/|\.data|$)|hot(?:\/|\.data|$)|story\/|topics(?:\/|\.data|$)|feed|sitemap)/;
const LIST_AND_STORY_API = /^\/api\/(?:v1|site)\/(?:en\/)?(?:items|timeline|pool|hot|stories|topics|selected|search-suggestions|stats|agent)(?:\/|$)/;
const REPORT_PATH = /^\/(?:en\/)?(?:daily|weekly|monthly|feed\/(?:daily|weekly|monthly)|sitemap)(?:\/|\.data|\.xml|$)/;
const REPORT_API = /^\/api\/(?:v1|site)\/(?:en\/)?(?:dailies|weeklies|monthlies|reports)(?:\/|$)/;
const STORY_OR_FULL_FEED = /^\/(?:en\/)?(?:story\/|feed\/full|sitemap)|^\/api\/(?:v1|site)\/(?:en\/)?stories(?:\/|$)/;

/**
 * Decides whether a cached response at `pathname` (without query string) must be evicted for `scope`.
 * Unknown scopes fail closed (evict everything).
 */
export function shouldEvictPath(pathname: string, scope: string): boolean {
  if (!scope || scope === "all") return true;
  const path = canonicalCachePath(pathname);
  if (scope === "lists") {
    return LIST_AND_STORY_PATH.test(path) || LIST_AND_STORY_API.test(path);
  }
  if (scope.startsWith("article:")) {
    const id = scope.slice("article:".length);
    if (!id) return true;
    return path.includes(`/${id}`) || STORY_OR_FULL_FEED.test(path);
  }
  if (scope.startsWith("content-wide:")) {
    const id = scope.slice("content-wide:".length);
    if (!id) return true;
    return (
      path.includes(`/${id}`)
      || LIST_AND_STORY_PATH.test(path)
      || LIST_AND_STORY_API.test(path)
      || REPORT_PATH.test(path)
      || REPORT_API.test(path)
    );
  }
  if (scope === "reports") {
    return REPORT_PATH.test(path) || REPORT_API.test(path);
  }
  if (scope.startsWith("reset:")) {
    const product = scope.slice("reset:".length);
    if (!product || product === "all") return path.includes("-reset") || path.startsWith("/sitemap");
    return path.includes(`${product}-reset`) || path.startsWith("/sitemap");
  }
  if (scope === "free-tokens") {
    return path.includes("free-tokens") || path.startsWith("/sitemap");
  }
  if (scope === "leaderboard") {
    return path.includes("leaderboard") || path.startsWith("/sitemap");
  }
  return true;
}
