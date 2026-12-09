// Origin-side media revocation for signed /api/img-proxy URLs.
// With a 30-day signature window (60-day maximum lifetime across window boundaries), CDN purge alone
// is not enough: a stale signed URL hitting origin would otherwise get 200 OK and re-cache at the CDN.
// Recording revoked upstream URL hashes here makes origin return 410 Cache-Control: no-store at once
// and removes disk/RAM copies so withdrawn or licence-revoked media can never be re-served.
import { sql, type Db } from "../db.ts";
import { emit } from "../modules.ts";
import { isNonArticleImage } from "../lib/image-url.ts";
import { sha256 } from "../lib/ids.ts";
import {
  cacheNotifyEpoch,
  isCacheNotifyConnected,
  matchesCacheScope,
  notifyPublicCache,
  registerLocalCacheInvalidator,
} from "../lib/cache-notify.ts";
import { clearHotMediaCaches, evictCachedMedia } from "./images.ts";
import { extractRawMediaUrls, LONGEST_CACHE_SECONDS } from "./imgproxy.ts";

/** Covers both the active 30-day signing window and the previous window that can still be valid. */
const REVOCATION_TTL_MS = 2 * LONGEST_CACHE_SECONDS * 1000;
/** Bounded freshness ceiling so media processes self-heal within 60s even if a worker crashes before NOTIFY. */
const REVOCATION_CACHE_TTL_MS = 60_000;

export interface ArticleMediaFields {
  body_html?: string | null;
  cover?: { url?: string } | null;
  media?: Array<{ url?: string; poster?: string }> | null;
  x_post?: { media?: Array<{ url?: string; poster?: string }> } | null;
  x_article_html?: string | null;
}

/** Single source of truth for raw upstream media URLs an article may have proxied. */
export function extractArticleRawMediaUrls(
  article: ArticleMediaFields,
  translationBodies: Array<string | null | undefined> = [],
): string[] {
  const raw = new Set<string>();
  const add = (url: unknown) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url) && !isNonArticleImage(url)) raw.add(url);
  };
  for (const html of [article.body_html, article.x_article_html, ...translationBodies]) {
    for (const u of extractRawMediaUrls(html)) add(u);
  }
  add(article.cover?.url);
  for (const item of [
    ...(Array.isArray(article.media) ? article.media : []),
    ...(Array.isArray(article.x_post?.media) ? article.x_post.media : []),
  ]) {
    add(item?.url);
    add(item?.poster);
  }
  return [...raw];
}

export function mediaUrlHash(url: string): string {
  return sha256(url);
}

export interface RevocationCache {
  get(nowMs: number): Promise<Map<string, number>>;
  invalidate(): void;
}

/**
 * Generation-guarded, LISTEN-backed revocation map cache.
 * Any invalidation arriving while a query is in flight increments `generation` and clears `loading`,
 * so a stale pre-withdrawal snapshot can never poison the cache or overwrite a newer load.
 */
export function createRevocationCache(load: (nowMs: number) => Promise<Map<string, number>>): RevocationCache {
  let cached: Map<string, number> | null = null;
  let cachedAt = -Infinity;
  let cachedEpoch = -1;
  let cachedGeneration = -1;
  let generation = 0;
  let loading: Promise<Map<string, number>> | null = null;

  return {
    invalidate() {
      generation++;
      cached = null;
      cachedAt = -Infinity;
      cachedEpoch = -1;
      cachedGeneration = -1;
      loading = null;
    },
    async get(nowMs: number): Promise<Map<string, number>> {
      for (let attempt = 0; attempt < 2; attempt++) {
        const epoch = cacheNotifyEpoch();
        const gen = generation;
        if (cached && cachedEpoch === epoch && cachedGeneration === gen && nowMs - cachedAt < REVOCATION_CACHE_TTL_MS) return cached;
        let promise = loading;
        if (!promise) {
          const startedGen = gen;
          const startedEpoch = epoch;
          const p = load(nowMs)
            .then((next) => {
              if (generation === startedGen && cacheNotifyEpoch() === startedEpoch && isCacheNotifyConnected()) {
                cached = next;
                cachedAt = nowMs;
                cachedEpoch = startedEpoch;
                cachedGeneration = startedGen;
              }
              return next;
            })
            .finally(() => {
              if (loading === p) loading = null;
            });
          loading = p;
          promise = p;
        }
        const result = await promise;
        if (generation === gen && cacheNotifyEpoch() === epoch) return result;
      }
      return load(nowMs);
    },
  };
}

const revokedCache = createRevocationCache(async (nowMs) => {
  const rows = await sql<{ url_hash: string; expires_at: Date }[]>`
    SELECT url_hash, expires_at FROM media_revocations WHERE expires_at > ${new Date(nowMs)}`;
  const next = new Map<string, number>();
  for (const row of rows) next.set(row.url_hash, row.expires_at.getTime());
  return next;
});

registerLocalCacheInvalidator((scope) => {
  if (matchesCacheScope(scope, ["media-revocations"], false)) {
    revokedCache.invalidate();
    clearHotMediaCaches();
  }
});

/**
 * Checks whether an upstream media URL has been revoked at origin.
 * Uses the LISTEN-backed in-memory set when connected (zero SQL on hot path) and falls back to a
 * direct primary-key lookup when LISTEN is unavailable so revocations never fail open.
 */
export async function isMediaRevoked(url: string, nowMs = Date.now()): Promise<boolean> {
  const hash = mediaUrlHash(url);
  if (isCacheNotifyConnected()) {
    const map = await revokedCache.get(nowMs);
    return (map.get(hash) ?? 0) > nowMs;
  }
  const rows = await sql<{ ok: number }[]>`
    SELECT 1 AS ok FROM media_revocations WHERE url_hash = ${hash} AND expires_at > ${new Date(nowMs)} LIMIT 1`;
  return rows.length > 0;
}

/**
 * Revokes upstream media URLs at origin for the full signature horizon (60 days), notifies media
 * processes atomically on transaction commit (unless coalesced by a batch caller), and removes
 * cached renditions from disk and memory.
 */
export async function revokeMediaUrls(
  urls: Iterable<string>,
  db: Db = sql,
  nowMs = Date.now(),
  opts: { notify?: boolean } = {},
): Promise<number> {
  const unique = [...new Set(urls)].filter((u) => /^https?:\/\//i.test(u) && !isNonArticleImage(u));
  if (unique.length === 0) return 0;
  const hashes = unique.map(mediaUrlHash);
  const expiresAt = new Date(nowMs + REVOCATION_TTL_MS);
  const changed = await db<{ url_hash: string; inserted: boolean }[]>`
    INSERT INTO media_revocations (url_hash, expires_at)
    SELECT h, ${expiresAt} FROM unnest(${hashes}::text[]) AS t(h)
    ON CONFLICT (url_hash) DO UPDATE SET expires_at = GREATEST(media_revocations.expires_at, EXCLUDED.expires_at)
    WHERE media_revocations.expires_at < EXCLUDED.expires_at
    RETURNING url_hash, (xmax = 0) AS inserted`;
  // Only a URL that was not revoked yet can still have live copies at the edge.
  const inserted = new Set(changed.filter((row) => row.inserted).map((row) => row.url_hash));
  if (inserted.size > 0) await emit("mediaRevoked", { urls: unique.filter((u) => inserted.has(mediaUrlHash(u))) }, db);
  if (changed.count > 0) {
    if (opts.notify !== false) await notifyPublicCache("media-revocations", db);
    revokedCache.invalidate();
    await evictCachedMedia(unique);
  }
  return changed.count;
}

/** Restores previously revoked media URLs when an article or source is reinstated to public full-text display. */
export async function unrevokeMediaUrls(
  urls: Iterable<string>,
  db: Db = sql,
  opts: { notify?: boolean } = {},
): Promise<number> {
  const unique = [...new Set(urls)].filter((u) => /^https?:\/\//i.test(u) && !isNonArticleImage(u));
  if (unique.length === 0) return 0;
  const hashes = unique.map(mediaUrlHash);
  const res = await db`DELETE FROM media_revocations WHERE url_hash = ANY(${hashes}::text[])`;
  if (res.count > 0) {
    if (opts.notify !== false) await notifyPublicCache("media-revocations", db);
    revokedCache.invalidate();
  }
  return res.count;
}

/** Removes expired revocation markers once their signed proxy URLs can no longer verify. */
export async function pruneExpiredMediaRevocations(now: Date): Promise<number> {
  const res = await sql`DELETE FROM media_revocations WHERE expires_at < ${now}`;
  return res.count;
}
