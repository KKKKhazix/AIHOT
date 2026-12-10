// Plane 3: high-precision, zero-TOAST cross-lingual hot_signal sensing engine.
// Pipeline: in-process Singleflight -> Tier 0 (X reply/quote + exact non-rolling URL) ->
// zero-cost pre-filter gate -> 10-text micro-batched ephemeral 256d INT8 embedding
// (never writes PG embeddings) -> Story Core strict margin>=0.06 & LAUNCH-priority attach ->
// 10-post micro-batched LLM arbitration (flushed on shutdownSignal) -> 48h SignalWaitingRing with
// fact_evidence_version rematching and cold-start DB hydration.
//
// Also hosts shared grouping write primitives (recordSignal, recordDecision, manualDecision,
// lockCurrentRevision, markGrouped) so signals.ts stays strictly below group.ts in the import DAG.
import type { Int8Vector } from "@aihot/contracts/grouping";
import { sql, type Db, type Tx } from "../db.ts";
import { modelRoute } from "../editorial/models.ts";
import { isHistorical, newsCondition } from "../content/materials.ts";
import { quotedTweetId, quotedTweetIdSql } from "../content/posts.ts";
import { articlePriority, enqueue, QUEUES } from "../jobs/queue.ts";
import { sha256 } from "../lib/ids.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import { chatJson } from "../providers/llm.ts";
import { embeddingsAvailable, embedTextsEphemeral } from "../providers/embeddings.ts";
import { completeReceipt, failedReceiptId, failureKind, ReceiptUnknownError } from "../providers/receipts.ts";
import { groupingEvidenceCondition } from "../publication/scope.ts";
import { HEAT_WINDOW_HOURS } from "./hot.ts";
import { evaluateSignalAttach, passesSignalPreFilter, primaryRepSignature, THRESHOLDS, type IndexedFact } from "./graph.ts";
import { activeEditorialIndex, signalWaitingRing, type WaitingSignalEntry } from "./index.ts";
import { RECALL_DAYS, relatedPosts } from "./recall.ts";
import {
  postKey,
  SIGNAL_BATCH_PROMPT_VERSION,
  SIGNAL_BATCH_SYSTEM,
  SignalBatchSchema,
  signalBatchUser,
  signalText,
  type Relation,
  type SelectionValue,
  type SignalBatchCandidateInput,
  type SignalBatchPostInput,
} from "./relate.ts";
import { extractSignature, safeSliceCodePoints } from "./signature.ts";

// Shared grouping types and DB write primitives (consumed by group.ts, corrections.ts, jobs/queue.ts)

export type DecisionCandidate = { id: number; score: number; relation?: Relation; confidence?: number };

export interface GroupResult {
  verdict:
    | "same-fact" | "same-card" | "same-url" | "new-fact-in-story" | "new-story" | "roundup" | "kept" | "standalone" | "manual" | "skipped"
    | "signal" | "signal-native" | "signal-unmatched" | "historical";
  factId?: number;
  storyId?: number;
  /** Cards of the author's echo account that gave way to this independent article. */
  retired?: string[];
  /** Stories left without reports when this report moved: merged into its story so old public ids redirect. */
  redirected?: number[];
  /** Unattached discussion posts close to this new/upgraded fact evidence, queued again. */
  rematched?: number;
  /** Earlier discussion posts replying to or quoting this post, queued again. */
  reclaimed?: number;
  reclaimError?: string;
  rematchError?: string;
}

export interface RematchTask {
  articleId: string;
  factId: number;
  storyId: number;
  evidenceVersion: number;
  text: string;
  minScore?: number;
  tweetId?: string;
}

export interface SignalOptions {
  /** An editor asked for this decision again (requestRegroup): clears evaluated fact versions. */
  regroup?: boolean;
  deferRematch?: boolean;
  /** Max wait window (ms) for 10-text ephemeral embedding micro-batching (0 = microtask coalesce). */
  embedWaitMs?: number;
  /** Max wait window (ms) for 10-post LLM gray-zone micro-batching (0 = microtask coalesce). */
  llmWaitMs?: number;
}

export class GroupingSupersededError extends Error {}

function participantKey(source: { id: string; signal_group_id: string | null }): string {
  return source.signal_group_id ? `group:${source.signal_group_id}` : `source:${source.id}`;
}

export async function recordSignal(
  db: Tx,
  storyId: number,
  articleId: string,
  source: { id: string; signal_group_id: string | null },
  kind: "editorial" | "signal",
  observedAt: Date,
) {
  // Lock the story before inserting evidence so a concurrent merge either carries this row with it
  // or makes this decision retry against the surviving story.
  const updated = await db`
    UPDATE stories SET latest_at = GREATEST(coalesce(latest_at, ${observedAt}), ${observedAt}),
      first_report_at = LEAST(coalesce(first_report_at, ${observedAt}), ${observedAt}), updated_at = now()
    WHERE id = ${storyId} AND merged_into IS NULL`;
  if (!updated.count) throw new Error("Grouping target changed; retry against the current story");
  await db`
    INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
    VALUES (${storyId}, ${articleId}, ${participantKey(source)}, ${source.id}, ${kind}, ${observedAt})
    ON CONFLICT (story_id, article_id) DO NOTHING`;
}

export async function recordDecision(
  db: Db,
  articleId: string,
  factId: number | null,
  storyId: number | null,
  verdict: string,
  candidates: DecisionCandidate[],
  receiptId: number | null,
) {
  await db`
    INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict, candidates, receipt_id)
    VALUES (${articleId}, ${factId}, ${storyId}, ${verdict}, ${db.json(candidates as never)}, ${receiptId})`;
}

/** A manual membership, or "keep standalone": either wins over any model decision. */
export async function manualDecision(db: Db, articleId: string): Promise<{ factId: number | undefined } | null> {
  const [manual] = await db<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${articleId} AND manual LIMIT 1`;
  if (manual) return { factId: Number(manual.fact_id) };
  const [standalone] = await db`SELECT 1 FROM grouping_overrides WHERE article_id = ${articleId}`;
  return standalone ? { factId: undefined } : null;
}

export async function lockCurrentRevision(db: Db, articleId: string, revision: number) {
  const [current] = await db<{ revision: number }[]>`SELECT revision FROM articles WHERE id = ${articleId} FOR UPDATE`;
  if (current?.revision !== revision) {
    throw new GroupingSupersededError("Grouping input changed; the replacement revision has its own analysis");
  }
}

export async function markGrouped(articleId: string, revision: number, selection?: SelectionValue, db: Db = sql) {
  const done = await db`
    UPDATE articles SET grouped_at = coalesce(grouped_at, now()), grouping_status = 'complete',
      grouping_receipt_id = NULL, grouping_error = NULL,
      selection_adds_value = CASE WHEN ${!!selection} THEN ${selection?.addsValue ?? null} ELSE selection_adds_value END,
      selection_value_reason = CASE WHEN ${!!selection} THEN ${selection?.reason ?? null} ELSE selection_value_reason END
    WHERE id = ${articleId} AND revision = ${revision}`;
  if (!done.count) {
    throw new GroupingSupersededError("Grouping input changed; the replacement revision has its own analysis");
  }
}

// Micro-batcher for ephemeral 256d signal embeddings (10 texts per HTTP call, zero PG writes)

const MAX_SIGNAL_EMBED_BATCH = 10;

interface EmbedWaiter {
  id: string;
  text: string;
  resolve: (vec: Int8Vector | null) => void;
  reject: (err: unknown) => void;
}

let embedQueue: EmbedWaiter[] = [];
let embedTimer: ReturnType<typeof setTimeout> | null = null;
let embedMicrotaskScheduled = false;

function flushEmbedQueue() {
  if (embedTimer) {
    clearTimeout(embedTimer);
    embedTimer = null;
  }
  embedMicrotaskScheduled = false;
  while (embedQueue.length > 0) {
    const batch = embedQueue.splice(0, MAX_SIGNAL_EMBED_BATCH);
    void embedTextsEphemeral(batch.map((b) => ({ id: b.id, text: b.text }))).then(
      (vecs) => {
        for (const w of batch) w.resolve(vecs.get(w.id) ?? null);
      },
      (err) => {
        for (const w of batch) w.reject(err);
      },
    );
  }
}

function enqueueSignalEmbed(id: string, text: string, waitMs: number, solo = false): Promise<Int8Vector | null> {
  if (solo) {
    return embedTextsEphemeral([{ id, text }]).then((vecs) => vecs.get(id) ?? null);
  }
  return new Promise<Int8Vector | null>((resolve, reject) => {
    embedQueue.push({ id, text, resolve, reject });
    if (embedQueue.length >= MAX_SIGNAL_EMBED_BATCH || shutdownSignal.signal.aborted) {
      flushEmbedQueue();
      return;
    }
    if (waitMs <= 0) {
      if (!embedMicrotaskScheduled) {
        embedMicrotaskScheduled = true;
        queueMicrotask(flushEmbedQueue);
      }
    } else if (!embedTimer) {
      embedTimer = setTimeout(flushEmbedQueue, waitMs);
      embedTimer.unref();
    }
  });
}

// Micro-batcher for 10-post hot_signal gray-zone LLM arbitration

const MAX_SIGNAL_LLM_BATCH = 10;
const SIGNAL_SAME_OCC_MIN_CONF = 0.78;
const SIGNAL_SAME_STORY_MIN_CONF = 0.82;

interface SignalLlmItemOutcome {
  target: { factId: number; storyId: number } | null;
  relation: Relation;
  confidence: number;
  receiptId: number;
}

interface LlmWaiter {
  post: SignalBatchPostInput;
  cores: IndexedFact[];
  resolve: (outcome: SignalLlmItemOutcome) => void;
  reject: (err: unknown) => void;
}

let llmQueue: LlmWaiter[] = [];
let llmTimer: ReturnType<typeof setTimeout> | null = null;
let llmMicrotaskScheduled = false;

function completeSignalBatchItems(items: Array<{ post: string }>, count: number): boolean {
  const seen = new Set(items.map((it) => it.post));
  return items.length === count && seen.size === count && Array.from({ length: count }, (_, i) => postKey(i)).every((k) => seen.has(k));
}

async function hydrateSignalCandidates(cores: IndexedFact[]): Promise<SignalBatchCandidateInput[]> {
  const uniqueByFact = new Map<number, IndexedFact>();
  for (const c of cores) if (!uniqueByFact.has(c.factId)) uniqueByFact.set(c.factId, c);
  const factIds = [...uniqueByFact.keys()].sort((a, b) => a - b);
  if (factIds.length === 0) return [];
  const rows = await sql<{
    fact_id: number;
    story_id: number;
    fact_title: string;
    summary: string | null;
    source: string;
    first_party: boolean;
    at: Date | null;
    publication_time: string | null;
  }[]>`
    SELECT DISTINCT ON (fa.fact_id) fa.fact_id, f.story_id, f.title AS fact_title,
           coalesce(p.summary, an.summary_zh) AS summary, s.name AS source, (s.tier = 'T1') AS first_party,
           coalesce(p.published_at, a.published_at) AS at, a.publication_time
    FROM fact_articles fa
    JOIN facts f ON f.id = fa.fact_id
    JOIN articles a ON a.id = fa.article_id
    JOIN sources s ON s.id = a.source_id
    LEFT JOIN publications p ON p.article_id = fa.article_id
    LEFT JOIN LATERAL (
      SELECT summary_zh FROM analyses x WHERE x.article_id = a.id ORDER BY input_revision DESC, id DESC LIMIT 1
    ) an ON true
    WHERE fa.fact_id = ANY(${factIds}::bigint[]) AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
    ORDER BY fa.fact_id, (fa.role = 'primary') DESC, coalesce(p.timeline_at, a.timeline_at) ASC`;
  const byFact = new Map(rows.map((r) => [Number(r.fact_id), r]));
  const out: SignalBatchCandidateInput[] = [];
  for (const fid of factIds) {
    const core = uniqueByFact.get(fid)!;
    const row = byFact.get(fid);
    // Drop candidates whose backing evidence no longer exists in DB (never send stale in-memory zombies to LLM).
    if (!row) continue;
    out.push({
      factId: fid,
      storyId: Number(row.story_id),
      factTitle: row.fact_title,
      summary: row.summary,
      source: row.source,
      firstParty: row.first_party,
      hasLaunch: core.hasLaunch,
      at: row.at,
      publicationTime: row.publication_time,
    });
  }
  return out;
}

async function runSignalLlmBatch(batch: LlmWaiter[]): Promise<void> {
  // Deterministic ordering by articleId makes receipts stable on identical retries.
  const ordered = [...batch].sort((a, b) => a.post.articleId.localeCompare(b.post.articleId));
  const candidates = await hydrateSignalCandidates(ordered.flatMap((w) => w.cores));
  if (candidates.length === 0) {
    for (const w of ordered) w.resolve({ target: null, relation: "UNRELATED", confidence: 0, receiptId: 0 });
    return;
  }
  const { user, keyToCandidate } = signalBatchUser(
    ordered.map((w) => w.post),
    candidates,
  );
  const subject = ordered.length === 1
    ? `article:${ordered[0]!.post.articleId}`
    : `signal-batch:${ordered[0]!.post.articleId}x${ordered.length}`;
  const attemptTag = ordered.length === 1
    ? ordered[0]!.post.articleId
    : sha256(ordered.map((w) => w.post.articleId).join(",")).slice(0, 16);
  const res = await chatJson({
    ...(await modelRoute("group")),
    purpose: "signal_gray",
    subject,
    attemptTag,
    promptVersion: SIGNAL_BATCH_PROMPT_VERSION,
    system: SIGNAL_BATCH_SYSTEM,
    user,
    schema: SignalBatchSchema.refine(
      (data) => completeSignalBatchItems(data.items, ordered.length),
      "Every post requires exactly one decision item",
    ),
    temperature: 0,
    maxTokens: Math.max(512, 120 + 60 * ordered.length),
  });

  const byPostKey = new Map(res.data.items.map((it) => [it.post, it]));
  for (let i = 0; i < ordered.length; i++) {
    const waiter = ordered[i]!;
    const item = byPostKey.get(postKey(i));
    if (!item) {
      waiter.resolve({ target: null, relation: "UNRELATED", confidence: 0, receiptId: res.receiptId });
      continue;
    }
    const allowedFactIds = new Set(waiter.post.candidateFactIds);
    const matchedCand = item.target ? keyToCandidate.get(item.target) : undefined;
    const minConf = item.relation === "SAME_OCCURRENCE" ? SIGNAL_SAME_OCC_MIN_CONF : SIGNAL_SAME_STORY_MIN_CONF;
    const accepted =
      matchedCand
      && allowedFactIds.has(matchedCand.factId)
      && (item.relation === "SAME_OCCURRENCE" || item.relation === "SAME_STORY")
      && item.confidence >= minConf;
    waiter.resolve({
      target: accepted ? { factId: matchedCand.factId, storyId: matchedCand.storyId } : null,
      relation: item.relation,
      confidence: item.confidence,
      receiptId: res.receiptId,
    });
  }
}

function flushLlmQueue() {
  if (llmTimer) {
    clearTimeout(llmTimer);
    llmTimer = null;
  }
  llmMicrotaskScheduled = false;
  while (llmQueue.length > 0) {
    const batch = llmQueue.splice(0, MAX_SIGNAL_LLM_BATCH);
    void runSignalLlmBatch(batch).catch((err) => {
      for (const w of batch) w.reject(err);
    });
  }
}

function enqueueSignalLlm(post: SignalBatchPostInput, cores: IndexedFact[], waitMs: number, solo = false): Promise<SignalLlmItemOutcome> {
  return new Promise<SignalLlmItemOutcome>((resolve, reject) => {
    const waiter: LlmWaiter = { post, cores, resolve, reject };
    if (solo) {
      void runSignalLlmBatch([waiter]).catch(reject);
      return;
    }
    llmQueue.push(waiter);
    if (llmQueue.length >= MAX_SIGNAL_LLM_BATCH || shutdownSignal.signal.aborted) {
      flushLlmQueue();
      return;
    }
    if (waitMs <= 0) {
      if (!llmMicrotaskScheduled) {
        llmMicrotaskScheduled = true;
        queueMicrotask(flushLlmQueue);
      }
    } else if (!llmTimer) {
      llmTimer = setTimeout(flushLlmQueue, waitMs);
      llmTimer.unref();
    }
  });
}

/** Flushes all buffered signal embedding and LLM micro-batches immediately (wired to shutdownSignal). */
export function flushSignalBatches(): void {
  flushEmbedQueue();
  flushLlmQueue();
}

shutdownSignal.signal.addEventListener("abort", flushSignalBatches);

// Main Plane 3 entry point with per-articleId in-memory Singleflight

const inflightSignals = new Map<string, Promise<GroupResult>>();

/**
 * Groups a hot_signal discussion post into an active Story (never creates a Story/Fact).
 * In-memory Singleflight per articleId eliminates concurrent ReceiptBusyError collisions.
 */
export function groupSignal(articleId: string, opts: SignalOptions = {}): Promise<GroupResult> {
  const existing = inflightSignals.get(articleId);
  if (existing) return existing;
  const promise = runGroupSignal(articleId, opts).finally(() => {
    if (inflightSignals.get(articleId) === promise) inflightSignals.delete(articleId);
  });
  inflightSignals.set(articleId, promise);
  return promise;
}

interface SignalArticleRow {
  id: string;
  revision: number;
  title: string;
  url: string;
  published_at: Date | null;
  publication_time: string | null;
  discovered_at: Date;
  body_text: string | null;
  x_post: { tweetId?: string; replyTo?: string | null; quoted?: { tweetId?: string | null; url?: string } | null } | null;
  backfill: boolean;
  processing_state: string;
  source_id: string;
  source_name: string;
  signal_group_id: string | null;
  first_party: boolean;
  participation_mode: string;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

async function runGroupSignal(articleId: string, opts: SignalOptions): Promise<GroupResult> {
  const input = await sql.begin(async (tx) => {
    const [current] = await tx<{ revision: number; grouping_status: string; grouping_receipt_id: number | null }[]>`
      SELECT revision, grouping_status, grouping_receipt_id FROM articles WHERE id = ${articleId} FOR UPDATE`;
    if (!current) return null;
    if (current.grouping_receipt_id !== null) {
      const [priorReceipt] = await tx<{ id: number; status: string }[]>`
        SELECT id, status FROM receipts WHERE id = ${current.grouping_receipt_id}`;
      if (priorReceipt?.status === "unknown") {
        throw new ReceiptUnknownError(
          Number(priorReceipt.id),
          `Prior batched signal receipt ${priorReceipt.id} is still unknown; awaiting recovery before retrying`,
        );
      }
    }
    await tx`UPDATE articles SET grouping_status = 'pending', grouped_at = NULL, grouping_error = NULL, grouping_receipt_id = NULL WHERE id = ${articleId}`;
    return { revision: current.revision, hadPriorReceipt: current.grouping_receipt_id !== null };
  });
  if (!input) return { verdict: "skipped" };
  const revision = input.revision;
  // Retried posts run solo so their paid receipt logical_key stays deterministic and never regroups into new batches.
  const forceSolo = input.hadPriorReceipt;

  try {
    const [a] = await sql<SignalArticleRow[]>`
      SELECT a.id, a.revision, a.title, a.url, a.published_at, a.publication_time, a.discovered_at, a.body_text,
             a.x_post, a.backfill, a.processing_state, s.id AS source_id, s.name AS source_name, s.signal_group_id,
             (s.tier = 'T1') AS first_party, s.participation_mode
      FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id = ${articleId}`;
    if (a && a.revision !== revision) throw new GroupingSupersededError("Grouping input changed before it was read");
    if (!a) return { verdict: "skipped" };

    const observedAt = a.published_at ?? a.discovered_at;
    const source = { id: a.source_id, signal_group_id: a.signal_group_id };

    const manual = await manualDecision(sql, articleId);
    if (manual) {
      await markGrouped(articleId, a.revision, { addsValue: true, reason: "人工确认的归属" });
      signalWaitingRing.remove(a.id);
      return { verdict: "manual", factId: manual.factId };
    }

    if (isHistorical(a)) {
      await markGrouped(articleId, a.revision);
      signalWaitingRing.remove(a.id);
      return { verdict: "historical" };
    }

    const write = async (
      target: { factId: number; storyId: number } | null,
      verdict: "signal" | "signal-native" | "signal-unmatched",
      candidates: DecisionCandidate[],
      receiptId: number | null = null,
    ): Promise<GroupResult> => {
      return sql.begin(async (tx) => {
        await lockCurrentRevision(tx, a.id, a.revision);
        const lateManual = await manualDecision(tx, a.id);
        if (!lateManual) {
          // Only withdraw earlier heat evidence if we found a new target OR the old story is still within the active recall window.
          await tx`
            DELETE FROM story_signals ss WHERE ss.article_id = ${a.id} AND (${target !== null} OR EXISTS (
              SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN articles r ON r.id = fa.article_id
              WHERE f.story_id = ss.story_id AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`r.id`)}
                AND GREATEST(r.discovered_at, r.created_at) > now() - make_interval(days => ${RECALL_DAYS})))`;
          if (target) await recordSignal(tx, target.storyId, a.id, source, "signal", observedAt);
          await recordDecision(tx, a.id, target?.factId ?? null, target?.storyId ?? null, verdict, candidates, receiptId);
          await markGrouped(a.id, a.revision, undefined, tx);
        } else {
          await markGrouped(a.id, a.revision, { addsValue: true, reason: "人工确认的归属" }, tx);
        }
        if (receiptId !== null && receiptId > 0) await completeReceipt(tx, receiptId);
        return lateManual
          ? { verdict: "manual", factId: lateManual.factId }
          : { verdict, ...(target ? { storyId: target.storyId } : {}) };
      });
    };

    // Tier 0 (0.05 ms, ¥0): X reply/quote or exact non-rolling URL match against an active editorial fact.
    const { sameUrl, referenced } = await relatedPosts(a);
    if (referenced.length > 0) {
      const target = referenced[0]!;
      const res = await write(
        { factId: Number(target.fact_id), storyId: Number(target.story_id) },
        "signal-native",
        [{ id: Number(target.fact_id), score: 1, relation: "SAME_STORY", confidence: 1 }],
      );
      signalWaitingRing.remove(a.id);
      return res;
    }
    if (sameUrl) {
      const res = await write(
        { factId: Number(sameUrl.fact_id), storyId: Number(sameUrl.story_id) },
        "signal-native",
        [{ id: Number(sameUrl.fact_id), score: 1, relation: "SAME_OCCURRENCE", confidence: 1 }],
      );
      signalWaitingRing.remove(a.id);
      return res;
    }

    // Build canonical signature (codepoint-safe body head).
    const bodyHead = a.body_text ? safeSliceCodePoints(a.body_text, 300) : null;
    const sig = extractSignature({
      id: a.id,
      title: a.title,
      bodyHead,
      url: a.url,
      sourceId: a.source_id,
      sourceName: a.source_name,
      firstParty: a.first_party,
      publishedAt: a.published_at,
      discoveredAt: a.discovered_at,
      publicationTime: a.publication_time,
      xPost: a.x_post ? { tweetId: a.x_post.tweetId, replyTo: a.x_post.replyTo, quotedTweetId: quotedTweetId(a.x_post) } : null,
    });

    if (sig.isRoundup) {
      const res = await write(null, "signal-unmatched", []);
      signalWaitingRing.remove(a.id);
      return res;
    }

    await activeEditorialIndex.ensureLoaded();
    // Jobs queued before a restart may run before any rematch: what the post was judged against comes back first.
    await ensureWaitingRingHydrated();

    const priorEntry = opts.regroup ? undefined : signalWaitingRing.get(a.id);
    const evaluatedVersions = new Map<number, number>(priorEntry?.evaluatedVersions ?? []);
    const priorAttempts = priorEntry?.attempts ?? 0;

    const recordWaiting = (vec: Int8Vector | null, attempts: number) => {
      const cutoff = Date.now() - HEAT_WINDOW_HOURS * 3_600_000;
      const eligible =
        a.participation_mode === "hot_signal"
        && a.processing_state === "skipped"
        && a.discovered_at.getTime() > cutoff
        && observedAt.getTime() > cutoff;
      if (!eligible) {
        signalWaitingRing.remove(a.id);
        return;
      }
      const entry: WaitingSignalEntry = {
        articleId: a.id,
        revision: a.revision,
        sourceId: a.source_id,
        observedAtMs: observedAt.getTime(),
        vec,
        sig,
        evaluatedVersions,
        attempts,
      };
      signalWaitingRing.put(entry);
    };

    // Zero-cost pre-filter gate: rejects zero-overlap noise before spending Embedding API calls.
    const sets = activeEditorialIndex.preFilterSets();
    if (
      activeEditorialIndex.size === 0
      || !passesSignalPreFilter(sig, sets.entities, sets.proper, sets.slots, sets.discZh)
    ) {
      const res = await write(null, "signal-unmatched", []);
      if (res.verdict === "signal-unmatched") recordWaiting(priorEntry?.vec ?? null, priorAttempts);
      else signalWaitingRing.remove(a.id);
      return res;
    }

    // Tier 1: micro-batched ephemeral 256d INT8 embedding (never writes PG embeddings table).
    const text = signalText(a);
    const vec = embeddingsAvailable()
      ? await enqueueSignalEmbed(a.id, text, opts.embedWaitMs ?? 0, forceSolo)
      : null;

    // Recall clean Story Core Launch Anchors; filter out facts already evaluated at their current evidenceVersion
    // (preserving any story this post is currently attached to so revisions don't drop live heat).
    const attachedStories = new Set(
      (await sql<{ story_id: number }[]>`SELECT story_id FROM story_signals WHERE article_id = ${a.id}`)
        .map((r) => Number(r.story_id)),
    );
    const recalledCores = activeEditorialIndex.recallStoryCores(sig, vec, 16);
    const eligibleCores = opts.regroup
      ? recalledCores
      : recalledCores.filter(
          (core) =>
            attachedStories.has(core.storyId)
            || (evaluatedVersions.get(core.factId) ?? 0) < core.evidenceVersion,
        );

    const plan = evaluateSignalAttach(sig, vec, eligibleCores);

    if (plan.kind === "REJECT") {
      const res = await write(null, "signal-unmatched", []);
      if (res.verdict === "signal-unmatched") recordWaiting(vec, priorAttempts);
      else signalWaitingRing.remove(a.id);
      return res;
    }

    if (plan.kind === "AUTO_ATTACH" && plan.target) {
      const target = plan.target;
      const candidates: DecisionCandidate[] = plan.topCandidates.map((c) => ({
        id: c.factId,
        score: round3(c.score),
        ...(c.factId === target.factId ? { relation: "SAME_OCCURRENCE" as const, confidence: 1 } : {}),
      }));
      const res = await write({ factId: target.factId, storyId: target.storyId }, "signal", candidates);
      signalWaitingRing.remove(a.id);
      return res;
    }

    // Tier 2: 10-post micro-batched LLM arbitration on genuine gray-zone posts.
    const coreByFact = new Map(eligibleCores.map((c) => [c.factId, c]));
    const grayCores = plan.topCandidates
      .map((c) => coreByFact.get(c.factId))
      .filter((c): c is IndexedFact => !!c);
    if (grayCores.length === 0) {
      const res = await write(null, "signal-unmatched", []);
      if (res.verdict === "signal-unmatched") recordWaiting(vec, priorAttempts);
      return res;
    }

    const postInput: SignalBatchPostInput = {
      articleId: a.id,
      title: a.title,
      bodyHead,
      source: a.source_name,
      at: a.published_at,
      publicationTime: a.publication_time,
      candidateFactIds: grayCores.map((c) => c.factId),
    };

    const outcome = await enqueueSignalLlm(postInput, grayCores, opts.llmWaitMs ?? 0, forceSolo);
    const receiptId = outcome.receiptId > 0 ? outcome.receiptId : null;
    const candidates: DecisionCandidate[] = plan.topCandidates.map((c) => ({
      id: c.factId,
      score: round3(c.score),
      ...(outcome.target?.factId === c.factId
        ? { relation: outcome.relation, confidence: outcome.confidence }
        : { relation: "UNRELATED" as const, confidence: outcome.confidence }),
    }));

    if (outcome.target) {
      const res = await write(outcome.target, "signal", candidates, receiptId);
      signalWaitingRing.remove(a.id);
      return res;
    }

    // Record evaluated evidence versions so this post isn't spammed by unchanged facts, while
    // allowing automatic re-wake when a fact upgrades evidenceVersion (capped at 3 attempts).
    for (const core of grayCores) evaluatedVersions.set(core.factId, core.evidenceVersion);
    const res = await write(null, "signal-unmatched", candidates, receiptId);
    if (res.verdict === "signal-unmatched" && outcome.relation !== "ROUNDUP") {
      recordWaiting(vec, priorAttempts + 1);
    } else {
      signalWaitingRing.remove(a.id);
    }
    return res;
  } catch (error) {
    const kind = failureKind(error);
    const waiting = shutdownSignal.signal.aborted || kind === "budget" || kind === "outage" || kind === "busy";
    await sql`
      UPDATE articles SET
        grouping_status = ${waiting ? "pending" : "failed"},
        grouped_at = NULL,
        grouping_receipt_id = ${failedReceiptId(error)},
        grouping_error = ${String(error).slice(0, 2000)}
      WHERE id = ${articleId} AND revision = ${revision} AND grouping_status <> 'complete' AND ${!(error instanceof GroupingSupersededError)}`;
    throw error;
  }
}

// Rematch & X reply/quote reclamation

const WAIT_HOURS = 48;

const unattachedSignal = sql`
  s.participation_mode = 'hot_signal' AND a.processing_state = 'skipped' AND ${newsCondition}
  AND NOT EXISTS (SELECT 1 FROM story_signals ss WHERE ss.article_id = a.id)
  AND coalesce((SELECT d.verdict FROM grouping_decisions d WHERE d.article_id = a.id ORDER BY d.id DESC LIMIT 1), 'signal-unmatched') = 'signal-unmatched'
  AND NOT EXISTS (SELECT 1 FROM grouping_overrides o WHERE o.article_id = a.id)`;

/** Wakes recent unattached discussion posts that replied to or quoted a newly grouped X post. */
async function reclaimWaiting(tweetId: string): Promise<number> {
  const posts = await sql<{ id: string }[]>`
    SELECT a.id FROM articles a JOIN sources s ON s.id = a.source_id
    WHERE a.discovered_at > now() - make_interval(hours => ${WAIT_HOURS}) AND ${unattachedSignal}
      AND (a.x_post->>'replyTo' = ${tweetId} OR ${quotedTweetIdSql()} = ${tweetId})`;
  for (const p of posts) {
    await enqueue(
      QUEUES.groupSignal,
      { articleId: p.id, signalOnly: true },
      { singletonKey: p.id, priority: articlePriority({ signal: true, historical: false }) },
    );
  }
  return posts.length;
}

let hydratingWaitingRing: Promise<void> | null = null;

/**
 * Cold-hydrates recent 48h unmatched discussion posts from DB once per process start/cutover
 * (sparse signature only, zero paid API calls) so worker restarts never lose waiting posts.
 * Their judgements since they last left a story come back from grouping_decisions: each paid one
 * counts toward the attempt cap, and a fact the judge saw counts as evaluated at its current
 * evidenceVersion unless a report from a new source (or its first first-party report) joined it since.
 * Runs after activeEditorialIndex.ensureLoaded() so versions match the index.
 */
async function ensureWaitingRingHydrated(): Promise<void> {
  if (signalWaitingRing.hydrated) return;
  hydratingWaitingRing ??= (async () => {
    const rows = await sql<{
      id: string;
      revision: number;
      source_id: string;
      source_name: string;
      first_party: boolean;
      title: string;
      body_text: string | null;
      url: string;
      published_at: Date | null;
      discovered_at: Date;
      publication_time: string | null;
      x_post: SignalArticleRow["x_post"];
    }[]>`
      SELECT a.id, a.revision, a.source_id, s.name AS source_name, (s.tier = 'T1') AS first_party,
             a.title, left(a.body_text, 400) AS body_text, a.url, a.published_at, a.discovered_at,
             a.publication_time, a.x_post
      FROM articles a
      JOIN sources s ON s.id = a.source_id
      WHERE a.discovered_at > now() - make_interval(hours => ${WAIT_HOURS})
        AND coalesce(a.published_at, a.discovered_at) > now() - make_interval(hours => ${HEAT_WINDOW_HOURS})
        AND ${unattachedSignal}
      ORDER BY a.discovered_at DESC
      LIMIT 6000`;
    const ids = rows.map((r) => r.id);
    // Decisions since the post last left a story: an attachment empties the in-memory entry.
    const sinceLeft = sql`d.article_id = ANY(${ids}::text[]) AND d.verdict = 'signal-unmatched' AND d.id > coalesce(
      (SELECT max(o.id) FROM grouping_decisions o WHERE o.article_id = d.article_id AND o.verdict <> 'signal-unmatched'), 0)`;
    const [attempts, judged] = await Promise.all([
      sql<{ article_id: string; n: number }[]>`
        SELECT d.article_id, count(*)::int AS n FROM grouping_decisions d
        WHERE ${sinceLeft} AND d.receipt_id IS NOT NULL GROUP BY d.article_id`,
      sql<{ article_id: string; fact_id: number; judged_at: Date }[]>`
        SELECT d.article_id, (c->>'id')::bigint AS fact_id, max(d.created_at) AS judged_at
        FROM grouping_decisions d CROSS JOIN LATERAL jsonb_array_elements(d.candidates) c
        WHERE ${sinceLeft} GROUP BY 1, 2`,
    ]);
    // Versions are read before the upgrade times: a report joining meanwhile then leaves the post at the older version.
    const versions = new Map<number, number>();
    for (const j of judged) {
      const version = activeEditorialIndex.getFact(Number(j.fact_id))?.evidenceVersion;
      if (version !== undefined) versions.set(Number(j.fact_id), version);
    }
    // When each fact last gained evidence the index counts as new: its current members, in the order they joined,
    // a source's first report or the first first-party one.
    const upgrades = await sql<{ fact_id: number; at: Date }[]>`
      SELECT fact_id, max(created_at) AS at FROM (
        SELECT e.fact_id, e.created_at, (s.tier = 'T1') AS first_party,
               row_number() OVER (PARTITION BY e.fact_id, a.source_id ORDER BY e.created_at, e.id) AS nth_of_source,
               row_number() OVER (PARTITION BY e.fact_id, s.tier = 'T1' ORDER BY e.created_at, e.id) AS nth_of_party
        FROM grouping_decisions e
        JOIN fact_articles fa ON fa.fact_id = e.fact_id AND fa.article_id = e.article_id AND fa.role IN ('primary', 'report')
        JOIN articles a ON a.id = e.article_id JOIN sources s ON s.id = a.source_id
        WHERE e.fact_id = ANY(${[...versions.keys()]}::bigint[]) AND e.verdict NOT LIKE 'signal%'
          AND ${groupingEvidenceCondition(sql`e.article_id`)}
      ) joins
      WHERE nth_of_source = 1 OR (first_party AND nth_of_party = 1) GROUP BY fact_id`;
    const upgradedAt = new Map(upgrades.map((u) => [Number(u.fact_id), u.at.getTime()]));
    const attemptsOf = new Map(attempts.map((r) => [r.article_id, r.n]));
    const evaluatedOf = new Map<string, Map<number, number>>();
    for (const j of judged) {
      const factId = Number(j.fact_id);
      const version = versions.get(factId);
      const at = upgradedAt.get(factId);
      if (version === undefined || at === undefined || at >= j.judged_at.getTime()) continue;
      let evaluated = evaluatedOf.get(j.article_id);
      if (!evaluated) evaluatedOf.set(j.article_id, (evaluated = new Map()));
      evaluated.set(factId, version);
    }
    for (const r of rows) {
      if (signalWaitingRing.get(r.id)) continue;
      const bodyHead = r.body_text ? safeSliceCodePoints(r.body_text, 300) : null;
      const sig = extractSignature({
        id: r.id,
        title: r.title,
        bodyHead,
        url: r.url,
        sourceId: r.source_id,
        sourceName: r.source_name,
        firstParty: r.first_party,
        publishedAt: r.published_at,
        discoveredAt: r.discovered_at,
        publicationTime: r.publication_time,
        xPost: r.x_post ? { tweetId: r.x_post.tweetId, replyTo: r.x_post.replyTo, quotedTweetId: quotedTweetId(r.x_post) } : null,
      });
      if (sig.isRoundup) continue;
      const observedAt = r.published_at ?? r.discovered_at;
      signalWaitingRing.put({
        articleId: r.id,
        revision: r.revision,
        sourceId: r.source_id,
        observedAtMs: observedAt.getTime(),
        vec: null,
        sig,
        evaluatedVersions: evaluatedOf.get(r.id) ?? new Map(),
        attempts: attemptsOf.get(r.id) ?? 0,
      });
    }
    signalWaitingRing.hydrated = true;
  })().finally(() => {
    hydratingWaitingRing = null;
  });
  return hydratingWaitingRing;
}

/** Wakes unattached posts in the 48h SignalWaitingRing that match a new or evidence-upgraded fact. */
async function rematchWaitingRing(task: RematchTask): Promise<number> {
  await activeEditorialIndex.ensureLoaded();
  await ensureWaitingRingHydrated();
  const fact = activeEditorialIndex.getFact(task.factId);
  if (!fact) return 0;
  const factSig = primaryRepSignature(fact);
  if (!factSig) return 0;
  const factVec = fact.centroid ?? fact.repVecs[0] ?? null;
  const matched = signalWaitingRing.findMatchesForFact(
    task.factId,
    task.evidenceVersion,
    factSig,
    factVec,
    task.minScore ?? THRESHOLDS.signalMinCos,
  );
  const candidateIds = matched.map((m) => m.articleId).filter((id) => id !== task.articleId);
  if (candidateIds.length === 0) return 0;

  const stillWaiting = await sql<{ id: string }[]>`
    SELECT a.id FROM articles a JOIN sources s ON s.id = a.source_id
    WHERE a.id = ANY(${candidateIds}::text[])
      AND a.discovered_at > now() - make_interval(hours => ${HEAT_WINDOW_HOURS})
      AND coalesce(a.published_at, a.discovered_at) > now() - make_interval(hours => ${HEAT_WINDOW_HOURS})
      AND ${unattachedSignal}`;

  for (const p of stillWaiting) {
    await enqueue(
      QUEUES.groupSignal,
      { articleId: p.id, signalOnly: true },
      { singletonKey: p.id, priority: articlePriority({ signal: true, historical: false }) },
    );
  }
  return stillWaiting.length;
}

/** Best effort follow-up: wakes X reply/quote posts and matching 48h waiting-ring posts. */
export async function finishRematch(task: RematchTask): Promise<Pick<GroupResult, "reclaimed" | "reclaimError" | "rematched" | "rematchError">> {
  const result: Pick<GroupResult, "reclaimed" | "reclaimError" | "rematched" | "rematchError"> = {};
  if (task.tweetId) {
    try {
      result.reclaimed = await reclaimWaiting(task.tweetId);
    } catch (error) {
      result.reclaimError = String(error).slice(0, 300);
    }
  }
  try {
    result.rematched = await rematchWaitingRing(task);
  } catch (error) {
    result.rematchError = String(error).slice(0, 300);
  }
  return result;
}
