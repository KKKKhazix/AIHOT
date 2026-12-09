// Single-process in-memory 60d ActiveEditorialIndex (~6 MiB) and 48h SignalWaitingRing (~4 MiB).
// Replaces the 60 MiB RecallVectors float32 LRU and repeated full-window recallPool SQL scans.
// Strictly read-only on `embeddings` (writes remain exclusive to providers/embeddings.ts).
import {
  averageInt8Vectors, decodeInt8Vector, dotInt8, encodeInt8Vector, type Int8Vector,
} from "@aihot/contracts/grouping";
import { sql } from "../db.ts";
import { quotedTweetId } from "../content/posts.ts";
import { EMBEDDING_DIMS, EMBEDDING_MODEL, embeddingsAvailable, ensureInt8Embeddings } from "../providers/embeddings.ts";
import { failureKind } from "../providers/receipts.ts";
import { latestCompositeCondition } from "../publication/scope.ts";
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
  source_name: string;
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
  private readonly facts = new Map<number, IndexedFact>();
  private readonly factSources = new Map<number, Set<string>>();
  private readonly factMembers = new Map<number, Set<string>>();
  /** Representative embedding texts for facts that entered the DB without precomputed embeddings. */
  private readonly missingVecCandidates = new Map<number, { articleId: string; text: string }>();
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

  get size(): number {
    return this.facts.size;
  }

  get storyCount(): number {
    return this.storyCores.size;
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
      const rows = await sql<IndexDbRow[]>`
        SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title,
               a.title, coalesce(p.title, an.title_zh) AS title_zh, coalesce(p.summary, an.summary_zh) AS summary_zh,
               a.url, a.source_id, s.name AS source_name, (s.tier = 'T1') AS first_party,
               a.published_at, a.discovered_at, a.publication_time, a.x_post,
               an.output->>'scope' AS scope, an.subjects, an.output->'fact' AS fact_frame,
               coalesce(p.selected, false) AS selected,
               CASE WHEN cardinality(e.vector) = 0 THEN e.vec_i8 ELSE NULL END AS vec_i8,
               CASE WHEN cardinality(e.vector) > 0 OR e.vec_i8 IS NULL THEN array_send(e.vector) ELSE NULL END AS legacy_vec,
               GREATEST(f.updated_at, a.updated_at) AS updated_at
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
          AND NOT ${latestCompositeCondition(sql`a.id`)}
          AND p.visibility IS DISTINCT FROM 'withdrawn'
          AND GREATEST(a.discovered_at, a.created_at) > ${cutoff}
        ORDER BY fa.fact_id, fa.article_id`;
      this.resetMemory();
      let maxUpdated = cutoff;
      for (const row of rows) {
        this.ingestDbRow(row);
        if (row.updated_at > maxUpdated) maxUpdated = row.updated_at;
      }
      this.loaded = true;
      this.lastSyncWallMs = Date.now();
      this.lastCursor = maxUpdated;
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
               a.url, a.source_id, s.name AS source_name, (s.tier = 'T1') AS first_party,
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
          AND NOT ${latestCompositeCondition(sql`a.id`)}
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
      for (const row of rows) {
        this.ingestDbRow(row);
        if (row.updated_at > this.lastCursor) this.lastCursor = row.updated_at;
      }
      for (const [fid, prevVer] of prevVersions) {
        const reloaded = this.facts.get(fid);
        if (reloaded && reloaded.evidenceVersion < prevVer) {
          reloaded.evidenceVersion = prevVer;
        }
      }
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
   * Lightweight 60s incremental sync by updated_at cursor (or immediate when `force=true`).
   * Evicts cross-process withdrawn/composite/detached facts and merges, then hydrates any missing vectors.
   */
  async syncIfStale(force = false): Promise<void> {
    if (!this.loaded) return;
    if (!force && Date.now() - this.lastSyncWallMs < SYNC_INTERVAL_MS) return;
    this.lastSyncWallMs = Date.now();
    const since = new Date(this.lastCursor.getTime() - 2_000);
    const merged = await sql<{ id: number; merged_into: number }[]>`
      SELECT id, merged_into FROM stories WHERE merged_into IS NOT NULL AND updated_at > ${since}`;
    for (const row of merged) this.mergeStory(Number(row.id), Number(row.merged_into));

    // Reconcile cached facts against live DB member counts: evicts empty/merged facts and triggers full
    // reloadDirty() on any fact whose live report count changed (covers cross-process detach/move/archive/withdraw
    // without requiring callers to acquire locks on `facts`).
    if (this.facts.size > 0) {
      const cachedFactIds = [...this.facts.keys()];
      const stateRows = await sql<{ id: number; live_count: number; story_dead: boolean }[]>`
        SELECT f.id,
               count(fa.article_id) FILTER (
                 WHERE fa.role IN ('primary', 'report')
                   AND NOT ${latestCompositeCondition(sql`fa.article_id`)}
                   AND p.visibility IS DISTINCT FROM 'withdrawn'
               )::int AS live_count,
               (st.id IS NULL OR st.merged_into IS NOT NULL) AS story_dead
        FROM facts f
        LEFT JOIN stories st ON st.id = f.story_id
        LEFT JOIN fact_articles fa ON fa.fact_id = f.id
        LEFT JOIN publications p ON p.article_id = fa.article_id
        WHERE f.id = ANY(${cachedFactIds}::bigint[])
        GROUP BY f.id, st.id, st.merged_into`;
      const seen = new Set<number>();
      for (const row of stateRows) {
        const fid = Number(row.id);
        seen.add(fid);
        if (row.story_dead || row.live_count === 0) {
          this.removeFactFromMemory(fid);
        } else if (row.live_count !== (this.factMembers.get(fid)?.size ?? 0)) {
          this.dirtyFacts.add(fid);
        }
      }
      for (const fid of cachedFactIds) {
        if (!seen.has(fid)) this.removeFactFromMemory(fid);
      }
    }

    // Detect every fact touched across processes (report detach/move/withdraw/update) and reload its full
    // surviving member set cleanly via reloadDirty() so detached members never linger in repSigs/repVecs.
    const touchedFacts = await sql<{ id: number; updated_at: Date }[]>`
      SELECT id, updated_at FROM facts WHERE updated_at > ${since}
      UNION
      SELECT fa.fact_id AS id, GREATEST(a.updated_at, coalesce(p.updated_at, a.updated_at)) AS updated_at
      FROM fact_articles fa
      JOIN articles a ON a.id = fa.article_id
      LEFT JOIN publications p ON p.article_id = a.id
      WHERE fa.role IN ('primary', 'report')
        AND GREATEST(a.updated_at, coalesce(p.updated_at, a.updated_at)) > ${since}`;
    for (const row of touchedFacts) {
      this.dirtyFacts.add(Number(row.id));
      if (row.updated_at > this.lastCursor) this.lastCursor = row.updated_at;
    }
    if (this.dirtyFacts.size > 0 || this.dirtyStories.size > 0) {
      await this.reloadDirty();
    }
    if (this.missingVecCandidates.size > 0 && embeddingsAvailable()) {
      await this.hydrateMissingVectorsBestEffort();
    }
  }

  private ingestDbRow(row: IndexDbRow): void {
    const sig = extractSignature({
      id: row.article_id,
      title: row.title,
      titleZh: row.title_zh,
      summaryZh: row.summary_zh,
      url: row.url,
      sourceId: row.source_id,
      sourceName: row.source_name,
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
    });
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
    members.add(sig.id);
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
  }

  invalidateStory(storyId: number): void {
    this.removeStoryFromMemory(storyId);
    this.dirtyStories.add(storyId);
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
  }

  private resetMemory(): void {
    this.facts.clear();
    this.factSources.clear();
    this.factMembers.clear();
    this.missingVecCandidates.clear();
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
