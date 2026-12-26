// Single-process in-memory 60d ActiveEditorialIndex (~6 MiB) and 48h SignalWaitingRing (~4 MiB).
// Replaces the 60 MiB RecallVectors float32 LRU and repeated full-window recallPool SQL scans.
// Strictly read-only on `embeddings` (writes remain exclusive to providers/embeddings.ts).
import {
  averageInt8Vectors, decodeInt8Vector, dotInt8, encodeInt8Vector, type Int8Vector,
} from "@aihot/contracts/grouping";
import { sql } from "../db.ts";
import type { RecoveryRead } from "./recovery.ts";
import { quotedTweetId } from "../content/posts.ts";
import { sha256 } from "../lib/ids.ts";
import { EMBEDDING_DIMS, EMBEDDING_MODEL, embeddingsAvailable, ensureInt8Embeddings } from "../providers/embeddings.ts";
import { failureKind } from "../providers/receipts.ts";
import { isCompositeAnalysis } from "../publication/scope.ts";
import { reportText } from "./relate.ts";
import { bilingualSim, extractSignature, idfPrior, type CanonicalSignature } from "./signature.ts";
import { factCosine, pickStoryCore, THRESHOLDS, type IndexedFact } from "./graph.ts";

export interface WaitingSignalEntry {
  articleId: string;
  revision: number;
  sourceId: string;
  observedAtMs: number;
  vec: Int8Vector | null;
  sig: CanonicalSignature;
  /** Map<factId, lastEvaluatedEvidenceVersion>: fixes answeredFacts permanent ban & caps retries <= 3. */
  evaluatedVersions: Map<number, number>;
  attempts: number;
}

const INDEX_WINDOW_DAYS = 60;
const SIGNAL_PREFILTER_DAYS = 7;
const SIGNAL_PREFILTER_SLOT_DAYS = 14;
const SIGNAL_PREFILTER_ZH_DF_CAP = 25;
const SYNC_INTERVAL_MS = 60_000;
const SLOT_DF_CAP = 80;
const MAX_REP_SIGS = 8;
const MAX_REP_VECS = 5;
const MAX_MUTATION_LOG = 256;
/** PK ID lookback window for incremental sync so concurrent out-of-order sequence commits are never skipped. */
const ID_LOOKBACK = 200;
/** Timestamp overlap (> 60s idle_in_transaction_session_timeout) so slow committing transactions are never missed. */
const CURSOR_OVERLAP_MS = 65_000;

export interface SelectedBackgroundEntry {
  articleId: string;
  factId: number | null;
  sourceId: string;
  discoveredAtMs: number;
  visibleAfterMs: number;
  text: string;
  vec: Int8Vector | null;
}

export interface IndexMutation {
  version: number;
  kind: "fact" | "selected" | "reset";
  factId?: number;
  storyId?: number;
  articleId?: string;
}

interface SelectedDbRow {
  article_id: string;
  visibility?: string;
  selected?: boolean;
  fact_id: number | null;
  source_id: string;
  discovered_at: Date;
  visible_after: Date | null;
  title: string;
  summary: string | null;
  orig_title: string;
  updated_at: Date;
  text_hash: string | null;
  vec_i8: Buffer | null;
  legacy_vec: Buffer | null;
}

// For zero-cost cold start on existing 1024d text-embedding-v4 rows:
// Matryoshka prefix slicing reuses the first EMBEDDING_DIMS floats when EMBEDDING_MODEL is
// text-embedding-v4 (1024 -> 64..512). Non-Matryoshka models keep strict length validation.
function decodeLegacyFloatArray(data: Buffer | null): Int8Vector | null {
  if (!data || data.length < 20) return null;
  if (data.readInt32BE(0) !== 1 || data.readInt32BE(16) !== 1) return null;
  const len = data.readInt32BE(12);
  if (len <= 0 || data.length < 20 + len * 8) return null;
  let targetDims = len;
  if (EMBEDDING_DIMS > 0 && len !== EMBEDDING_DIMS) {
    if (EMBEDDING_MODEL === "text-embedding-v4" && len === 1024 && EMBEDDING_DIMS < 1024) {
      targetDims = EMBEDDING_DIMS;
    } else {
      return null;
    }
  }
  const vec = new Float32Array(targetDims);
  for (let i = 0; i < targetDims; i++) {
    if (data.readInt32BE(20 + i * 8) === -1) return null;
    const v = data.readFloatBE(24 + i * 8);
    if (!Number.isFinite(v)) return null;
    vec[i] = v;
  }
  return decodeInt8Vector(encodeInt8Vector(vec));
}

function isOutageLike(error: unknown): boolean {
  const kind = failureKind(error);
  return kind === "outage" || kind === "budget" || kind === "off";
}

function decodeRowVector(vecI8: Buffer | null, legacyVec: Buffer | null): Int8Vector | null {
  const v = decodeInt8Vector(vecI8);
  if (v && (EMBEDDING_DIMS === 0 || v.data.length === EMBEDDING_DIMS)) return v;
  return decodeLegacyFloatArray(legacyVec);
}

interface IndexDbRow {
  article_id: string;
  fact_id: number;
  story_id: number;
  fact_title: string;
  title: string;
  title_zh: string | null;
  summary_zh: string | null;
  url: string;
  source_id: string;
  first_party: boolean;
  published_at: Date | null;
  discovered_at: Date;
  publication_time: string | null;
  x_post: { tweetId?: string | null; replyTo?: string | null; quoted?: { tweetId?: string | null; url?: string } | null } | null;
  scope: string | null;
  subjects: string[] | null;
  fact_frame: { subject?: string | null; action?: string | null; object?: string | null; occurredAt?: string | null } | null;
  selected: boolean;
  vec_i8: Buffer | null;
  legacy_vec: Buffer | null;
  updated_at: Date;
}

export class ActiveEditorialIndex {
  /** One read-only batch snapshot. Its caller never starts the live index's hydration or delta sync. */
  static async forRecovery({ db, graph }: RecoveryRead): Promise<ActiveEditorialIndex> {
    const index = new ActiveEditorialIndex();
    if (!graph.articleIds.length) return index;
    const cutoff = new Date(Date.now() - INDEX_WINDOW_DAYS * 86_400_000);
    const rows = await db<(IndexDbRow & SelectedDbRow)[]>`
      SELECT a.id AS article_id, p.fact_id, p.story_id, f.title AS fact_title, a.title AS orig_title,
        a.title, p.title AS title_zh, p.summary AS summary_zh, a.url, a.source_id, (s.tier = 'T1') AS first_party,
        a.published_at, a.discovered_at, a.publication_time, a.x_post,
        an.output->>'scope' AS scope, an.subjects, an.output->'fact' AS fact_frame,
        p.selected, p.visible_after, p.updated_at,
        NULL AS text_hash, NULL AS vec_i8, NULL AS legacy_vec
      FROM articles a JOIN publications p ON p.article_id = a.id JOIN sources s ON s.id = a.source_id
      JOIN analyses an ON an.id = p.analysis_id JOIN facts f ON f.id = p.fact_id
      WHERE a.id = ANY(${graph.articleIds}::text[]) AND f.id = ANY(${graph.factIds}::bigint[])
        AND GREATEST(a.discovered_at, a.created_at) > ${cutoff}
      ORDER BY p.fact_id, a.id`;
    for (const row of rows) {
      index.ingestDbRow(row, false);
      if (row.selected) index.ingestSelectedRow({ ...row, title: row.title_zh ?? row.title, summary: row.summary_zh }, +cutoff, false);
    }
    return index;
  }

  private readonly facts = new Map<number, IndexedFact>();
  private readonly factSources = new Map<number, Set<string>>();
  private readonly factMembers = new Map<number, Set<string>>();
  /** Raw fact_articles (primary/report) row counts per cached fact: detects cross-process SQL detaches without touching analyses. */
  private readonly factRawCounts = new Map<number, number>();
  /** Representative embedding texts for facts that entered the DB without precomputed embeddings. */
  private readonly missingVecCandidates = new Map<number, { articleId: string; text: string }>();
  /** Compact 60d selected publications pool (~1.5k rows, <1 MiB) serving recallSelectedBackground in RAM. */
  private readonly selectedEntries = new Map<string, SelectedBackgroundEntry>();
  private readonly storyFacts = new Map<number, Set<number>>();
  private readonly storyCores = new Map<number, IndexedFact>();
  private readonly slotInv = new Map<string, Set<number>>();
  private readonly artifactInv = new Map<string, Set<number>>();
  private readonly entityInv = new Map<string, Set<number>>();
  private preFilterCache: {
    entities: ReadonlySet<string>;
    proper: ReadonlySet<string>;
    slots: ReadonlySet<string>;
    discZh: ReadonlySet<string>;
  } | null = null;
  private preFilterAnchorMs = 0;
  private preFilterDirty = true;
  private latestFactMs = 0;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private readonly dirtyFacts = new Set<number>();
  private readonly dirtyStories = new Set<number>();
  private reloadingDirty: Promise<void> | null = null;
  private lastSyncWallMs = 0;
  private lastCursor: Date = new Date(0);
  private lastSelectedCursor: Date = new Date(0);
  private lastFactId = 0;
  private lastAnalysisId = 0;
  /** Bounded IDs/timestamps already processed within lookback windows to avoid redundant reloads. */
  private readonly seenAnalysisIds = new Set<number>();
  private readonly seenPubUpdates = new Map<string, number>();
  private _mutationVersion = 0;
  private readonly mutationLog: IndexMutation[] = [];

  get size(): number {
    return this.facts.size;
  }

  get storyCount(): number {
    return this.storyCores.size;
  }

  get selectedCount(): number {
    return this.selectedEntries.size;
  }

  get mutationVersion(): number {
    return this._mutationVersion;
  }

  private recordMutation(entry: Omit<IndexMutation, "version">): void {
    this._mutationVersion += 1;
    this.mutationLog.push({ version: this._mutationVersion, ...entry });
    if (this.mutationLog.length > MAX_MUTATION_LOG) {
      this.mutationLog.splice(0, this.mutationLog.length - MAX_MUTATION_LOG);
    }
  }

  /** Summarizes in-memory fact/story/selected changes strictly after `sinceVersion` for concurrent commit verification. */
  mutationsSince(sinceVersion: number): {
    overflow: boolean;
    hadReset: boolean;
    factIds: Set<number>;
    storyIds: Set<number>;
    selectedArticleIds: Set<string>;
  } {
    const factIds = new Set<number>();
    const storyIds = new Set<number>();
    const selectedArticleIds = new Set<string>();
    if (sinceVersion >= this._mutationVersion) {
      return { overflow: false, hadReset: false, factIds, storyIds, selectedArticleIds };
    }
    if (this.mutationLog.length === 0 || sinceVersion < this.mutationLog[0]!.version - 1) {
      return { overflow: true, hadReset: true, factIds, storyIds, selectedArticleIds };
    }
    let hadReset = false;
    for (const m of this.mutationLog) {
      if (m.version <= sinceVersion) continue;
      if (m.kind === "reset") {
        hadReset = true;
      } else if (m.kind === "fact") {
        if (m.factId !== undefined) factIds.add(m.factId);
        if (m.storyId !== undefined) storyIds.add(m.storyId);
      } else if (m.kind === "selected" && m.articleId !== undefined) {
        selectedArticleIds.add(m.articleId);
      }
    }
    return { overflow: false, hadReset, factIds, storyIds, selectedArticleIds };
  }

  getSelectedEntries(): IterableIterator<SelectedBackgroundEntry> {
    return this.selectedEntries.values();
  }

  getSelectedEntry(articleId: string): SelectedBackgroundEntry | undefined {
    return this.selectedEntries.get(articleId);
  }

  upsertSelectedEntry(entry: SelectedBackgroundEntry, trackMutation = true): void {
    this.selectedEntries.set(entry.articleId, entry);
    if (trackMutation) this.recordMutation({ kind: "selected", articleId: entry.articleId });
  }

  removeSelectedEntry(articleId: string, trackMutation = true): void {
    if (this.selectedEntries.delete(articleId) && trackMutation) {
      this.recordMutation({ kind: "selected", articleId });
    }
  }

  private ingestSelectedRow(row: SelectedDbRow, cutoffMs: number, trackMutation: boolean): void {
    const discoveredAtMs = row.discovered_at.getTime();
    if (row.visibility !== undefined && (row.visibility !== "public" || !row.selected || discoveredAtMs <= cutoffMs)) {
      this.removeSelectedEntry(row.article_id, trackMutation);
      return;
    }
    const existing = this.selectedEntries.get(row.article_id);
    const text = reportText(row.title, row.summary, row.orig_title);
    // Validate embedding text_hash against the current public title/summary (matching storedInt8Vectors),
    // so an editorial revision never pairs stale vectors with revised public copy.
    const decoded = row.text_hash === sha256(text) ? decodeRowVector(row.vec_i8, row.legacy_vec) : null;
    const entry: SelectedBackgroundEntry = {
      articleId: row.article_id,
      factId: row.fact_id === null ? null : Number(row.fact_id),
      sourceId: row.source_id,
      discoveredAtMs,
      // SQL `selectedCondition(now)` treats `visible_after IS NULL` as unreleased (`NULL <= now` is FALSE).
      visibleAfterMs: row.visible_after ? row.visible_after.getTime() : Number.POSITIVE_INFINITY,
      text,
      vec: decoded ?? (existing && existing.text === text ? existing.vec : null),
    };
    this.upsertSelectedEntry(entry, trackMutation);
  }

  /**
   * Incremental <0.2ms sync of the 60d in-memory selected pool via `publications_updated_idx`.
   * Captures DB clock BEFORE querying so concurrent commits are never skipped past `lastSelectedCursor`.
   */
  async syncSelectedDelta(now = new Date()): Promise<void> {
    if (!this.loaded) return;
    const cutoffMs = now.getTime() - INDEX_WINDOW_DAYS * 86_400_000;
    const [clock] = await sql<{ db_now: Date }[]>`SELECT now() AS db_now`;
    const nextCursor = clock?.db_now ?? now;
    const since = new Date(this.lastSelectedCursor.getTime() - CURSOR_OVERLAP_MS);
    const rows = await sql<SelectedDbRow[]>`
      SELECT p.article_id, p.visibility, p.selected, p.fact_id, p.source_id, p.discovered_at, p.visible_after,
             p.title, p.summary, a.title AS orig_title, p.updated_at, e.text_hash,
             CASE WHEN cardinality(e.vector) = 0 THEN e.vec_i8 ELSE NULL END AS vec_i8,
             CASE WHEN cardinality(e.vector) > 0 OR e.vec_i8 IS NULL THEN array_send(e.vector) ELSE NULL END AS legacy_vec
      FROM publications p
      JOIN articles a ON a.id = p.article_id
      LEFT JOIN embeddings e ON e.kind = 'article' AND e.ref_id = p.article_id AND e.model = ${EMBEDDING_MODEL}
      WHERE p.updated_at >= ${since}
      ORDER BY p.updated_at, p.article_id`;
    for (const row of rows) {
      this.ingestSelectedRow(row, cutoffMs, false);
    }
    if (nextCursor > this.lastSelectedCursor) this.lastSelectedCursor = nextCursor;
    // Evict entries that aged past the 60d reading window.
    for (const [id, entry] of this.selectedEntries) {
      if (entry.discoveredAtMs <= cutoffMs) this.selectedEntries.delete(id);
    }
  }

  /**
   * Cold-loads 60d active editorial facts using GREATEST(a.discovered_at, a.created_at) so backdated
   * imports ingested together (Case 18) still see each other without breaking fixed-clock test fixtures.
   */
  async ensureLoaded(refNow?: Date, forceSync = false): Promise<void> {
    if (this.loaded) {
      while (this.reloadingDirty || this.dirtyFacts.size > 0 || this.dirtyStories.size > 0) {
        if (this.reloadingDirty) {
          await this.reloadingDirty;
        } else {
          this.reloadingDirty = this.reloadDirty().finally(() => {
            this.reloadingDirty = null;
          });
          await this.reloadingDirty;
        }
      }
      await this.syncIfStale(forceSync);
      return;
    }
    this.loading ??= (async () => {
      // Clear dirty sets before querying so any invalidation arriving mid-load is preserved for the next ensureLoaded.
      this.dirtyFacts.clear();
      this.dirtyStories.clear();
      const now = refNow ?? new Date();
      const cutoff = new Date(now.getTime() - INDEX_WINDOW_DAYS * 86_400_000);
      // Capture baseline watermarks BEFORE the cold-load queries so concurrent commits arriving
      // after snapshot start are never skipped on the first incremental sync.
      const [baseline] = await sql<{ max_an: number; max_fact: number; db_now: Date }[]>`
        SELECT coalesce((SELECT max(id) FROM analyses), 0)::bigint AS max_an,
               coalesce((SELECT max(id) FROM facts), 0)::bigint AS max_fact,
               now() AS db_now`;
      const [rows, selectedRows, recentAnRows] = await Promise.all([
        sql<IndexDbRow[]>`
          SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title,
                 a.title, coalesce(p.title, an.title_zh) AS title_zh, coalesce(p.summary, an.summary_zh) AS summary_zh,
                 a.url, a.source_id, (s.tier = 'T1') AS first_party,
                 a.published_at, a.discovered_at, a.publication_time, a.x_post,
                 an.output->>'scope' AS scope, an.subjects, an.output->'fact' AS fact_frame,
                 coalesce(p.selected, false) AS selected,
                 CASE WHEN cardinality(e.vector) = 0 THEN e.vec_i8 ELSE NULL END AS vec_i8,
                 CASE WHEN cardinality(e.vector) > 0 OR e.vec_i8 IS NULL THEN array_send(e.vector) ELSE NULL END AS legacy_vec,
                 GREATEST(f.updated_at, a.updated_at, coalesce(p.updated_at, a.updated_at)) AS updated_at
          FROM fact_articles fa
          JOIN facts f ON f.id = fa.fact_id
          JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
          JOIN articles a ON a.id = fa.article_id
          JOIN sources s ON s.id = a.source_id
          LEFT JOIN publications p ON p.article_id = a.id
          LEFT JOIN LATERAL (
            SELECT title_zh, summary_zh, subjects, output FROM analyses x
            WHERE x.article_id = a.id ORDER BY input_revision DESC, id DESC LIMIT 1
          ) an ON true
          LEFT JOIN embeddings e ON e.kind = 'article' AND e.ref_id = a.id AND e.model = ${EMBEDDING_MODEL}
          WHERE fa.role IN ('primary', 'report')
            AND NOT ${isCompositeAnalysis(sql`an`)}
            AND p.visibility IS DISTINCT FROM 'withdrawn'
            AND GREATEST(a.discovered_at, a.created_at) > ${cutoff}
          ORDER BY fa.fact_id, fa.article_id`,
        sql<SelectedDbRow[]>`
          SELECT p.article_id, p.fact_id, p.source_id, p.discovered_at, p.visible_after,
                 p.title, p.summary, a.title AS orig_title, p.updated_at, e.text_hash,
                 CASE WHEN cardinality(e.vector) = 0 THEN e.vec_i8 ELSE NULL END AS vec_i8,
                 CASE WHEN cardinality(e.vector) > 0 OR e.vec_i8 IS NULL THEN array_send(e.vector) ELSE NULL END AS legacy_vec
          FROM publications p
          JOIN articles a ON a.id = p.article_id
          LEFT JOIN embeddings e ON e.kind = 'article' AND e.ref_id = p.article_id AND e.model = ${EMBEDDING_MODEL}
          WHERE p.visibility = 'public' AND p.selected
            AND p.discovered_at > ${cutoff}`,
        sql<{ id: number }[]>`
          SELECT id FROM analyses WHERE id > ${Math.max(0, Number(baseline?.max_an ?? 0) - ID_LOOKBACK)}`,
      ]);
      this.resetMemory();
      const dbNow = baseline?.db_now ?? now;
      this.lastAnalysisId = Number(baseline?.max_an ?? 0);
      this.lastFactId = Number(baseline?.max_fact ?? 0);
      for (const r of recentAnRows) {
        const aid = Number(r.id);
        this.seenAnalysisIds.add(aid);
        if (aid > this.lastAnalysisId) this.lastAnalysisId = aid;
      }
      for (const row of rows) {
        this.ingestDbRow(row, false);
        const fid = Number(row.fact_id);
        if (fid > this.lastFactId) this.lastFactId = fid;
      }
      if (this.facts.size > 0) {
        const rawCounts = await sql<{ fact_id: number; n: number }[]>`
          SELECT fact_id, count(*)::int AS n FROM fact_articles
          WHERE fact_id = ANY(${[...this.facts.keys()]}::bigint[]) AND role IN ('primary', 'report')
          GROUP BY fact_id`;
        for (const r of rawCounts) this.factRawCounts.set(Number(r.fact_id), Number(r.n));
      }
      const cutoffMs = cutoff.getTime();
      for (const row of selectedRows) {
        this.ingestSelectedRow(row, cutoffMs, false);
      }
      this.loaded = true;
      this.lastSyncWallMs = Date.now();
      this.lastCursor = dbNow;
      this.lastSelectedCursor = dbNow;
      this.preFilterDirty = true;
      if (this.missingVecCandidates.size > 0 && embeddingsAvailable()) {
        await this.hydrateMissingVectorsBestEffort();
      }
    })().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /**
   * Targeted immediate reload for facts/stories invalidated in-process (e.g. requestRegroup,
   * split, detach, correction), bypassing the 60s incremental sync throttle so surviving members
   * never suffer a blind window.
   */
  private async reloadDirty(): Promise<void> {
    const factIds = [...this.dirtyFacts];
    const storyIds = [...this.dirtyStories];
    this.dirtyFacts.clear();
    this.dirtyStories.clear();
    if (factIds.length === 0 && storyIds.length === 0) return;

    try {
      const rows = await sql<IndexDbRow[]>`
        SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title,
               a.title, coalesce(p.title, an.title_zh) AS title_zh, coalesce(p.summary, an.summary_zh) AS summary_zh,
               a.url, a.source_id, (s.tier = 'T1') AS first_party,
               a.published_at, a.discovered_at, a.publication_time, a.x_post,
               an.output->>'scope' AS scope, an.subjects, an.output->'fact' AS fact_frame,
               coalesce(p.selected, false) AS selected,
               CASE WHEN cardinality(e.vector) = 0 THEN e.vec_i8 ELSE NULL END AS vec_i8,
               CASE WHEN cardinality(e.vector) > 0 OR e.vec_i8 IS NULL THEN array_send(e.vector) ELSE NULL END AS legacy_vec,
               GREATEST(f.updated_at, a.updated_at, coalesce(p.updated_at, a.updated_at)) AS updated_at
        FROM fact_articles fa
        JOIN facts f ON f.id = fa.fact_id
        JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
        JOIN articles a ON a.id = fa.article_id
        JOIN sources s ON s.id = a.source_id
        LEFT JOIN publications p ON p.article_id = a.id
        LEFT JOIN LATERAL (
          SELECT title_zh, summary_zh, subjects, output FROM analyses x
          WHERE x.article_id = a.id ORDER BY input_revision DESC, id DESC LIMIT 1
        ) an ON true
        LEFT JOIN embeddings e ON e.kind = 'article' AND e.ref_id = a.id AND e.model = ${EMBEDDING_MODEL}
        WHERE fa.role IN ('primary', 'report')
          AND NOT ${isCompositeAnalysis(sql`an`)}
          AND p.visibility IS DISTINCT FROM 'withdrawn'
          AND (
            ${factIds.length > 0 ? sql`f.id = ANY(${factIds}::bigint[])` : sql`false`}
            OR ${storyIds.length > 0 ? sql`f.story_id = ANY(${storyIds}::bigint[])` : sql`false`}
          )
        ORDER BY fa.fact_id, fa.article_id`;
      // Snapshot prior evidenceVersion before eviction so partial reloads never regress version numbers.
      const prevVersions = new Map<number, number>();
      for (const fid of factIds) {
        const prev = this.facts.get(fid)?.evidenceVersion;
        if (prev !== undefined) prevVersions.set(fid, prev);
      }
      for (const sid of storyIds) {
        const fids = this.storyFacts.get(sid);
        if (fids) {
          for (const fid of fids) {
            const prev = this.facts.get(fid)?.evidenceVersion;
            if (prev !== undefined) prevVersions.set(fid, prev);
          }
        }
      }
      for (const fid of factIds) this.removeFactFromMemory(fid);
      for (const sid of storyIds) this.removeStoryFromMemory(sid);
      const reloadedFactIds = new Set<number>();
      for (const row of rows) {
        this.ingestDbRow(row, false);
        const fid = Number(row.fact_id);
        reloadedFactIds.add(fid);
        if (fid > this.lastFactId) this.lastFactId = fid;
        if (row.updated_at > this.lastCursor) this.lastCursor = row.updated_at;
      }
      if (reloadedFactIds.size > 0) {
        const rawCounts = await sql<{ fact_id: number; n: number }[]>`
          SELECT fact_id, count(*)::int AS n FROM fact_articles
          WHERE fact_id = ANY(${[...reloadedFactIds]}::bigint[]) AND role IN ('primary', 'report')
          GROUP BY fact_id`;
        for (const r of rawCounts) this.factRawCounts.set(Number(r.fact_id), Number(r.n));
      }
      for (const [fid, prevVer] of prevVersions) {
        const reloaded = this.facts.get(fid);
        if (reloaded && reloaded.evidenceVersion < prevVer) {
          reloaded.evidenceVersion = prevVer;
        }
      }
      this.recordMutation({ kind: "reset" });
      if (this.missingVecCandidates.size > 0 && embeddingsAvailable()) {
        await this.hydrateMissingVectorsBestEffort();
      }
    } catch (error) {
      for (const fid of factIds) this.dirtyFacts.add(fid);
      for (const sid of storyIds) this.dirtyStories.add(sid);
      throw error;
    }
  }

  /** Degrades gracefully to sparse fallback during embedding provider outage so non-selected reports never stall. */
  private async hydrateMissingVectorsBestEffort(): Promise<void> {
    try {
      await this.hydrateMissingVectors();
    } catch (error) {
      if (!isOutageLike(error)) throw error;
    }
  }

  /**
   * Computes and attaches 256d INT8 vectors for active facts that lack a centroid (e.g. direct SQL
   * fixtures in tests or imports without precomputed embeddings), batched 10 at a time via ensureInt8Embeddings.
   */
  async hydrateMissingVectors(maxFacts = 100): Promise<number> {
    if (!embeddingsAvailable() || this.missingVecCandidates.size === 0) return 0;
    const targets: Array<{ factId: number; id: string; text: string }> = [];
    for (const [factId, entry] of this.missingVecCandidates) {
      const fact = this.facts.get(factId);
      if (!fact || fact.centroid !== null) {
        this.missingVecCandidates.delete(factId);
        continue;
      }
      targets.push({ factId, id: entry.articleId, text: entry.text });
      if (targets.length >= maxFacts) break;
    }
    if (targets.length === 0) return 0;
    const vecs = await ensureInt8Embeddings(targets.map((t) => ({ id: t.id, text: t.text })));
    let hydrated = 0;
    for (const t of targets) {
      const vec = vecs.get(t.id);
      const fact = this.facts.get(t.factId);
      if (vec && fact) {
        if (fact.repVecs.length < MAX_REP_VECS) fact.repVecs.push(vec);
        fact.centroid = averageInt8Vectors(fact.repVecs);
        this.missingVecCandidates.delete(t.factId);
        this.recomputeStoryCore(fact.storyId);
        hydrated++;
      }
    }
    return hydrated;
  }

  /**
   * Lightweight 60s incremental sync using PK/updated_at watermarks (zero correlated `analyses` subqueries
   * and zero unindexed `GREATEST(a.updated_at, p.updated_at)` scans). Captures the DB clock BEFORE querying
   * and uses bounded ID/timestamp lookback windows with deduplication so concurrent or out-of-order commits
   * across processes are never permanently skipped.
   */
  async syncIfStale(force = false): Promise<void> {
    if (!this.loaded) return;
    if (!force && Date.now() - this.lastSyncWallMs < SYNC_INTERVAL_MS) return;
    this.lastSyncWallMs = Date.now();
    // Capture next cursor strictly BEFORE the delta queries run so concurrent commits after the
    // query snapshot are always covered on the next sync.
    const [clock] = await sql<{ db_now: Date }[]>`SELECT now() AS db_now`;
    const nextCursor = clock?.db_now ?? new Date();
    const since = new Date(this.lastCursor.getTime() - CURSOR_OVERLAP_MS);
    const factFloor = Math.max(0, this.lastFactId - ID_LOOKBACK);
    const analysisFloor = Math.max(0, this.lastAnalysisId - ID_LOOKBACK);
    const cachedStoryIds = [...this.storyFacts.keys()];
    const cachedFactIds = [...this.facts.keys()];

    const [merged, stateRows, recentFacts, updatedPubs, recentAnalyses] = await Promise.all([
      cachedStoryIds.length > 0
        ? sql<{ id: number; merged_into: number }[]>`
            SELECT id, merged_into FROM stories
            WHERE merged_into IS NOT NULL AND (id = ANY(${cachedStoryIds}::bigint[]) OR updated_at > ${since})`
        : sql<{ id: number; merged_into: number }[]>`
            SELECT id, merged_into FROM stories WHERE merged_into IS NOT NULL AND updated_at > ${since}`,
      // Lightweight PK-indexed member count & story liveness check (no analyses subquery, no publications join).
      cachedFactIds.length > 0
        ? sql<{ id: number; raw_count: number; story_dead: boolean; fact_touched: boolean }[]>`
            SELECT f.id,
                   count(fa.article_id) FILTER (WHERE fa.role IN ('primary', 'report'))::int AS raw_count,
                   (st.id IS NULL OR st.merged_into IS NOT NULL) AS story_dead,
                   (f.updated_at > ${this.lastCursor}) AS fact_touched
            FROM facts f
            LEFT JOIN stories st ON st.id = f.story_id
            LEFT JOIN fact_articles fa ON fa.fact_id = f.id
            WHERE f.id = ANY(${cachedFactIds}::bigint[])
            GROUP BY f.id, st.id, st.merged_into, f.updated_at`
        : Promise.resolve([]),
      // Cross-process new facts with ID lookback so out-of-order BIGSERIAL commits are never skipped.
      sql<{ id: number; updated_at: Date }[]>`SELECT id, updated_at FROM facts WHERE id > ${factFloor}`,
      // Cross-process publication updates / withdrawals (publications_updated_idx range scan + overlap).
      sql<{ id: number; article_id: string; updated_at: Date }[]>`
        SELECT DISTINCT fa.fact_id AS id, p.article_id, p.updated_at
        FROM publications p
        JOIN fact_articles fa ON fa.article_id = p.article_id
        WHERE p.updated_at > ${since} AND fa.role IN ('primary', 'report')`,
      // Cross-process new analyses / composite flips (analyses_pkey range scan + ID lookback).
      sql<{ id: number; an_id: number }[]>`
        SELECT DISTINCT fa.fact_id AS id, an.id AS an_id
        FROM analyses an
        JOIN fact_articles fa ON fa.article_id = an.article_id
        WHERE an.id > ${analysisFloor} AND fa.role IN ('primary', 'report')`,
    ]);

    for (const row of merged) this.mergeStory(Number(row.id), Number(row.merged_into));

    if (cachedFactIds.length > 0) {
      const seen = new Set<number>();
      for (const row of stateRows) {
        const fid = Number(row.id);
        seen.add(fid);
        if (row.story_dead || row.raw_count === 0) {
          this.removeFactFromMemory(fid);
        } else if (row.fact_touched || row.raw_count !== (this.factRawCounts.get(fid) ?? this.factMembers.get(fid)?.size ?? 0)) {
          this.dirtyFacts.add(fid);
        }
      }
      for (const fid of cachedFactIds) {
        if (!seen.has(fid)) this.removeFactFromMemory(fid);
      }
    }

    for (const row of recentFacts) {
      const fid = Number(row.id);
      if (!this.facts.has(fid) || row.updated_at > this.lastCursor) {
        this.dirtyFacts.add(fid);
      }
      if (fid > this.lastFactId) this.lastFactId = fid;
    }
    for (const row of updatedPubs) {
      const ts = row.updated_at.getTime();
      if (this.seenPubUpdates.get(row.article_id) !== ts) {
        this.seenPubUpdates.set(row.article_id, ts);
        this.dirtyFacts.add(Number(row.id));
      }
    }
    const prunePubBefore = since.getTime();
    for (const [aid, ts] of this.seenPubUpdates) {
      if (ts < prunePubBefore) this.seenPubUpdates.delete(aid);
    }
    for (const row of recentAnalyses) {
      const aid = Number(row.an_id);
      if (!this.seenAnalysisIds.has(aid)) {
        this.seenAnalysisIds.add(aid);
        this.dirtyFacts.add(Number(row.id));
      }
      if (aid > this.lastAnalysisId) this.lastAnalysisId = aid;
    }
    const pruneAnFloor = Math.max(0, this.lastAnalysisId - ID_LOOKBACK);
    for (const aid of this.seenAnalysisIds) {
      if (aid <= pruneAnFloor) this.seenAnalysisIds.delete(aid);
    }
    if (nextCursor > this.lastCursor) this.lastCursor = nextCursor;

    if (this.dirtyFacts.size > 0 || this.dirtyStories.size > 0) {
      await this.reloadDirty();
    }
    if (force) {
      await this.syncSelectedDelta();
    }
    if (this.missingVecCandidates.size > 0 && embeddingsAvailable()) {
      await this.hydrateMissingVectorsBestEffort();
    }
  }

  private ingestDbRow(row: IndexDbRow, trackMutation = true): void {
    const sig = extractSignature({
      id: row.article_id,
      title: row.title,
      titleZh: row.title_zh,
      summaryZh: row.summary_zh,
      url: row.url,
      sourceId: row.source_id,
      firstParty: row.first_party,
      scope: row.scope,
      subjects: row.subjects,
      factFrame: row.fact_frame,
      publishedAt: row.published_at,
      discoveredAt: row.discovered_at,
      publicationTime: row.publication_time,
      xPost: row.x_post ? { tweetId: row.x_post.tweetId, replyTo: row.x_post.replyTo, quotedTweetId: quotedTweetId(row.x_post) } : null,
    });
    const vec = decodeRowVector(row.vec_i8, row.legacy_vec);
    const factId = Number(row.fact_id);
    this.upsertMember(factId, Number(row.story_id), sig, vec, {
      factTitle: row.fact_title,
      selected: row.selected,
    }, trackMutation);
    if (!vec && !this.facts.get(factId)?.centroid && !this.missingVecCandidates.has(factId)) {
      this.missingVecCandidates.set(factId, {
        articleId: row.article_id,
        text: reportText(row.title_zh || row.title, row.summary_zh, row.title),
      });
    } else if (vec) {
      this.missingVecCandidates.delete(factId);
    }
  }

  upsertMember(
    factId: number,
    storyId: number,
    sig: CanonicalSignature,
    vec: Int8Vector | null,
    meta: { factTitle: string; selected?: boolean },
    trackMutation = true,
  ): void {
    let fact = this.facts.get(factId);
    let sources = this.factSources.get(factId);
    if (!fact || !sources) {
      sources = new Set<string>();
      this.factSources.set(factId, sources);
      fact = {
        factId,
        storyId,
        factTitle: meta.factTitle,
        evidenceVersion: 1,
        repSigs: [],
        centroid: null,
        repVecs: [],
        minMs: sig.effMs,
        maxMs: sig.effMs,
        sourceCount: 0,
        hasFirstParty: sig.firstParty,
        hasLaunch: sig.action === "LAUNCH",
        dateOnly: sig.dateOnly,
        selected: Boolean(meta.selected),
      };
      this.facts.set(factId, fact);
      let sf = this.storyFacts.get(storyId);
      if (!sf) { sf = new Set(); this.storyFacts.set(storyId, sf); }
      sf.add(factId);
    } else if (fact.storyId !== storyId) {
      this.storyFacts.get(fact.storyId)?.delete(factId);
      this.recomputeStoryCore(fact.storyId);
      fact.storyId = storyId;
      let sf = this.storyFacts.get(storyId);
      if (!sf) { sf = new Set(); this.storyFacts.set(storyId, sf); }
      sf.add(factId);
    }

    const hadFirstParty = fact.hasFirstParty;
    const prevSourceCount = sources.size;
    let members = this.factMembers.get(factId);
    if (!members) { members = new Set(); this.factMembers.set(factId, members); }
    const prevMemberSize = members.size;
    members.add(sig.id);
    if (members.size > prevMemberSize) {
      const prevRaw = this.factRawCounts.get(factId) ?? prevMemberSize;
      this.factRawCounts.set(factId, prevRaw + 1);
    }
    if (factId > this.lastFactId) this.lastFactId = factId;
    if (sig.sourceId) sources.add(sig.sourceId);
    fact.sourceCount = Math.max(1, sources.size);
    if (sig.firstParty) fact.hasFirstParty = true;
    if (sig.action === "LAUNCH") fact.hasLaunch = true;
    if (!sig.dateOnly) fact.dateOnly = false;
    if (meta.selected) fact.selected = true;
    if (meta.factTitle) fact.factTitle = meta.factTitle;

    if ((!hadFirstParty && fact.hasFirstParty) || sources.size > prevSourceCount) {
      fact.evidenceVersion += 1;
    }

    const existingIdx = fact.repSigs.findIndex((s) => s.id === sig.id);
    if (existingIdx >= 0) {
      fact.repSigs[existingIdx] = sig;
    } else {
      fact.repSigs.push(sig);
      fact.repSigs.sort((a, b) => a.id.localeCompare(b.id));
      if (fact.repSigs.length > MAX_REP_SIGS) fact.repSigs.length = MAX_REP_SIGS;
    }

    if (sig.effMs !== null) {
      fact.minMs = fact.minMs === null ? sig.effMs : Math.min(fact.minMs, sig.effMs);
      fact.maxMs = fact.maxMs === null ? sig.effMs : Math.max(fact.maxMs, sig.effMs);
      if (sig.effMs > this.latestFactMs) this.latestFactMs = sig.effMs;
    }

    if (vec) {
      if (fact.repVecs.length < MAX_REP_VECS) fact.repVecs.push(vec);
      else fact.repVecs[fact.repVecs.length - 1] = vec;
      fact.centroid = averageInt8Vectors(fact.repVecs);
      this.missingVecCandidates.delete(factId);
    }

    this.indexSignature(factId, sig);
    this.recomputeStoryCore(storyId);
    if (trackMutation) this.recordMutation({ kind: "fact", factId, storyId });
  }

  private indexSignature(factId: number, sig: CanonicalSignature): void {
    for (const e of sig.entities) {
      let s = this.entityInv.get(e);
      if (!s) { s = new Set(); this.entityInv.set(e, s); }
      s.add(factId);
    }
    for (const a of sig.artifacts) {
      let s = this.artifactInv.get(a);
      if (!s) { s = new Set(); this.artifactInv.set(a, s); }
      s.add(factId);
    }
    for (const tok of sig.slotTokens) {
      if (tok.startsWith("PV:") || tok.startsWith("AD:") || tok.startsWith("A:") || tok.startsWith("B:")) {
        let s = this.slotInv.get(tok);
        if (!s) { s = new Set(); this.slotInv.set(tok, s); }
        s.add(factId);
      }
    }
    this.preFilterDirty = true;
  }

  private recomputeStoryCore(storyId: number): void {
    const fids = this.storyFacts.get(storyId);
    if (!fids || fids.size === 0) {
      this.storyCores.delete(storyId);
      return;
    }
    const list: IndexedFact[] = [];
    for (const fid of fids) {
      const f = this.facts.get(fid);
      if (f) list.push(f);
    }
    if (list.length === 0) this.storyCores.delete(storyId);
    else this.storyCores.set(storyId, pickStoryCore(list));
  }

  getFact(factId: number): IndexedFact | undefined {
    return this.facts.get(factId);
  }

  getStoryCore(storyId: number): IndexedFact | undefined {
    return this.storyCores.get(storyId);
  }

  /** Multi-channel blocking: explicit artifacts + DF-capped slots + 256d INT8 scan (<= 24 facts). */
  recallFactCandidates(sig: CanonicalSignature, vec: Int8Vector | null, limit = 24): IndexedFact[] {
    const candidateIds = new Set<number>();
    for (const a of sig.artifacts) {
      const ids = this.artifactInv.get(a);
      if (ids) for (const fid of ids) candidateIds.add(fid);
    }
    for (const tok of sig.slotTokens) {
      if (tok.startsWith("PV:") || tok.startsWith("AD:") || tok.startsWith("A:") || tok.startsWith("B:")) {
        const ids = this.slotInv.get(tok);
        if (ids && ids.size <= SLOT_DF_CAP) for (const fid of ids) candidateIds.add(fid);
      }
    }

    const scored: Array<{ fact: IndexedFact; score: number }> = [];
    if (vec !== null) {
      // Fast pure-integer dot scan across all active facts (< 0.10 ms for 10k facts), with sparse fallback for unhydrated facts.
      for (const fact of this.facts.values()) {
        if (fact.centroid === null) {
          let bestSparse = 0;
          for (const rep of fact.repSigs) {
            const s = bilingualSim(sig, rep, idfPrior);
            if (s > bestSparse) bestSparse = s;
          }
          if (bestSparse >= 0.25 || candidateIds.has(fact.factId)) {
            scored.push({ fact, score: bestSparse + (candidateIds.has(fact.factId) ? 0.05 : 0) });
          }
          continue;
        }
        const c = factCosine(vec, fact);
        if (c >= THRESHOLDS.signalMinCos || candidateIds.has(fact.factId)) {
          const dtDays = sig.effMs !== null && fact.maxMs !== null ? Math.max(0, Math.abs(sig.effMs - fact.maxMs) / 86_400_000) : 0;
          const decay = Math.exp(-Math.max(0, dtDays - 2) / 14);
          scored.push({ fact, score: c * (0.85 + 0.15 * decay) + (candidateIds.has(fact.factId) ? 0.05 : 0) });
        }
      }
    } else {
      // OSS no-embedding fallback: pull entity-blocked facts + slot hits and rank by bilingual sparse similarity.
      for (const e of sig.entities) {
        const ids = this.entityInv.get(e);
        if (ids) for (const fid of ids) candidateIds.add(fid);
      }
      const scanPool = candidateIds.size > 0 ? [...candidateIds].map((id) => this.facts.get(id)).filter((f): f is IndexedFact => !!f) : [...this.facts.values()];
      for (const fact of scanPool) {
        let best = 0;
        for (const rep of fact.repSigs) {
          const s = bilingualSim(sig, rep, idfPrior);
          if (s > best) best = s;
        }
        if (best >= 0.22 || candidateIds.has(fact.factId)) {
          scored.push({ fact, score: best });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score || a.fact.factId - b.fact.factId);
    return scored.slice(0, limit).map((s) => s.fact);
  }

  /** Recalls active Story Core Launch Anchors within 60d using smooth time decay. */
  recallStoryCores(sig: CanonicalSignature, vec: Int8Vector | null, limit = 16): IndexedFact[] {
    const scored: Array<{ core: IndexedFact; score: number }> = [];
    for (const core of this.storyCores.values()) {
      const dtDays = sig.effMs !== null && core.maxMs !== null ? Math.abs(sig.effMs - core.maxMs) / 86_400_000 : 0;
      if (dtDays > THRESHOLDS.storyMaxDays) continue;
      if (vec !== null && core.centroid !== null) {
        const c = factCosine(vec, core);
        if (c >= THRESHOLDS.signalMinCos - 0.04) {
          const decay = Math.exp(-Math.max(0, dtDays - 7) / 28);
          scored.push({ core, score: c * (0.88 + 0.12 * decay) });
        }
      } else {
        let best = 0;
        for (const rep of core.repSigs) {
          const s = bilingualSim(sig, rep, idfPrior);
          if (s > best) best = s;
        }
        if (best >= 0.22) scored.push({ core, score: best });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.core.storyId - b.core.storyId);
    return scored.slice(0, limit).map((s) => s.core);
  }

  /**
   * Returns O(1) cached active vocabulary sets built strictly from recent 7d active facts for the
   * hot_signal zero-cost pre-filter gate (avoids 60d proper/bigram vocabulary bloat).
   */
  preFilterSets(refNowMs?: number): {
    entities: ReadonlySet<string>;
    proper: ReadonlySet<string>;
    slots: ReadonlySet<string>;
    discZh: ReadonlySet<string>;
  } {
    const anchorMs = refNowMs ?? (this.latestFactMs > 0 ? this.latestFactMs : Date.now());
    if (!this.preFilterDirty && this.preFilterCache && Math.abs(anchorMs - this.preFilterAnchorMs) < 600_000) {
      return this.preFilterCache;
    }
    const cutoff7d = anchorMs - SIGNAL_PREFILTER_DAYS * 86_400_000;
    const cutoff14d = anchorMs - SIGNAL_PREFILTER_SLOT_DAYS * 86_400_000;
    const entities = new Set<string>();
    const proper = new Set<string>();
    const slots = new Set<string>();
    const zhCounts = new Map<string, number>();
    for (const fact of this.facts.values()) {
      if (fact.maxMs !== null && fact.maxMs < cutoff14d) continue;
      const in7d = fact.maxMs === null || fact.maxMs >= cutoff7d;
      for (const sig of fact.repSigs) {
        for (const e of sig.entities) entities.add(e);
        for (const tok of sig.slotTokens) {
          if (tok.startsWith("PV:") || tok.startsWith("P:") || tok.startsWith("A:") || tok.startsWith("B:")) {
            slots.add(tok);
          }
        }
        if (in7d) {
          for (const p of sig.rawProper) proper.add(p);
          for (const bg of sig.titleZh) zhCounts.set(bg, (zhCounts.get(bg) ?? 0) + 1);
        }
      }
    }
    const discZh = new Set<string>();
    for (const [bg, count] of zhCounts) {
      if (count <= SIGNAL_PREFILTER_ZH_DF_CAP) discZh.add(bg);
    }
    this.preFilterCache = { entities, proper, slots, discZh };
    this.preFilterAnchorMs = anchorMs;
    this.preFilterDirty = false;
    return this.preFilterCache;
  }

  private removeFactFromMemory(factId: number): void {
    const fact = this.facts.get(factId);
    if (!fact) return;
    for (const sig of fact.repSigs) {
      for (const e of sig.entities) this.entityInv.get(e)?.delete(factId);
      for (const a of sig.artifacts) this.artifactInv.get(a)?.delete(factId);
      for (const tok of sig.slotTokens) this.slotInv.get(tok)?.delete(factId);
    }
    this.facts.delete(factId);
    this.factSources.delete(factId);
    this.factMembers.delete(factId);
    this.factRawCounts.delete(factId);
    this.missingVecCandidates.delete(factId);
    this.storyFacts.get(fact.storyId)?.delete(factId);
    this.recomputeStoryCore(fact.storyId);
    this.preFilterDirty = true;
  }

  private removeStoryFromMemory(storyId: number): void {
    const fids = this.storyFacts.get(storyId);
    if (fids) {
      for (const fid of fids) {
        const fact = this.facts.get(fid);
        if (fact) {
          for (const sig of fact.repSigs) {
            for (const e of sig.entities) this.entityInv.get(e)?.delete(fid);
            for (const a of sig.artifacts) this.artifactInv.get(a)?.delete(fid);
            for (const tok of sig.slotTokens) this.slotInv.get(tok)?.delete(fid);
          }
        }
        this.facts.delete(fid);
        this.factSources.delete(fid);
        this.factMembers.delete(fid);
        this.factRawCounts.delete(fid);
        this.missingVecCandidates.delete(fid);
      }
      this.storyFacts.delete(storyId);
    }
    this.storyCores.delete(storyId);
    this.preFilterDirty = true;
  }

  invalidateFact(factId: number): void {
    this.removeFactFromMemory(factId);
    this.dirtyFacts.add(factId);
    this.recordMutation({ kind: "reset" });
  }

  invalidateStory(storyId: number): void {
    this.removeStoryFromMemory(storyId);
    this.dirtyStories.add(storyId);
    this.recordMutation({ kind: "reset" });
  }

  mergeStory(fromStoryId: number, intoStoryId: number): void {
    if (fromStoryId === intoStoryId) return;
    const fromFacts = this.storyFacts.get(fromStoryId);
    if (!fromFacts) {
      this.storyCores.delete(fromStoryId);
      return;
    }
    let target = this.storyFacts.get(intoStoryId);
    if (!target) { target = new Set(); this.storyFacts.set(intoStoryId, target); }
    for (const fid of fromFacts) {
      const fact = this.facts.get(fid);
      if (fact) {
        fact.storyId = intoStoryId;
        target.add(fid);
      }
    }
    this.storyFacts.delete(fromStoryId);
    this.storyCores.delete(fromStoryId);
    this.recomputeStoryCore(intoStoryId);
    this.recordMutation({ kind: "reset" });
  }

  private resetMemory(): void {
    this.facts.clear();
    this.factSources.clear();
    this.factMembers.clear();
    this.factRawCounts.clear();
    this.missingVecCandidates.clear();
    this.selectedEntries.clear();
    this.storyFacts.clear();
    this.storyCores.clear();
    this.slotInv.clear();
    this.artifactInv.clear();
    this.entityInv.clear();
    this.preFilterCache = null;
    this.preFilterAnchorMs = 0;
    this.preFilterDirty = true;
    this.latestFactMs = 0;
  }

  clear(): void {
    this.resetMemory();
    this.dirtyFacts.clear();
    this.dirtyStories.clear();
    this.loaded = false;
    this.lastSyncWallMs = 0;
    this.lastSelectedCursor = new Date(0);
    this.lastFactId = 0;
    this.lastAnalysisId = 0;
    this.seenAnalysisIds.clear();
    this.seenPubUpdates.clear();
    this.recordMutation({ kind: "reset" });
  }
}

export class SignalWaitingRing {
  private readonly entries = new Map<string, WaitingSignalEntry>();
  private readonly maxAgeMs: number;
  private readonly maxEntries: number;
  private readonly maxAttempts: number;
  /** Tracks whether 48h unmatched DB rows were cold-loaded after process start / cutover. */
  hydrated = false;

  constructor(maxHours = 48, maxEntries = 6_000, maxAttempts = 3) {
    this.maxAgeMs = maxHours * 3_600_000;
    this.maxEntries = maxEntries;
    this.maxAttempts = maxAttempts;
  }

  get size(): number {
    return this.entries.size;
  }

  get(articleId: string): WaitingSignalEntry | undefined {
    return this.entries.get(articleId);
  }

  put(entry: WaitingSignalEntry): void {
    this.entries.delete(entry.articleId);
    if (this.entries.size >= this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    this.entries.set(entry.articleId, entry);
  }

  remove(articleId: string): void {
    this.entries.delete(articleId);
  }

  /**
   * Scans waiting 48h posts in memory (< 0.5 ms for 4,500 posts) for posts that match a newly
   * created or evidence-upgraded fact and have NOT yet been evaluated at `evidenceVersion`.
   */
  findMatchesForFact(
    factId: number,
    evidenceVersion: number,
    factSig: CanonicalSignature,
    factVec: Int8Vector | null,
    minCos: number = THRESHOLDS.signalMinCos,
    nowMs = Date.now(),
  ): WaitingSignalEntry[] {
    const cutoff = nowMs - this.maxAgeMs;
    const matches: WaitingSignalEntry[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.observedAtMs < cutoff) {
        this.entries.delete(id);
        continue;
      }
      if (entry.attempts >= this.maxAttempts) continue;
      if ((entry.evaluatedVersions.get(factId) ?? 0) >= evidenceVersion) continue;
      const score = factVec && entry.vec
        ? dotInt8(entry.vec, factVec)
        : bilingualSim(entry.sig, factSig, idfPrior);
      const bar = factVec && entry.vec ? minCos : 0.34;
      if (score >= bar) matches.push(entry);
    }
    return matches;
  }

  clear(): void {
    this.entries.clear();
    this.hydrated = false;
  }
}

export const activeEditorialIndex = new ActiveEditorialIndex();
export const signalWaitingRing = new SignalWaitingRing();
