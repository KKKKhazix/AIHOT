// In-memory substring and word-boundary search index synchronized against PostgreSQL's transaction
// snapshot and per-table tuple-position XOR signatures. Keeps all 10 public search contracts exact:
// 1- and 2-character CJK/Latin substrings, Han-Latin splitting, asymmetrical body rules between
// /all (time vs relevance) and /api/v1/items, whole-company alias expansion, English copy lookup with
// instant withdrawal invalidation, virtual `now` clocks, and immediate visibility of direct SQL edits.
import { ENGLISH } from "@aihot/contracts/english";
import { CATEGORY_KEYS, toPublicApiCategory, type PublicApiCategoryKey } from "@aihot/contracts/taxonomy";
import type { TimelineFilters } from "@aihot/contracts/site";
import { sql, type Db } from "../db.ts";
import { usableCopy } from "./english.ts";

const EMPTY_BUF = Buffer.alloc(0);
const DIRECT_WORDS = 8; // 256-bit bloom mask for title/summary/tags/source
const BODY_WORDS = 32;  // 1024-bit bloom mask for up to 12k chars of body text

function bloomSetChar(mask: Uint32Array, words: number, code: number) {
  const h = Math.imul(code ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  const bit = h % (words * 32);
  mask[bit >>> 5]! |= 1 << (bit & 31);
}

function bloomSetBigram(mask: Uint32Array, words: number, c0: number, c1: number) {
  const totalBits = words * 32;
  const h1 = Math.imul(((c0 << 16) ^ c1) ^ 0x9e3779b1, 0x85ebca6b) >>> 0;
  const h2 = Math.imul(h1 ^ (h1 >>> 15), 0xc2b2ae35) >>> 0;
  const b1 = h1 % totalBits;
  const b2 = h2 % totalBits;
  mask[b1 >>> 5]! |= 1 << (b1 & 31);
  mask[b2 >>> 5]! |= 1 << (b2 & 31);
}

function buildBloom(text: string, words: number): Uint32Array {
  const mask = new Uint32Array(words);
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c0 = text.charCodeAt(i);
    bloomSetChar(mask, words, c0);
    if (i + 1 < len) bloomSetBigram(mask, words, c0, text.charCodeAt(i + 1));
  }
  return mask;
}

interface TermCheck {
  buf: Buffer;
  asciiAlnum: boolean;
  directProbe: Uint32Array;
  directIndices: number[];
  bodyProbe: Uint32Array;
  bodyIndices: number[];
}

function compileTerm(rawTerm: string): TermCheck {
  const directProbe = buildBloom(rawTerm, DIRECT_WORDS);
  const directIndices: number[] = [];
  for (let i = 0; i < DIRECT_WORDS; i++) if (directProbe[i] !== 0) directIndices.push(i);

  const bodyProbe = buildBloom(rawTerm, BODY_WORDS);
  const bodyIndices: number[] = [];
  for (let i = 0; i < BODY_WORDS; i++) if (bodyProbe[i] !== 0) bodyIndices.push(i);

  return {
    buf: Buffer.from(rawTerm, "utf8"),
    asciiAlnum: /^[a-z0-9]+$/.test(rawTerm),
    directProbe,
    directIndices,
    bodyProbe,
    bodyIndices,
  };
}

function bloomMatches(docMask: Uint32Array, probe: Uint32Array, indices: readonly number[]): boolean {
  for (let i = 0; i < indices.length; i++) {
    const w = indices[i]!;
    const req = probe[w]!;
    if (((docMask[w]! & req) >>> 0) !== req) return false;
  }
  return true;
}

function isAsciiAlnumByte(b: number): boolean {
  return (b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x7a) || (b >= 0x41 && b <= 0x5a);
}

function hasSubstring(haystack: Buffer, mask: Uint32Array | null, term: TermCheck, bodyMode = false): boolean {
  if (haystack.length < term.buf.length) return false;
  if (mask !== null) {
    const ok = bodyMode
      ? bloomMatches(mask, term.bodyProbe, term.bodyIndices)
      : bloomMatches(mask, term.directProbe, term.directIndices);
    if (!ok) return false;
  }
  return haystack.indexOf(term.buf) >= 0;
}

function hasWordBoundedSubstring(haystack: Buffer, mask: Uint32Array | null, term: TermCheck): boolean {
  if (!term.asciiAlnum) return hasSubstring(haystack, mask, term, true);
  if (haystack.length < term.buf.length) return false;
  if (mask !== null && !bloomMatches(mask, term.bodyProbe, term.bodyIndices)) return false;
  let from = 0;
  while (from <= haystack.length - term.buf.length) {
    const pos = haystack.indexOf(term.buf, from);
    if (pos < 0) return false;
    if (pos === 0 || !isAsciiAlnumByte(haystack[pos - 1]!)) return true;
    from = pos + 1;
  }
  return false;
}

interface PubMeta {
  id: string;
  sourceId: string;
  visibility: string;
  eligible: boolean;
  selected: boolean;
  seat: boolean;
  channel: "news" | "x";
  category: string | null;
  tags: string[];
  score: number | null;
  timelineAtMs: number;
  sortAtMs: number;
  publishedOrDiscoveredMs: number;
  visibleAfterMs: number;
  titleZh: string;
  summaryZh: string | null;
  titleLowerBuf: Buffer;
  titleMask: Uint32Array;
  searchTextStr: string;
  searchTextBuf: Buffer;
  searchTextMask: Uint32Array;
  rowSig: bigint;
}

interface PoolEntry {
  directStr: string;
  directBuf: Buffer;
  directMask: Uint32Array;
  bodyBuf: Buffer;
  bodyMask: Uint32Array | null;
  rowSig: bigint;
}

interface EnglishEntry {
  zh: string;
  enBuf: Buffer;
  enMask: Uint32Array;
  rowSig: bigint;
}

interface Corpus {
  snap: string;
  pubs: Map<string, PubMeta>;
  pubXor: bigint;
  pubMaxAt: Date;
  pool: Map<string, PoolEntry>;
  poolXor: bigint;
  blocked: Map<string, bigint>;
  blockedXor: bigint;
  t1Sources: Map<string, bigint>;
  t1Xor: bigint;
  enByHash: Map<string, EnglishEntry>;
  enByZh: Map<string, EnglishEntry>;
  enXor: bigint;
  enMaxAt: Date;
  sortedPubs: PubMeta[];
  sortedDirty: boolean;
}

let corpus: Corpus | null = null;
let syncing: Promise<Corpus> | null = null;

interface PubRow {
  article_id: string;
  source_id: string;
  visibility: string;
  eligible: boolean;
  selected: boolean;
  seat: boolean;
  channel: "news" | "x";
  category: string | null;
  tags: string[];
  score: number | null;
  timeline_at: Date;
  sort_at: Date;
  pub_or_disc: Date;
  visible_after: Date | null;
  title: string;
  summary: string | null;
  search_text: string;
  updated_at: Date;
  row_sig: string;
}

interface PoolRow {
  article_id: string;
  direct: string;
  body: string;
  row_sig: string;
}

interface EngRow {
  zh_hash: string;
  zh: string;
  en: string;
  updated_at: Date;
  row_sig: string;
}

function toPubMeta(r: PubRow, existingPool?: PoolEntry): PubMeta {
  const titleLower = r.title.toLowerCase();
  const searchLower = r.search_text.toLowerCase();
  const reuseDirect = existingPool && existingPool.directStr === searchLower;
  return {
    id: r.article_id,
    sourceId: r.source_id,
    visibility: r.visibility,
    eligible: r.eligible,
    selected: r.selected,
    seat: r.seat,
    channel: r.channel,
    category: r.category,
    tags: r.tags ?? [],
    score: r.score === null ? null : Number(r.score),
    timelineAtMs: r.timeline_at.getTime(),
    sortAtMs: r.sort_at.getTime(),
    publishedOrDiscoveredMs: r.pub_or_disc.getTime(),
    visibleAfterMs: r.visible_after ? r.visible_after.getTime() : -Infinity,
    titleZh: r.title,
    summaryZh: r.summary,
    titleLowerBuf: Buffer.from(titleLower, "utf8"),
    titleMask: buildBloom(titleLower, DIRECT_WORDS),
    searchTextStr: searchLower,
    searchTextBuf: reuseDirect ? existingPool.directBuf : Buffer.from(searchLower, "utf8"),
    searchTextMask: reuseDirect ? existingPool.directMask : buildBloom(searchLower, DIRECT_WORDS),
    rowSig: BigInt(r.row_sig),
  };
}

function toPoolEntry(r: PoolRow, pub?: PubMeta): PoolEntry {
  const directLower = r.direct.toLowerCase();
  const reusePub = pub && pub.searchTextStr === directLower;
  const bodyLower = r.body ? r.body.toLowerCase() : "";
  return {
    directStr: directLower,
    directBuf: reusePub ? pub.searchTextBuf : Buffer.from(directLower, "utf8"),
    directMask: reusePub ? pub.searchTextMask : buildBloom(directLower, DIRECT_WORDS),
    bodyBuf: bodyLower ? Buffer.from(bodyLower, "utf8") : EMPTY_BUF,
    bodyMask: bodyLower ? buildBloom(bodyLower, BODY_WORDS) : null,
    rowSig: BigInt(r.row_sig),
  };
}

function toEnglishEntry(r: EngRow): EnglishEntry {
  const enLower = r.en.toLowerCase();
  return {
    zh: r.zh,
    enBuf: Buffer.from(enLower, "utf8"),
    enMask: buildBloom(enLower, DIRECT_WORDS),
    rowSig: BigInt(r.row_sig),
  };
}

async function loadAllPubs(db: Db, c: Corpus) {
  const rows = await db<PubRow[]>`
    SELECT article_id, source_id, visibility, eligible, selected, seat, channel, category, tags, score,
           timeline_at, sort_at, coalesce(published_at, discovered_at) AS pub_or_disc, visible_after,
           title, summary, search_text, updated_at,
           hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
    FROM publications WHERE eligible OR selected`;
  c.pubs.clear();
  let xor = 0n;
  let maxAt = new Date(0);
  for (const r of rows) {
    const meta = toPubMeta(r, c.pool.get(r.article_id));
    c.pubs.set(meta.id, meta);
    xor ^= meta.rowSig;
    if (r.updated_at > maxAt) maxAt = r.updated_at;
  }
  c.pubXor = xor;
  c.pubMaxAt = maxAt;
  c.sortedDirty = true;
}

async function loadAllPool(db: Db, c: Corpus) {
  const rows = await db<PoolRow[]>`
    SELECT article_id, direct, body, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
    FROM pool_search`;
  c.pool.clear();
  let xor = 0n;
  for (const r of rows) {
    const entry = toPoolEntry(r, c.pubs.get(r.article_id));
    c.pool.set(r.article_id, entry);
    xor ^= entry.rowSig;
  }
  c.poolXor = xor;
}

async function loadAllBlocked(db: Db, c: Corpus) {
  const rows = await db<{ article_id: string; row_sig: string }[]>`
    SELECT article_id, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
    FROM publications WHERE visibility = 'withdrawn' OR suppress_original`;
  c.blocked.clear();
  let xor = 0n;
  for (const r of rows) {
    const sig = BigInt(r.row_sig);
    c.blocked.set(r.article_id, sig);
    xor ^= sig;
  }
  c.blockedXor = xor;
}

async function loadAllT1(db: Db, c: Corpus) {
  const rows = await db<{ id: string; row_sig: string }[]>`
    SELECT id, hashtextextended(id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
    FROM sources WHERE tier = 'T1'`;
  c.t1Sources.clear();
  let xor = 0n;
  for (const r of rows) {
    const sig = BigInt(r.row_sig);
    c.t1Sources.set(r.id, sig);
    xor ^= sig;
  }
  c.t1Xor = xor;
}

async function loadAllEnglish(db: Db, c: Corpus) {
  if (!ENGLISH) return;
  const rows = await db<EngRow[]>`
    SELECT c.zh_hash, c.zh, c.en, c.updated_at,
           hashtextextended(c.zh_hash || ':' || c.xmin::text || ':' || c.ctid::text, 0)::text AS row_sig
    FROM english_copy c WHERE c.en IS NOT NULL AND ${usableCopy}`;
  c.enByHash.clear();
  c.enByZh.clear();
  let xor = 0n;
  let maxAt = new Date(0);
  for (const r of rows) {
    const entry = toEnglishEntry(r);
    c.enByHash.set(r.zh_hash, entry);
    c.enByZh.set(r.zh, entry);
    xor ^= entry.rowSig;
    if (r.updated_at > maxAt) maxAt = r.updated_at;
  }
  c.enXor = xor;
  c.enMaxAt = maxAt;
}

async function syncInSnapshot(tx: Db): Promise<Corpus> {
  const [snapRow] = await tx<{ snap: string }[]>`
    SELECT pg_current_snapshot()::text AS snap, (SELECT 1 FROM pool_search LIMIT 1) AS probe`;
  const snap = snapRow!.snap;
  if (corpus && corpus.snap === snap) return corpus;

  if (!corpus) {
    const fresh: Corpus = {
      snap: "",
      pubs: new Map(),
      pubXor: 0n,
      pubMaxAt: new Date(0),
      pool: new Map(),
      poolXor: 0n,
      blocked: new Map(),
      blockedXor: 0n,
      t1Sources: new Map(),
      t1Xor: 0n,
      enByHash: new Map(),
      enByZh: new Map(),
      enXor: 0n,
      enMaxAt: new Date(0),
      sortedPubs: [],
      sortedDirty: true,
    };
    await loadAllPubs(tx, fresh);
    await loadAllPool(tx, fresh);
    await loadAllBlocked(tx, fresh);
    await loadAllT1(tx, fresh);
    await loadAllEnglish(tx, fresh);
    fresh.snap = snap;
    corpus = fresh;
    return fresh;
  }

  const [sigs] = await tx<{
    pub_n: number; pub_xor: string;
    pool_n: number; pool_xor: string;
    blk_n: number; blk_xor: string;
    t1_n: number; t1_xor: string;
    en_n: number; en_xor: string;
  }[]>`
    SELECT
      (SELECT count(*)::int FROM publications WHERE eligible OR selected) AS pub_n,
      (SELECT coalesce(bit_xor(hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM publications WHERE eligible OR selected) AS pub_xor,
      (SELECT count(*)::int FROM pool_search) AS pool_n,
      (SELECT coalesce(bit_xor(hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM pool_search) AS pool_xor,
      (SELECT count(*)::int FROM publications WHERE visibility = 'withdrawn' OR suppress_original) AS blk_n,
      (SELECT coalesce(bit_xor(hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM publications WHERE visibility = 'withdrawn' OR suppress_original) AS blk_xor,
      (SELECT count(*)::int FROM sources WHERE tier = 'T1') AS t1_n,
      (SELECT coalesce(bit_xor(hashtextextended(id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM sources WHERE tier = 'T1') AS t1_xor,
      ${ENGLISH ? tx`(SELECT count(*)::int FROM english_copy c WHERE c.en IS NOT NULL AND ${usableCopy})` : tx`0`} AS en_n,
      ${ENGLISH ? tx`(SELECT coalesce(bit_xor(hashtextextended(c.zh_hash || ':' || c.xmin::text || ':' || c.ctid::text, 0)), 0)::text FROM english_copy c WHERE c.en IS NOT NULL AND ${usableCopy})` : tx`'0'`} AS en_xor`;

  const c = corpus;
  const targetPubXor = BigInt(sigs!.pub_xor);
  const targetPoolXor = BigInt(sigs!.pool_xor);
  const targetBlkXor = BigInt(sigs!.blk_xor);
  const targetT1Xor = BigInt(sigs!.t1_xor);
  const targetEnXor = BigInt(sigs!.en_xor);

  try {
    if (c.pubs.size !== sigs!.pub_n || c.pubXor !== targetPubXor || c.pool.size !== sigs!.pool_n || c.poolXor !== targetPoolXor) {
      // Try fast incremental catch-up via updated_at first; fall back to full reload if direct SQL bypassed updated_at.
      const since = new Date(Math.max(0, c.pubMaxAt.getTime() - 2_000));
      const deltaPubs = await tx<PubRow[]>`
        SELECT article_id, source_id, visibility, eligible, selected, seat, channel, category, tags, score,
               timeline_at, sort_at, coalesce(published_at, discovered_at) AS pub_or_disc, visible_after,
               title, summary, search_text, updated_at,
               hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
        FROM publications WHERE updated_at >= ${since}`;
      if (deltaPubs.length > 0 && deltaPubs.length < 2_000) {
        const ids = deltaPubs.map((r) => r.article_id);
        const deltaPools = await tx<PoolRow[]>`
          SELECT article_id, direct, body, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
          FROM pool_search WHERE article_id = ANY(${ids}::text[])`;
        const poolMap = new Map(deltaPools.map((r) => [r.article_id, r]));

        for (const r of deltaPubs) {
          const prevPub = c.pubs.get(r.article_id);
          if (prevPub) {
            c.pubXor ^= prevPub.rowSig;
            c.pubs.delete(r.article_id);
          }
          if (r.eligible || r.selected) {
            const nextPub = toPubMeta(r, c.pool.get(r.article_id));
            c.pubs.set(r.article_id, nextPub);
            c.pubXor ^= nextPub.rowSig;
            if (r.updated_at > c.pubMaxAt) c.pubMaxAt = r.updated_at;
          }
          const prevPool = c.pool.get(r.article_id);
          if (prevPool) {
            c.poolXor ^= prevPool.rowSig;
            c.pool.delete(r.article_id);
          }
          const nextPoolRow = poolMap.get(r.article_id);
          if (nextPoolRow) {
            const nextPool = toPoolEntry(nextPoolRow, c.pubs.get(r.article_id));
            c.pool.set(r.article_id, nextPool);
            c.poolXor ^= nextPool.rowSig;
          }
        }
        c.sortedDirty = true;
      }
      if (c.pubs.size !== sigs!.pub_n || c.pubXor !== targetPubXor) await loadAllPubs(tx, c);
      if (c.pool.size !== sigs!.pool_n || c.poolXor !== targetPoolXor) await loadAllPool(tx, c);
    }

    const blockedChanged = c.blocked.size !== sigs!.blk_n || c.blockedXor !== targetBlkXor;
    if (blockedChanged) await loadAllBlocked(tx, c);
    if (c.t1Sources.size !== sigs!.t1_n || c.t1Xor !== targetT1Xor) await loadAllT1(tx, c);

    if (ENGLISH) {
      if (blockedChanged) {
        await loadAllEnglish(tx, c);
      } else if (c.enByHash.size !== sigs!.en_n || c.enXor !== targetEnXor) {
        const since = new Date(Math.max(0, c.enMaxAt.getTime() - 2_000));
        const deltaEn = await tx<EngRow[]>`
          SELECT c.zh_hash, c.zh, c.en, c.updated_at,
                 hashtextextended(c.zh_hash || ':' || c.xmin::text || ':' || c.ctid::text, 0)::text AS row_sig
          FROM english_copy c WHERE c.en IS NOT NULL AND ${usableCopy} AND c.updated_at >= ${since}`;
        for (const r of deltaEn) {
          const prev = c.enByHash.get(r.zh_hash);
          if (prev) {
            c.enXor ^= prev.rowSig;
            if (c.enByZh.get(prev.zh) === prev) c.enByZh.delete(prev.zh);
          }
          const next = toEnglishEntry(r);
          c.enByHash.set(r.zh_hash, next);
          c.enByZh.set(r.zh, next);
          c.enXor ^= next.rowSig;
          if (r.updated_at > c.enMaxAt) c.enMaxAt = r.updated_at;
        }
        if (c.enByHash.size !== sigs!.en_n || c.enXor !== targetEnXor) await loadAllEnglish(tx, c);
      }
    }

    c.snap = snap;
    return c;
  } catch (err) {
    corpus = null;
    throw err;
  }
}

async function syncCorpus(db: Db): Promise<Corpus> {
  for (;;) {
    // Callers arriving during an active sync wait for it to finish, then verify the post-arrival snapshot
    // so a write or withdrawal committed mid-sync is never hidden behind an earlier snapshot.
    if (syncing) {
      await syncing.catch(() => {});
    }
    const [fast] = await db<{ snap: string }[]>`
      SELECT pg_current_snapshot()::text AS snap, (SELECT 1 FROM pool_search LIMIT 1) AS probe`;
    if (corpus && corpus.snap === fast!.snap) return corpus;
    if (syncing) continue;

    const p = (db === sql
      ? sql.begin("isolation level repeatable read read only", (tx) => syncInSnapshot(tx))
      : syncInSnapshot(db)
    ).finally(() => {
      if (syncing === p) syncing = null;
    });
    syncing = p;
    return p;
  }
}

function getSortedPubs(c: Corpus): PubMeta[] {
  if (c.sortedDirty) {
    c.sortedPubs = [...c.pubs.values()].sort((a, b) =>
      b.timelineAtMs !== a.timelineAtMs ? b.timelineAtMs - a.timelineAtMs : (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    c.sortedDirty = false;
  }
  return c.sortedPubs;
}

function usableEnglish(c: Corpus, zh: string | null): EnglishEntry | null {
  if (!ENGLISH || !zh) return null;
  return c.enByZh.get(zh) ?? null;
}

function matchesTimelineFilters(c: Corpus, pub: PubMeta, f: TimelineFilters): boolean {
  if (f.channel && f.channel !== "all") {
    if (f.channel === "firstParty") {
      if (!c.t1Sources.has(pub.sourceId)) return false;
    } else if (pub.channel !== f.channel) {
      return false;
    }
  }
  if (f.category && pub.category !== f.category) return false;
  if (f.tag && !pub.tags.includes(f.tag)) return false;
  return true;
}

function isListedAt(pub: PubMeta, nowMs: number): boolean {
  return pub.visibility === "public" && pub.eligible && (!pub.selected || pub.visibleAfterMs <= nowMs);
}

function isSeatedAt(pub: PubMeta, nowMs: number): boolean {
  return pub.visibility === "public" && pub.selected && pub.seat && pub.visibleAfterMs <= nowMs;
}

/** Reverse SQL LIKE escaping applied by `searchTerms` so in-memory byte matching checks literal `%`, `_`, `\`. */
export function unescapeLikeTerms(terms: readonly string[]): string[] {
  return terms.map((t) => t.replace(/\\([\\%_])/g, "$1"));
}

export async function searchPoolIds(
  db: Db,
  opts: {
    terms: readonly string[];
    entityTag: string | null;
    tab: "time" | "relevance";
    filters: TimelineFilters;
    now: Date;
    offset: number;
    limit: number;
    cap: number;
  },
): Promise<{ ids: string[]; total: number }> {
  const c = await syncCorpus(db);
  const compiled = unescapeLikeTerms(opts.terms).map(compileTerm);
  const nowMs = opts.now.getTime();
  const sorted = getSortedPubs(c);

  if (opts.tab === "time") {
    const ids: string[] = [];
    let total = 0;
    const needEnd = opts.offset + opts.limit;
    for (let i = 0; i < sorted.length; i++) {
      const pub = sorted[i]!;
      if (!isListedAt(pub, nowMs) || !matchesTimelineFilters(c, pub, opts.filters)) continue;
      const hasSubject = opts.entityTag !== null && pub.tags.includes(opts.entityTag);
      const poolRow = c.pool.get(pub.id);

      // In `time` mode: `page` searches `p.search_text` + English copy; `total` counts `pool_search.direct` + English copy
      // (or `publications` when `entityTag` is active).
      let pageHit = hasSubject;
      let countHit = hasSubject;
      if (!hasSubject) {
        const enTitle = usableEnglish(c, pub.titleZh);
        const enSummary = usableEnglish(c, pub.summaryZh);
        pageHit = true;
        for (let k = 0; k < compiled.length; k++) {
          const term = compiled[k]!;
          const inPub = hasSubstring(pub.searchTextBuf, pub.searchTextMask, term)
            || (enTitle !== null && hasSubstring(enTitle.enBuf, enTitle.enMask, term))
            || (enSummary !== null && hasSubstring(enSummary.enBuf, enSummary.enMask, term));
          if (!inPub) { pageHit = false; break; }
        }
        if (poolRow) {
          if (poolRow.directBuf === pub.searchTextBuf) {
            countHit = pageHit;
          } else {
            countHit = true;
            for (let k = 0; k < compiled.length; k++) {
              const term = compiled[k]!;
              const inPool = hasSubstring(poolRow.directBuf, poolRow.directMask, term)
                || (enTitle !== null && hasSubstring(enTitle.enBuf, enTitle.enMask, term))
                || (enSummary !== null && hasSubstring(enSummary.enBuf, enSummary.enMask, term));
              if (!inPool) { countHit = false; break; }
            }
          }
        } else {
          countHit = false;
        }
      }

      if (pageHit) {
        // Count page offset among page-eligible hits.
        if (ids.length < needEnd) ids.push(pub.id);
      }
      if (countHit && total < opts.cap) total += 1;
      if (ids.length >= needEnd && total >= opts.cap) break;
    }
    return { ids: ids.slice(opts.offset, opts.offset + opts.limit), total };
  }

  // Relevance mode: rank every matching listed item across pool_search + entityTag, then slice and cap total.
  interface Scored {
    id: string;
    rel: number;
    tie: number;
    timelineAtMs: number;
  }
  const scored: Scored[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const pub = sorted[i]!;
    if (!isListedAt(pub, nowMs) || !matchesTimelineFilters(c, pub, opts.filters)) continue;
    const poolRow = c.pool.get(pub.id);
    const hasSubject = opts.entityTag !== null && pub.tags.includes(opts.entityTag);
    if (!poolRow && !hasSubject) continue;

    const enTitle = usableEnglish(c, pub.titleZh);
    const enSummary = usableEnglish(c, pub.summaryZh);

    let allMatched = Boolean(poolRow);
    let partScore = 0;
    if (poolRow) {
      for (let k = 0; k < compiled.length; k++) {
        const term = compiled[k]!;
        const inDirect = hasSubstring(poolRow.directBuf, poolRow.directMask, term)
          || (enTitle !== null && hasSubstring(enTitle.enBuf, enTitle.enMask, term))
          || (enSummary !== null && hasSubstring(enSummary.enBuf, enSummary.enMask, term));
        const inBody = poolRow.bodyBuf.length > 0 && hasSubstring(poolRow.bodyBuf, poolRow.bodyMask, term, true);
        if (!inDirect && !inBody) {
          allMatched = false;
          break;
        }
        if (inDirect) partScore += 3;
        if (inBody) partScore += 1;
      }
    }
    if (!allMatched && !hasSubject) continue;
    if (!allMatched) partScore = 0;

    let titleScore = 0;
    for (let k = 0; k < compiled.length; k++) {
      const term = compiled[k]!;
      const inTitle = hasSubstring(pub.titleLowerBuf, pub.titleMask, term)
        || (enTitle !== null && hasSubstring(enTitle.enBuf, enTitle.enMask, term));
      if (inTitle) titleScore += 6;
    }
    const rel = partScore + titleScore + (hasSubject ? 10 : 0);
    const tie = (pub.selected && pub.seat ? 1000 : 0) + (pub.score ?? 0);
    scored.push({ id: pub.id, rel, tie, timelineAtMs: pub.timelineAtMs });
  }

  scored.sort((a, b) => {
    if (b.rel !== a.rel) return b.rel - a.rel;
    if (b.tie !== a.tie) return b.tie - a.tie;
    if (b.timelineAtMs !== a.timelineAtMs) return b.timelineAtMs - a.timelineAtMs;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });

  return {
    ids: scored.slice(opts.offset, opts.offset + opts.limit).map((s) => s.id),
    total: Math.min(scored.length, opts.cap),
  };
}

const PUBLIC_CATEGORY_MAP = new Map<PublicApiCategoryKey, ReadonlySet<string>>(
  (["ai-models", "ai-products", "industry", "paper", "tip", "opinion"] as const).map((pubCat) => [
    pubCat,
    new Set(CATEGORY_KEYS.filter((k) => toPublicApiCategory(k) === pubCat)),
  ]),
);

export async function searchV1Ids(
  db: Db,
  opts: {
    mode: "selected" | "all";
    by: "timeline" | "published";
    category: PublicApiCategoryKey | null;
    terms: readonly string[];
    windowStartMs: number;
    nowMs: number;
    after: { a: number; i: string } | null;
    limit: number;
  },
): Promise<string[]> {
  const c = await syncCorpus(db);
  const compiled = unescapeLikeTerms(opts.terms).map(compileTerm);
  const allowedCategories = opts.category ? PUBLIC_CATEGORY_MAP.get(opts.category) ?? null : null;

  interface Candidate {
    id: string;
    sortMs: number;
  }
  const candidates: Candidate[] = [];

  for (const pub of c.pubs.values()) {
    const inScope = opts.mode === "selected" ? isSeatedAt(pub, opts.nowMs) : isListedAt(pub, opts.nowMs);
    if (!inScope) continue;
    if (allowedCategories && (!pub.category || !allowedCategories.has(pub.category))) continue;

    const sortMs = opts.by === "published"
      ? pub.publishedOrDiscoveredMs
      : opts.mode === "selected" ? pub.sortAtMs : pub.timelineAtMs;
    if (sortMs < opts.windowStartMs || sortMs > opts.nowMs) continue;
    if (opts.after) {
      if (sortMs > opts.after.a) continue;
      if (sortMs === opts.after.a && pub.id >= opts.after.i) continue;
    }

    const poolRow = c.pool.get(pub.id);
    const enTitle = usableEnglish(c, pub.titleZh);
    const enSummary = usableEnglish(c, pub.summaryZh);
    let matched = true;
    for (let k = 0; k < compiled.length; k++) {
      const term = compiled[k]!;
      const ok = hasSubstring(pub.searchTextBuf, pub.searchTextMask, term)
        || (poolRow !== undefined && poolRow.bodyBuf.length > 0 && hasWordBoundedSubstring(poolRow.bodyBuf, poolRow.bodyMask, term))
        || (enTitle !== null && hasSubstring(enTitle.enBuf, enTitle.enMask, term))
        || (enSummary !== null && hasSubstring(enSummary.enBuf, enSummary.enMask, term));
      if (!ok) {
        matched = false;
        break;
      }
    }
    if (matched) candidates.push({ id: pub.id, sortMs });
  }

  candidates.sort((a, b) =>
    b.sortMs !== a.sortMs ? b.sortMs - a.sortMs : (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));

  return candidates.slice(0, opts.limit).map((x) => x.id);
}
