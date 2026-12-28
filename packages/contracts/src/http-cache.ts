// Pure HTTP origin-cache helpers shared by apps/api and apps/web: Accept-Encoding selection,
// remaining-TTL rewriting (so origin caching never restarts an edge or browser lifetime), and
// scope-based invalidation matching.
import type { StoryDetail } from "./site.ts";
import { PUBLIC_API_CATEGORY_KEYS } from "./taxonomy.ts";

/** A story page and its share poster carry the same evolving overview and coverage counts. */
export function storyCacheSeconds(status: StoryDetail["status"]): number {
  return status === "settled" ? 21_600 : status === "watching" ? 1_800 : 300;
}

/** Web, site API and share images switch to historical lifetimes together. Stories use the longer heat window. */
export function isHistoricalDetail(timestamp: string | null | undefined, now = Date.now(), minAgeMs = 86_400_000): boolean {
  const age = now - Date.parse(timestamp ?? "");
  return Number.isFinite(age) && age >= minAgeMs;
}

export type PrecompressedEncoding = "br" | "gzip";

/** Parse an Accept-Encoding header and pick the best supported pre-compressed encoding (or null for identity). */
export function selectContentEncoding(header: string | string[] | undefined): PrecompressedEncoding | null {
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (!raw) return null;
  let brQ = -1;
  let gzipQ = -1;
  let identityQ = -1;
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
    else if (token === "identity") identityQ = q;
    else if (token === "*") starQ = q;
  }
  const br = brQ >= 0 ? brQ : starQ > 0 ? starQ : 0;
  const gzip = gzipQ >= 0 ? gzipQ : starQ > 0 ? starQ : 0;
  if (identityQ > Math.max(br, gzip)) return null;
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

const LIST_AND_STORY_PATH = /^\/(?:en(?:\.data)?$|_\.data$|(?:en\/)?(?:$|all(?:\/|\.data|$)|hot(?:\/|\.data|$)|stories(?:\/|\.data|$)|story\/|topics(?:\/|\.data|$)|feed|sitemap))/;
const LIST_AND_STORY_API = /^\/api\/(?:v1|site)\/(?:en\/)?(?:items|timeline|pool|hot(?:-topics)?|stories|groups|topics|selected|search[-/]suggestions|stats|agent\/(?:latest|search|hot|stories))(?:\/|$)/;
const HOT_PATH = /^\/(?:en\/)?hot(?:\/|\.data|$)/;
const HOT_API = /^\/api\/(?:v1|site)\/(?:en\/)?(?:hot(?:-topics)?|search[-/]suggestions|agent\/hot)(?:\/|$)/;
const REPORT_PATH = /^\/(?:en\/)?(?:daily|weekly|monthly|feed\/(?:daily|weekly|monthly)|sitemap)(?:\/|\.data|\.xml|$)/;
const REPORT_API = /^\/api\/(?:v1|site)\/(?:en\/)?(?:dailies|weeklies|monthlies|reports|agent\/(?:daily|weekly|monthly))(?:\/|$)/;
const STORY_OR_FULL_FEED = /^\/(?:en\/)?(?:stories(?:\/|\.data|$)|story\/|feed\/full|sitemap)|^\/api\/(?:v1|site)\/(?:en\/)?(?:agent\/)?stories(?:\/|$)/;
const STORIES_ONLY = /^\/(?:en\/)?(?:stories(?:\/|\.data|$)|story\/|sitemap)|^\/api\/(?:v1|site)\/(?:en\/)?(?:agent\/)?stories(?:\/|$)/;
const TOPIC_PATH = /^\/(?:en\/)?topics(?:\/|\.data|$)|^\/api\/site\/(?:en\/)?topics(?:\/|$)/;

/** Single source of truth for every static public-cache invalidation scope. */
export const STATIC_CACHE_SCOPES = [
  "all",
  "lists",
  "story-digest",
  "hot",
  "stories",
  "reports",
  "leaderboard",
  "free-tokens",
  "media-revocations",
] as const;

/** Single source of truth for every parameterized public-cache invalidation scope prefix. */
export const PREFIXED_CACHE_SCOPES = [
  "article:",
  "content-wide:",
  "reset:",
] as const;

export type StaticCacheScope = (typeof STATIC_CACHE_SCOPES)[number];
export type PrefixedCacheScopePrefix = (typeof PREFIXED_CACHE_SCOPES)[number];
export type PrefixedCacheScope = `${PrefixedCacheScopePrefix}${string}`;
export type PublicCacheScope = StaticCacheScope | PrefixedCacheScope;

/**
 * Decides whether a cached response at `pathname` (without query string) must be evicted for `scope`.
 * Unknown scopes fail closed (evict everything).
 */
export function shouldEvictPath(pathname: string, scope: string): boolean {
  if (!scope || scope === "all") return true;
  if (scope === "media-revocations") return false;
  const path = canonicalCachePath(pathname);
  if (scope === "lists" || scope === "story-digest") {
    // Feeds contain article and issue text, never the story title or digest.
    if (scope === "story-digest" && /^\/(?:en\/)?feed(?:\.xml$|\/)/.test(path)) return false;
    return LIST_AND_STORY_PATH.test(path) || LIST_AND_STORY_API.test(path);
  }
  if (scope === "hot") {
    return HOT_PATH.test(path) || HOT_API.test(path);
  }
  if (scope === "stories") {
    return STORIES_ONLY.test(path);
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
    if (/^\/(?:en\/)?resets(?:\.data)?$/.test(path)) return true;
    const product = scope.slice("reset:".length);
    if (!product || product === "all") return path.includes("-reset") || path.startsWith("/sitemap");
    return path.includes(`${product}-reset`) || path.startsWith("/sitemap");
  }
  if (scope === "free-tokens") {
    return path.includes("free-tokens") || path.startsWith("/sitemap");
  }
  if (scope === "leaderboard") {
    return path.includes("leaderboard") || path.startsWith("/sitemap") || TOPIC_PATH.test(path);
  }
  return true;
}

const QUERYLESS_FILES = /^\/(?:robots\.txt|manifest\.webmanifest|openapi-v1\.json|openapi\.yaml|(?:en\/)?llms\.txt|sitemap\.xml|favicon\.ico|icon\.png|apple-icon\.png|aihot-logo\.svg|(?:en\/)?free-tokens\.md|\.well-known\/(?:security\.txt|ai-plugin\.json|skills\/index\.json)|(?:en\/)?feed\.xml|(?:en\/)?feed\/.*|(?:en\/)?leaderboard(?:\/.*)?\.md|(?:aihot-skill|sitemaps|contact)\/.*)$/;
const RESEARCH_ROUTE = /^\/research(?:\/\d{4}-(?:0[1-9]|1[0-2]))?$/;
const RESEARCH_EXPORT = /^\/(?:en\/)?research(?:\.md|\/\d{4}-(?:0[1-9]|1[0-2])\.(?:md|csv))$/;
const SITE_QUERYLESS = /^\/(?:meta|contact|stats|changelog|topics|hot|free-tokens(?:\/ended)?|search\/suggestions|leaderboard(?:\/.+)?|items\/(?!availability$)[^/]+(?:\/original)?|stories\/[^/]+(?:\/followups)?|reports\/.+)$/;
const HOME_PARAMS = new Set(["channel", "category", "tag", "q"]);
const POOL_PARAMS = new Set([...HOME_PARAMS, "tab", "page"]);
const TIMELINE_PARAMS = new Set(["channel", "category", "tag", "limit", "cursor"]);
const PAGE_PARAM = new Set(["page"]);
const TRACKING_PARAM = /^(?:utm_.*|fbclid|gclid|spm|from|ref|_routes)$/i;

function sortedKey(path: string, params: URLSearchParams, allow?: Set<string>, dropTracking = false): string {
  const kept = new URLSearchParams();
  for (const [name, value] of params) {
    if ((!allow || allow.has(name)) && !(dropTracking && TRACKING_PARAM.test(name))) kept.append(name, value);
  }
  kept.sort();
  return kept.size ? path + "?" + kept : path;
}

/** Keep the wire path. Different spellings need not reach the same router endpoint. */
export function originCacheKey(path: string, search: string): string | null {
  if (!search || QUERYLESS_FILES.test(path) || RESEARCH_EXPORT.test(path)) return path;
  if (!path.startsWith("/api/v1/") && !path.startsWith("/api/site/")) return path + search;
  const params = new URLSearchParams(search);
  if (path === "/api/v1/selected/snapshot" && params.has("page")) return null;
  if (path.startsWith("/api/site/")) {
    // Let the route handle NULs before dropping any parameters from the cache key.
    for (const [key, value] of params) if (key.includes("\0") || value.includes("\0")) return null;
    const route = path.replace(/^\/api\/site(?:\/en)?\//, "/");
    if (SITE_QUERYLESS.test(route) || RESEARCH_ROUTE.test(route)) return path;
    if (route === "/timeline") return sortedKey(path, params, TIMELINE_PARAMS);
    if (route === "/pool") return sortedKey(path, params, POOL_PARAMS);
    if (route === "/stories" || /^\/topics\/[^/]+$/.test(route)) return sortedKey(path, params, PAGE_PARAM);
  }
  if (new Set(params.keys()).size !== params.size) return path + search;
  return sortedKey(path, params);
}

export function pageCacheKey(path: string, search: string): string {
  if (!search || QUERYLESS_FILES.test(path)) return path;
  const route = path.replace(/\.data$/, "").replace(/^\/en(?=\/|$)/, "") || "/";
  if (RESEARCH_ROUTE.test(route)) return path;
  if (/^\/(?:hot|about|changelog|privacy|terms|more|starred|feedback|(?:items|story)\/.+|(?:daily|weekly|monthly|topics|stories|leaderboard|free-tokens|prompts)(?:\/.*)?)$/.test(route)) return path;
  const allow = route === "/" || route === "/_" ? HOME_PARAMS : route === "/all" ? POOL_PARAMS : undefined;
  return sortedKey(path, new URLSearchParams(search), allow, true);
}

const FAIL_OPEN_READ_PATH = /^\/(?:en\/)?leaderboard(?:\/|\.data|$)/;

/**
 * Public read-only snapshot pages backed by immutable disk bundles and periodic materialized indexes.
 * They stay cached in SSR memory while PG LISTEN is paused or the SSE stream drops, and refresh via
 * disk snapshot version broadcasts (`event: snapshot`) on switch or reconnect; all other routes stay
 * strictly fail-closed.
 */
export function isFailOpenReadPath(pathname: string): boolean {
  return FAIL_OPEN_READ_PATH.test(canonicalCachePath(pathname));
}

export type L0SnapshotKind = "page" | "md" | "rss" | "sitemap" | "v1";

/** Canonical queryless public route eligible for L0 pre-compressed disk snapshots. */
export interface L0SnapshotRoute {
  /** Exact canonical queryless pathname (e.g. "/", "/free-tokens.md", "/api/v1/items"). */
  path: string;
  /** Fixed relative path under `<AIHOT_DATA_DIR>/snapshots/slot-<port>/` (never derived from untrusted `$uri`). */
  file: string;
  kind: L0SnapshotKind;
}

/** Core engine canonical routes materialized into L0 disk snapshots (module routes append via ServerModule.l0Routes). */
export function engineL0Routes(hasEnglish: boolean): L0SnapshotRoute[] {
  const rss = (prefix: "" | "/en", slugPrefix: "" | "en-"): L0SnapshotRoute[] => [
    { path: `${prefix}/feed.xml`, file: `xml/${slugPrefix}feed.xml`, kind: "rss" },
    { path: `${prefix}/feed/full.xml`, file: `xml/${slugPrefix}feed-full.xml`, kind: "rss" },
    { path: `${prefix}/feed/all.xml`, file: `xml/${slugPrefix}feed-all.xml`, kind: "rss" },
    { path: `${prefix}/feed/daily.xml`, file: `xml/${slugPrefix}feed-daily.xml`, kind: "rss" },
    { path: `${prefix}/feed/weekly.xml`, file: `xml/${slugPrefix}feed-weekly.xml`, kind: "rss" },
    { path: `${prefix}/feed/monthly.xml`, file: `xml/${slugPrefix}feed-monthly.xml`, kind: "rss" },
    ...PUBLIC_API_CATEGORY_KEYS.flatMap((cat): L0SnapshotRoute[] => [
      { path: `${prefix}/feed/category/${cat}.xml`, file: `xml/${slugPrefix}feed-cat-${cat}.xml`, kind: "rss" },
      { path: `${prefix}/feed/full/category/${cat}.xml`, file: `xml/${slugPrefix}feed-full-cat-${cat}.xml`, kind: "rss" },
    ]),
  ];
  const routes: L0SnapshotRoute[] = [
    { path: "/", file: "pages/index.html", kind: "page" },
    { path: "/hot", file: "pages/hot.html", kind: "page" },
    { path: "/all", file: "pages/all.html", kind: "page" },
    { path: "/daily", file: "pages/daily.html", kind: "page" },
    ...rss("", ""),
    { path: "/sitemap.xml", file: "xml/sitemap.xml", kind: "sitemap" },
    { path: "/api/v1/items", file: "v1/items.json", kind: "v1" },
    { path: "/api/v1/hot-topics", file: "v1/hot-topics.json", kind: "v1" },
    { path: "/api/v1/dailies", file: "v1/dailies.json", kind: "v1" },
  ];
  if (hasEnglish) {
    routes.push(
      { path: "/en", file: "pages/en.html", kind: "page" },
      { path: "/en/hot", file: "pages/en-hot.html", kind: "page" },
      { path: "/en/all", file: "pages/en-all.html", kind: "page" },
      { path: "/en/daily", file: "pages/en-daily.html", kind: "page" },
      ...rss("/en", "en-"),
    );
  }
  return routes;
}
