// In-memory bit-sliced UTF-8 byte-gram search index synchronized against PostgreSQL snapshots and
// indexed watermarks. Preserves all 10 public search contracts: 1- and 2-character CJK/Latin substrings,
// Han-Latin splitting, asymmetrical body rules between /all (time vs relevance) and /api/v1/items,
// whole-company alias expansion, English copy lookup with instant withdrawal invalidation, virtual `now`
// clocks, and immediate visibility of direct SQL edits in test suites.
import { ENGLISH } from "@aihot/contracts/english";
import { CATEGORY_KEYS, toPublicApiCategory, type PublicApiCategoryKey } from "@aihot/contracts/taxonomy";
import type { TimelineFilters } from "@aihot/contracts/site";
import { sql, type Db } from "../db.ts";

import { deflateRawSync, inflateRawSync } from "node:zlib";
import { sha256 } from "../lib/ids.ts";
import { cacheNotifyEpoch, isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";

const EMPTY_BUF = Buffer.alloc(0);
let fullXorMaxPubs = 5_000;

export function setFullXorMaxPubsForTest(limit: number) {
  fullXorMaxPubs = limit;
}

class BitSlicedIndex {
  private readonly rows2: number;
  private readonly rows3: number;
  private readonly totalRows: number;
  private stride: number;
  private matrix: Uint32Array;
  private readonly freeSlots: number[] = [];
  nextSlot = 0;

  constructor(rows2: number, rows3: number) {
    this.rows2 = rows2;
    this.rows3 = rows3;
    this.totalRows = 256 + rows2 + rows3;
    this.stride = 0;
    this.matrix = new Uint32Array(0);
  }

  reset(capacity: number) {
    const stride = Math.ceil(capacity / 32);
    if (stride === this.stride) {
      this.matrix.fill(0);
    } else {
      this.stride = stride;
      this.matrix = new Uint32Array(this.totalRows * stride);
    }
    this.freeSlots.length = 0;
    this.nextSlot = 0;
  }

  allocSlot(): number {
    const recycled = this.freeSlots.pop();
    if (recycled !== undefined) return recycled;
    const slot = this.nextSlot++;
    if ((slot >>> 5) >= this.stride) this.grow();
    return slot;
  }

  freeSlot(slot: number) {
    this.clearSlot(slot);
    this.freeSlots.push(slot);
  }

  clearSlot(slot: number) {
    const w = slot >>> 5;
    const inv = ~(1 << (slot & 31));
    const stride = this.stride;
    const mat = this.matrix;
    const total = this.totalRows;
    for (let r = 0, off = w; r < total; r++, off += stride) {
      mat[off]! &= inv;
    }
  }

  private grow() {
    const oldStride = this.stride;
    const newStride = Math.max(1, oldStride * 2);
    const next = new Uint32Array(this.totalRows * newStride);
    for (let r = 0; r < this.totalRows; r++) {
      next.set(this.matrix.subarray(r * oldStride, (r + 1) * oldStride), r * newStride);
    }
    this.stride = newStride;
    this.matrix = next;
  }

  private hash2(b0: number, b1: number): number {
    return 256 + ((Math.imul(((b0 << 8) | b1) ^ 0x9e37, 0x9e3779b1) >>> 17) & (this.rows2 - 1));
  }

  private hash3(b0: number, b1: number, b2: number): number {
    return 256 + this.rows2 + ((Math.imul(((b0 << 16) | (b1 << 8) | b2) ^ 0x85ebca, 0x85ebca6b) >>> 16) & (this.rows3 - 1));
  }

  addBuffer(slot: number, buf: Buffer) {
    const len = buf.length;
    if (len === 0) return;
    const w = slot >>> 5;
    const bit = 1 << (slot & 31);
    const stride = this.stride;
    const mat = this.matrix;
    const rows2Mask = this.rows2 - 1;
    const rows3Mask = this.rows3 - 1;
    const base3 = 256 + this.rows2;

    let b0 = buf[0]!;
    mat[b0 * stride + w]! |= bit;
    if (len === 1) return;

    let b1 = buf[1]!;
    mat[b1 * stride + w]! |= bit;
    const r20 = 256 + ((Math.imul(((b0 << 8) | b1) ^ 0x9e37, 0x9e3779b1) >>> 17) & rows2Mask);
    mat[r20 * stride + w]! |= bit;

    for (let i = 2; i < len; i++) {
      const b2 = buf[i]!;
      mat[b2 * stride + w]! |= bit;
      const r2 = 256 + ((Math.imul(((b1 << 8) | b2) ^ 0x9e37, 0x9e3779b1) >>> 17) & rows2Mask);
      mat[r2 * stride + w]! |= bit;
      const r3 = base3 + ((Math.imul(((b0 << 16) | (b1 << 8) | b2) ^ 0x85ebca, 0x85ebca6b) >>> 16) & rows3Mask);
      mat[r3 * stride + w]! |= bit;
      b0 = b1;
      b1 = b2;
    }
  }

  get byteLength(): number {
    return this.matrix.byteLength;
  }

  activeWords(): number {
    return Math.ceil(this.nextSlot / 32);
  }

  rowsForTerm(buf: Buffer): number[] {
    const len = buf.length;
    if (len === 0) return [];
    if (len === 1) return [buf[0]!];
    if (len === 2) {
      const b0 = buf[0]!, b1 = buf[1]!;
      return b0 === b1 ? [b0, this.hash2(b0, b1)] : [b0, b1, this.hash2(b0, b1)];
    }
    const set = new Set<number>();
    set.add(this.hash2(buf[0]!, buf[1]!));
    set.add(this.hash2(buf[len - 2]!, buf[len - 1]!));
    const step = len > 18 ? Math.floor((len - 2) / 14) : 1;
    for (let i = 0; i <= len - 3; i += step) {
      set.add(this.hash3(buf[i]!, buf[i + 1]!, buf[i + 2]!));
    }
    set.add(this.hash3(buf[len - 3]!, buf[len - 2]!, buf[len - 1]!));
    return [...set];
  }

  matchRows(rows: readonly number[], words: number, out: Uint32Array) {
    if (words === 0) return;
    if (rows.length === 0) {
      out.fill(0xffffffff, 0, words);
      return;
    }
    const stride = this.stride;
    const mat = this.matrix;
    const firstOff = rows[0]! * stride;
    for (let w = 0; w < words; w++) out[w] = mat[firstOff + w]!;
    for (let i = 1; i < rows.length; i++) {
      const off = rows[i]! * stride;
      for (let w = 0; w < words; w++) out[w]! &= mat[off + w]!;
    }
    const rem = this.nextSlot & 31;
    if (rem !== 0) out[words - 1]! &= (1 << rem) - 1;
  }
}

interface TermCheck {
  buf: Buffer;
  asciiAlnum: boolean;
  docRows: number[];
  enRows: number[];
}

function isAsciiAlnumByte(b: number): boolean {
  return (b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x7a) || (b >= 0x41 && b <= 0x5a);
}

function hasSubstring(haystack: Buffer, term: TermCheck): boolean {
  return haystack.length >= term.buf.length && haystack.indexOf(term.buf) >= 0;
}

function hasWordBoundedSubstring(haystack: Buffer, term: TermCheck): boolean {
  if (!term.asciiAlnum) return hasSubstring(haystack, term);
  if (haystack.length < term.buf.length) return false;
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
  slot: number;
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
  titleLower: string;
  titleZhHash: string;
  summaryZhHash: string | null;
  searchTextBuf: Buffer;
  rowSig: bigint;
}

interface PoolEntry {
  directBuf: Buffer;
  bodyCompressed: Uint8Array;
  rowSig: bigint;
}

interface EnglishEntry {
  slot: number;
  zhHash: string;
  enBuf: Buffer;
  originalOf: string | null;
  rowSig: bigint;
}

interface Corpus {
  snap: string;
  windowSince: Date;
  docIndex: BitSlicedIndex;
  pubsBySlot: Array<PubMeta | undefined>;
  pubs: Map<string, PubMeta>;
  pubsByZhHash: Map<string, number | number[]>;
  pubsByEntityTag: Map<string, Set<number>>;
  pubXor: bigint;
  pubMaxAt: Date;
  pubMaxIso: string;
  recentPubSigs: Map<string, bigint>;
  recentPubXor: bigint;
  pool: Map<string, PoolEntry>;
  poolXor: bigint;
  blockedArticles: Map<string, bigint>;
  blockedXor: bigint;
  allowedOriginals: Set<string>;
  t1Sources: Set<string>;
  blocked: Set<string>;
  sourceCount: number;
  sourceXor: bigint;
  enIndex: BitSlicedIndex;
  enBySlot: Array<EnglishEntry | undefined>;
  enByHash: Map<string, EnglishEntry>;
  enXor: bigint;
  enMaxAt: Date;
  enMaxIso: string;
  englishCheckedAtMs: number;
  recentEnSigs: Map<string, bigint>;
  recentEnXor: bigint;
}

let corpus: Corpus | null = null;
const SAFETY_SYNC_MS = 60_000;
let dirtySeq = 0;
let corpusDirty = true;
let lastSyncedAtMs = 0;
let syncedWhileListening = false;
let syncedListenEpoch = -1;

registerLocalCacheInvalidator((scope) => {
  if (matchesCacheScope(scope, ["lists", "reports"])) {
    dirtySeq++;
    corpusDirty = true;
  }
});

export function resetSearchIndexForTest(): void {
  corpus = null;
  corpusDirty = true;
  dirtySeq++;
  lastSyncedAtMs = 0;
  syncedWhileListening = false;
  syncedListenEpoch = -1;
}

export function isSearchIndexDirtyForTest(): boolean {
  return corpusDirty;
}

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
  en: string | null;
  original_of: string | null;
  updated_at: Date;
  row_sig: string;
}

function addMapSlot(map: Map<string, Set<number>>, key: string, slot: number) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(slot);
}

function removeMapSlot(map: Map<string, Set<number>>, key: string, slot: number) {
  const set = map.get(key);
  if (!set) return;
  set.delete(slot);
  if (set.size === 0) map.delete(key);
}

function addHashSlot(map: Corpus["pubsByZhHash"], hash: string, slot: number) {
  const slots = map.get(hash);
  if (slots === undefined) map.set(hash, slot);
  else if (typeof slots === "number") map.set(hash, [slots, slot]);
  else slots.push(slot);
}

function removeHashSlot(map: Corpus["pubsByZhHash"], hash: string, slot: number) {
  const slots = map.get(hash);
  if (typeof slots === "number") {
    if (slots === slot) map.delete(hash);
  } else if (Array.isArray(slots)) {
    const idx = slots.indexOf(slot);
    if (idx >= 0) slots.splice(idx, 1);
    if (slots.length === 0) map.delete(hash);
    else if (slots.length === 1) map.set(hash, slots[0]!);
  }
}

function indexPoolFields(c: Corpus, pub: PubMeta, pool: PoolEntry, bodyBuf?: Buffer) {
  if (pool.directBuf !== pub.searchTextBuf) c.docIndex.addBuffer(pub.slot, pool.directBuf);
  if (pool.bodyCompressed.length) c.docIndex.addBuffer(pub.slot, bodyBuf ?? inflateRawSync(pool.bodyCompressed));
}

function indexPubSlot(c: Corpus, pub: PubMeta, bodyBuf?: Buffer) {
  c.docIndex.addBuffer(pub.slot, pub.searchTextBuf);
  c.docIndex.addBuffer(pub.slot, Buffer.from(pub.titleLower));
  const pool = c.pool.get(pub.id);
  if (pool) indexPoolFields(c, pub, pool, bodyBuf);
}

function registerPubLinks(c: Corpus, pub: PubMeta) {
  c.pubsBySlot[pub.slot] = pub;
  addHashSlot(c.pubsByZhHash, pub.titleZhHash, pub.slot);
  if (pub.summaryZhHash && pub.summaryZhHash !== pub.titleZhHash) addHashSlot(c.pubsByZhHash, pub.summaryZhHash, pub.slot);
  for (const tag of pub.tags) {
    if (tag.startsWith("entity:")) addMapSlot(c.pubsByEntityTag, tag, pub.slot);
  }
}

function unregisterPubLinks(c: Corpus, pub: PubMeta) {
  c.pubsBySlot[pub.slot] = undefined;
  removeHashSlot(c.pubsByZhHash, pub.titleZhHash, pub.slot);
  if (pub.summaryZhHash && pub.summaryZhHash !== pub.titleZhHash) removeHashSlot(c.pubsByZhHash, pub.summaryZhHash, pub.slot);
  for (const tag of pub.tags) {
    if (tag.startsWith("entity:")) removeMapSlot(c.pubsByEntityTag, tag, pub.slot);
  }
}

function retain(bytes: Buffer, pages?: BufferPages): Buffer {
  if (!bytes.length) return EMPTY_BUF;
  if (pages) return pages.append(bytes);
  // Delta replacements own their bytes, so transient zlib/UTF-8 slabs can be freed.
  const copy = Buffer.allocUnsafeSlow(bytes.length);
  bytes.copy(copy);
  return copy;
}

function toPubMeta(slot: number, r: PubRow, existingPool?: PoolEntry, pages?: BufferPages): PubMeta {
  const searchBuf = Buffer.from(r.search_text.toLowerCase());
  return {
    slot,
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
    visibleAfterMs: r.visible_after?.getTime() ?? (r.selected ? Infinity : -Infinity),
    titleLower: r.title.toLowerCase(),
    titleZhHash: sha256(r.title),
    summaryZhHash: r.summary ? sha256(r.summary) : null,
    searchTextBuf: existingPool?.directBuf.equals(searchBuf) ? existingPool.directBuf : retain(searchBuf, pages),
    rowSig: BigInt(r.row_sig),
  };
}

// Keep long-lived bootstrap bytes together, away from temporary UTF-8 buffers and zlib output.
class BufferPages {
  private page = EMPTY_BUF;
  private used = 0;

  append(bytes: Buffer): Buffer {
    if (this.used + bytes.length > this.page.length) {
      this.page = Buffer.allocUnsafeSlow(Math.max(64 * 1024, bytes.length));
      this.used = 0;
    }
    const start = this.used;
    this.page.set(bytes, start);
    this.used += bytes.length;
    return this.page.subarray(start, this.used);
  }
}

function toPoolEntry(r: PoolRow, bodyBuf: Buffer, pub?: PubMeta, pages?: BufferPages): PoolEntry {
  const directBuf = Buffer.from(r.direct.toLowerCase());
  const compressed = bodyBuf.length ? deflateRawSync(bodyBuf, { level: 1, chunkSize: 4096 }) : EMPTY_BUF;
  return {
    directBuf: pub?.searchTextBuf.equals(directBuf) ? pub.searchTextBuf : retain(directBuf, pages),
    bodyCompressed: retain(compressed, pages),
    rowSig: BigInt(r.row_sig),
  };
}

function toEnglishEntry(slot: number, r: EngRow & { en: string }, pages?: BufferPages): EnglishEntry {
  return {
    slot,
    zhHash: r.zh_hash,
    enBuf: retain(Buffer.from(r.en.toLowerCase()), pages),
    originalOf: r.original_of,
    rowSig: BigInt(r.row_sig),
  };
}

async function refreshAllowedOriginals(db: Db, c: Corpus) {
  if (!ENGLISH) return;
  const origSet = new Set<string>();
  for (const e of c.enByHash.values()) {
    if (e.originalOf) origSet.add(e.originalOf);
  }
  c.allowedOriginals.clear();
  if (origSet.size === 0) return;
  const rows = await db<{ article_id: string }[]>`
    SELECT article_id FROM publications
    WHERE article_id = ANY(${[...origSet]}::text[]) AND visibility <> 'withdrawn' AND NOT suppress_original`;
  for (const r of rows) c.allowedOriginals.add(r.article_id);
}

function addPub(c: Corpus, r: PubRow, pages: BufferPages) {
  const meta = toPubMeta(c.docIndex.allocSlot(), r, undefined, pages);
  c.pubs.set(meta.id, meta);
  registerPubLinks(c, meta);
  indexPubSlot(c, meta);
  c.pubXor ^= meta.rowSig;
  if (r.updated_at > c.pubMaxAt) {
    c.pubMaxAt = r.updated_at;
    c.pubMaxIso = c.pubMaxAt.toISOString();
  }
}

// Indexing and deflate both consume the bytes synchronously. One scratch buffer serves the stream.
function bodyEncoder() {
  let scratch = EMPTY_BUF;
  return (body: string) => {
    const text = body.toLowerCase();
    const size = Buffer.byteLength(text);
    if (size > scratch.length) scratch = Buffer.allocUnsafeSlow(Math.max(size, 16 * 1024));
    scratch.write(text, 0, size);
    return scratch.subarray(0, size);
  };
}

function addPool(c: Corpus, r: PoolRow, pages: BufferPages, encode: ReturnType<typeof bodyEncoder>) {
  const pub = c.pubs.get(r.article_id);
  const bodyBuf = encode(r.body);
  const pool = toPoolEntry(r, bodyBuf, pub, pages);
  if (pub) indexPoolFields(c, pub, pool, bodyBuf);
  c.pool.set(r.article_id, pool);
  c.poolXor ^= pool.rowSig;
}

async function loadAllPubsAndPool(db: Db, c: Corpus) {
  const [count] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM publications WHERE eligible OR selected`;
  const [latest] = await db<{ m: Date }[]>`SELECT updated_at AS m FROM publications ORDER BY updated_at DESC LIMIT 1`;
  c.docIndex.reset(count!.n);
  c.pubsBySlot.length = 0;
  c.pubs.clear();
  c.pubsByZhHash.clear();
  c.pubsByEntityTag.clear();
  c.pool.clear();
  c.pubXor = c.poolXor = 0n;
  c.pubMaxAt = latest?.m ?? new Date(0);
  c.pubMaxIso = latest?.m.toISOString() ?? "";

  const pages = new BufferPages();
  let after = "";
  for (;;) {
    const rows = await db<PubRow[]>`
      SELECT article_id, source_id, visibility, eligible, selected, seat, channel, category, tags, score,
             timeline_at, sort_at, coalesce(published_at, discovered_at) AS pub_or_disc, visible_after,
             title, summary, search_text, updated_at,
             hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
      FROM publications WHERE (eligible OR selected) AND article_id > ${after} ORDER BY article_id LIMIT 2000`;
    for (const row of rows) addPub(c, row, pages);
    if (rows.length < 2000) break;
    after = rows[rows.length - 1]!.article_id;
  }
  after = "";
  const encode = bodyEncoder();
  for (;;) {
    const result = await db<PoolRow[]>`
      SELECT article_id, direct, body, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
      FROM pool_search WHERE article_id > ${after} ORDER BY article_id LIMIT 2000`.forEach(row => {
        addPool(c, row, pages, encode);
        after = row.article_id;
      });
    if (result.count < 2000) break;
  }
  await refreshRecentPubWindow(db, c);
}

async function refreshRecentPubWindow(db: Db, c: Corpus) {
  const rows = await db<{ article_id: string; row_sig: string }[]>`
    SELECT article_id, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
    FROM publications WHERE updated_at >= ${c.windowSince}`;
  c.recentPubSigs.clear();
  let xor = 0n;
  for (const r of rows) {
    const sig = BigInt(r.row_sig);
    c.recentPubSigs.set(r.article_id, sig);
    xor ^= sig;
  }
  c.recentPubXor = xor;
}

async function refreshRecentEnWindow(db: Db, c: Corpus) {
  if (!ENGLISH) return;
  const rows = await db<{ zh_hash: string; row_sig: string }[]>`
    SELECT zh_hash, hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
    FROM english_copy WHERE en IS NOT NULL AND updated_at >= ${c.windowSince}`;
  c.recentEnSigs.clear();
  let xor = 0n;
  for (const r of rows) {
    const sig = BigInt(r.row_sig);
    c.recentEnSigs.set(r.zh_hash, sig);
    xor ^= sig;
  }
  c.recentEnXor = xor;
}

async function loadAllBlocked(db: Db, c: Corpus): Promise<string[]> {
  const rows = await db<{ article_id: string; row_sig: string }[]>`
    SELECT article_id, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
    FROM publications WHERE visibility = 'withdrawn' OR suppress_original`;
  const next = new Map<string, bigint>();
  let xor = 0n;
  const changedIds: string[] = [];
  for (const r of rows) {
    const sig = BigInt(r.row_sig);
    next.set(r.article_id, sig);
    xor ^= sig;
    // Original restrictions and withdrawal can change independently while the row remains in this set.
    if (c.blockedArticles.get(r.article_id) !== sig) changedIds.push(r.article_id);
  }
  for (const id of c.blockedArticles.keys()) {
    if (!next.has(id)) changedIds.push(id);
  }
  c.blockedArticles = next;
  c.blockedXor = xor;
  return changedIds;
}

// Source restrictions and withdrawn original articles have independent identities.
const relevantSource = sql`(tier = 'T1' OR participation_mode <> 'editorial')`;
const sourceSignature = sql`hashtextextended(id || ':' || tier || ':' || participation_mode, 0)`;

async function loadSourceScope(db: Db, c: Corpus) {
  const rows = await db<{ id: string; tier: string; participation_mode: string; row_sig: string }[]>`
    SELECT id, tier, participation_mode, ${sourceSignature}::text AS row_sig FROM sources WHERE ${relevantSource}`;
  c.t1Sources.clear();
  c.blocked.clear();
  c.sourceCount = rows.length;
  c.sourceXor = 0n;
  for (const r of rows) {
    if (r.tier === "T1") c.t1Sources.add(r.id);
    if (r.participation_mode !== "editorial") c.blocked.add(r.id);
    c.sourceXor ^= BigInt(r.row_sig);
  }
}

function addEnglish(c: Corpus, r: EngRow & { en: string }, pages: BufferPages) {
  const slot = c.enIndex.allocSlot();
  const entry = toEnglishEntry(slot, r, pages);
  c.enBySlot[slot] = entry;
  c.enByHash.set(r.zh_hash, entry);
  c.enIndex.addBuffer(slot, entry.enBuf);
  c.enXor ^= entry.rowSig;
  if (r.updated_at > c.enMaxAt) c.enMaxAt = r.updated_at;
}

async function loadAllEnglish(db: Db, c: Corpus) {
  if (!ENGLISH) return;
  const [count] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM english_copy WHERE en IS NOT NULL`;
  c.enIndex.reset(count!.n);
  c.enBySlot.length = 0;
  c.enByHash.clear();
  c.enXor = 0n;
  c.enMaxAt = new Date(0);
  const pages = new BufferPages();
  let after = "";
  for (;;) {
    const rows = await db<Array<EngRow & { en: string }>>`
      SELECT zh_hash, en, original_of, updated_at,
             hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
      FROM english_copy WHERE en IS NOT NULL AND zh_hash > ${after} ORDER BY zh_hash LIMIT 5000`;
    for (const row of rows) addEnglish(c, row, pages);
    if (rows.length < 5000) break;
    after = rows[rows.length - 1]!.zh_hash;
  }
  c.enMaxIso = c.enByHash.size ? c.enMaxAt.toISOString() : "";
  await refreshRecentEnWindow(db, c);
  await refreshAllowedOriginals(db, c);
  c.englishCheckedAtMs = Date.now();
}

async function applyPubAndPoolIds(tx: Db, c: Corpus, ids: string[]) {
  if (ids.length === 0) return;
  const [deltaPubs, deltaPools] = await Promise.all([
    tx<PubRow[]>`
      SELECT article_id, source_id, visibility, eligible, selected, seat, channel, category, tags, score,
             timeline_at, sort_at, coalesce(published_at, discovered_at) AS pub_or_disc, visible_after,
             title, summary, search_text, updated_at,
             hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
      FROM publications WHERE article_id = ANY(${ids}::text[])`,
    tx<PoolRow[]>`
      SELECT article_id, direct, body, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
      FROM pool_search WHERE article_id = ANY(${ids}::text[])`,
  ]);
  const pubMap = new Map(deltaPubs.map((r) => [r.article_id, r]));
  const poolMap = new Map(deltaPools.map((r) => [r.article_id, r]));

  for (const id of ids) {
    const prevPool = c.pool.get(id);
    if (prevPool) {
      c.poolXor ^= prevPool.rowSig;
      c.pool.delete(id);
    }
    const prevPub = c.pubs.get(id);
    const nextPubRow = pubMap.get(id);
    const keepPub = Boolean(nextPubRow && (nextPubRow.eligible || nextPubRow.selected));

    const nextPoolRow = poolMap.get(id);
    const bodyBuf = nextPoolRow?.body ? Buffer.from(nextPoolRow.body.toLowerCase()) : EMPTY_BUF;
    if (nextPoolRow) {
      const nextPool = toPoolEntry(nextPoolRow, bodyBuf);
      c.pool.set(id, nextPool);
      c.poolXor ^= nextPool.rowSig;
    }

    if (prevPub && !keepPub) {
      c.pubXor ^= prevPub.rowSig;
      unregisterPubLinks(c, prevPub);
      c.docIndex.freeSlot(prevPub.slot);
      c.pubs.delete(id);
    } else if (keepPub && nextPubRow) {
      const slot = prevPub ? prevPub.slot : c.docIndex.allocSlot();
      if (prevPub) {
        c.pubXor ^= prevPub.rowSig;
        unregisterPubLinks(c, prevPub);
        c.docIndex.clearSlot(slot);
      }
      const nextPub = toPubMeta(slot, nextPubRow, c.pool.get(id));
      c.pubs.set(id, nextPub);
      registerPubLinks(c, nextPub);
      indexPubSlot(c, nextPub, bodyBuf);
      c.pubXor ^= nextPub.rowSig;
      if (nextPubRow.updated_at > c.pubMaxAt) {
        c.pubMaxAt = nextPubRow.updated_at;
        c.pubMaxIso = c.pubMaxAt.toISOString();
      }
    }
  }
}

function emptyCorpus(windowSince: Date): Corpus {
  return {
    snap: "",
    windowSince,
    docIndex: new BitSlicedIndex(1024, 4096),
    pubsBySlot: [],
    pubs: new Map(),
    pubsByZhHash: new Map(),
    pubsByEntityTag: new Map(),
    pubXor: 0n,
    pubMaxAt: new Date(0),
    pubMaxIso: "",
    recentPubSigs: new Map(),
    recentPubXor: 0n,
    pool: new Map(),
    poolXor: 0n,
    blockedArticles: new Map(),
    blockedXor: 0n,
    allowedOriginals: new Set(),
    t1Sources: new Set(),
    blocked: new Set(),
    sourceCount: 0,
    sourceXor: 0n,
    enIndex: new BitSlicedIndex(512, 1024),
    enBySlot: [],
    enByHash: new Map(),
    enXor: 0n,
    enMaxAt: new Date(0),
    enMaxIso: "",
    englishCheckedAtMs: 0,
    recentEnSigs: new Map(),
    recentEnXor: 0n,
  };
}

async function syncInSnapshot(tx: Db): Promise<Corpus> {
  const [snapRow] = await tx<{ snap: string; db_now: Date }[]>`
    SELECT pg_current_snapshot()::text AS snap, now() AS db_now, (SELECT 1 FROM pool_search LIMIT 1) AS probe`;
  const snap = snapRow!.snap;
  if (corpus && corpus.snap === snap) return corpus;

  if (!corpus) {
    const fresh = emptyCorpus(new Date(snapRow!.db_now.getTime() - 15 * 60_000));
    await loadAllPubsAndPool(tx, fresh);
    await loadAllBlocked(tx, fresh);
    await loadSourceScope(tx, fresh);
    await loadAllEnglish(tx, fresh);
    fresh.snap = snap;
    corpus = fresh;
    return fresh;
  }

  const c = corpus;
  try {
    if (c.pubs.size > fullXorMaxPubs) {
      // Production fast-path (~1 ms): fixed-anchor rolling 15-minute window tuple-XOR + max watermarks + article/source signatures.
      // Catches out-of-order transaction_timestamp() commits, same-microsecond updates, revocations, and raw withdrawals.
      const [wm] = await tx<{
        pub_max: Date | null;
        rpub_n: number;
        rpub_xor: string;
        blk_n: number;
        blk_xor: string;
        source_n: number;
        source_xor: string;
        en_max: Date | null;
        ren_n: number;
        ren_xor: string;
      }[]>`
        SELECT
          (SELECT updated_at FROM publications ORDER BY updated_at DESC LIMIT 1) AS pub_max,
          (SELECT count(*)::int FROM publications WHERE updated_at >= ${c.windowSince}) AS rpub_n,
          (SELECT coalesce(bit_xor(hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM publications WHERE updated_at >= ${c.windowSince}) AS rpub_xor,
          (SELECT count(*)::int FROM publications WHERE visibility = 'withdrawn' OR suppress_original) AS blk_n,
          (SELECT coalesce(bit_xor(hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM publications WHERE visibility = 'withdrawn' OR suppress_original) AS blk_xor,
          (SELECT count(*)::int FROM sources WHERE ${relevantSource}) AS source_n,
          (SELECT coalesce(bit_xor(${sourceSignature}), 0)::text FROM sources WHERE ${relevantSource}) AS source_xor,
          ${ENGLISH ? tx`(SELECT updated_at FROM english_copy WHERE en IS NOT NULL ORDER BY updated_at DESC LIMIT 1)` : tx`NULL::timestamptz`} AS en_max,
          ${ENGLISH ? tx`(SELECT count(*)::int FROM english_copy WHERE en IS NOT NULL AND updated_at >= ${c.windowSince})` : tx`0`} AS ren_n,
          ${ENGLISH ? tx`(SELECT coalesce(bit_xor(hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM english_copy WHERE en IS NOT NULL AND updated_at >= ${c.windowSince})` : tx`'0'`} AS ren_xor`;

      const pubMaxIso = wm?.pub_max ? wm.pub_max.toISOString() : "";
      const enMaxIso = wm?.en_max ? wm.en_max.toISOString() : "";
      const rpubChanged = wm!.rpub_n !== c.recentPubSigs.size || BigInt(wm!.rpub_xor) !== c.recentPubXor;
      const pubMaxChanged = pubMaxIso !== c.pubMaxIso;
      const blockedChanged = c.blockedArticles.size !== wm!.blk_n || c.blockedXor !== BigInt(wm!.blk_xor);
      const sourcesChanged = c.sourceCount !== wm!.source_n || c.sourceXor !== BigInt(wm!.source_xor);

      let reloadedAllPubs = false;
      const touchedPubIds = new Set<string>();
      if (rpubChanged) {
        const recentRows = await tx<{ article_id: string; row_sig: string }[]>`
          SELECT article_id, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
          FROM publications WHERE updated_at >= ${c.windowSince}`;
        if (recentRows.length >= 5_000) {
          await loadAllPubsAndPool(tx, c);
          reloadedAllPubs = true;
        } else {
          const prevSigs = c.recentPubSigs;
          const nextSigs = new Map<string, bigint>();
          let xor = 0n;
          for (const r of recentRows) {
            const sig = BigInt(r.row_sig);
            nextSigs.set(r.article_id, sig);
            xor ^= sig;
            if (prevSigs.get(r.article_id) !== sig) touchedPubIds.add(r.article_id);
            prevSigs.delete(r.article_id);
          }
          for (const removedId of prevSigs.keys()) touchedPubIds.add(removedId);
          c.recentPubSigs = nextSigs;
          c.recentPubXor = xor;
        }
      }
      if (!reloadedAllPubs && pubMaxChanged && touchedPubIds.size === 0) {
        const since = new Date(Math.max(0, c.pubMaxAt.getTime() - 5_000));
        const changed = await tx<{ article_id: string }[]>`
          SELECT article_id FROM publications WHERE updated_at >= ${since}`;
        if (changed.length >= 5_000) {
          await loadAllPubsAndPool(tx, c);
          reloadedAllPubs = true;
        } else {
          for (const r of changed) touchedPubIds.add(r.article_id);
        }
      }
      if (blockedChanged) {
        const diffIds = await loadAllBlocked(tx, c);
        if (!reloadedAllPubs) {
          for (const id of diffIds) touchedPubIds.add(id);
        }
      }
      if (!reloadedAllPubs && touchedPubIds.size > 0) {
        await applyPubAndPoolIds(tx, c, [...touchedPubIds]);
      }
      if (wm?.pub_max) {
        c.pubMaxAt = wm.pub_max;
        c.pubMaxIso = pubMaxIso;
      }
      if (sourcesChanged) await loadSourceScope(tx, c);

      if (ENGLISH) {
        const renChanged = wm!.ren_n !== c.recentEnSigs.size || BigInt(wm!.ren_xor) !== c.recentEnXor;
        let needAllowedRefresh = blockedChanged || reloadedAllPubs || touchedPubIds.size > 0;
        if (renChanged || enMaxIso !== c.enMaxIso) {
          const since = renChanged ? c.windowSince : new Date(Math.max(0, c.enMaxAt.getTime() - 5_000));
          const deltaEn = await tx<Array<EngRow & { en: string }>>`
            SELECT zh_hash, en, original_of, updated_at,
                   hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
            FROM english_copy WHERE en IS NOT NULL AND updated_at >= ${since} LIMIT 5000`;
          if (deltaEn.length >= 5_000) {
            await loadAllEnglish(tx, c);
            needAllowedRefresh = false;
          } else {
            const prevEnSigs = renChanged ? new Map(c.recentEnSigs) : null;
            const nextEnSigs = renChanged ? new Map<string, bigint>() : null;
            let nextEnXor = 0n;
            for (const r of deltaEn) {
              const sig = BigInt(r.row_sig);
              if (nextEnSigs) {
                nextEnSigs.set(r.zh_hash, sig);
                nextEnXor ^= sig;
              }
              if (prevEnSigs) {
                const oldSig = prevEnSigs.get(r.zh_hash);
                prevEnSigs.delete(r.zh_hash);
                if (oldSig === sig) continue;
              }
              const prev = c.enByHash.get(r.zh_hash);
              const slot = prev ? prev.slot : c.enIndex.allocSlot();
              if (prev) {
                c.enXor ^= prev.rowSig;
                c.enIndex.clearSlot(slot);
              }
              const next = toEnglishEntry(slot, r);
              c.enBySlot[slot] = next;
              c.enByHash.set(r.zh_hash, next);
              c.enIndex.addBuffer(slot, next.enBuf);
              c.enXor ^= next.rowSig;
              if (r.original_of) needAllowedRefresh = true;
              if (r.updated_at > c.enMaxAt) {
                c.enMaxAt = r.updated_at;
                c.enMaxIso = c.enMaxAt.toISOString();
              }
            }
            if (prevEnSigs && nextEnSigs) {
              for (const removedHash of prevEnSigs.keys()) {
                const prev = c.enByHash.get(removedHash);
                if (prev) {
                  c.enXor ^= prev.rowSig;
                  c.enIndex.freeSlot(prev.slot);
                  c.enBySlot[prev.slot] = undefined;
                  c.enByHash.delete(removedHash);
                }
              }
              c.recentEnSigs = nextEnSigs;
              c.recentEnXor = nextEnXor;
            }
          }
        }
        if (wm?.en_max) {
          c.enMaxAt = wm.en_max;
          c.enMaxIso = enMaxIso;
        }
        // A deleted (or nulled) old translation can leave both the recent window and max timestamp unchanged.
        if (isCacheNotifyConnected() && Date.now() - c.englishCheckedAtMs >= SAFETY_SYNC_MS) {
          const [audit] = await tx<{ n: number; sig: string }[]>`
            SELECT count(*)::int AS n, coalesce(bit_xor(hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text AS sig
            FROM english_copy WHERE en IS NOT NULL`;
          if (audit!.n !== c.enByHash.size || BigInt(audit!.sig) !== c.enXor) {
            await loadAllEnglish(tx, c);
            needAllowedRefresh = false;
          }
          c.englishCheckedAtMs = Date.now();
        }
        if (needAllowedRefresh) await refreshAllowedOriginals(tx, c);
      }

      if (snapRow!.db_now.getTime() - c.windowSince.getTime() > 30 * 60_000) {
        c.windowSince = new Date(snapRow!.db_now.getTime() - 15 * 60_000);
        await Promise.all([refreshRecentPubWindow(tx, c), refreshRecentEnWindow(tx, c)]);
      }

      c.snap = snap;
      return c;
    }

    // Small-corpus verification (<5,000 rows, e.g. test suites): exact tuple-XOR catches direct SQL test mutations.
    const [sigs] = await tx<{
      pub_n: number; pub_xor: string;
      pool_n: number; pool_xor: string;
      blk_n: number; blk_xor: string;
      source_n: number; source_xor: string;
      en_n: number; en_xor: string;
    }[]>`
      SELECT
        (SELECT count(*)::int FROM publications WHERE eligible OR selected) AS pub_n,
        (SELECT coalesce(bit_xor(hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM publications WHERE eligible OR selected) AS pub_xor,
        (SELECT count(*)::int FROM pool_search) AS pool_n,
        (SELECT coalesce(bit_xor(hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM pool_search) AS pool_xor,
        (SELECT count(*)::int FROM publications WHERE visibility = 'withdrawn' OR suppress_original) AS blk_n,
        (SELECT coalesce(bit_xor(hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM publications WHERE visibility = 'withdrawn' OR suppress_original) AS blk_xor,
        (SELECT count(*)::int FROM sources WHERE ${relevantSource}) AS source_n,
        (SELECT coalesce(bit_xor(${sourceSignature}), 0)::text FROM sources WHERE ${relevantSource}) AS source_xor,
        ${ENGLISH ? tx`(SELECT count(*)::int FROM english_copy WHERE en IS NOT NULL)` : tx`0`} AS en_n,
        ${ENGLISH ? tx`(SELECT coalesce(bit_xor(hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM english_copy WHERE en IS NOT NULL)` : tx`'0'`} AS en_xor`;

    const targetPubXor = BigInt(sigs!.pub_xor);
    const targetPoolXor = BigInt(sigs!.pool_xor);
    const targetBlkXor = BigInt(sigs!.blk_xor);
    const targetSourceXor = BigInt(sigs!.source_xor);
    const targetEnXor = BigInt(sigs!.en_xor);

    let pubsTouched = false;
    if (c.pubs.size !== sigs!.pub_n || c.pubXor !== targetPubXor || c.pool.size !== sigs!.pool_n || c.poolXor !== targetPoolXor) {
      const since = new Date(Math.max(0, c.pubMaxAt.getTime() - 2_000));
      const changed = await tx<{ article_id: string }[]>`
        SELECT article_id FROM publications WHERE updated_at >= ${since}`;
      if (changed.length > 0 && changed.length < 2_000) {
        await applyPubAndPoolIds(tx, c, changed.map((r) => r.article_id));
        await refreshRecentPubWindow(tx, c);
      }
      if (c.pubs.size !== sigs!.pub_n || c.pubXor !== targetPubXor || c.pool.size !== sigs!.pool_n || c.poolXor !== targetPoolXor) {
        await loadAllPubsAndPool(tx, c);
      }
      pubsTouched = true;
    }

    const blockedChanged = c.blockedArticles.size !== sigs!.blk_n || c.blockedXor !== targetBlkXor;
    if (blockedChanged) await loadAllBlocked(tx, c);
    if (c.sourceCount !== sigs!.source_n || c.sourceXor !== targetSourceXor) await loadSourceScope(tx, c);

    if (ENGLISH) {
      if (c.enByHash.size !== sigs!.en_n || c.enXor !== targetEnXor) {
        await loadAllEnglish(tx, c);
      } else if (blockedChanged || pubsTouched) {
        await refreshAllowedOriginals(tx, c);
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
  while (syncing) await syncing.catch(() => {});
  const connected = isCacheNotifyConnected();
  const epoch = cacheNotifyEpoch();
  if (db === sql && corpus && connected && corpus.pubs.size > fullXorMaxPubs
      && syncedWhileListening && syncedListenEpoch === epoch && !corpusDirty && Date.now() - lastSyncedAtMs < SAFETY_SYNC_MS) return corpus;

  const seqBefore = dirtySeq;
  syncing = (async () => {
    // Small corpora and disconnected readers check for commits on every search.
    if (corpus && (!connected || corpus.pubs.size <= fullXorMaxPubs)) {
      const [fast] = await db.unsafe<{ snap: string }[]>(
        "SELECT pg_current_snapshot()::text AS snap, (SELECT 1 FROM pool_search LIMIT 1) AS probe",
      );
      if (corpus.snap === fast!.snap) return corpus;
    }
    return db === sql ? sql.begin("isolation level repeatable read read only", tx => syncInSnapshot(tx)) : syncInSnapshot(db);
  })().then((result) => {
    lastSyncedAtMs = Date.now();
    syncedWhileListening = db === sql && connected;
    syncedListenEpoch = epoch;
    if (dirtySeq === seqBefore) corpusDirty = false;
    return result;
  }, (error: unknown) => {
    corpus = null;
    corpusDirty = true;
    throw error;
  }).finally(() => { syncing = null; });
  return syncing;
}

function usableEnglish(c: Corpus, hash: string | null): EnglishEntry | null {
  if (!ENGLISH || !hash) return null;
  const entry = c.enByHash.get(hash);
  if (!entry) return null;
  if (entry.originalOf !== null && !c.allowedOriginals.has(entry.originalOf)) return null;
  return entry;
}

function compileTerms(c: Corpus, rawTerms: readonly string[]): TermCheck[] {
  return rawTerms.map((rawTerm) => {
    const buf = Buffer.from(rawTerm, "utf8");
    return {
      buf,
      asciiAlnum: /^[a-z0-9]+$/.test(rawTerm),
      docRows: c.docIndex.rowsForTerm(buf),
      enRows: ENGLISH ? c.enIndex.rowsForTerm(buf) : [],
    };
  });
}

function candidatePubs(c: Corpus, compiled: readonly TermCheck[], entityTag: string | null): PubMeta[] {
  const docWords = c.docIndex.activeWords();
  if (docWords === 0) return [];

  const finalMask = new Uint32Array(docWords);
  finalMask.fill(0xffffffff);
  const rem = c.docIndex.nextSlot & 31;
  if (rem !== 0) finalMask[docWords - 1]! &= (1 << rem) - 1;

  const termMask = new Uint32Array(docWords);
  const enWords = ENGLISH ? c.enIndex.activeWords() : 0;
  const enMask = enWords > 0 ? new Uint32Array(enWords) : null;

  for (let k = 0; k < compiled.length; k++) {
    const term = compiled[k]!;
    c.docIndex.matchRows(term.docRows, docWords, termMask);

    if (ENGLISH && enMask && enWords > 0) {
      c.enIndex.matchRows(term.enRows, enWords, enMask);
      for (let ew = 0; ew < enWords; ew++) {
        let bits = enMask[ew]!;
        while (bits !== 0) {
          const tz = 31 - Math.clz32(bits & -bits);
          const enSlot = (ew << 5) + tz;
          bits &= bits - 1;
          const entry = c.enBySlot[enSlot];
          if (!entry) continue;
          if (entry.originalOf !== null && !c.allowedOriginals.has(entry.originalOf)) continue;
          if (!hasSubstring(entry.enBuf, term)) continue;
          const pubSlots = c.pubsByZhHash.get(entry.zhHash);
          if (typeof pubSlots === "number") termMask[pubSlots >>> 5]! |= 1 << (pubSlots & 31);
          else if (pubSlots) {
            for (const ps of pubSlots) termMask[ps >>> 5]! |= 1 << (ps & 31);
          }
        }
      }
    }

    for (let w = 0; w < docWords; w++) finalMask[w]! &= termMask[w]!;
  }

  if (entityTag !== null) {
    const tagSlots = c.pubsByEntityTag.get(entityTag);
    if (tagSlots) {
      for (const ps of tagSlots) finalMask[ps >>> 5]! |= 1 << (ps & 31);
    }
  }

  return pubsFromMask(c, finalMask);
}

function pubsFromMask(c: Corpus, mask: Uint32Array): PubMeta[] {
  const out: PubMeta[] = [];
  for (let w = 0; w < mask.length; w++) {
    let bits = mask[w]!;
    while (bits !== 0) {
      const tz = 31 - Math.clz32(bits & -bits);
      const slot = (w << 5) + tz;
      bits &= bits - 1;
      const pub = c.pubsBySlot[slot];
      if (pub) out.push(pub);
    }
  }
  return out;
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

/** Listed reports whose own search text contains all terms, newest first. */
export async function searchListedBySubstrings(
  db: Db, opts: { tokens: readonly string[]; compactKey?: string; now?: Date; limit?: number },
): Promise<string[]> {
  const tokens = opts.tokens.filter(Boolean).map(token => Buffer.from(token.toLowerCase()));
  if (!tokens.length || (opts.limit !== undefined && opts.limit <= 0)) return [];
  const nowMs = opts.now?.getTime() ?? Date.now();
  const c = await syncCorpus(db);
  const mask = new Uint32Array(c.docIndex.activeWords());
  const rows = tokens.flatMap(token => c.docIndex.rowsForTerm(token));
  c.docIndex.matchRows(rows, mask.length, mask);

  // Include the typographic hyphens accepted in linked names as well as ASCII separators.
  const compact = (text: string) => text.replace(/[\s._\u2010-\u2013-]+/g, "");
  const key = opts.compactKey?.toLowerCase();
  return pubsFromMask(c, mask)
    .filter(pub => isListedAt(pub, nowMs) && !c.blocked.has(pub.sourceId)
      && tokens.every(token => pub.searchTextBuf.includes(token))
      && (!key || compact(pub.searchTextBuf.toString("utf8")).includes(key)))
    .sort((a, b) => b.timelineAtMs - a.timelineAtMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .slice(0, opts.limit ?? 2000).map(pub => pub.id);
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
  return searchPoolCorpus(await syncCorpus(db), opts);
}

function searchPoolCorpus(c: Corpus, opts: Parameters<typeof searchPoolIds>[1]) {
  const compiled = compileTerms(c, opts.terms);
  const nowMs = opts.now.getTime();
  const candidates = candidatePubs(c, compiled, opts.entityTag);

  if (opts.tab === "time") {
    candidates.sort((a, b) =>
      b.timelineAtMs !== a.timelineAtMs ? b.timelineAtMs - a.timelineAtMs : (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));

    const ids: string[] = [];
    let total = 0;
    const needEnd = opts.offset + opts.limit;
    for (let i = 0; i < candidates.length; i++) {
      const pub = candidates[i]!;
      if (!isListedAt(pub, nowMs) || !matchesTimelineFilters(c, pub, opts.filters)) continue;
      const hasSubject = opts.entityTag !== null && pub.tags.includes(opts.entityTag);
      const poolRow = c.pool.get(pub.id);

      let pageHit = hasSubject;
      let countHit = hasSubject;
      if (!hasSubject) {
        const enTitle = usableEnglish(c, pub.titleZhHash);
        const enSummary = usableEnglish(c, pub.summaryZhHash);
        pageHit = true;
        for (let k = 0; k < compiled.length; k++) {
          const term = compiled[k]!;
          const inPub = hasSubstring(pub.searchTextBuf, term)
            || (enTitle !== null && hasSubstring(enTitle.enBuf, term))
            || (enSummary !== null && hasSubstring(enSummary.enBuf, term));
          if (!inPub) { pageHit = false; break; }
        }
        if (poolRow) {
          if (poolRow.directBuf === pub.searchTextBuf) {
            countHit = pageHit;
          } else {
            countHit = true;
            for (let k = 0; k < compiled.length; k++) {
              const term = compiled[k]!;
              const inPool = hasSubstring(poolRow.directBuf, term)
                || (enTitle !== null && hasSubstring(enTitle.enBuf, term))
                || (enSummary !== null && hasSubstring(enSummary.enBuf, term));
              if (!inPool) { countHit = false; break; }
            }
          }
        } else {
          countHit = false;
        }
      }

      if (pageHit && ids.length < needEnd) ids.push(pub.id);
      if (countHit && total < opts.cap) total += 1;
      if (ids.length >= needEnd && total >= opts.cap) break;
    }
    return { ids: ids.slice(opts.offset, opts.offset + opts.limit), total };
  }

  interface Scored {
    id: string;
    rel: number;
    tie: number;
    timelineAtMs: number;
  }
  const scored: Scored[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const pub = candidates[i]!;
    if (!isListedAt(pub, nowMs) || !matchesTimelineFilters(c, pub, opts.filters)) continue;
    const poolRow = c.pool.get(pub.id);
    const hasSubject = opts.entityTag !== null && pub.tags.includes(opts.entityTag);
    if (!poolRow && !hasSubject) continue;

    const enTitle = usableEnglish(c, pub.titleZhHash);
    const enSummary = usableEnglish(c, pub.summaryZhHash);

    let allMatched = Boolean(poolRow);
    let partScore = 0;
    if (poolRow) {
      let body: Buffer | undefined;
      for (let k = 0; k < compiled.length; k++) {
        const term = compiled[k]!;
        const inDirect = hasSubstring(poolRow.directBuf, term)
          || (enTitle !== null && hasSubstring(enTitle.enBuf, term))
          || (enSummary !== null && hasSubstring(enSummary.enBuf, term));
        const inBody = poolRow.bodyCompressed.length > 0 && hasSubstring(body ??= inflateRawSync(poolRow.bodyCompressed), term);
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

    const titleLowerBuf = Buffer.from(pub.titleLower);
    let titleScore = 0;
    for (let k = 0; k < compiled.length; k++) {
      const term = compiled[k]!;
      const inTitle = hasSubstring(titleLowerBuf, term)
        || (enTitle !== null && hasSubstring(enTitle.enBuf, term));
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
  return searchV1Corpus(await syncCorpus(db), opts);
}

function searchV1Corpus(c: Corpus, opts: Parameters<typeof searchV1Ids>[1]) {
  const compiled = compileTerms(c, opts.terms);
  const allowedCategories = opts.category ? PUBLIC_CATEGORY_MAP.get(opts.category) ?? null : null;
  const rawCandidates = candidatePubs(c, compiled, null);

  interface Candidate {
    id: string;
    sortMs: number;
  }
  const candidates: Candidate[] = [];

  for (let i = 0; i < rawCandidates.length; i++) {
    const pub = rawCandidates[i]!;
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
    const enTitle = usableEnglish(c, pub.titleZhHash);
    const enSummary = usableEnglish(c, pub.summaryZhHash);
    let body: Buffer | undefined;
    let matched = true;
    for (let k = 0; k < compiled.length; k++) {
      const term = compiled[k]!;
      const ok = hasSubstring(pub.searchTextBuf, term)
        || (enTitle !== null && hasSubstring(enTitle.enBuf, term))
        || (enSummary !== null && hasSubstring(enSummary.enBuf, term))
        || (poolRow && poolRow.bodyCompressed.length > 0 && hasWordBoundedSubstring(body ??= inflateRawSync(poolRow.bodyCompressed), term));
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

// The uncompressed benchmark uses the identical byte-gram matrix.
export { BitSlicedIndex as BitSlicedIndexForTest, removeHashSlot as removeHashSlotForTest };

/** Build the same resident index from streamed fixtures, without a PostgreSQL connection. */
export async function createCorpusFromRowsForTest(count: number, pubs: Iterable<PubRow> | AsyncIterable<PubRow>, pool: Iterable<PoolRow> | AsyncIterable<PoolRow>,
  english: Iterable<EngRow & { en: string }> = [], allowedOriginals: Iterable<string> = []) {
  const c = emptyCorpus(new Date(0));
  c.docIndex.reset(count);
  const pages = new BufferPages();
  for await (const row of pubs) if (row.eligible || row.selected) addPub(c, row, pages);
  const encode = bodyEncoder();
  for await (const row of pool) addPool(c, row, pages, encode);
  for (const row of english) addEnglish(c, row, pages);
  c.allowedOriginals = new Set(allowedOriginals);
  return {
    pool: (opts: Parameters<typeof searchPoolIds>[1]) => searchPoolCorpus(c, opts),
    v1: (opts: Parameters<typeof searchV1Ids>[1]) => searchV1Corpus(c, opts),
    storedBytes() {
      let bytes = c.docIndex.byteLength + c.enIndex.byteLength;
      const pages = new Set<ArrayBufferLike>();
      for (const pub of c.pubs.values()) {
        bytes += pub.titleLower.length * (/[^\u0000-\u00ff]/.test(pub.titleLower) ? 2 : 1);
        bytes += pub.titleZhHash.length + (pub.summaryZhHash?.length ?? 0);
        pages.add(pub.searchTextBuf.buffer);
      }
      for (const entry of c.pool.values()) {
        pages.add(entry.directBuf.buffer);
        pages.add(entry.bodyCompressed.buffer);
      }
      for (const entry of c.enByHash.values()) {
        bytes += entry.zhHash.length;
        pages.add(entry.enBuf.buffer);
      }
      for (const page of pages) bytes += page.byteLength;
      for (const slots of c.pubsByZhHash.values()) bytes += 8 * (typeof slots === "number" ? 1 : slots.length);
      return bytes;
    },
  };
}
