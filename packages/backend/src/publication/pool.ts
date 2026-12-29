// Public pool (/all) with numeric pages, and search in its two orderings.
import { isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";
import { poolFieldTags } from "@aihot/contracts/pool-filters";
import type { PoolFilters, PoolResponse } from "@aihot/contracts/site";
import { beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { one, sql, type Db } from "../db.ts";
import { cachedByKey, sharedSearch } from "../lib/cache.ts";
import {
  categoryCondition, channelCondition, ITEM_COLUMNS, ITEM_FROM, seatHolders, tagCondition, toFeedItemSummary,
  type ItemRow,
} from "./items.ts";
import { distinctBrowseCondition, listedCondition } from "./scope.ts";
import { ENTITIES } from "../editorial/vocabulary.ts";
import { searchPoolIds } from "./search-index.ts";
import { familySearchTag, historyTopic, tagTopics, TOPICS } from "./topics.ts";

export const POOL_PAGE_SIZE = 40;
export const POOL_MAX_PAGES = 50;

export class SearchBusyError extends Error {
  readonly retryAfter: number;
  constructor(retryAfter: number) {
    super("search capacity exhausted");
    this.retryAfter = retryAfter;
  }
}

// Search capacity guard: bounded concurrency with a short queue. Overflow answers 503 + Retry-After
// instead of letting machine traffic drag list browsing down.
const MAX_CONCURRENT_SEARCHES = 4;
const MAX_QUEUED_SEARCHES = 8;
let running = 0;
const waiters: Array<() => void> = [];

export async function withSearchCapacity<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT_SEARCHES) {
    if (waiters.length >= MAX_QUEUED_SEARCHES) throw new SearchBusyError(5);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(go);
        if (i >= 0) waiters.splice(i, 1);
        reject(new SearchBusyError(5));
      }, 3000);
      const go = () => {
        clearTimeout(timer);
        resolve();
      };
      waiters.push(go);
    });
  }
  running += 1;
  try {
    return await fn(sql);
  } finally {
    running -= 1;
    waiters.shift()?.();
  }
}

/** Search terms: whitespace separated, lower-cased; matched literally by the shared disk index (search-index.ts). */
export function searchTerms(q: string): string[] {
  return q
    .toLowerCase()
    // "多模态RAG" means 多模态 and rag: split where Han meets a Latin word. Digits alone stay attached,
    // so "10月" is still one term rather than 10 and 月.
    .replace(/(\p{Script=Han})(?=[a-z])/gu, "$1 ")
    .replace(/([a-z][a-z0-9]*)(?=\p{Script=Han})/gu, "$1 ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 6);
}

const normalizeAlias = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

// An exact product search stays on that product. Only the organisation, its slug or the
// complete legacy directory name expands to every company subject.
function queryEntityTag(q: string): string | null {
  const want = normalizeAlias(q);
  if (!want) return null;
  const family = familySearchTag(want);
  if (family) return family;
  const topic = TOPICS.find((t) => t.entityId && [
    t.slug, t.name, ...t.aliases.filter(a => a.includes("/")), ...(ENTITIES[t.entityId]?.orgNames ?? t.aliases),
  ].some(a => normalizeAlias(a) === want));
  return topic ? `entity:${topic.entityId}` : null;
}

const filterKey = (f: PoolFilters) => [f.channel, f.category, f.tag, f.fields, f.minScore];

/** Match any chosen field and the rounded score printed on the card. A minimum excludes unscored rows. */
function poolCondition(f: PoolFilters) {
  const tags = poolFieldTags(f.fields);
  return sql`${channelCondition(f.channel)} ${categoryCondition(f.category)} ${tagCondition(f.tag)}
    ${tags.length ? sql`AND p.tags && ${tags}::text[]` : sql``}
    ${f.minScore !== undefined ? sql`AND p.score >= ${f.minScore - 0.5}` : sql``}`;
}

/** The listed items under the filters, up to the pages the pool offers. */
async function listedCount(f: PoolFilters, now: Date): Promise<number> {
  return Number(one(await sql<{ n: number }[]>`
    SELECT count(*) AS n FROM (SELECT 1 FROM publications p WHERE ${distinctBrowseCondition(now, poolCondition(f))}
      LIMIT ${POOL_MAX_PAGES * POOL_PAGE_SIZE}) t`).n);
}

/** Without a search the total only sets the page count: it is reused for 30 seconds per filter. */
const poolTotal = cachedByKey((f: PoolFilters) => JSON.stringify(filterKey(f)), (f) => listedCount(f, new Date()), { freshMs: 30_000, maxStaleMs: 60_000, maxKeys: 200, listenHealthy: isCacheNotifyConnected });

type PoolMetaQuery = { filters: PoolFilters; now: Date };

async function readPoolMeta({ filters: f, now }: PoolMetaQuery) {
  const today = beijingDate(now);
  return one(await sql<{ today_count: number; updated_at: Date | null }[]>`
    SELECT (SELECT count(*) FROM publications p
      WHERE ${distinctBrowseCondition(now, poolCondition(f))} AND p.timeline_at >= ${beijingMidnight(today)}) AS today_count,
      (SELECT max(p.updated_at) FROM publications p WHERE p.eligible) AS updated_at`);
}

const poolMeta = cachedByKey(({ filters: f, now }: PoolMetaQuery) => JSON.stringify([beijingDate(now), ...filterKey(f)]),
  readPoolMeta, { freshMs: 30_000, maxStaleMs: 60_000, maxKeys: 200, listenHealthy: isCacheNotifyConnected, requireListen: true });

registerLocalCacheInvalidator((scope) => {
  if (matchesCacheScope(scope, ["lists"])) {
    poolTotal.clear();
    poolMeta.clear();
  }
});

export interface PoolQuery extends PoolFilters {
  q?: string | null;
  tab?: "time" | "relevance";
  page?: number;
  now?: Date;
}

// Identical searches share their read before taking search capacity.
const searchPool = sharedSearch(
  (q: PoolQuery) => JSON.stringify([...filterKey(q), q.q, q.tab, q.page]),
  queryPool, (q) => !!q.q?.trim(),
);

export function loadPool(query: PoolQuery): Promise<PoolResponse> {
  return searchPool(query, query.now);
}

async function queryPool(query: PoolQuery, now: Date): Promise<PoolResponse> {
  const page = Math.min(Math.max(query.page ?? 1, 1), POOL_MAX_PAGES);
  const q = query.q?.trim() || null;
  const tab = q && query.tab === "relevance" ? "relevance" : "time";
  const terms = q ? searchTerms(q) : [];
  const entityTag = q ? queryEntityTag(q) : null;
  const { channel, category, tag, fields, minScore } = query;
  const filters = { channel, category, tag, ...(fields?.length ? { fields } : {}), ...(minScore !== undefined ? { minScore } : {}) };
  const where = poolCondition(filters);
  const offset = (page - 1) * POOL_PAGE_SIZE;
  const cap = POOL_MAX_PAGES * POOL_PAGE_SIZE;

  const run = async (db: Db) => {
    if (!q || terms.length === 0) {
      // Page ids from the timeline index first, then the joins for those rows only.
      const [rows, total] = await Promise.all([
        db<ItemRow[]>`
          WITH page AS (
            SELECT p.article_id FROM publications p WHERE ${distinctBrowseCondition(now, where)}
            ORDER BY p.timeline_at DESC, p.article_id DESC LIMIT ${POOL_PAGE_SIZE} OFFSET ${offset})
          SELECT ${ITEM_COLUMNS} ${ITEM_FROM} WHERE p.article_id IN (SELECT article_id FROM page)
          ORDER BY p.timeline_at DESC, p.article_id DESC`,
        query.now ? listedCount(filters, now) : poolTotal(filters),
      ]);
      return { rows, total };
    }

    const { ids, total } = await searchPoolIds(db, {
      terms,
      entityTag,
      tab,
      filters,
      now,
      offset,
      limit: POOL_PAGE_SIZE,
      cap,
    });
    if (ids.length === 0) return { rows: [] as ItemRow[], total };
    const hydrated = await db<ItemRow[]>`
      SELECT ${ITEM_COLUMNS} ${ITEM_FROM} WHERE p.article_id = ANY(${ids}::text[]) AND ${listedCondition(now)} ${where}`;
    const byId = new Map(hydrated.map((r) => [r.id, r]));
    const rows = ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
    return { rows, total };
  };

  const args = { filters, now };
  const metadata = () => query.now ? readPoolMeta(args) : poolMeta(args);
  const pageAndMeta = (db: Db) => Promise.all([run(db), metadata()] as const);
  const [{ rows, total }, meta] = q ? await withSearchCapacity(pageAndMeta) : await pageAndMeta(sql);
  const holders = await seatHolders(rows, now);
  const items = rows.map((r) => (holders.has(r.id) ? { ...toFeedItemSummary(r), reason: null, sameEvent: holders.get(r.id)! } : toFeedItemSummary(r)));
  return {
    filters: { ...filters, q, tab },
    ...(q && page === 1 ? { historyTopic: historyTopic(q) } : {}),
    items,
    tagTopics: tagTopics([...new Set(items.flatMap((i) => i.tags))]),
    page,
    pageCount: Math.min(POOL_MAX_PAGES, Math.max(1, Math.ceil(total / POOL_PAGE_SIZE))),
    total,
    todayCount: Number(meta.today_count),
    freshness: (meta.updated_at ?? now).toISOString(),
  };
}
