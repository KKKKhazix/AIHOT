// Origin-side media revocation for signed /api/img-proxy URLs.
// With a 30-day signature window (60-day maximum lifetime across window boundaries), CDN purge alone
// is not enough: a stale signed URL hitting origin would otherwise get 200 OK and re-cache at the CDN.
// Recording revoked upstream URL hashes here makes origin return 410 Cache-Control: no-store at once
// and removes disk/RAM copies so withdrawn or licence-revoked media can never be re-served.
// A signed URL is per upstream image, which several articles may share, so revocation follows
// media_displays (what each public article's pages show): an image is revoked when the last article
// showing it stops, and reinstated when one shows it again.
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
import { evictCachedMedia, evictHotMediaByHashes, hasHotMedia } from "./images.ts";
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

// An image some public article shows is never refused, even if a concurrent withdrawal revoked it.
const revokedCache = createRevocationCache(async (nowMs) => {
  const rows = await sql<{ url_hash: string; expires_at: Date }[]>`
    SELECT r.url_hash, r.expires_at FROM media_revocations r
    WHERE r.expires_at > ${new Date(nowMs)} AND NOT EXISTS (SELECT 1 FROM media_displays d WHERE d.url_hash = r.url_hash)`;
  const next = new Map<string, number>();
  for (const row of rows) next.set(row.url_hash, row.expires_at.getTime());
  evictHotMediaByHashes(next.keys());
  return next;
});

registerLocalCacheInvalidator((scope) => {
  if (matchesCacheScope(scope, ["media-revocations"], false)) {
    revokedCache.invalidate();
    // Refresh the active revocation set to surgically evict only revoked keys from hot media caches
    // instead of wiping the entire 48 MB hot cache on every withdrawal or reinstatement.
    if (hasHotMedia() && isCacheNotifyConnected()) {
      void revokedCache.get(Date.now()).catch(() => {});
    }
  }
});

/**
 * Checks whether an upstream media URL (or its precomputed SHA-256 hash) has been revoked at origin.
 * Uses the LISTEN-backed in-memory set when connected (zero SQL on hot path) and falls back to a
 * direct primary-key lookup when LISTEN is unavailable so revocations never fail open.
 */
export async function isMediaRevokedHash(hash: string, nowMs = Date.now()): Promise<boolean> {
  if (isCacheNotifyConnected()) {
    const map = await revokedCache.get(nowMs);
    return (map.get(hash) ?? 0) > nowMs;
  }
  const rows = await sql<{ ok: number }[]>`
    SELECT 1 AS ok FROM media_revocations r WHERE r.url_hash = ${hash} AND r.expires_at > ${new Date(nowMs)}
      AND NOT EXISTS (SELECT 1 FROM media_displays d WHERE d.url_hash = r.url_hash) LIMIT 1`;
  return rows.length > 0;
}

export function isMediaRevoked(url: string, nowMs = Date.now()): Promise<boolean> {
  return isMediaRevokedHash(mediaUrlHash(url), nowMs);
}

function revocable(urls: Iterable<string>): string[] {
  return [...new Set(urls)].filter((u) => /^https?:\/\//i.test(u) && !isNonArticleImage(u));
}

/**
 * Revokes upstream media URLs at origin for the full signature horizon (60 days). A URL that origin served
 * until now (revoked for the first time, or `wasServed`: a display was masking its revocation) can have live
 * copies at the edge, so its purge is queued in the same transaction; an already unserved URL is not purged again.
 */
async function revokeMediaUrls(unique: string[], db: Db, nowMs: number, wasServed: boolean): Promise<void> {
  const hashes = unique.map(mediaUrlHash);
  const expiresAt = new Date(nowMs + REVOCATION_TTL_MS);
  const changed = await db<{ url_hash: string; inserted: boolean }[]>`
    INSERT INTO media_revocations (url_hash, expires_at)
    SELECT h, ${expiresAt} FROM unnest(${hashes}::text[]) AS t(h)
    ON CONFLICT (url_hash) DO UPDATE SET expires_at = GREATEST(media_revocations.expires_at, EXCLUDED.expires_at)
    WHERE media_revocations.expires_at < EXCLUDED.expires_at
    RETURNING url_hash, (xmax = 0) AS inserted`;
  const inserted = new Set(changed.filter((row) => row.inserted).map((row) => row.url_hash));
  const purge = wasServed ? unique : unique.filter((u) => inserted.has(mediaUrlHash(u)));
  if (purge.length > 0) await emit("mediaRevoked", { urls: purge }, db);
}

/**
 * Revokes those of `urls` that no public article outside `articleIds` shows (media_displays): the same
 * upstream image is often on several articles (a press image, a reposted tweet), and a signed URL is
 * per image, so one article stopping must not break the others. The revocation takes effect now: media
 * processes are notified on commit and cached renditions are removed. `wasServed`: the URLs were shown
 * until now, so even a revocation a display was masking needs its edge copies purged.
 * Two articles sharing an image that stop showing it in concurrent transactions each still see the
 * other's display and leave it unrevoked: their pages are purged all the same, but old signed URLs of
 * that image keep answering until they expire.
 */
export async function revokeMediaUnlessShown(urls: Iterable<string>, articleIds: string[], db: Db = sql, nowMs = Date.now(), wasServed = false): Promise<void> {
  const unique = revocable(urls);
  if (unique.length === 0) return;
  const shownElsewhere = new Set((await db<{ url_hash: string }[]>`
    SELECT DISTINCT url_hash FROM media_displays
    WHERE url_hash = ANY(${unique.map(mediaUrlHash)}::text[]) AND NOT (article_id = ANY(${articleIds}::text[]))`).map((r) => r.url_hash));
  const unshown = unique.filter((u) => !shownElsewhere.has(mediaUrlHash(u)));
  if (unshown.length === 0) return;
  await revokeMediaUrls(unshown, db, nowMs, wasServed);
  await notifyPublicCache("media-revocations", db);
  revokedCache.invalidate();
  await evictCachedMedia(unshown);
}

/** The upstream media URLs these articles' public pages show, as last recorded. */
export async function mediaShownBy(articleIds: string[], db: Db = sql): Promise<string[]> {
  if (articleIds.length === 0) return [];
  return (await db<{ url: string }[]>`SELECT DISTINCT url FROM media_displays WHERE article_id = ANY(${articleIds}::text[])`).map((r) => r.url);
}

/** These articles stop showing `urls`: their displays go, and what no other article shows is revoked. */
export async function stopShowingMedia(db: Db, articleIds: string[], urls: string[], nowMs = Date.now()): Promise<void> {
  if (urls.length === 0) return;
  await db`DELETE FROM media_displays WHERE article_id = ANY(${articleIds}::text[]) AND url_hash = ANY(${urls.map(mediaUrlHash)}::text[])`;
  await revokeMediaUnlessShown(urls, articleIds, db, nowMs, true);
}

/**
 * Records the media an article's public pages show now (`shown`, empty when it shows none). What it
 * stopped showing is revoked unless another article shows it; what it started showing is reinstated.
 * Material that never showed its media (hot_signal, isolated, never public) changes nothing here,
 * however often it is rewritten.
 */
export async function recordShownMedia(db: Db, articleId: string, shown: string[], nowMs = Date.now()): Promise<void> {
  const now = new Map(revocable(shown).map((u) => [mediaUrlHash(u), u]));
  const before = await db<{ url_hash: string; url: string }[]>`SELECT url_hash, url FROM media_displays WHERE article_id = ${articleId}`;
  const had = new Set(before.map((r) => r.url_hash));
  await stopShowingMedia(db, [articleId], before.filter((r) => !now.has(r.url_hash)).map((r) => r.url), nowMs);
  const started = [...now].filter(([hash]) => !had.has(hash));
  if (started.length > 0) {
    await db`INSERT INTO media_displays (url_hash, article_id, url)
      SELECT h, ${articleId}, u FROM unnest(${started.map(([h]) => h)}::text[], ${started.map(([, u]) => u)}::text[]) AS t(h, u)
      ON CONFLICT DO NOTHING`;
    // Deleting the marker (not just outranking it) keeps the next revocation a fresh one, which purges the edge.
    const res = await db`DELETE FROM media_revocations WHERE url_hash = ANY(${started.map(([h]) => h)}::text[])`;
    if (res.count > 0) {
      await notifyPublicCache("media-revocations", db);
      revokedCache.invalidate();
    }
  }
}

/** Compare against the initial display without reinstating a hash revoked by another publication. */
export async function recoveryMediaUnchanged(db: Db, articleId: string, shown: string[], initial: boolean): Promise<boolean> {
  const hashes = revocable(shown).map(mediaUrlHash);
  const [row] = await db<{ safe: boolean }[]>`
    SELECT NOT EXISTS (SELECT FROM media_revocations WHERE url_hash = ANY(${hashes}::text[]))
      AND NOT EXISTS (SELECT FROM media_displays WHERE article_id = ${articleId} AND NOT (url_hash = ANY(${hashes}::text[])))
      AND (${initial} OR (SELECT count(*) FROM media_displays WHERE article_id = ${articleId}) = ${hashes.length})
    AS safe`;
  return row?.safe === true;
}

/** Removes expired revocation markers once their signed proxy URLs can no longer verify. */
export async function pruneExpiredMediaRevocations(now: Date): Promise<number> {
  const res = await sql`DELETE FROM media_revocations WHERE expires_at < ${now}`;
  return res.count;
}
