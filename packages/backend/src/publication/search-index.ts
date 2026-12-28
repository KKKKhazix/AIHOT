// Shared read-only disk search index backed by Node's built-in SQLite (node:sqlite) and synchronized
// against PostgreSQL snapshots and indexed watermarks. A PostgreSQL transaction advisory lock
// serializes full builds across API and Worker processes so at most one process scans PostgreSQL
// and atomically swaps the file via temp file + rename. Readers share the immutable file through
// the OS page cache, pre-filter visibility/window/category in compact per-slot typed arrays before
// batched SQLite reads, and yield to the event loop on large scans so health checks stay responsive.
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { ENGLISH } from "@aihot/contracts/english";
import { poolFieldTags } from "@aihot/contracts/pool-filters";
import { CATEGORY_KEYS, toPublicApiCategory, type PublicApiCategoryKey } from "@aihot/contracts/taxonomy";
import type { PoolFilters, TimelineFilters } from "@aihot/contracts/site";
import { config } from "../config.ts";
import { sql, type Db } from "../db.ts";
import { sha256 } from "../lib/ids.ts";
import { cacheNotifyEpoch, isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";
import { indexTags } from "./topics.ts";

const SCHEMA_VERSION = 5;
const DOC_ROWS2 = 1024, DOC_ROWS3 = 4096, WORD_START_ROWS = 2048, DOC_TOTAL_ROWS = 256 + DOC_ROWS2 + DOC_ROWS3 + WORD_START_ROWS;
const SAFETY_SYNC_MS = 60_000, MAX_DELTA_ROWS = 500;
const WORKER_DEBOUNCE_MS = 60_000, WORKER_REFRESH_INTERVAL_MS = 15 * 60_000;
const WORKER_MIN_INTERVAL_MS = 14 * 60_000, WORKER_PENDING_REBUILD_THRESHOLD = 200;
const ORPHAN_TMP_AGE_MS = 5 * 60_000;
const BUILD_LOCK_WAIT_MS = 100, BUILD_LOCK_MAX_WAIT_MS = 60_000;
const BATCH_SIZE = 64, YIELD_EVERY_ROWS = 256;
const BATCH_IN = Array(BATCH_SIZE).fill("?").join(",");
const FLAG_PUBLIC = 1, FLAG_ELIGIBLE = 2, FLAG_SELECTED = 4, FLAG_SEAT = 8, FLAG_HAS_POOL = 16, FLAG_HAS_BODY = 32;

let fullXorMaxPubs = 5_000, diskBuildCount = 0;
export function setFullXorMaxPubsForTest(limit: number) { fullXorMaxPubs = limit; }
export function getDiskBuildCountForTest(): number { return diskBuildCount; }

const SQLITE_SCHEMA = `
  CREATE TABLE meta (id INTEGER PRIMARY KEY, json TEXT NOT NULL);
  CREATE TABLE docs (
    slot INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, source_id TEXT NOT NULL, visibility TEXT NOT NULL,
    eligible INTEGER NOT NULL, selected INTEGER NOT NULL, seat INTEGER NOT NULL, channel TEXT NOT NULL,
    category TEXT, tags TEXT NOT NULL, score REAL, timeline_ms INTEGER NOT NULL, sort_ms INTEGER NOT NULL,
    pub_disc_ms INTEGER NOT NULL, visible_after_ms REAL, title_lower TEXT NOT NULL, title_zh_hash TEXT NOT NULL,
    summary_zh_hash TEXT, search_text TEXT NOT NULL, pub_sig TEXT NOT NULL
  );
  CREATE TABLE doc_pool (slot INTEGER PRIMARY KEY, direct TEXT, has_body INTEGER NOT NULL, pool_sig TEXT NOT NULL);
  CREATE TABLE doc_bodies (slot INTEGER PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE orphan_pool (article_id TEXT PRIMARY KEY, pool_sig TEXT NOT NULL);
  CREATE TABLE doc_zh_hashes (zh_hash TEXT NOT NULL, slot INTEGER NOT NULL, PRIMARY KEY (zh_hash, slot)) WITHOUT ROWID;
  CREATE TABLE doc_entity_tags (tag TEXT NOT NULL, slot INTEGER NOT NULL, PRIMARY KEY (tag, slot)) WITHOUT ROWID;
  CREATE TABLE direct_bits (row_id INTEGER PRIMARY KEY, bits BLOB NOT NULL);
  CREATE TABLE body_bits (row_id INTEGER PRIMARY KEY, bits BLOB NOT NULL);
  CREATE TABLE english (
    zh_hash TEXT PRIMARY KEY, en_lower TEXT NOT NULL,
    original_of TEXT, allowed INTEGER NOT NULL, row_sig TEXT NOT NULL
  );
`;

const hash2 = (b0: number, b1: number, r2: number) => 256 + ((Math.imul(((b0 << 8) | b1) ^ 0x9e37, 0x9e3779b1) >>> 17) & (r2 - 1));
const hash3 = (b0: number, b1: number, b2: number, r2: number, r3: number) =>
  256 + r2 + ((Math.imul(((b0 << 16) | (b1 << 8) | b2) ^ 0x85ebca, 0x85ebca6b) >>> 16) & (r3 - 1));

const isDigitCode = (c: number) => c >= 0x30 && c <= 0x39;
const isLowerAlnumCode = (c: number) => isDigitCode(c) || (c >= 0x61 && c <= 0x7a);
/** Whether a lower-cased Latin letter or digit starts a word. A number also starts one after a letter ("4" in "qwen4"). */
const startsWord = (before: number, c: number) => isLowerAlnumCode(c) && !(isDigitCode(c) ? isDigitCode(before) : isLowerAlnumCode(before));

const WORD_START_BYTES = 3;
/** The row, after all others, for words that start with these one to three bytes. */
const wordStartRow = (buf: Buffer, i: number, n: number, r2: number, r3: number) =>
  hash3(buf[i]!, n > 1 ? buf[i + 1]! : 0, n > 2 ? buf[i + 2]! : 0, r2 + r3, WORD_START_ROWS);

function addBufferToMatrix(mat: Uint32Array, stride: number, r2: number, r3: number, slot: number, buf: Buffer) {
  const len = buf.length;
  if (!len) return;
  const w = slot >>> 5, bit = 1 << (slot & 31);
  let b0 = buf[0]!;
  mat[b0 * stride + w]! |= bit;
  for (let i = 0; i < len; i++) {
    if (!startsWord(buf[i - 1] ?? 0, buf[i]!)) continue;
    for (let n = 1; n <= WORD_START_BYTES && i + n <= len; n++) mat[wordStartRow(buf, i, n, r2, r3) * stride + w]! |= bit;
  }
  if (len === 1) return;
  let b1 = buf[1]!;
  mat[b1 * stride + w]! |= bit;
  mat[hash2(b0, b1, r2) * stride + w]! |= bit;
  for (let i = 2; i < len; i++) {
    const b2 = buf[i]!;
    mat[b2 * stride + w]! |= bit;
    mat[hash2(b1, b2, r2) * stride + w]! |= bit;
    mat[hash3(b0, b1, b2, r2, r3) * stride + w]! |= bit;
    b0 = b1; b1 = b2;
  }
}

function rowsForTerm(buf: Buffer, r2: number, r3: number): number[] {
  const len = buf.length;
  if (len === 0) return [];
  if (len === 1) return [buf[0]!];
  if (len === 2) {
    const b0 = buf[0]!, b1 = buf[1]!;
    return b0 === b1 ? [b0, hash2(b0, b1, r2)] : [b0, b1, hash2(b0, b1, r2)];
  }
  const set = new Set([hash2(buf[0]!, buf[1]!, r2), hash2(buf[len - 2]!, buf[len - 1]!, r2)]);
  const step = len > 18 ? Math.floor((len - 2) / 14) : 1;
  for (let i = 0; i <= len - 3; i += step) set.add(hash3(buf[i]!, buf[i + 1]!, buf[i + 2]!, r2, r3));
  set.add(hash3(buf[len - 3]!, buf[len - 2]!, buf[len - 1]!, r2, r3));
  return [...set];
}

function asUint32View(u8: Uint8Array): Uint32Array {
  if ((u8.byteOffset & 3) === 0) return new Uint32Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 2);
  const copy = u8.slice();
  return new Uint32Array(copy.buffer, 0, copy.byteLength >>> 2);
}

const asBuffer = (u8: Uint8Array) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);

function matchDiskBits(getBit: StatementSync, rows: readonly number[], nextSlot: number, words: number, out: Uint32Array): boolean {
  if (words === 0) return false;
  if (rows.length === 0) {
    out.fill(0xffffffff, 0, words);
    const rem = nextSlot & 31;
    if (rem) out[words - 1]! &= (1 << rem) - 1;
    return true;
  }
  const first = getBit.get(rows[0]!) as { bits: Uint8Array } | undefined;
  if (!first) { out.fill(0, 0, words); return false; }
  out.set(asUint32View(first.bits).subarray(0, words));
  for (let i = 1; i < rows.length; i++) {
    const next = getBit.get(rows[i]!) as { bits: Uint8Array } | undefined;
    if (!next) { out.fill(0, 0, words); return false; }
    const u32 = asUint32View(next.bits);
    let any = 0;
    for (let w = 0; w < words; w++) any |= (out[w]! &= u32[w]!);
    if (any === 0) return false;
  }
  const rem = nextSlot & 31;
  if (rem) out[words - 1]! &= (1 << rem) - 1;
  for (let w = 0; w < words; w++) if (out[w]! !== 0) return true;
  return false;
}

function forEachBit(mask: Uint32Array, words: number, fn: (slot: number) => void) {
  for (let w = 0; w < words; w++) {
    let bits = mask[w]!;
    while (bits !== 0) {
      const tz = 31 - Math.clz32(bits & -bits);
      fn((w << 5) + tz);
      bits &= bits - 1;
    }
  }
}

/** A plain Latin or digit term must start a word: "hr" is not in "anthropic". Any other (Han, "gpt-5.5") matches anywhere. */
function hasTerm(text: string | Buffer, { text: word, bytes, asciiAlnum }: TermCheck): boolean {
  const isString = typeof text === "string";
  for (let from = 0; ;) {
    const pos = isString ? text.indexOf(word, from) : text.indexOf(bytes, from);
    if (pos <= 0 || !asciiAlnum) return pos >= 0;
    // In UTF-8 a preceding non-ASCII character ends in a non-ASCII byte.
    if (startsWord(isString ? text.charCodeAt(pos - 1) : text[pos - 1]!, bytes[0]!)) return true;
    from = pos + 1;
  }
}

/**
 * Lower-casing hides where "ChatGPT" and "OpenClaw" change words, so such names are listed again in parts
 * ("chat gpt") behind a zero byte: "gpt" still finds an article that only says ChatGPT.
 */
const nameParts = (text: string) => [...new Set(text.match(/(?<![A-Za-z0-9])[A-Za-z0-9]*[a-z][A-Z][A-Za-z0-9]*/g))]
  .map((name) => `\0${name.replace(/(?<=[a-z])(?=[A-Z])/g, " ").toLowerCase()}`).join("");
const withNameParts = (text: string) => text.toLowerCase() + nameParts(text);
/** Recover word breaks from the published titles and summary before case folding. */
const searchTextOf = (r: PubRow) => r.search_text.toLowerCase() + nameParts(`${r.title} ${r.original_title ?? ""} ${r.summary ?? ""}`);

/** Pool text can have different keywords. Restore breaks only for names that are still present. */
function poolTextOverride(directLower: string, searchText: string): string | null {
  const [published, ...parts] = searchText.split("\0");
  if (directLower === published) return null;
  if (!parts.length) return directLower;
  const words = new Set(directLower.match(/[a-z0-9]+/g));
  return [directLower, ...parts.filter(part => words.has(part.replaceAll(" ", "")))].join("\0");
}

const encodeTags = (tags: readonly string[] | null | undefined) => (tags?.length ? `\0${tags.join("\0")}\0` : "");
const hasTag = (encoded: string, tag: string) => encoded.length > 0 && encoded.includes(`\0${tag}\0`);
const compileTerms = (rawTerms: readonly string[]) => rawTerms.map((text) => {
  const bytes = Buffer.from(text), asciiAlnum = /^[a-z0-9]+$/.test(text), docRows = rowsForTerm(bytes, DOC_ROWS2, DOC_ROWS3);
  if (asciiAlnum) docRows.unshift(wordStartRow(bytes, 0, Math.min(bytes.length, WORD_START_BYTES), DOC_ROWS2, DOC_ROWS3));
  return { text, bytes, asciiAlnum, docRows };
});
type TermCheck = ReturnType<typeof compileTerms>[number];
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export interface PubRow {
  article_id: string; source_id: string; visibility: string; eligible: boolean; selected: boolean; seat: boolean;
  channel: "news" | "x"; category: string | null; tags: string[]; score: number | null;
  timeline_at: Date; sort_at: Date; pub_or_disc: Date; visible_after: Date | null;
  title: string; original_title?: string | null; summary: string | null; search_text: string; updated_at: Date; row_sig: string;
}
export interface PoolRow { article_id: string; direct: string; body: string; row_sig: string; }
export interface EngRow { zh_hash: string; en: string | null; original_of: string | null; updated_at: Date; row_sig: string; }

interface DocRow {
  slot?: number; id: string; source_id: string; visibility: string; eligible: number; selected: number; seat: number;
  channel: "news" | "x"; category: string | null; tags: string; score: number | null;
  timeline_ms: number; sort_ms: number; pub_disc_ms: number; visible_after_ms: number | null;
  title_lower: string; title_zh_hash: string; summary_zh_hash: string | null; search_text: string; pub_sig?: string;
  has_pool?: number | null; pool_direct?: string | null; has_body?: number | null; body?: string | null;
  en_title?: string | null; en_title_orig?: string | null; en_title_allowed?: number | null;
  en_summary?: string | null; en_summary_orig?: string | null; en_summary_allowed?: number | null;
}
interface DeltaEnEntry { zhHash: string; enLower: string; originalOf: string | null; rowSig: bigint; }

interface SnapshotMeta {
  schemaVersion: number; englishEnabled: boolean; snap: string; windowSinceMs: number; builtAtMs: number;
  docNextSlot: number; pubCount: number; pubXor: string; pubMaxMs: number; pubMaxIso: string;
  poolCount: number; poolXor: string; blockedXor: string; sourceCount: number; sourceXor: string;
  enCount: number; enXor: string; enMaxMs: number; enMaxIso: string;
  t1Sources: string[]; blockedSources: string[];
  blockedArticles: Array<[string, string]>; recentPubSigs: Array<[string, string]>; recentEnSigs: Array<[string, string]>;
}

function poolSelectSql(whereClause: string): string {
  const enCols = ENGLISH
    ? ", et.en_lower AS en_title, et.original_of AS en_title_orig, et.allowed AS en_title_allowed, es.en_lower AS en_summary, es.original_of AS en_summary_orig, es.allowed AS en_summary_allowed"
    : "";
  const enJoins = ENGLISH
    ? " LEFT JOIN english et ON et.zh_hash = d.title_zh_hash LEFT JOIN english es ON es.zh_hash = d.summary_zh_hash"
    : "";
  return `SELECT d.slot, d.id, d.source_id, d.visibility, d.eligible, d.selected, d.seat, d.channel, d.category, d.tags, d.score,
    d.timeline_ms, d.sort_ms, d.pub_disc_ms, d.visible_after_ms, d.title_lower, d.title_zh_hash, d.summary_zh_hash, d.search_text,
    (p.slot IS NOT NULL) AS has_pool, p.direct AS pool_direct, coalesce(p.has_body, 0) AS has_body${enCols}
    FROM docs d LEFT JOIN doc_pool p ON p.slot = d.slot${enJoins} ${whereClause}`;
}

function prepareQueries(db: DatabaseSync) {
  return {
    getDirectBit: db.prepare("SELECT bits FROM direct_bits WHERE row_id = ?"),
    getBodyBit: db.prepare("SELECT bits FROM body_bits WHERE row_id = ?"),
    getListedSingle: db.prepare("SELECT slot, id, search_text FROM docs WHERE slot = ?"),
    getListedBatch: db.prepare(`SELECT slot, id, search_text FROM docs WHERE slot IN (${BATCH_IN}) ORDER BY slot`),
    getPoolSingle: db.prepare(poolSelectSql("WHERE d.slot = ?")),
    getPoolBatch: db.prepare(poolSelectSql(`WHERE d.slot IN (${BATCH_IN}) ORDER BY d.slot`)),
    // Bodies are read as bytes, never as JavaScript strings: a broad search passes most of them through memory.
    getBodyBatch: db.prepare(`SELECT slot, CAST(body AS BLOB) AS body FROM doc_bodies WHERE slot IN (${BATCH_IN})`),
    getBodyBytes: db.prepare("SELECT CAST(body AS BLOB) AS body FROM doc_bodies WHERE slot = ?"),
    getDocMetaById: db.prepare("SELECT slot, pub_sig FROM docs WHERE id = ?"),
    getPoolBySlot: db.prepare("SELECT pool_sig FROM doc_pool WHERE slot = ?"),
    getOrphanPoolById: db.prepare("SELECT pool_sig FROM orphan_pool WHERE article_id = ?"),
    getSlotsByZhHash: db.prepare("SELECT slot FROM doc_zh_hashes WHERE zh_hash = ?"),
    getSlotsByEntityTag: db.prepare("SELECT slot FROM doc_entity_tags WHERE tag = ?"),
    getEnByHash: db.prepare("SELECT en_lower, original_of, allowed, row_sig FROM english WHERE zh_hash = ?"),
    getDistinctOriginalOf: db.prepare("SELECT DISTINCT original_of FROM english WHERE original_of IS NOT NULL"),
  };
}

interface IndexSnapshot {
  db: DatabaseSync; stmts: ReturnType<typeof prepareQueries>; filePath: string | null; fileIno: number | null;
  refCount: number; closing: boolean; docNextSlot: number; docWords: number;
  snap: string; windowSince: Date; builtAtMs: number;
  pubCount: number; pubXor: bigint; pubMaxAt: Date; pubMaxIso: string;
  recentPubSigs: Map<string, bigint>; recentPubXor: bigint;
  poolCount: number; poolXor: bigint;
  blockedArticles: Map<string, bigint>; blockedXor: bigint;
  t1Sources: Set<string>; blockedSources: Set<string>; sourceCount: number; sourceXor: bigint;
  enCount: number; enXor: bigint; enMaxAt: Date; enMaxIso: string; englishCheckedAtMs: number;
  recentEnSigs: Map<string, bigint>; recentEnXor: bigint;
}

interface DiskCorpus extends IndexSnapshot {
  docFlags: Uint8Array; docChannel: Uint8Array; docCategory: Uint16Array; docSource: Uint16Array;
  docTimelineMs: Float64Array; docSortMs: Float64Array; docPubDiscMs: Float64Array; docVisibleAfterMs: Float64Array;
  categoryToCode: Map<string, number>; sourceToCode: Map<string, number>;
  t1SourceFlag: Uint8Array; blockedSourceFlag: Uint8Array;
  deltaPubs: Map<string, DocRow | null>; deltaPools: Map<string, { direct: string; body: string; poolSig: bigint } | null>;
  overriddenDocSlots: Set<number>; deltaEn: Map<string, DeltaEnEntry | null>;
  allowedOriginalsOverride: Set<string> | null;
}

let active: DiskCorpus | null = null;
let dirtySeq = 0, corpusDirty = true, lastSyncedAtMs = 0, syncedWhileListening = false, syncedListenEpoch = -1;
let syncing: Promise<DiskCorpus> | null = null;

registerLocalCacheInvalidator((scope) => {
  if (matchesCacheScope(scope, ["lists", "reports"])) { dirtySeq++; corpusDirty = true; }
});

function acquireHandle(h: DiskCorpus): DiskCorpus { h.refCount++; return h; }
function releaseHandle(h: DiskCorpus): void {
  if (--h.refCount <= 0 && h.closing) { h.refCount = 0; try { h.db.close(); } catch { /* already closed */ } }
}
function closeHandle(h: IndexSnapshot | null) {
  if (!h || h.closing) return;
  h.closing = true;
  if (h.refCount <= 0) { try { h.db.close(); } catch { /* already closed */ } }
}

export function closeSearchIndex(): void { closeHandle(active); active = null; }

export function resetSearchIndexForTest(): void {
  const prevPath = active?.filePath ?? null;
  closeHandle(active);
  active = null;
  corpusDirty = true; dirtySeq++; lastSyncedAtMs = 0; syncedWhileListening = false; syncedListenEpoch = -1;
  if (prevPath) rmSync(prevPath, { force: true });
}

export const isSearchIndexDirtyForTest = (): boolean => corpusDirty;
const isEphemeralDb = (db: Db) => db !== sql || /\/standalone_test(?:$|\?)/.test(config.databaseUrl);
const searchIndexDir = () => path.join(config.dataDir, "search-index", sha256(config.databaseUrl).slice(0, 16));
// During a cutover, different index formats can be live. They use separate files and share the
// legacy build lock so only one process at a time scans the source database.
const currentIndexPath = () => path.join(searchIndexDir(), `current-v${SCHEMA_VERSION}${ENGLISH ? "-en" : ""}.sqlite`);
const buildLockKey = () => `search-index:disk-build:${path.join(searchIndexDir(), "current.sqlite")}`;

function toSigMap(pairs: ReadonlyArray<[string, string]>): { map: Map<string, bigint>; xor: bigint } {
  const map = new Map<string, bigint>();
  let xor = 0n;
  for (const [k, v] of pairs) { const s = BigInt(v); map.set(k, s); xor ^= s; }
  return { map, xor };
}

function syncSourceCodeFlags(c: Pick<DiskCorpus, "sourceToCode" | "t1Sources" | "blockedSources" | "t1SourceFlag" | "blockedSourceFlag">) {
  c.t1SourceFlag.fill(0); c.blockedSourceFlag.fill(0);
  for (const id of c.t1Sources) { const code = c.sourceToCode.get(id); if (code !== undefined) c.t1SourceFlag[code] = 1; }
  for (const id of c.blockedSources) { const code = c.sourceToCode.get(id); if (code !== undefined) c.blockedSourceFlag[code] = 1; }
}

// The maintainer needs the snapshot and schema checks, but never the per-document search arrays.
function openSnapshot(db: DatabaseSync, filePath: string | null, fileIno: number | null): IndexSnapshot | null {
  try {
    const row = db.prepare("SELECT json FROM meta WHERE id = 1").get() as { json: string } | undefined;
    if (!row) return null;
    const m = JSON.parse(row.json) as SnapshotMeta;
    if (m.schemaVersion !== SCHEMA_VERSION || m.englishEnabled !== Boolean(ENGLISH)) return null;
    const n = m.docNextSlot;
    const recentPub = toSigMap(m.recentPubSigs), recentEn = toSigMap(m.recentEnSigs), blocked = toSigMap(m.blockedArticles);
    return {
      db, stmts: prepareQueries(db), filePath, fileIno, refCount: 0, closing: false,
      docNextSlot: n, docWords: Math.ceil(n / 32),
      snap: m.snap, windowSince: new Date(m.windowSinceMs), builtAtMs: m.builtAtMs,
      pubCount: m.pubCount, pubXor: BigInt(m.pubXor), pubMaxAt: new Date(m.pubMaxMs), pubMaxIso: m.pubMaxIso,
      recentPubSigs: recentPub.map, recentPubXor: recentPub.xor,
      poolCount: m.poolCount, poolXor: BigInt(m.poolXor),
      blockedArticles: blocked.map, blockedXor: BigInt(m.blockedXor),
      t1Sources: new Set(m.t1Sources), blockedSources: new Set(m.blockedSources),
      sourceCount: m.sourceCount, sourceXor: BigInt(m.sourceXor),
      enCount: m.enCount, enXor: BigInt(m.enXor), enMaxAt: new Date(m.enMaxMs), enMaxIso: m.enMaxIso,
      englishCheckedAtMs: Date.now(), recentEnSigs: recentEn.map, recentEnXor: recentEn.xor,
    };
  } catch {
    return null;
  }
}

function loadCorpus(snapshot: IndexSnapshot): DiskCorpus {
  const { db, docNextSlot: n } = snapshot;
  try {
    const docFlags = new Uint8Array(n), docChannel = new Uint8Array(n);
    const docCategory = new Uint16Array(n), docSource = new Uint16Array(n);
    const docTimelineMs = new Float64Array(n), docSortMs = new Float64Array(n);
    const docPubDiscMs = new Float64Array(n), docVisibleAfterMs = new Float64Array(n);
    const categoryToCode = new Map<string, number>(), sourceToCode = new Map<string, number>();
    for (const r of db.prepare(`
      SELECT d.slot, d.source_id, d.visibility, d.eligible, d.selected, d.seat, d.channel, d.category,
             d.timeline_ms, d.sort_ms, d.pub_disc_ms, d.visible_after_ms,
             (p.slot IS NOT NULL) AS has_pool, coalesce(p.has_body, 0) AS has_body
      FROM docs d LEFT JOIN doc_pool p ON p.slot = d.slot ORDER BY d.slot
    `).iterate() as Iterable<{
      slot: number; source_id: string; visibility: string; eligible: number; selected: number; seat: number;
      channel: string; category: string | null; timeline_ms: number; sort_ms: number; pub_disc_ms: number;
      visible_after_ms: number | null; has_pool: number; has_body: number;
    }>) {
      const s = r.slot;
      docFlags[s] = (r.visibility === "public" ? FLAG_PUBLIC : 0) | (r.eligible ? FLAG_ELIGIBLE : 0)
        | (r.selected ? FLAG_SELECTED : 0) | (r.seat ? FLAG_SEAT : 0)
        | (r.has_pool ? FLAG_HAS_POOL : 0) | (r.has_body ? FLAG_HAS_BODY : 0);
      docChannel[s] = r.channel === "x" ? 1 : 0;
      if (r.category !== null) {
        let code = categoryToCode.get(r.category);
        if (code === undefined) { code = categoryToCode.size + 1; categoryToCode.set(r.category, code); }
        docCategory[s] = code;
      }
      let srcCode = sourceToCode.get(r.source_id);
      if (srcCode === undefined) { srcCode = sourceToCode.size; sourceToCode.set(r.source_id, srcCode); }
      docSource[s] = srcCode;
      docTimelineMs[s] = r.timeline_ms; docSortMs[s] = r.sort_ms; docPubDiscMs[s] = r.pub_disc_ms;
      docVisibleAfterMs[s] = r.visible_after_ms === null ? (r.selected ? Infinity : -Infinity) : r.visible_after_ms;
    }

    const corpus: DiskCorpus = {
      ...snapshot,
      docFlags, docChannel, docCategory, docSource, docTimelineMs, docSortMs, docPubDiscMs, docVisibleAfterMs,
      categoryToCode, sourceToCode, t1SourceFlag: new Uint8Array(sourceToCode.size), blockedSourceFlag: new Uint8Array(sourceToCode.size),
      deltaPubs: new Map(), deltaPools: new Map(), overriddenDocSlots: new Set(),
      deltaEn: new Map(), allowedOriginalsOverride: null,
    };
    syncSourceCodeFlags(corpus);
    return corpus;
  } catch (error) {
    closeHandle(snapshot);
    throw error;
  }
}

function openReadOnlyDiskFile(filePath: string): IndexSnapshot | null {
  let st;
  try { st = statSync(filePath); } catch { return null; }
  if (!st.isFile()) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    // Keep per-process SQLite cache tiny (2 MiB); OS page cache shares the file across processes.
    db.exec("PRAGMA mmap_size = 0; PRAGMA cache_size = -2000;");
    const handle = openSnapshot(db, filePath, st.ino);
    if (!handle) { db.close(); return null; }
    return handle;
  } catch {
    try { db?.close(); } catch { /* ignore */ }
    return null;
  }
}

function tryReloadDiskIndex(): DiskCorpus | null {
  const target = currentIndexPath();
  let st;
  try { st = statSync(target); } catch { return active; }
  if (active && active.filePath === target && active.fileIno === st.ino) return active;
  const opened = openReadOnlyDiskFile(target);
  if (!opened) return active;
  const previous = active;
  try { active = loadCorpus(opened); } catch { return previous; }
  closeHandle(previous);
  return active;
}

function pruneOrphanTempFiles(dir: string) {
  const cutoff = Date.now() - ORPHAN_TMP_AGE_MS;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(".build.") || !name.endsWith(".sqlite")) continue;
      const full = path.join(dir, name);
      try { if (statSync(full).mtimeMs < cutoff) rmSync(full, { force: true }); } catch { /* raced */ }
    }
  } catch { /* ignore */ }
}

function writeNonZeroBitRows(stmt: StatementSync, mat: Uint32Array, totalRows: number, stride: number) {
  if (!stride) return;
  const raw = new Uint8Array(mat.buffer, mat.byteOffset, mat.byteLength), rowBytes = stride * 4;
  for (let r = 0; r < totalRows; r++) {
    const base = r * stride;
    for (let w = 0; w < stride; w++) {
      if (mat[base + w]! !== 0) { stmt.run(r, raw.subarray(r * rowBytes, (r + 1) * rowBytes)); break; }
    }
  }
}

class SqliteIndexWriter {
  readonly db: DatabaseSync;
  private readonly insRaw: StatementSync;
  private readonly insPool: StatementSync;
  private readonly insBody: StatementSync;
  private readonly insOrphan: StatementSync;
  private readonly insEn: StatementSync;
  private docStride = 0; private directMat = new Uint32Array(0); private bodyMat = new Uint32Array(0);
  private idToSlot = new Map<string, { slot: number; searchText: string }>();
  private zhHashToSlots = new Map<string, number[]>();
  private enOrigIds = new Set<string>();
  pubCount = 0; pubXor = 0n; pubMaxAt = new Date(0); pubMaxIso = "";
  poolCount = 0; poolXor = 0n; enCount = 0; enXor = 0n; enMaxAt = new Date(0); enMaxIso = "";

  constructor(targetPath: string | null) {
    this.db = new DatabaseSync(targetPath ?? ":memory:");
    this.db.exec(`PRAGMA page_size = 4096; PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA locking_mode = EXCLUSIVE; ${SQLITE_SCHEMA}`);
    this.db.exec("CREATE TEMP TABLE raw_docs AS SELECT * FROM docs WHERE 0; BEGIN;");
    this.insRaw = this.db.prepare("INSERT INTO temp.raw_docs VALUES (0,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    this.insPool = this.db.prepare("INSERT INTO doc_pool VALUES (?, ?, ?, ?)");
    this.insBody = this.db.prepare("INSERT INTO doc_bodies VALUES (?, ?)");
    this.insOrphan = this.db.prepare("INSERT INTO orphan_pool VALUES (?, ?)");
    this.insEn = this.db.prepare("INSERT INTO english VALUES (?, ?, ?, ?, ?)");
  }

  addPub(r: PubRow) {
    this.pubCount++;
    this.pubXor ^= BigInt(r.row_sig);
    if (r.updated_at > this.pubMaxAt) { this.pubMaxAt = r.updated_at; this.pubMaxIso = this.pubMaxAt.toISOString(); }
    this.insRaw.run(
      r.article_id, r.source_id, r.visibility, r.eligible ? 1 : 0, r.selected ? 1 : 0, r.seat ? 1 : 0,
      r.channel, r.category, encodeTags(indexTags({ tags: r.tags, title: r.title, originalTitle: r.original_title ?? null })), r.score === null ? null : Number(r.score),
      r.timeline_at.getTime(), r.sort_at.getTime(), r.pub_or_disc.getTime(), r.visible_after ? r.visible_after.getTime() : null,
      withNameParts(r.title), sha256(r.title), r.summary ? sha256(r.summary) : null, searchTextOf(r), r.row_sig,
    );
  }

  materializeDocs() {
    // Assign slots in timeline_ms DESC, id DESC order so time-ordered queries stop early without sorting.
    this.db.exec(`
      INSERT INTO docs
      SELECT (row_number() OVER (ORDER BY timeline_ms DESC, id DESC)) - 1,
             id, source_id, visibility, eligible, selected, seat, channel, category, tags, score,
             timeline_ms, sort_ms, pub_disc_ms, visible_after_ms, title_lower, title_zh_hash, summary_zh_hash, search_text, pub_sig
      FROM temp.raw_docs ORDER BY timeline_ms DESC, id DESC;
      DROP TABLE temp.raw_docs;
    `);
    this.docStride = Math.ceil(this.pubCount / 32);
    this.directMat = new Uint32Array(DOC_TOTAL_ROWS * this.docStride);
    this.bodyMat = new Uint32Array(DOC_TOTAL_ROWS * this.docStride);
    const insZh = this.db.prepare("INSERT OR IGNORE INTO doc_zh_hashes VALUES (?, ?)");
    const insEnt = this.db.prepare("INSERT OR IGNORE INTO doc_entity_tags VALUES (?, ?)");
    const linkZh = (hash: string, slot: number) => {
      insZh.run(hash, slot);
      let list = this.zhHashToSlots.get(hash);
      if (!list) { list = []; this.zhHashToSlots.set(hash, list); }
      list.push(slot);
    };
    for (const r of this.db.prepare("SELECT slot, id, tags, title_lower, title_zh_hash, summary_zh_hash, search_text FROM docs").iterate() as Iterable<{
      slot: number; id: string; tags: string; title_lower: string; title_zh_hash: string; summary_zh_hash: string | null; search_text: string;
    }>) {
      this.idToSlot.set(r.id, { slot: r.slot, searchText: r.search_text });
      addBufferToMatrix(this.directMat, this.docStride, DOC_ROWS2, DOC_ROWS3, r.slot, Buffer.from(r.search_text));
      addBufferToMatrix(this.directMat, this.docStride, DOC_ROWS2, DOC_ROWS3, r.slot, Buffer.from(r.title_lower));
      if (ENGLISH) {
        linkZh(r.title_zh_hash, r.slot);
        if (r.summary_zh_hash && r.summary_zh_hash !== r.title_zh_hash) linkZh(r.summary_zh_hash, r.slot);
      }
      if (r.tags.length) for (const tag of r.tags.slice(1, -1).split("\0")) if (tag.startsWith("entity:")) insEnt.run(tag, r.slot);
    }
  }

  addPool(r: PoolRow) {
    this.poolCount++;
    this.poolXor ^= BigInt(r.row_sig);
    const info = this.idToSlot.get(r.article_id);
    if (!info) { this.insOrphan.run(r.article_id, r.row_sig); return; }
    const override = poolTextOverride(r.direct.toLowerCase(), info.searchText);
    if (override !== null) addBufferToMatrix(this.directMat, this.docStride, DOC_ROWS2, DOC_ROWS3, info.slot, Buffer.from(override));
    const bodyLower = r.body ? r.body.toLowerCase() : "";
    if (bodyLower.length) {
      addBufferToMatrix(this.bodyMat, this.docStride, DOC_ROWS2, DOC_ROWS3, info.slot, Buffer.from(bodyLower));
      this.insBody.run(info.slot, bodyLower);
    }
    this.insPool.run(info.slot, override, bodyLower.length ? 1 : 0, r.row_sig);
  }

  flushBodyBits() {
    this.idToSlot.clear();
    writeNonZeroBitRows(this.db.prepare("INSERT INTO body_bits VALUES (?, ?)"), this.bodyMat, DOC_TOTAL_ROWS, this.docStride);
    this.bodyMat = new Uint32Array(0);
  }

  addEnglish(r: EngRow & { en: string }, allowedOriginals?: ReadonlySet<string>) {
    this.enCount++;
    const enLower = withNameParts(r.en);
    this.enXor ^= BigInt(r.row_sig);
    if (r.updated_at > this.enMaxAt) this.enMaxAt = r.updated_at;
    if (r.original_of) this.enOrigIds.add(r.original_of);
    this.insEn.run(r.zh_hash, enLower, r.original_of, r.original_of === null || allowedOriginals?.has(r.original_of) ? 1 : 0, r.row_sig);
    const linked = this.zhHashToSlots.get(r.zh_hash);
    if (linked && linked.length > 0 && this.docStride > 0) {
      const buf = Buffer.from(enLower);
      for (const slot of linked) addBufferToMatrix(this.directMat, this.docStride, DOC_ROWS2, DOC_ROWS3, slot, buf);
    }
  }

  finishEnglish(): Set<string> {
    if (this.enCount > 0) this.enMaxIso = this.enMaxAt.toISOString();
    // Create the partial index BEFORE markAllowed updates run so each original_of update is O(log N).
    this.db.exec("CREATE INDEX idx_en_orig ON english(original_of) WHERE original_of IS NOT NULL;");
    return this.enOrigIds;
  }

  flushDirectBits() {
    this.zhHashToSlots.clear();
    writeNonZeroBitRows(this.db.prepare("INSERT INTO direct_bits VALUES (?, ?)"), this.directMat, DOC_TOTAL_ROWS, this.docStride);
    this.directMat = new Uint32Array(0);
  }

  commit(extra: Omit<SnapshotMeta,
    "schemaVersion" | "englishEnabled" | "builtAtMs" | "docNextSlot" | "pubCount" | "pubXor"
    | "pubMaxMs" | "pubMaxIso" | "poolCount" | "poolXor" | "enCount" | "enXor" | "enMaxMs" | "enMaxIso">) {
    const meta: SnapshotMeta = {
      schemaVersion: SCHEMA_VERSION, englishEnabled: Boolean(ENGLISH), builtAtMs: Date.now(),
      docNextSlot: this.pubCount, pubCount: this.pubCount, pubXor: this.pubXor.toString(),
      pubMaxMs: this.pubMaxAt.getTime(), pubMaxIso: this.pubMaxIso,
      poolCount: this.poolCount, poolXor: this.poolXor.toString(),
      enCount: this.enCount, enXor: this.enXor.toString(), enMaxMs: this.enMaxAt.getTime(), enMaxIso: this.enMaxIso,
      ...extra,
    };
    this.db.prepare("INSERT INTO meta VALUES (1, ?)").run(JSON.stringify(meta));
    this.db.exec("COMMIT");
  }
}

const relevantSource = sql`(tier = 'T1' OR participation_mode <> 'editorial')`;
const sourceSignature = sql`hashtextextended(id || ':' || tier || ':' || participation_mode, 0)`;

async function queryWatermarks(tx: Db, windowSince: Date, pubAfter?: Date, enAfter?: Date) {
  const [wm] = await tx<{
    pub_max: Date | null; rpub_n: number; rpub_xor: string; pending_pubs: number;
    blk_n: number; blk_xor: string; source_n: number; source_xor: string;
    en_max: Date | null; ren_n: number; ren_xor: string; pending_en: number;
  }[]>`
    SELECT
      (SELECT updated_at FROM publications ORDER BY updated_at DESC LIMIT 1) AS pub_max,
      (SELECT count(*)::int FROM publications WHERE updated_at >= ${windowSince}) AS rpub_n,
      (SELECT coalesce(bit_xor(hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM publications WHERE updated_at >= ${windowSince}) AS rpub_xor,
      ${pubAfter ? tx`(SELECT count(*)::int FROM publications WHERE updated_at > ${pubAfter})` : tx`0`} AS pending_pubs,
      (SELECT count(*)::int FROM publications WHERE visibility = 'withdrawn' OR suppress_original) AS blk_n,
      (SELECT coalesce(bit_xor(hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM publications WHERE visibility = 'withdrawn' OR suppress_original) AS blk_xor,
      (SELECT count(*)::int FROM sources WHERE ${relevantSource}) AS source_n,
      (SELECT coalesce(bit_xor(${sourceSignature}), 0)::text FROM sources WHERE ${relevantSource}) AS source_xor,
      ${ENGLISH ? tx`(SELECT updated_at FROM english_copy WHERE en IS NOT NULL ORDER BY updated_at DESC LIMIT 1)` : tx`NULL::timestamptz`} AS en_max,
      ${ENGLISH ? tx`(SELECT count(*)::int FROM english_copy WHERE en IS NOT NULL AND updated_at >= ${windowSince})` : tx`0`} AS ren_n,
      ${ENGLISH ? tx`(SELECT coalesce(bit_xor(hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text FROM english_copy WHERE en IS NOT NULL AND updated_at >= ${windowSince})` : tx`'0'`} AS ren_xor,
      ${ENGLISH && enAfter ? tx`(SELECT count(*)::int FROM english_copy WHERE en IS NOT NULL AND updated_at > ${enAfter})` : tx`0`} AS pending_en`;
  return wm!;
}

async function buildSqliteFromTx(tx: Db, snap: string, dbNow: Date, persistToDisk: boolean): Promise<IndexSnapshot> {
  const dir = persistToDisk ? searchIndexDir() : null;
  const tmpPath = dir ? path.join(dir, `.build.${process.pid}.${randomBytes(6).toString("hex")}.sqlite`) : null;
  if (dir) mkdirSync(dir, { recursive: true });
  const writer = new SqliteIndexWriter(tmpPath);
  try {
    const windowSince = new Date(dbNow.getTime() - 15 * 60_000);
    const [latestRow] = await tx<{ m: Date }[]>`SELECT updated_at AS m FROM publications ORDER BY updated_at DESC LIMIT 1`;
    if (latestRow?.m) { writer.pubMaxAt = latestRow.m; writer.pubMaxIso = latestRow.m.toISOString(); }

    let after = "";
    for (;;) {
      const rows = await tx<PubRow[]>`
        SELECT article_id, source_id, visibility, eligible, selected, seat, channel, category, tags, score,
               timeline_at, sort_at, coalesce(published_at, discovered_at) AS pub_or_disc, visible_after,
               title, original_title, summary, search_text, updated_at,
               hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
        FROM publications WHERE (eligible OR selected) AND article_id > ${after} ORDER BY article_id LIMIT 2000`;
      for (const r of rows) writer.addPub(r);
      if (rows.length < 2000) break;
      after = rows[rows.length - 1]!.article_id;
    }
    writer.materializeDocs();

    after = "";
    for (;;) {
      const result = await tx<PoolRow[]>`
        SELECT article_id, direct, body, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
        FROM pool_search WHERE article_id > ${after} ORDER BY article_id LIMIT 2000`.forEach((r) => { after = r.article_id; writer.addPool(r); });
      if (result.count < 2000) break;
    }
    writer.flushBodyBits();

    const [recentPubRows, blockedRows, sourceRows] = await Promise.all([
      tx<{ article_id: string; row_sig: string }[]>`
        SELECT article_id, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
        FROM publications WHERE updated_at >= ${windowSince}`,
      tx<{ article_id: string; row_sig: string }[]>`
        SELECT article_id, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
        FROM publications WHERE visibility = 'withdrawn' OR suppress_original`,
      tx<{ id: string; tier: string; participation_mode: string; row_sig: string }[]>`
        SELECT id, tier, participation_mode, ${sourceSignature}::text AS row_sig FROM sources WHERE ${relevantSource}`,
    ]);
    let blockedXor = 0n, sourceXor = 0n;
    const t1Sources: string[] = [], blockedSources: string[] = [];
    for (const r of blockedRows) blockedXor ^= BigInt(r.row_sig);
    for (const r of sourceRows) {
      if (r.tier === "T1") t1Sources.push(r.id);
      if (r.participation_mode !== "editorial") blockedSources.push(r.id);
      sourceXor ^= BigInt(r.row_sig);
    }

    let recentEnRows: Array<{ zh_hash: string; row_sig: string }> = [];
    if (ENGLISH) {
      after = "";
      for (;;) {
        const rows = await tx<Array<EngRow & { en: string }>>`
          SELECT zh_hash, en, original_of, updated_at,
                 hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
          FROM english_copy WHERE en IS NOT NULL AND zh_hash > ${after} ORDER BY zh_hash LIMIT 5000`;
        for (const r of rows) writer.addEnglish(r);
        if (rows.length < 5000) break;
        after = rows[rows.length - 1]!.zh_hash;
      }
      const origIds = writer.finishEnglish();
      if (origIds.size > 0) {
        const markAllowed = writer.db.prepare("UPDATE english SET allowed = 1 WHERE original_of = ?");
        const ids = [...origIds];
        for (let i = 0; i < ids.length; i += 5000) {
          const allowedRows = await tx<{ article_id: string }[]>`
            SELECT article_id FROM publications
            WHERE article_id = ANY(${ids.slice(i, i + 5000)}::text[]) AND visibility <> 'withdrawn' AND NOT suppress_original`;
          for (const r of allowedRows) markAllowed.run(r.article_id);
        }
      }
      recentEnRows = await tx<{ zh_hash: string; row_sig: string }[]>`
        SELECT zh_hash, hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
        FROM english_copy WHERE en IS NOT NULL AND updated_at >= ${windowSince}`;
    }
    writer.flushDirectBits();

    writer.commit({
      snap, windowSinceMs: windowSince.getTime(), blockedXor: blockedXor.toString(),
      sourceCount: sourceRows.length, sourceXor: sourceXor.toString(), t1Sources, blockedSources,
      blockedArticles: blockedRows.map((r) => [r.article_id, r.row_sig]),
      recentPubSigs: recentPubRows.map((r) => [r.article_id, r.row_sig]),
      recentEnSigs: recentEnRows.map((r) => [r.zh_hash, r.row_sig]),
    });

    if (tmpPath && dir) {
      writer.db.exec("PRAGMA journal_mode = DELETE");
      writer.db.close();
      const finalPath = currentIndexPath();
      renameSync(tmpPath, finalPath);
      diskBuildCount++;
      pruneOrphanTempFiles(dir);
      const opened = openReadOnlyDiskFile(finalPath);
      if (!opened) throw new Error("failed to reopen newly built search index");
      return opened;
    }
    const memHandle = openSnapshot(writer.db, null, null);
    if (!memHandle) throw new Error("failed to open in-memory search index");
    return memHandle;
  } catch (err) {
    try { writer.db.close(); } catch { /* ignore */ }
    if (tmpPath) rmSync(tmpPath, { force: true });
    throw err;
  }
}

async function refreshRecentPubWindow(db: Db, c: DiskCorpus) {
  const rows = await db<{ article_id: string; row_sig: string }[]>`
    SELECT article_id, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
    FROM publications WHERE updated_at >= ${c.windowSince}`;
  const { map, xor } = toSigMap(rows.map((r) => [r.article_id, r.row_sig]));
  c.recentPubSigs = map; c.recentPubXor = xor;
}

async function refreshRecentEnWindow(db: Db, c: DiskCorpus) {
  const rows = await db<{ zh_hash: string; row_sig: string }[]>`
    SELECT zh_hash, hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
    FROM english_copy WHERE en IS NOT NULL AND updated_at >= ${c.windowSince}`;
  const { map, xor } = toSigMap(rows.map((r) => [r.zh_hash, r.row_sig]));
  c.recentEnSigs = map; c.recentEnXor = xor;
}

async function loadSourceScope(db: Db, c: DiskCorpus) {
  const rows = await db<{ id: string; tier: string; participation_mode: string; row_sig: string }[]>`
    SELECT id, tier, participation_mode, ${sourceSignature}::text AS row_sig FROM sources WHERE ${relevantSource}`;
  const nextT1 = new Set<string>(), nextBlocked = new Set<string>();
  let xor = 0n;
  for (const r of rows) {
    if (r.tier === "T1") nextT1.add(r.id);
    if (r.participation_mode !== "editorial") nextBlocked.add(r.id);
    xor ^= BigInt(r.row_sig);
  }
  c.t1Sources = nextT1; c.blockedSources = nextBlocked; c.sourceCount = rows.length; c.sourceXor = xor;
  syncSourceCodeFlags(c);
}

async function loadAllBlocked(db: Db, c: DiskCorpus): Promise<Set<string>> {
  const rows = await db<{ article_id: string; row_sig: string }[]>`
    SELECT article_id, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
    FROM publications WHERE visibility = 'withdrawn' OR suppress_original`;
  const next = new Map<string, bigint>(), changed = new Set<string>();
  let xor = 0n;
  for (const r of rows) {
    const sig = BigInt(r.row_sig);
    next.set(r.article_id, sig); xor ^= sig;
    if (c.blockedArticles.get(r.article_id) !== sig) changed.add(r.article_id);
  }
  for (const id of c.blockedArticles.keys()) if (!next.has(id)) changed.add(id);
  c.blockedArticles = next; c.blockedXor = xor;
  return changed;
}

async function refreshAllowedOriginals(db: Db, c: DiskCorpus) {
  const origSet = new Set<string>();
  for (const r of c.stmts.getDistinctOriginalOf.all() as Array<{ original_of: string }>) origSet.add(r.original_of);
  for (const entry of c.deltaEn.values()) if (entry?.originalOf) origSet.add(entry.originalOf);
  const allowed = new Set<string>(), origIds = [...origSet];
  for (let i = 0; i < origIds.length; i += 5000) {
    const rows = await db<{ article_id: string }[]>`
      SELECT article_id FROM publications
      WHERE article_id = ANY(${origIds.slice(i, i + 5000)}::text[]) AND visibility <> 'withdrawn' AND NOT suppress_original`;
    for (const r of rows) allowed.add(r.article_id);
  }
  c.allowedOriginalsOverride = allowed;
}

function toDocRow(r: PubRow, pool: { direct: string; body: string } | null): DocRow {
  const searchText = searchTextOf(r), hasBody = Boolean(pool?.body.length);
  return {
    id: r.article_id, source_id: r.source_id, visibility: r.visibility,
    eligible: r.eligible ? 1 : 0, selected: r.selected ? 1 : 0, seat: r.seat ? 1 : 0,
    channel: r.channel, category: r.category, tags: encodeTags(indexTags({ tags: r.tags, title: r.title, originalTitle: r.original_title ?? null })), score: r.score === null ? null : Number(r.score),
    timeline_ms: r.timeline_at.getTime(), sort_ms: r.sort_at.getTime(), pub_disc_ms: r.pub_or_disc.getTime(),
    visible_after_ms: r.visible_after ? r.visible_after.getTime() : null,
    title_lower: withNameParts(r.title), title_zh_hash: sha256(r.title),
    summary_zh_hash: r.summary ? sha256(r.summary) : null, search_text: searchText, pub_sig: r.row_sig,
    has_pool: pool ? 1 : 0, pool_direct: pool ? poolTextOverride(pool.direct, searchText) : null,
    has_body: hasBody ? 1 : 0, body: hasBody ? pool!.body : "",
  };
}

async function applyPubAndPoolIds(tx: Db, c: DiskCorpus, ids: string[]) {
  if (!ids.length) return;
  const [deltaPubs, deltaPools] = await Promise.all([
    tx<PubRow[]>`
      SELECT article_id, source_id, visibility, eligible, selected, seat, channel, category, tags, score,
             timeline_at, sort_at, coalesce(published_at, discovered_at) AS pub_or_disc, visible_after,
             title, original_title, summary, search_text, updated_at,
             hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
      FROM publications WHERE article_id = ANY(${ids}::text[])`,
    tx<PoolRow[]>`
      SELECT article_id, direct, body, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
      FROM pool_search WHERE article_id = ANY(${ids}::text[])`,
  ]);
  const pubMap = new Map(deltaPubs.map((r) => [r.article_id, r])), poolMap = new Map(deltaPools.map((r) => [r.article_id, r]));
  for (const id of ids) {
    const baseMeta = c.stmts.getDocMetaById.get(id) as { slot: number; pub_sig: string } | undefined;
    const baseSlot = baseMeta?.slot;
    const prevPoolSig = c.deltaPools.has(id)
      ? c.deltaPools.get(id)?.poolSig
      : (baseSlot !== undefined ? c.stmts.getPoolBySlot.get(baseSlot) : c.stmts.getOrphanPoolById.get(id)) as { pool_sig: string } | undefined;
    if (typeof prevPoolSig === "bigint") { c.poolXor ^= prevPoolSig; c.poolCount--; }
    else if (prevPoolSig) { c.poolXor ^= BigInt(prevPoolSig.pool_sig); c.poolCount--; }

    const prevPubSig = c.deltaPubs.has(id) ? c.deltaPubs.get(id)?.pub_sig : baseMeta?.pub_sig;
    if (prevPubSig) { c.pubXor ^= BigInt(prevPubSig); c.pubCount--; }
    if (baseSlot !== undefined) c.overriddenDocSlots.add(baseSlot);

    const nextPoolRow = poolMap.get(id);
    const nextPool = nextPoolRow ? { direct: nextPoolRow.direct.toLowerCase(), body: nextPoolRow.body.toLowerCase(), poolSig: BigInt(nextPoolRow.row_sig) } : null;
    c.deltaPools.set(id, nextPool);
    if (nextPool) { c.poolXor ^= nextPool.poolSig; c.poolCount++; }

    const nextPubRow = pubMap.get(id);
    if (nextPubRow && (nextPubRow.eligible || nextPubRow.selected)) {
      c.deltaPubs.set(id, toDocRow(nextPubRow, nextPool));
      c.pubXor ^= BigInt(nextPubRow.row_sig); c.pubCount++;
      if (nextPubRow.updated_at > c.pubMaxAt) { c.pubMaxAt = nextPubRow.updated_at; c.pubMaxIso = c.pubMaxAt.toISOString(); }
    } else {
      c.deltaPubs.set(id, null);
    }
  }
}

const NEEDS_DISK_REBUILD = Symbol("NEEDS_DISK_REBUILD");

async function rebuildInMemoryAndSwap(tx: Db, snap: string, dbNow: Date): Promise<DiskCorpus> {
  const rebuilt = loadCorpus(await buildSqliteFromTx(tx, snap, dbNow, false));
  closeHandle(active);
  active = rebuilt;
  return rebuilt;
}

/** Serialize full disk builds across API and Worker processes, including across index formats. */
async function rebuildDiskSerialized(beforeIno: number | null): Promise<{ corpus: DiskCorpus; builtBySelf: boolean }> {
  const deadline = Date.now() + BUILD_LOCK_MAX_WAIT_MS;
  for (;;) {
    const attempt = await sql.begin("isolation level repeatable read read only", async (tx) => {
      const [lk] = await tx<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${buildLockKey()})) AS ok`;
      if (!lk?.ok) return null;
      const reloaded = tryReloadDiskIndex();
      if (reloaded && reloaded.fileIno !== null && reloaded.fileIno !== beforeIno) return { corpus: reloaded, builtBySelf: false };
      const [snapRow] = await tx<{ snap: string; db_now: Date }[]>`
        SELECT pg_current_snapshot()::text AS snap, now() AS db_now, (SELECT 1 FROM pool_search LIMIT 1) AS probe`;
      const rebuilt = loadCorpus(await buildSqliteFromTx(tx, snapRow!.snap, snapRow!.db_now, true));
      closeHandle(active);
      active = rebuilt;
      return { corpus: rebuilt, builtBySelf: true };
    });
    if (attempt) return attempt;
    await new Promise((r) => setTimeout(r, BUILD_LOCK_WAIT_MS));
    const reloaded = tryReloadDiskIndex();
    if (reloaded && reloaded.fileIno !== null && reloaded.fileIno !== beforeIno) return { corpus: reloaded, builtBySelf: false };
    if (Date.now() >= deadline) throw new Error("timed out waiting for disk search index build lock");
  }
}

async function syncInSnapshot(tx: Db, persistToDisk: boolean): Promise<DiskCorpus | typeof NEEDS_DISK_REBUILD> {
  if (persistToDisk) tryReloadDiskIndex();
  const [snapRow] = await tx<{ snap: string; db_now: Date }[]>`
    SELECT pg_current_snapshot()::text AS snap, now() AS db_now, (SELECT 1 FROM pool_search LIMIT 1) AS probe`;
  const snap = snapRow!.snap;
  if (active && active.snap === snap) return active;
  const needRebuild = () => (persistToDisk ? Promise.resolve(NEEDS_DISK_REBUILD) : rebuildInMemoryAndSwap(tx, snap, snapRow!.db_now));
  if (!active) return needRebuild();

  const c = active;
  try {
    if (c.pubCount > fullXorMaxPubs) {
      const wm = await queryWatermarks(tx, c.windowSince);
      const pubMaxIso = wm.pub_max?.toISOString() ?? "", enMaxIso = wm.en_max?.toISOString() ?? "";
      const rpubChanged = wm.rpub_n !== c.recentPubSigs.size || BigInt(wm.rpub_xor) !== c.recentPubXor;
      const blockedChanged = c.blockedArticles.size !== wm.blk_n || c.blockedXor !== BigInt(wm.blk_xor);
      const sourcesChanged = c.sourceCount !== wm.source_n || c.sourceXor !== BigInt(wm.source_xor);

      const touchedPubIds = new Set<string>();
      let nextPubSigs: Map<string, bigint> | null = null, nextPubXor = 0n;
      if (rpubChanged) {
        const recentRows = await tx<{ article_id: string; row_sig: string }[]>`
          SELECT article_id, hashtextextended(article_id || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
          FROM publications WHERE updated_at >= ${c.windowSince} LIMIT 5000`;
        if (recentRows.length >= 5_000) return needRebuild();
        const prevSigs = new Map(c.recentPubSigs);
        nextPubSigs = new Map<string, bigint>();
        for (const r of recentRows) {
          const sig = BigInt(r.row_sig);
          nextPubSigs.set(r.article_id, sig); nextPubXor ^= sig;
          if (prevSigs.get(r.article_id) !== sig) touchedPubIds.add(r.article_id);
          prevSigs.delete(r.article_id);
        }
        for (const removedId of prevSigs.keys()) touchedPubIds.add(removedId);
      }
      if (pubMaxIso !== c.pubMaxIso && touchedPubIds.size === 0) {
        const since = new Date(Math.max(0, c.pubMaxAt.getTime() - 5_000));
        const changed = await tx<{ article_id: string }[]>`SELECT article_id FROM publications WHERE updated_at >= ${since} LIMIT 5000`;
        if (changed.length >= 5_000) return needRebuild();
        for (const r of changed) touchedPubIds.add(r.article_id);
      }
      if (blockedChanged) for (const id of await loadAllBlocked(tx, c)) touchedPubIds.add(id);
      if (touchedPubIds.size > 0) {
        let newPubDelta = 0;
        for (const id of touchedPubIds) if (!c.deltaPubs.has(id)) newPubDelta++;
        if (c.deltaPubs.size + newPubDelta > MAX_DELTA_ROWS) return needRebuild();
        await applyPubAndPoolIds(tx, c, [...touchedPubIds]);
      }
      if (nextPubSigs) { c.recentPubSigs = nextPubSigs; c.recentPubXor = nextPubXor; }
      if (wm.pub_max) { c.pubMaxAt = wm.pub_max; c.pubMaxIso = pubMaxIso; }
      if (sourcesChanged) await loadSourceScope(tx, c);

      if (ENGLISH) {
        const renChanged = wm.ren_n !== c.recentEnSigs.size || BigInt(wm.ren_xor) !== c.recentEnXor;
        let needAllowedRefresh = blockedChanged || touchedPubIds.size > 0;
        const touchedEnHashes = new Set<string>(), removedEnHashes = new Set<string>();
        let nextEnSigs: Map<string, bigint> | null = null, nextEnXor = 0n;
        if (renChanged) {
          const recentEnRows = await tx<{ zh_hash: string; row_sig: string }[]>`
            SELECT zh_hash, hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
            FROM english_copy WHERE en IS NOT NULL AND updated_at >= ${c.windowSince} LIMIT 5000`;
          if (recentEnRows.length >= 5_000) return needRebuild();
          const prevEnSigs = new Map(c.recentEnSigs);
          nextEnSigs = new Map<string, bigint>();
          for (const r of recentEnRows) {
            const sig = BigInt(r.row_sig);
            nextEnSigs.set(r.zh_hash, sig); nextEnXor ^= sig;
            if (prevEnSigs.get(r.zh_hash) !== sig) touchedEnHashes.add(r.zh_hash);
            prevEnSigs.delete(r.zh_hash);
          }
          for (const removedHash of prevEnSigs.keys()) removedEnHashes.add(removedHash);
        }
        if (enMaxIso !== c.enMaxIso && touchedEnHashes.size === 0 && removedEnHashes.size === 0) {
          const since = new Date(Math.max(0, c.enMaxAt.getTime() - 5_000));
          const changedEn = await tx<{ zh_hash: string }[]>`
            SELECT zh_hash FROM english_copy WHERE en IS NOT NULL AND updated_at >= ${since} LIMIT 5000`;
          if (changedEn.length >= 5_000) return needRebuild();
          for (const r of changedEn) touchedEnHashes.add(r.zh_hash);
        }
        if (touchedEnHashes.size > 0 || removedEnHashes.size > 0) {
          let newEnDelta = 0;
          for (const h of touchedEnHashes) if (!c.deltaEn.has(h)) newEnDelta++;
          for (const h of removedEnHashes) if (!c.deltaEn.has(h) && !touchedEnHashes.has(h)) newEnDelta++;
          if (c.deltaEn.size + newEnDelta > MAX_DELTA_ROWS) return needRebuild();
          const removePrevEn = (zhHash: string) => {
            if (c.deltaEn.has(zhHash)) { const prev = c.deltaEn.get(zhHash); if (prev) { c.enXor ^= prev.rowSig; c.enCount--; } }
            else {
              const baseEn = c.stmts.getEnByHash.get(zhHash) as { row_sig: string } | undefined;
              if (baseEn) { c.enXor ^= BigInt(baseEn.row_sig); c.enCount--; }
            }
          };
          for (const removedHash of removedEnHashes) { removePrevEn(removedHash); c.deltaEn.set(removedHash, null); }
          if (touchedEnHashes.size > 0) {
            const deltaEn = await tx<Array<EngRow & { en: string }>>`
              SELECT zh_hash, en, original_of, updated_at,
                     hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)::text AS row_sig
              FROM english_copy WHERE zh_hash = ANY(${[...touchedEnHashes]}::text[]) AND en IS NOT NULL`;
            for (const r of deltaEn) {
              const sig = BigInt(r.row_sig);
              removePrevEn(r.zh_hash);
              c.deltaEn.set(r.zh_hash, { zhHash: r.zh_hash, enLower: withNameParts(r.en), originalOf: r.original_of, rowSig: sig });
              c.enXor ^= sig; c.enCount++;
              if (r.original_of) needAllowedRefresh = true;
              if (r.updated_at > c.enMaxAt) { c.enMaxAt = r.updated_at; c.enMaxIso = c.enMaxAt.toISOString(); }
            }
          }
        }
        if (nextEnSigs) { c.recentEnSigs = nextEnSigs; c.recentEnXor = nextEnXor; }
        if (wm.en_max) { c.enMaxAt = wm.en_max; c.enMaxIso = enMaxIso; }
        if (isCacheNotifyConnected() && Date.now() - c.englishCheckedAtMs >= SAFETY_SYNC_MS) {
          const [audit] = await tx<{ n: number; sig: string }[]>`
            SELECT count(*)::int AS n, coalesce(bit_xor(hashtextextended(zh_hash || ':' || xmin::text || ':' || ctid::text, 0)), 0)::text AS sig
            FROM english_copy WHERE en IS NOT NULL`;
          if (audit!.n !== c.enCount || BigInt(audit!.sig) !== c.enXor) return needRebuild();
          c.englishCheckedAtMs = Date.now();
        }
        if (needAllowedRefresh) await refreshAllowedOriginals(tx, c);
      }

      if (snapRow!.db_now.getTime() - c.windowSince.getTime() > 30 * 60_000) {
        c.windowSince = new Date(snapRow!.db_now.getTime() - 15 * 60_000);
        await refreshRecentPubWindow(tx, c);
        if (ENGLISH) await refreshRecentEnWindow(tx, c);
      }
      c.snap = snap;
      return c;
    }

    const [sigs] = await tx<{
      pub_n: number; pub_xor: string; pool_n: number; pool_xor: string; blk_n: number; blk_xor: string;
      source_n: number; source_xor: string; en_n: number; en_xor: string;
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

    const targetPubXor = BigInt(sigs!.pub_xor), targetPoolXor = BigInt(sigs!.pool_xor);
    let pubsTouched = false;
    if (c.pubCount !== sigs!.pub_n || c.pubXor !== targetPubXor || c.poolCount !== sigs!.pool_n || c.poolXor !== targetPoolXor) {
      const since = new Date(Math.max(0, c.pubMaxAt.getTime() - 2_000));
      const changed = await tx<{ article_id: string }[]>`SELECT article_id FROM publications WHERE updated_at >= ${since}`;
      let newChanged = 0;
      for (const r of changed) if (!c.deltaPubs.has(r.article_id)) newChanged++;
      if (changed.length > 0 && changed.length <= MAX_DELTA_ROWS && c.deltaPubs.size + newChanged <= MAX_DELTA_ROWS) {
        await applyPubAndPoolIds(tx, c, changed.map((r) => r.article_id));
        await refreshRecentPubWindow(tx, c);
      }
      if (c.pubCount !== sigs!.pub_n || c.pubXor !== targetPubXor || c.poolCount !== sigs!.pool_n || c.poolXor !== targetPoolXor) {
        return needRebuild();
      }
      pubsTouched = true;
    }

    const blockedChanged = c.blockedArticles.size !== sigs!.blk_n || c.blockedXor !== BigInt(sigs!.blk_xor);
    if (blockedChanged) await loadAllBlocked(tx, c);
    if (c.sourceCount !== sigs!.source_n || c.sourceXor !== BigInt(sigs!.source_xor)) await loadSourceScope(tx, c);
    if (ENGLISH) {
      if (c.enCount !== sigs!.en_n || c.enXor !== BigInt(sigs!.en_xor)) return needRebuild();
      if (blockedChanged || pubsTouched) await refreshAllowedOriginals(tx, c);
    }
    c.snap = snap;
    return c;
  } catch (err) {
    closeHandle(active); active = null;
    throw err;
  }
}

async function syncCorpus(db: Db): Promise<DiskCorpus> {
  while (syncing) await syncing.catch(() => {});
  const persistToDisk = !isEphemeralDb(db), connected = isCacheNotifyConnected(), epoch = cacheNotifyEpoch();
  if (db === sql && active && connected && active.pubCount > fullXorMaxPubs
      && syncedWhileListening && syncedListenEpoch === epoch && !corpusDirty && Date.now() - lastSyncedAtMs < SAFETY_SYNC_MS) {
    return active;
  }

  const seqBefore = dirtySeq;
  syncing = (async () => {
    if (persistToDisk) {
      tryReloadDiskIndex();
      if (!active) {
        const res = await rebuildDiskSerialized(null);
        if (res.builtBySelf) return res.corpus;
      }
    }
    if (active && (!connected || active.pubCount <= fullXorMaxPubs)) {
      const [fast] = await db.unsafe<{ snap: string }[]>(
        "SELECT pg_current_snapshot()::text AS snap, (SELECT 1 FROM pool_search LIMIT 1) AS probe",
      );
      if (active.snap === fast!.snap) return active;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const outcome = db === sql
        ? await sql.begin("isolation level repeatable read read only", (tx) => syncInSnapshot(tx, persistToDisk))
        : await syncInSnapshot(db, persistToDisk);
      if (outcome !== NEEDS_DISK_REBUILD) return outcome;
      const res = await rebuildDiskSerialized(active?.fileIno ?? null);
      if (res.builtBySelf) return res.corpus;
    }
    return (await rebuildDiskSerialized(active?.fileIno ?? null)).corpus;
  })().then((result) => {
    lastSyncedAtMs = Date.now(); syncedWhileListening = db === sql && connected; syncedListenEpoch = epoch;
    if (dirtySeq === seqBefore) corpusDirty = false;
    return result;
  }, (error: unknown) => {
    closeHandle(active); active = null; corpusDirty = true;
    throw error;
  }).finally(() => { syncing = null; });
  return syncing;
}

const isOriginalAllowedWith = (override: ReadonlySet<string> | null, orig: string | null, baseAllowed: number | null) =>
  orig === null || (override !== null ? override.has(orig) : baseAllowed === 1);

function resolveEn(
  c: DiskCorpus, enOverrides: ReadonlyMap<string, DeltaEnEntry | null> | null, allowedOverride: ReadonlySet<string> | null,
  hash: string | null, baseText?: string | null, baseOrig?: string | null, baseAllowed?: number | null,
): string | null {
  if (!ENGLISH || !hash) return null;
  if (enOverrides?.has(hash)) {
    const entry = enOverrides.get(hash);
    return entry && isOriginalAllowedWith(allowedOverride, entry.originalOf, null) ? entry.enLower : null;
  }
  if (baseText !== undefined) {
    return baseText !== null && isOriginalAllowedWith(allowedOverride, baseOrig ?? null, baseAllowed ?? 0) ? baseText : null;
  }
  const base = c.stmts.getEnByHash.get(hash) as { en_lower: string; original_of: string | null; allowed: number } | undefined;
  return base && isOriginalAllowedWith(allowedOverride, base.original_of, base.allowed) ? base.en_lower : null;
}

function candidateBaseSlots(
  c: DiskCorpus, compiled: readonly TermCheck[], entityTag: string | null,
  enOverrides: ReadonlyMap<string, DeltaEnEntry | null> | null, allowedOverride: ReadonlySet<string> | null,
  overriddenSlots: ReadonlySet<number>, directOnly: boolean, slotPredicate?: (slot: number) => boolean,
): { slots: number[]; anyBodyMask: Uint32Array | null } {
  const docWords = c.docWords;
  if (docWords === 0) return { slots: [], anyBodyMask: null };
  const finalMask = new Uint32Array(docWords).fill(0xffffffff);
  const rem = c.docNextSlot & 31;
  if (rem) finalMask[docWords - 1]! &= (1 << rem) - 1;

  const termMask = new Uint32Array(docWords);
  const bodyTmp = directOnly ? null : new Uint32Array(docWords);
  const anyBodyMask = directOnly ? null : new Uint32Array(docWords);
  for (const term of compiled) {
    matchDiskBits(c.stmts.getDirectBit, term.docRows, c.docNextSlot, docWords, termMask);
    if (bodyTmp && anyBodyMask && matchDiskBits(c.stmts.getBodyBit, term.docRows, c.docNextSlot, docWords, bodyTmp)) {
      for (let w = 0; w < docWords; w++) { const bw = bodyTmp[w]!; termMask[w]! |= bw; anyBodyMask[w]! |= bw; }
    }
    if (ENGLISH && enOverrides && enOverrides.size > 0) {
      for (const entry of enOverrides.values()) {
        if (entry && isOriginalAllowedWith(allowedOverride, entry.originalOf, null) && hasTerm(entry.enLower, term)) {
          for (const row of c.stmts.getSlotsByZhHash.all(entry.zhHash) as Array<{ slot: number }>) {
            termMask[row.slot >>> 5]! |= 1 << (row.slot & 31);
          }
        }
      }
    }
    for (let w = 0; w < docWords; w++) finalMask[w]! &= termMask[w]!;
  }
  if (entityTag !== null) {
    for (const row of c.stmts.getSlotsByEntityTag.all(entityTag) as Array<{ slot: number }>) {
      finalMask[row.slot >>> 5]! |= 1 << (row.slot & 31);
    }
  }
  const slots: number[] = [];
  forEachBit(finalMask, docWords, (slot) => {
    if (!overriddenSlots.has(slot) && (!slotPredicate || slotPredicate(slot))) slots.push(slot);
  });
  return { slots, anyBodyMask };
}

const isListedSlot = (c: DiskCorpus, s: number, nowMs: number) =>
  (c.docFlags[s]! & (FLAG_PUBLIC | FLAG_ELIGIBLE)) === (FLAG_PUBLIC | FLAG_ELIGIBLE)
  && (!(c.docFlags[s]! & FLAG_SELECTED) || c.docVisibleAfterMs[s]! <= nowMs);
const isSeatedSlot = (c: DiskCorpus, s: number, nowMs: number) =>
  (c.docFlags[s]! & (FLAG_PUBLIC | FLAG_SELECTED | FLAG_SEAT)) === (FLAG_PUBLIC | FLAG_SELECTED | FLAG_SEAT)
  && c.docVisibleAfterMs[s]! <= nowMs;
const visibleAfterMs = (p: DocRow) => (p.visible_after_ms === null ? (p.selected ? Infinity : -Infinity) : p.visible_after_ms);
const isListedAt = (p: DocRow, nowMs: number) => p.visibility === "public" && p.eligible === 1 && (!p.selected || visibleAfterMs(p) <= nowMs);
const isSeatedAt = (p: DocRow, nowMs: number) => p.visibility === "public" && p.selected === 1 && p.seat === 1 && visibleAfterMs(p) <= nowMs;
const compareTimeDesc = (a: { timeline_ms: number; id: string }, b: { timeline_ms: number; id: string }) =>
  (b.timeline_ms !== a.timeline_ms ? b.timeline_ms - a.timeline_ms : (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));

function matchesTimelineFilters(t1: ReadonlySet<string>, pub: DocRow, f: TimelineFilters): boolean {
  if (f.channel && f.channel !== "all") {
    if (f.channel === "firstParty") { if (!t1.has(pub.source_id)) return false; }
    else if (pub.channel !== f.channel) return false;
  }
  return (!f.category || pub.category === f.category) && (!f.tag || hasTag(pub.tags, f.tag));
}

function makeSlotFilter(c: DiskCorpus, f: TimelineFilters, nowMs: number, requirePool: boolean): (slot: number) => boolean {
  const ch = f.channel && f.channel !== "all" ? f.channel : null;
  const catCode = f.category ? (c.categoryToCode.get(f.category) ?? -1) : 0;
  return (s: number) => {
    if (!isListedSlot(c, s, nowMs) || (requirePool && !(c.docFlags[s]! & FLAG_HAS_POOL))) return false;
    if (ch !== null) {
      if (ch === "firstParty") { if (!c.t1SourceFlag[c.docSource[s]!]) return false; }
      else if (c.docChannel[s]! !== (ch === "x" ? 1 : 0)) return false;
    }
    return catCode === 0 || c.docCategory[s]! === catCode;
  };
}

function slotBatchArgs(slots: readonly number[], start: number, count: number): number[] {
  const args = new Array<number>(BATCH_SIZE);
  for (let i = 0; i < count; i++) args[i] = slots[start + i]!;
  for (let i = count; i < BATCH_SIZE; i++) args[i] = -1;
  return args;
}

function fetchSlotChunk<T>(batchStmt: StatementSync, singleStmt: StatementSync, slots: readonly number[], start: number, count: number): T[] {
  if (count <= 0) return [];
  if (count === 1) { const row = singleStmt.get(slots[start]!) as T | undefined; return row ? [row] : []; }
  return batchStmt.all(...slotBatchArgs(slots, start, count)) as T[];
}

function createChunkedReader<T>(slots: readonly number[], loadChunk: (start: number, count: number) => T[], shouldStop?: (nextSlot: number) => boolean) {
  let bi = 0, fetched = 0, ci = 0, chunk: T[] = [];
  return async (): Promise<T | null> => {
    while (ci >= chunk.length) {
      if (bi >= slots.length || shouldStop?.(slots[bi]!)) return null;
      if (fetched >= YIELD_EVERY_ROWS) { fetched = 0; await yieldToEventLoop(); }
      const n = Math.min(BATCH_SIZE, slots.length - bi);
      chunk = loadChunk(bi, n);
      bi += n; ci = 0; fetched += n;
    }
    return chunk[ci++]!;
  };
}

function snapshotOverlay(c: DiskCorpus) {
  return {
    deltas: c.deltaPubs.size > 0 ? [...c.deltaPubs.values()].filter((p): p is DocRow => p !== null) : [],
    overriddenSlots: c.overriddenDocSlots.size > 0 ? new Set(c.overriddenDocSlots) : c.overriddenDocSlots,
    enOverrides: c.deltaEn.size > 0 ? new Map(c.deltaEn) : null,
    allowedOverride: c.allowedOriginalsOverride,
    t1Sources: c.t1Sources,
    blockedSources: c.blockedSources,
  };
}

/** Listed reports whose own search text contains all terms, newest first. */
export async function searchListedBySubstrings(
  db: Db, opts: { tokens: readonly string[]; compactKey?: string; now?: Date; limit?: number },
): Promise<string[]> {
  const tokens = opts.tokens.filter(Boolean).map((t) => t.toLowerCase());
  if (!tokens.length || (opts.limit !== undefined && opts.limit <= 0)) return [];
  const nowMs = opts.now?.getTime() ?? Date.now();
  const c = acquireHandle(await syncCorpus(db));
  try {
    const limit = opts.limit ?? 2000, ov = snapshotOverlay(c), baseSlots: number[] = [];
    if (c.docWords > 0) {
      const mask = new Uint32Array(c.docWords);
      if (matchDiskBits(c.stmts.getDirectBit, tokens.flatMap((t) => rowsForTerm(Buffer.from(t), DOC_ROWS2, DOC_ROWS3)), c.docNextSlot, c.docWords, mask)) {
        forEachBit(mask, c.docWords, (s) => {
          if (!ov.overriddenSlots.has(s) && isListedSlot(c, s, nowMs) && !c.blockedSourceFlag[c.docSource[s]!]) baseSlots.push(s);
        });
      }
    }
    const deltas = ov.deltas.filter((p) => isListedAt(p, nowMs) && !ov.blockedSources.has(p.source_id)).sort(compareTimeDesc);
    // Include the typographic hyphens accepted in linked names as well as ASCII separators.
    const compact = (text: string) => text.replace(/[\s._\u2010-\u2013-]+/g, ""), key = opts.compactKey?.toLowerCase();
    const nextBase = createChunkedReader<{ slot: number; id: string; search_text: string }>(
      baseSlots, (start, n) => fetchSlotChunk(c.stmts.getListedBatch, c.stmts.getListedSingle, baseSlots, start, n),
    );
    const out: string[] = [];
    let di = 0, curBase = await nextBase();
    while ((curBase !== null || di < deltas.length) && out.length < limit) {
      let id: string, searchText: string;
      if (di >= deltas.length || (curBase !== null && (
        c.docTimelineMs[curBase.slot]! > deltas[di]!.timeline_ms
        || (c.docTimelineMs[curBase.slot]! === deltas[di]!.timeline_ms && curBase.id > deltas[di]!.id)
      ))) {
        id = curBase!.id; searchText = curBase!.search_text; curBase = await nextBase();
      } else {
        id = deltas[di]!.id; searchText = deltas[di]!.search_text; di++;
      }
      if (tokens.every((t) => searchText.includes(t)) && (!key || compact(searchText).includes(key))) out.push(id);
    }
    return out;
  } finally {
    releaseHandle(c);
  }
}

export async function searchPoolIds(
  db: Db,
  opts: { terms: readonly string[]; entityTag: string | null; tab: "time" | "relevance"; filters: PoolFilters; now: Date; offset: number; limit: number; cap: number },
): Promise<{ ids: string[]; total: number }> {
  const c = acquireHandle(await syncCorpus(db));
  try { return await searchPoolCorpus(c, opts); } finally { releaseHandle(c); }
}

async function searchPoolCorpus(c: DiskCorpus, opts: Parameters<typeof searchPoolIds>[1]) {
  const compiled = compileTerms(opts.terms), nowMs = opts.now.getTime(), ov = snapshotOverlay(c), isTime = opts.tab === "time";
  // Slots carry channel and category. Tags and the displayed score require the full row, before
  // counting and pagination in either search order (both index rows and recent updates).
  const { tag, fields, minScore } = opts.filters;
  const fieldTags = poolFieldTags(fields);
  const matchesRow = (pub: DocRow) => (minScore === undefined || (pub.score !== null && Math.round(pub.score) >= minScore))
    && (!tag || hasTag(pub.tags, tag))
    && (!fieldTags.length || fieldTags.some(t => hasTag(pub.tags, t)));
  const slotPred = makeSlotFilter(c, opts.filters, nowMs, !isTime && opts.entityTag === null);
  const { slots: baseSlots, anyBodyMask } = candidateBaseSlots(
    c, compiled, opts.entityTag, ov.enOverrides, ov.allowedOverride, ov.overriddenSlots, isTime, slotPred,
  );

  if (isTime) {
    const deltas = ov.deltas.filter((p) => isListedAt(p, nowMs) && matchesTimelineFilters(ov.t1Sources, p, opts.filters)).sort(compareTimeDesc);
    const ids: string[] = [], needEnd = opts.offset + opts.limit;
    let total = 0, di = 0;
    const nextBase = createChunkedReader<DocRow>(
      baseSlots, (start, n) => fetchSlotChunk(c.stmts.getPoolBatch, c.stmts.getPoolSingle, baseSlots, start, n),
    );
    let curBase = await nextBase();
    while (curBase !== null || di < deltas.length) {
      let pub: DocRow;
      if (di >= deltas.length) { pub = curBase!; curBase = await nextBase(); }
      else if (curBase === null || compareTimeDesc(deltas[di]!, curBase) < 0) { pub = deltas[di++]!; }
      else { pub = curBase; curBase = await nextBase(); }
      if (!matchesRow(pub)) continue;
      const hasSubject = opts.entityTag !== null && hasTag(pub.tags, opts.entityTag);
      let pageHit = hasSubject, countHit = hasSubject;
      if (!hasSubject) {
        const enTitle = resolveEn(c, ov.enOverrides, ov.allowedOverride, pub.title_zh_hash, pub.en_title, pub.en_title_orig, pub.en_title_allowed);
        const enSummary = resolveEn(c, ov.enOverrides, ov.allowedOverride, pub.summary_zh_hash, pub.en_summary, pub.en_summary_orig, pub.en_summary_allowed);
        const matchesDirect = (field: string) => compiled.every((t) => hasTerm(field, t) || (enTitle && hasTerm(enTitle, t)) || (enSummary && hasTerm(enSummary, t)));
        pageHit = matchesDirect(pub.search_text);
        countHit = pub.has_pool === 1 ? (pub.pool_direct == null ? pageHit : matchesDirect(pub.pool_direct)) : false;
      }
      if (pageHit && ids.length < needEnd) ids.push(pub.id);
      if (countHit && total < opts.cap) total += 1;
      if (ids.length >= needEnd && total >= opts.cap) break;
    }
    return { ids: ids.slice(opts.offset, opts.offset + opts.limit), total };
  }

  const scored: Array<{ id: string; rel: number; tie: number; timelineAtMs: number }> = [];
  const evaluate = (pub: DocRow, bodyMatches?: readonly number[]) => {
    if (!matchesRow(pub)) return;
    const hasSubject = opts.entityTag !== null && hasTag(pub.tags, opts.entityTag);
    if (pub.has_pool !== 1 && !hasSubject) return;
    const enTitle = resolveEn(c, ov.enOverrides, ov.allowedOverride, pub.title_zh_hash, pub.en_title, pub.en_title_orig, pub.en_title_allowed);
    const enSummary = resolveEn(c, ov.enOverrides, ov.allowedOverride, pub.summary_zh_hash, pub.en_summary, pub.en_summary_orig, pub.en_summary_allowed);
    let allMatched = pub.has_pool === 1, partScore = 0;
    if (pub.has_pool === 1) {
      const directText = pub.pool_direct ?? pub.search_text;
      for (const [i, term] of compiled.entries()) {
        const inDirect = hasTerm(directText, term) || (enTitle && hasTerm(enTitle, term)) || (enSummary && hasTerm(enSummary, term));
        const inBody = bodyMatches?.includes(i) || (pub.body && hasTerm(pub.body, term));
        if (!inDirect && !inBody) { allMatched = false; break; }
        if (inDirect) partScore += 3;
        if (inBody) partScore += 1;
      }
    }
    if (!allMatched && !hasSubject) return;
    const titleScore = compiled.reduce((sum, term) => sum + (hasTerm(pub.title_lower, term) || (enTitle && hasTerm(enTitle, term)) ? 6 : 0), 0);
    scored.push({
      id: pub.id, rel: (allMatched ? partScore : 0) + titleScore + (hasSubject ? 10 : 0),
      tie: (pub.selected && pub.seat ? 1000 : 0) + (pub.score ?? 0), timelineAtMs: pub.timeline_ms,
    });
  };

  // Partition candidates so slots whose body_bits cannot match any term never touch doc_bodies.
  const noBodySlots: number[] = [], withBodySlots: number[] = [];
  for (const s of baseSlots) {
    if ((c.docFlags[s]! & FLAG_HAS_BODY) && anyBodyMask && (anyBodyMask[s >>> 5]! & (1 << (s & 31)))) withBodySlots.push(s);
    else noBodySlots.push(s);
  }
  let scanned = 0;
  for (const [list, withBody] of [[noBodySlots, false], [withBodySlots, true]] as const) {
    for (let i = 0; i < list.length; i += BATCH_SIZE) {
      if (scanned >= YIELD_EVERY_ROWS) { scanned = 0; await yieldToEventLoop(); }
      const n = Math.min(BATCH_SIZE, list.length - i);
      const matches = new Map<number, number[]>();
      if (withBody) {
        for (const row of c.stmts.getBodyBatch.iterate(...slotBatchArgs(list, i, n)) as Iterable<{ slot: number; body: Uint8Array }>) {
          const body = asBuffer(row.body);
          const hits: number[] = [];
          for (let k = 0; k < compiled.length; k++) if (hasTerm(body, compiled[k]!)) hits.push(k);
          if (hits.length) matches.set(row.slot, hits);
        }
      }
      for (const row of fetchSlotChunk<DocRow>(c.stmts.getPoolBatch, c.stmts.getPoolSingle, list, i, n)) {
        evaluate(row, matches.get(row.slot!));
      }
      scanned += n;
    }
  }
  for (const pub of ov.deltas) {
    if (isListedAt(pub, nowMs) && matchesTimelineFilters(ov.t1Sources, pub, opts.filters)) evaluate(pub);
  }
  scored.sort((a, b) => b.rel - a.rel || b.tie - a.tie || b.timelineAtMs - a.timelineAtMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return { ids: scored.slice(opts.offset, opts.offset + opts.limit).map((s) => s.id), total: Math.min(scored.length, opts.cap) };
}

const PUBLIC_CATEGORY_MAP = new Map<PublicApiCategoryKey, ReadonlySet<string>>(
  (["ai-models", "ai-products", "industry", "paper", "tip", "opinion"] as const).map((pubCat) => [
    pubCat, new Set(CATEGORY_KEYS.filter((k) => toPublicApiCategory(k) === pubCat)),
  ]),
);

export async function searchV1Ids(
  db: Db,
  opts: { mode: "selected" | "all"; by: "timeline" | "published"; category: PublicApiCategoryKey | null; terms: readonly string[]; windowStartMs: number; nowMs: number; after: { a: number; i: string } | null; limit: number },
): Promise<string[]> {
  const c = acquireHandle(await syncCorpus(db));
  try { return await searchV1Corpus(c, opts); } finally { releaseHandle(c); }
}

async function searchV1Corpus(c: DiskCorpus, opts: Parameters<typeof searchV1Ids>[1]) {
  if (opts.limit <= 0) return [];
  const compiled = compileTerms(opts.terms), ov = snapshotOverlay(c);
  const allowedCategories = opts.category ? PUBLIC_CATEGORY_MAP.get(opts.category) ?? null : null;
  let allowedCatCodes: Set<number> | null = null;
  if (allowedCategories) {
    allowedCatCodes = new Set<number>();
    for (const key of allowedCategories) { const code = c.categoryToCode.get(key); if (code !== undefined) allowedCatCodes.add(code); }
  }
  const sortArr = opts.by === "published" ? c.docPubDiscMs : opts.mode === "selected" ? c.docSortMs : c.docTimelineMs;
  const afterA = opts.after?.a ?? Infinity;
  const { slots: baseSlots, anyBodyMask } = candidateBaseSlots(
    c, compiled, null, ov.enOverrides, ov.allowedOverride, ov.overriddenSlots, false,
    (s) => (opts.mode === "selected" ? isSeatedSlot(c, s, opts.nowMs) : isListedSlot(c, s, opts.nowMs))
      && (!allowedCatCodes || allowedCatCodes.has(c.docCategory[s]!))
      && sortArr[s]! >= opts.windowStartMs && sortArr[s]! <= opts.nowMs && sortArr[s]! <= afterA,
  );
  // Base slots are timeline_ms DESC; sort in-memory by sortArr DESC for selected/published order so we stop at limit.
  const naturalOrder = opts.by === "timeline" && opts.mode === "all";
  if (!naturalOrder && baseSlots.length > 1) baseSlots.sort((a, b) => sortArr[b]! - sortArr[a]! || a - b);

  const deltaEntries: Array<{ pub: DocRow; sortMs: number }> = [];
  for (const pub of ov.deltas) {
    if (!(opts.mode === "selected" ? isSeatedAt(pub, opts.nowMs) : isListedAt(pub, opts.nowMs))) continue;
    if (allowedCategories && (!pub.category || !allowedCategories.has(pub.category))) continue;
    const sortMs = opts.by === "published" ? pub.pub_disc_ms : opts.mode === "selected" ? pub.sort_ms : pub.timeline_ms;
    if (sortMs >= opts.windowStartMs && sortMs <= opts.nowMs && sortMs <= afterA) deltaEntries.push({ pub, sortMs });
  }
  deltaEntries.sort((a, b) => b.sortMs - a.sortMs || (a.pub.id < b.pub.id ? 1 : a.pub.id > b.pub.id ? -1 : 0));

  const matchesDoc = (pub: DocRow, sortMs: number): boolean => {
    if (opts.after && (sortMs > opts.after.a || (sortMs === opts.after.a && pub.id >= opts.after.i))) return false;
    const enTitle = resolveEn(c, ov.enOverrides, ov.allowedOverride, pub.title_zh_hash, pub.en_title, pub.en_title_orig, pub.en_title_allowed);
    const enSummary = resolveEn(c, ov.enOverrides, ov.allowedOverride, pub.summary_zh_hash, pub.en_summary, pub.en_summary_orig, pub.en_summary_allowed);
    let body: string | Buffer | undefined;
    for (const term of compiled) {
      if (hasTerm(pub.search_text, term) || (enTitle && hasTerm(enTitle, term)) || (enSummary && hasTerm(enSummary, term))) continue;
      if (!body) {
        if (pub.body) {
          body = pub.body;
        } else {
          const slot = pub.slot;
          if (slot === undefined || pub.has_body !== 1 || !anyBodyMask || !(anyBodyMask[slot >>> 5]! & (1 << (slot & 31)))) return false;
          const row = c.stmts.getBodyBytes.get(slot) as { body: Uint8Array } | undefined;
          if (!row) return false;
          body = asBuffer(row.body);
        }
      }
      if (!hasTerm(body, term)) return false;
    }
    return true;
  };

  const hits: Array<{ id: string; sortMs: number }> = [];
  let cutoffSortMs = -Infinity, di = 0;
  const nextBase = createChunkedReader<{ pub: DocRow; sortMs: number }>(
    baseSlots,
    (start, n) => {
      const rows = fetchSlotChunk<DocRow>(c.stmts.getPoolBatch, c.stmts.getPoolSingle, baseSlots, start, n);
      if (naturalOrder) return rows.map((pub) => ({ pub, sortMs: pub.timeline_ms }));
      const bySlot = new Map<number, DocRow>();
      for (const r of rows) bySlot.set(r.slot!, r);
      const ordered: Array<{ pub: DocRow; sortMs: number }> = [];
      for (let k = 0; k < n; k++) { const sl = baseSlots[start + k]!; const row = bySlot.get(sl); if (row) ordered.push({ pub: row, sortMs: sortArr[sl]! }); }
      return ordered;
    },
    (nextSlot) => hits.length >= opts.limit && sortArr[nextSlot]! < cutoffSortMs,
  );

  let curBase = await nextBase();
  while (curBase !== null || di < deltaEntries.length) {
    const nextDelta = di < deltaEntries.length ? deltaEntries[di]! : null;
    const nextSortMs = curBase !== null && nextDelta !== null ? Math.max(curBase.sortMs, nextDelta.sortMs) : (curBase?.sortMs ?? nextDelta!.sortMs);
    if (hits.length >= opts.limit && nextSortMs < cutoffSortMs) break;
    let item: { pub: DocRow; sortMs: number };
    if (nextDelta === null || (curBase !== null && curBase.sortMs >= nextDelta.sortMs)) {
      item = curBase!; curBase = await nextBase();
    } else {
      item = nextDelta; di++;
    }
    if (matchesDoc(item.pub, item.sortMs)) {
      hits.push({ id: item.pub.id, sortMs: item.sortMs });
      if (hits.length === opts.limit) cutoffSortMs = item.sortMs;
    }
  }
  hits.sort((a, b) => b.sortMs - a.sortMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return hits.slice(0, opts.limit).map((x) => x.id);
}

/** Rebuild the shared read-only disk search index when missing or changed past cooldown/threshold. */
export async function refreshDiskSearchIndex(
  options: { force?: boolean; minIntervalMs?: number; maxPendingChanges?: number; nowMs?: number } = {},
): Promise<{ rebuilt: boolean; docs: number }> {
  if (isEphemeralDb(sql)) return { rebuilt: false, docs: 0 };
  const deadline = Date.now() + BUILD_LOCK_MAX_WAIT_MS;
  for (;;) {
    let existing: IndexSnapshot | null = null;
    try {
      const outcome = await sql.begin("isolation level repeatable read read only", async (tx) => {
        const [lk] = await tx<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${buildLockKey()})) AS ok`;
        if (!lk?.ok) return null;
        if (!options.force) existing = openReadOnlyDiskFile(currentIndexPath());
        const [snapRow] = await tx<{ snap: string; db_now: Date }[]>`
          SELECT pg_current_snapshot()::text AS snap, now() AS db_now, (SELECT 1 FROM pool_search LIMIT 1) AS probe`;
        if (existing) {
          if (existing.snap === snapRow!.snap) return { rebuilt: false, docs: existing.pubCount };
          const wm = await queryWatermarks(tx, existing.windowSince, existing.pubMaxAt, existing.enMaxAt);
          const pubSame = (wm.pub_max?.toISOString() ?? "") === existing.pubMaxIso
            && wm.rpub_n === existing.recentPubSigs.size && BigInt(wm.rpub_xor) === existing.recentPubXor;
          const blkSame = existing.blockedArticles.size === wm.blk_n && existing.blockedXor === BigInt(wm.blk_xor);
          const srcSame = existing.sourceCount === wm.source_n && existing.sourceXor === BigInt(wm.source_xor);
          const enSame = !ENGLISH || ((wm.en_max?.toISOString() ?? "") === existing.enMaxIso
            && wm.ren_n === existing.recentEnSigs.size && BigInt(wm.ren_xor) === existing.recentEnXor);
          // Never rewrite the disk file when only unrelated tables advanced PG's snapshot.
          if (pubSame && blkSame && srcSame && enSame) return { rebuilt: false, docs: existing.pubCount };
          const minIntervalMs = options.minIntervalMs ?? 0;
          const maxPending = options.maxPendingChanges ?? WORKER_PENDING_REBUILD_THRESHOLD;
          const ageMs = (options.nowMs ?? Date.now()) - existing.builtAtMs;
          const pendingChanges = wm.pending_pubs + (ENGLISH ? wm.pending_en : 0);
          if (minIntervalMs > 0 && ageMs < minIntervalMs && pendingChanges < maxPending) {
            return { rebuilt: false, docs: existing.pubCount };
          }
        }
        const built = await buildSqliteFromTx(tx, snapRow!.snap, snapRow!.db_now, true);
        const docs = built.pubCount;
        closeHandle(built);
        return { rebuilt: true, docs };
      });
      if (outcome) return outcome;
    } finally {
      closeHandle(existing);
    }
    if (!options.force) {
      const cur = openReadOnlyDiskFile(currentIndexPath());
      const docs = cur?.pubCount ?? 0;
      closeHandle(cur);
      return { rebuilt: false, docs };
    }
    if (Date.now() >= deadline) throw new Error("timed out waiting for disk search index build lock");
    await new Promise((r) => setTimeout(r, BUILD_LOCK_WAIT_MS));
  }
}

/** Worker-side background maintainer: builds and atomically refreshes the shared disk index. */
export function startSearchIndexMaintainer(onError?: (err: unknown) => void): () => Promise<void> {
  let stopped = false, debounceTimer: NodeJS.Timeout | null = null, inflight: Promise<void> | null = null;
  const runRefresh = () => {
    if (stopped || inflight) return;
    inflight = refreshDiskSearchIndex({
      minIntervalMs: WORKER_MIN_INTERVAL_MS,
      maxPendingChanges: WORKER_PENDING_REBUILD_THRESHOLD,
    }).then(() => {}).catch((err) => { onError?.(err); }).finally(() => { inflight = null; });
  };
  const unsub = registerLocalCacheInvalidator((scope) => {
    if (!stopped && !debounceTimer && matchesCacheScope(scope, ["lists", "reports"])) {
      debounceTimer = setTimeout(() => { debounceTimer = null; runRefresh(); }, WORKER_DEBOUNCE_MS);
      debounceTimer.unref();
    }
  });
  const interval = setInterval(runRefresh, WORKER_REFRESH_INTERVAL_MS);
  interval.unref();
  runRefresh();
  return async () => {
    stopped = true; unsub(); clearInterval(interval);
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (inflight) await inflight;
    closeSearchIndex();
  };
}

/** Build the same disk-backed SQLite index from streamed fixtures, without a PostgreSQL connection. */
export async function createCorpusFromRowsForTest(
  _count: number,
  pubs: Iterable<PubRow> | AsyncIterable<PubRow>,
  pool: Iterable<PoolRow> | AsyncIterable<PoolRow>,
  english: Iterable<EngRow & { en: string }> = [],
  allowedOriginals: Iterable<string> = [],
  options: { diskPath?: string } = {},
) {
  const ownedDir = options.diskPath ? null : path.join(os.tmpdir(), `aihot-search-test-${process.pid}-${randomBytes(6).toString("hex")}`);
  const filePath = options.diskPath ?? path.join(ownedDir!, "index.sqlite");
  mkdirSync(path.dirname(filePath), { recursive: true });
  const writer = new SqliteIndexWriter(filePath);
  try {
    for await (const r of pubs) if (r.eligible || r.selected) writer.addPub(r);
    writer.materializeDocs();
    for await (const r of pool) writer.addPool(r);
    writer.flushBodyBits();
    if (ENGLISH) {
      const allowedSet = new Set(allowedOriginals);
      for (const r of english) writer.addEnglish(r, allowedSet);
      writer.finishEnglish();
    }
    writer.flushDirectBits();
    writer.commit({
      snap: "test", windowSinceMs: 0, blockedXor: "0", sourceCount: 0, sourceXor: "0",
      t1Sources: [], blockedSources: [], blockedArticles: [], recentPubSigs: [], recentEnSigs: [],
    });
    writer.db.exec("PRAGMA journal_mode = DELETE");
  } finally {
    writer.db.close();
  }
  const snapshot = openReadOnlyDiskFile(filePath);
  if (!snapshot) throw new Error("failed to open test search index");
  const reader = loadCorpus(snapshot);
  return {
    filePath, fileBytes: statSync(filePath).size,
    pool: (opts: Parameters<typeof searchPoolIds>[1]) => searchPoolCorpus(reader, opts),
    v1: (opts: Parameters<typeof searchV1Ids>[1]) => searchV1Corpus(reader, opts),
    close() { closeHandle(reader); if (ownedDir) rmSync(ownedDir, { recursive: true, force: true }); },
  };
}

/** Open an already-built disk search index file read-only (for multi-process memory benchmarks). */
export function openCorpusFromDiskForTest(filePath: string) {
  const snapshot = openReadOnlyDiskFile(filePath);
  if (!snapshot) throw new Error(`failed to open disk search index at ${filePath}`);
  const reader = loadCorpus(snapshot);
  return {
    pool: (opts: Parameters<typeof searchPoolIds>[1]) => searchPoolCorpus(reader, opts),
    v1: (opts: Parameters<typeof searchV1Ids>[1]) => searchV1Corpus(reader, opts),
    close() { closeHandle(reader); },
  };
}
