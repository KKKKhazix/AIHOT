// Plane 2 editorial grouping orchestrator:
// Deterministic-first Conflict-Guarded Monotonic Union-Find (CG-UF) + Story Core Launch Anchor
// backed by the 60d in-memory ActiveEditorialIndex (~6 MiB) and 256d INT8 embeddings, with compact
// single-call gray-zone arbitration via modelRoute("group"), decoupled Plane 4 selection_value_check
// (selection-value.ts), and Plane 3 hot_signal delegation (signals.ts).
//
// Outage policy (all-provider outage):
// - Non-selected /all reports degrade conservatively to deterministic CG-UF (0 Hard-FP) and
//   complete immediately so /all never stalls.
// - Zero-collision selection candidates complete immediately when vectors are available.
// - Selection candidates with any gray-zone, 60d selected collision, or embedding outage stay strictly
//   `pending` (readable in /all, withheld from 精选 and Feishu push) until any provider recovers.
import type { Int8Vector } from "@aihot/contracts/grouping";
import { beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { isHistorical } from "../content/materials.ts";
import { quotedTweetId } from "../content/posts.ts";
import { sql, type Db, type Tx } from "../db.ts";
import { modelRoute } from "../editorial/models.ts";
import { enqueue, QUEUES } from "../jobs/queue.ts";
import { newShortId, newUuid } from "../lib/ids.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import { collapseWhitespace } from "../lib/text.ts";
import { editorialPolicy } from "../modules.ts";
import { embeddingsAvailable, ensureInt8Embeddings } from "../providers/embeddings.ts";
import { chatJson } from "../providers/llm.ts";
import { checkRecoveryReceipts, completeReceipt, failedReceiptId, failureKind } from "../providers/receipts.ts";
import { publishArticle, publishArticleTx, republishTx, type PublishResult } from "../publication/publish.ts";
import { echoesOfIndependent, independentOfEcho, isIndependentSelectedSource } from "../publication/rules.ts";
import { latestCompositeCondition } from "../publication/scope.ts";
import { parseRecoveryJob, recoveryGroup, RecoveryGroupRejected } from "../operations/recovery-group.ts";
import { lockRecoveryGraph, recordRecoveryMember, recoveryGraph, recoveryInput, verifyRecoveryBeforeModel, verifyRecoverySnapshot, type RecoveryGraph, type RecoveryRead } from "./recovery.ts";
import { syncArticleEventCopyTx } from "./copy.ts";
import {
  completeLinkFactCompatible,
  evaluateFactAttach,
  evaluateStoryAttach,
  THRESHOLDS,
  withinFactSpan,
  type IndexedFact,
} from "./graph.ts";
import { ActiveEditorialIndex, activeEditorialIndex, signalWaitingRing } from "./index.ts";
import { mergeStoryInto } from "./merge.ts";
import { candidateViews, factCards, relatedPosts } from "./recall.ts";
import {
  completeDecisions,
  developmentAnchor,
  GRAY_PROMPT_VERSION,
  GRAY_SYSTEM,
  GraySchema,
  grayJudgeUser,
  reportText,
  sameOccurrence,
  storyForDevelopment,
  TIE_MIN_CONFIDENCE,
  verdictsByFact,
  type CandidateView,
  type ReportView,
  type SelectionValue,
  type Verdict,
} from "./relate.ts";
import {
  alreadyOnCard,
  checkIndependentEcho,
  evaluateSelectionValue,
  factHasCard,
  HISTORICAL_ARCHIVE_REASON,
  NO_SELECTED_COVERAGE,
  readerOf,
  retireCardTx,
  type Reader,
} from "./selection-value.ts";
import { extractSignature, isRollingUrl, safeSliceCodePoints } from "./signature.ts";
import {
  finishRematch,
  GroupingSupersededError,
  groupSignal,
  lockCurrentRevision,
  manualDecision,
  markGrouped,
  recordDecision,
  recordSignal,
  type DecisionCandidate,
  type GroupResult,
  type RematchTask,
} from "./signals.ts";

export { finishRematch, recordSignal, type GroupResult, type RematchTask };

const GRAY_SAME_OCC_MIN_CONF = 0.78;
const GRAY_SAME_STORY_MIN_CONF = 0.82;

interface ArticleRow {
  id: string;
  revision: number;
  title: string;
  url: string;
  published_at: Date | null;
  publication_time: string | null;
  discovered_at: Date;
  grouped_at: Date | null;
  body_text: string | null;
  x_post: { tweetId?: string; replyTo?: string | null; quoted?: { tweetId?: string | null; url?: string } | null } | null;
  source_id: string;
  source_name: string;
  signal_group_id: string | null;
  first_party: boolean;
  participation_mode: string;
  processing_state: string;
  backfill: boolean;
}

type Decision = GroupResult & { followUp?: RematchTask };

export interface GroupOptions {
  deferRematch?: boolean;
  /** Discussion evidence only (hot_signal sources): attach to a story, never create one. */
  signalOnly?: boolean;
  /** An editor asked for this decision again (requestRegroup). */
  regroup?: boolean;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

function isOutageLike(error: unknown): boolean {
  const kind = failureKind(error);
  return kind === "outage" || kind === "budget" || kind === "off";
}

// Compact gray-zone identity judgement (single call with modelRoute("group") failover)

async function judgeGray(
  articleId: string,
  query: ReportView,
  cands: CandidateView[],
  mode: "fact" | "story",
  recovery?: RecoveryRead,
): Promise<{ verdicts: Map<number, Verdict>; receiptId: number }> {
  await verifyRecoveryBeforeModel(recovery);
  const res = await chatJson({
    ...(await modelRoute("group")),
    purpose: "group_gray",
    recovery: recovery?.job,
    subject: `article:${articleId}:${mode}`,
    attemptTag: articleId,
    promptVersion: GRAY_PROMPT_VERSION,
    system: GRAY_SYSTEM,
    user: grayJudgeUser(query, cands, mode),
    schema: GraySchema.refine(
      (value) => completeDecisions(value.decisions, cands.length),
      "Every candidate requires exactly one decision",
    ),
    temperature: 0,
    maxTokens: 512,
  });
  return { verdicts: verdictsByFact(res.data.decisions, cands), receiptId: res.receiptId };
}

// Story/Fact creation and membership helpers

async function createStory(db: Db, title: string, at: Date, reportContext: string): Promise<number> {
  const cleanTitle = editorialPolicy().sanitizeEventCopy?.({ title, reportContext }).title ?? title;
  const [row] = await db<{ id: number }[]>`
    INSERT INTO stories (public_id, title, first_report_at, latest_at, origin)
    VALUES (${newUuid()}, ${cleanTitle}, ${at}, ${at}, 'model') RETURNING id`;
  return Number(row!.id);
}

async function createFact(db: Db, storyId: number, title: string, frame: Record<string, any> | null, at: Date, reportContext: string): Promise<number> {
  let occurred = typeof frame?.occurredAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(frame.occurredAt) ? beijingMidnight(frame.occurredAt) : null;
  if (occurred && (!Number.isFinite(+occurred) || beijingDate(occurred) !== frame!.occurredAt)) occurred = null;
  const rawConditions = Array.isArray(frame?.conditions)
    ? frame.conditions.map((c: { text?: string }) => c.text).filter(Boolean).join("；") || null
    : null;
  const cleaned = editorialPolicy().sanitizeEventCopy
    ? editorialPolicy().sanitizeEventCopy!({
        title,
        reportContext,
        conditions: rawConditions,
        subject: frame?.subject ?? null,
        action: frame?.action ?? null,
        object: frame?.object ?? null,
      })
    : { title, conditions: rawConditions, subject: frame?.subject ?? null, action: frame?.action ?? null, object: frame?.object ?? null };
  const [row] = await db<{ id: number }[]>`
    INSERT INTO facts (public_id, story_id, title, subject, action, object, conditions, occurred_at, created_at)
    VALUES (${`f${newShortId(8)}`}, ${storyId}, ${cleaned.title}, ${cleaned.subject}, ${cleaned.action}, ${cleaned.object}, ${cleaned.conditions}, ${occurred}, ${at})
    RETURNING id`;
  return Number(row!.id);
}

/** The automatic membership a report already has (a revision keeps it). */
async function currentMembership(articleId: string): Promise<{ factId: number; storyId: number } | null> {
  const [row] = await sql<{ fact_id: number; story_id: number }[]>`
    SELECT fa.fact_id, f.story_id FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id
    WHERE fa.article_id = ${articleId} AND fa.role IN ('primary', 'report') AND st.merged_into IS NULL
    ORDER BY (fa.role = 'primary') DESC, fa.created_at LIMIT 1`;
  return row ? { factId: Number(row.fact_id), storyId: Number(row.story_id) } : null;
}

/**
 * A clean slate (an editor's regroup, a composite, material too thin for an identity): automatic
 * memberships and heat evidence go, manual ones stay. Returns the stories the report was a report of.
 * The caller holds the article's row lock.
 */
export async function resetAutomatic(tx: Tx, articleId: string): Promise<number[]> {
  if (await manualDecision(tx, articleId)) return [];
  const left = await tx<{ story_id: number }[]>`
    SELECT DISTINCT f.story_id FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id
    WHERE fa.article_id = ${articleId} AND NOT fa.manual AND fa.role IN ('primary', 'report') AND f.story_id IS NOT NULL`;
  await tx`DELETE FROM fact_articles WHERE article_id = ${articleId} AND NOT manual`;
  await tx`DELETE FROM story_signals WHERE article_id = ${articleId}`;
  return left.map((r) => Number(r.story_id));
}

/**
 * Stories the report sat in before (its earlier decisions) that hold no report now keep their
 * address: each merges into the report's story, so its public id redirects there.
 */
async function redirectEmptiedStories(articleId: string, storyId: number): Promise<number[]> {
  const emptied = await sql<{ id: number }[]>`
    SELECT st.id FROM stories st
    WHERE st.id IN (SELECT d.story_id FROM grouping_decisions d WHERE d.article_id = ${articleId})
      AND st.id <> ${storyId} AND st.merged_into IS NULL
      AND NOT EXISTS (SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id WHERE f.story_id = st.id AND fa.role IN ('primary', 'report'))`;
  const redirected: number[] = [];
  for (const { id } of emptied) {
    if (await mergeStoryInto(Number(id), storyId, `报道已全部移走，旧地址跳到报道所在事件（最后一篇 ${articleId}）`, "grouping")) {
      redirected.push(Number(id));
    }
  }
  return redirected;
}

async function finalizePublicationTx(
  tx: Tx,
  articleId: string,
  replaces?: { ids: string[]; title: string },
  rematch?: { defer: boolean; task: RematchTask },
  recovery?: RecoveryGraph,
): Promise<{ retired?: string[]; shown: PublishResult | null }> {
  const shown = await republishTx(tx, articleId, { recovery });
  if (rematch?.defer) await enqueue(QUEUES.rematch, rematch.task, {}, tx);
  if (!replaces || !shown?.selected || shown.visibility !== "public") return { shown };
  for (const id of replaces.ids) await retireCardTx(tx, id, replaces.title, recovery);
  return { retired: replaces.ids, shown };
}

function syncSelectedIndexAfterCommit(
  articleId: string,
  factId: number | null,
  sourceId: string,
  discoveredAt: Date,
  embedText: string,
  origTitle: string,
  queryVec: Int8Vector | null,
  pub: { retired?: string[]; shown: PublishResult | null },
): void {
  if (pub.retired) {
    for (const id of pub.retired) activeEditorialIndex.removeSelectedEntry(id);
  }
  if (pub.shown?.selected && pub.shown.visibility === "public") {
    const publicText = reportText(pub.shown.publicTitle, pub.shown.publicSummary, origTitle);
    activeEditorialIndex.upsertSelectedEntry({
      articleId,
      factId,
      sourceId,
      discoveredAtMs: discoveredAt.getTime(),
      visibleAfterMs: pub.shown.visibleAfter ? pub.shown.visibleAfter.getTime() : Number.POSITIVE_INFINITY,
      text: publicText,
      // Only reuse `queryVec` when the final public copy (including any editorial override) matches `embedText`.
      vec: publicText === embedText ? queryVec : null,
    });
  } else {
    activeEditorialIndex.removeSelectedEntry(articleId);
  }
}

// Entry: concurrent I/O (per-article lock) + Plane 4 serialization for selection candidates (~8% of traffic)
// + short global critical section for index drift check & DB commit.
// Lock order (strict, deadlock-free): articleLock -> selectionArbitrationLock -> editorialCommitLock.

const MAX_CONFLICT_RETRIES = 2;
const articleLocks = new Map<string, Promise<void>>();

function withArticleLock<T>(articleId: string, fn: () => Promise<T>): Promise<T> {
  const prev = articleLocks.get(articleId) ?? Promise.resolve();
  const run = prev.then(fn);
  const tail = run.then(() => {}, () => {});
  articleLocks.set(articleId, tail);
  void tail.finally(() => {
    if (articleLocks.get(articleId) === tail) articleLocks.delete(articleId);
  });
  return run;
}

/** Serializes only selection candidates (`reader !== null`) across Plane 4 + commit so paid selection_value/echo LLM calls are never discarded by concurrent card drift. */
let selectionArbitrationLock: Promise<void> = Promise.resolve();

function withSelectionArbitrationLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = selectionArbitrationLock.then(fn);
  selectionArbitrationLock = run.then(() => {}, () => {});
  return run;
}

let editorialCommitLock: Promise<void> = Promise.resolve();

function withEditorialCommitLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = editorialCommitLock.then(fn);
  editorialCommitLock = run.then(() => {}, () => {});
  return run;
}

/** Shares an in-flight embedding purchase across concurrent articles with identical text so neither hits ReceiptBusyError. */
const inFlightEditorialEmbeds = new Map<string, Promise<Int8Vector | null>>();

function embedEditorialText(articleId: string, embedText: string): Promise<Int8Vector | null> {
  const inflight = inFlightEditorialEmbeds.get(embedText);
  if (inflight) return inflight;
  const run = ensureInt8Embeddings([{ id: articleId, text: embedText }])
    .then((vecs) => vecs.get(articleId) ?? null)
    .finally(() => {
      if (inFlightEditorialEmbeds.get(embedText) === run) inFlightEditorialEmbeds.delete(embedText);
    });
  inFlightEditorialEmbeds.set(embedText, run);
  return run;
}

export async function groupArticle(articleId: string, opts: GroupOptions = {}): Promise<GroupResult> {
  if (recoveryGroup) throw new RecoveryGroupRejected("regular grouping entry point");
  if (opts.signalOnly) {
    return groupSignal(articleId, { regroup: opts.regroup, deferRematch: opts.deferRematch });
  }
  const { followUp, ...result } = await withArticleLock(articleId, () => runGroupArticle(articleId, opts));
  if (followUp && !opts.deferRematch) Object.assign(result, await finishRematch(followUp));
  return result;
}

type RecoveryRun = RecoveryRead & { index: ActiveEditorialIndex };

export async function groupRecoveryArticle(data: unknown): Promise<GroupResult> {
  const job = parseRecoveryJob(data);
  return withArticleLock(job.articleId, async () => {
    const read = await sql.begin("isolation level repeatable read read only", async (db) => {
      const graph = await recoveryGraph(db);
      if (graph.articleIds.includes(job.articleId)) return null;
      const inputVersion = await recoveryInput(db, job);
      if (!inputVersion) throw new RecoveryGroupRejected("article is no longer eligible");
      await checkRecoveryReceipts(db, job);
      const scope = { db, graph, job, inputVersion };
      const index = await ActiveEditorialIndex.forRecovery(scope);
      return { ...scope, db: sql, index };
    });
    return read ? decide(job.articleId, job.revision, true, null, false, read) : { verdict: "skipped" };
  });
}

async function runGroupArticle(articleId: string, opts: GroupOptions): Promise<Decision> {
  const input = await sql.begin(async (tx) => {
    const [current] = await tx<{
      revision: number;
      grouping_status: string;
      selection_adds_value: boolean | null;
      participation_mode: string;
    }[]>`
      SELECT a.revision, a.grouping_status, a.selection_adds_value, s.participation_mode
      FROM articles a JOIN sources s ON s.id = a.source_id
      WHERE a.id = ${articleId} FOR UPDATE OF a`;
    if (!current) return null;
    if (current.participation_mode !== "editorial") return current;
    await tx`UPDATE articles SET grouping_status = 'pending', grouped_at = NULL, grouping_error = NULL, grouping_receipt_id = NULL WHERE id = ${articleId}`;
    // An unfinished decision on a previously selected article (revision, explicit regroup) withdraws its
    // old public seat in this transaction. Brand-new ungrouped articles skip premature publication and
    // publish once after grouping settles (failure catch below falls back to publishArticle).
    if (current.grouping_status !== "complete") {
      const [hasSelectedPub] = await tx`SELECT 1 FROM publications WHERE article_id = ${articleId} AND selected`;
      if (hasSelectedPub) {
        await publishArticleTx(tx, articleId);
        activeEditorialIndex.removeSelectedEntry(articleId);
      }
    }
    return current;
  });
  if (!input) return { verdict: "skipped" };
  if (input.participation_mode !== "editorial") {
    return groupSignal(articleId, { regroup: opts.regroup, deferRematch: opts.deferRematch });
  }

  const revision = input.revision;
  const recheckSelection = input.grouping_status !== "complete" && input.selection_adds_value === null;

  try {
    return await decide(articleId, revision, recheckSelection, input.selection_adds_value, Boolean(opts.deferRematch));
  } catch (error) {
    // A late failed model call must not undo an editor's completed decision, or a fact already
    // committed before an optional downstream operation failed. Shutdown, budget waits, transient
    // contention, and an unbilled provider outage leave work pending for retry/sweep.
    const kind = failureKind(error);
    const waiting = shutdownSignal.signal.aborted || kind === "budget" || kind === "outage" || kind === "busy";
    await sql`
      UPDATE articles SET
        grouping_status = ${waiting ? "pending" : "failed"},
        grouped_at = NULL,
        grouping_receipt_id = ${failedReceiptId(error)},
        grouping_error = ${String(error).slice(0, 2000)}
      WHERE id = ${articleId} AND revision = ${revision} AND grouping_status <> 'complete' AND ${!(error instanceof GroupingSupersededError)}`;
    await publishArticle(articleId);
    throw error;
  }
}

/** An analysis that says the material cannot establish what the current news is: grouping confirms no fact for it. */
export const unsupportedMaterial = (output: Record<string, any> | null | undefined): boolean => output?.scope === "unknown" && !output.fact;

/** Plane 4 helper: resolves selection_adds_value + independent_echo with minimum paid calls. */
async function resolvePlane4(
  reader: Reader | null,
  ownFactId: number | null,
  queryView: ReportView,
  queryVec: Int8Vector | null,
  bodyText: string | null,
  receipts: number[],
  opts: { historical?: boolean; excludeFacts?: number[]; recovery?: RecoveryRun } = {},
): Promise<{ selection: SelectionValue; replaces?: { ids: string[]; title: string } }> {
  if (!reader) {
    return { selection: opts.historical ? { addsValue: true, reason: HISTORICAL_ARCHIVE_REASON } : NO_SELECTED_COVERAGE };
  }

  // Author echo account (e.g. X post): check author's independent article first before paying for selection_value.
  if (independentOfEcho(reader.sourceId)) {
    const echo = await checkIndependentEcho(reader, ownFactId, queryVec, opts.recovery);
    receipts.push(...echo.receipts);
    if (echo.suppressedBy) {
      return { selection: { addsValue: false, reason: alreadyOnCard(echo.suppressedBy.title) } };
    }
    const evaluated = await evaluateSelectionValue(reader, ownFactId, queryView, queryVec, bodyText, opts);
    if (evaluated.receiptId !== null) receipts.push(evaluated.receiptId);
    return { selection: evaluated.selection };
  }

  // Independent source (e.g. WeChat column): evaluate value first so a rejected article never pays for echo scans.
  if (isIndependentSelectedSource(reader.sourceId)) {
    const evaluated = await evaluateSelectionValue(reader, ownFactId, queryView, queryVec, bodyText, opts);
    if (evaluated.receiptId !== null) receipts.push(evaluated.receiptId);
    if (!evaluated.selection.addsValue) return { selection: evaluated.selection };
    const echo = await checkIndependentEcho(reader, ownFactId, queryVec, opts.recovery);
    receipts.push(...echo.receipts);
    return { selection: evaluated.selection, replaces: echo.replaces };
  }

  // Ordinary editorial source.
  const evaluated = await evaluateSelectionValue(reader, ownFactId, queryView, queryVec, bodyText, opts);
  if (evaluated.receiptId !== null) receipts.push(evaluated.receiptId);
  return { selection: evaluated.selection };
}

async function decide(
  articleId: string,
  revision: number,
  recheckSelection: boolean,
  addedValue: boolean | null,
  deferRematch: boolean,
  recovery?: RecoveryRun,
): Promise<Decision> {
  const db = recovery?.db ?? sql;
  const index = recovery?.index ?? activeEditorialIndex;
  const [a] = await db<ArticleRow[]>`
    SELECT a.id, a.revision, a.title, a.url, a.published_at, a.publication_time, a.discovered_at, a.grouped_at, a.body_text, a.x_post, a.backfill, a.processing_state,
           s.id AS source_id, s.name AS source_name, s.signal_group_id, (s.tier = 'T1') AS first_party, s.participation_mode
    FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id = ${articleId}`;
  if (a && a.revision !== revision) throw new GroupingSupersededError("Grouping input changed before it was read");
  if (!a) return { verdict: "skipped" };

  const observedAt = a.published_at ?? a.discovered_at;
  const source = { id: a.source_id, signal_group_id: a.signal_group_id };

  // Manual decisions always win over any model decision.
  const manual = !recovery && await manualDecision(sql, articleId);
  if (manual) {
    await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, articleId, a.revision);
      await markGrouped(articleId, a.revision, { addsValue: true, reason: "人工确认的归属" }, tx);
      await finalizePublicationTx(tx, articleId);
    });
    signalWaitingRing.remove(a.id);
    return { verdict: "manual", factId: manual.factId };
  }

  const [an] = await db<{
    input_revision: number;
    relevance: string | null;
    title_zh: string | null;
    summary_zh: string | null;
    subjects: string[] | null;
    output: Record<string, any> | null;
    composite: boolean;
  }[]>`
    SELECT input_revision, relevance, title_zh, summary_zh, subjects, output, ${latestCompositeCondition(sql`${articleId}`)} AS composite
    FROM analyses WHERE article_id = ${articleId} ORDER BY input_revision DESC, id DESC LIMIT 1`;
  if (an && an.input_revision !== a.revision && a.participation_mode === "editorial") {
    throw new GroupingSupersededError("Current material revision is still waiting for analysis");
  }

  const composite = an?.composite === true;
  const unsupported = unsupportedMaterial(an?.output);
  const historical = isHistorical(a);
  if (recovery && (composite || unsupported || historical || an?.relevance !== "pass")) {
    throw new RecoveryGroupRejected("non-single or unsupported grouping input");
  }
  const left = composite || unsupported || historical
    ? await sql.begin(async (tx) => {
        await lockCurrentRevision(tx, articleId, a.revision);
        return resetAutomatic(tx, articleId);
      })
    : [];
  for (const sid of left) activeEditorialIndex.invalidateStory(sid);

  const reader = a.participation_mode === "editorial" ? await readerOf(articleId, db) : null;
  const frame = (an?.output?.fact ?? null) as Record<string, any> | null;
  const title = an?.title_zh || a.title;
  const rawConditions = Array.isArray(frame?.conditions)
    ? frame.conditions.map((c: { text?: string }) => c.text).filter(Boolean).join("；") || null
    : null;
  const queryView: ReportView = {
    title,
    source: a.source_name,
    firstParty: a.first_party,
    at: a.published_at,
    publicationTime: a.publication_time,
    summary: an?.summary_zh ?? null,
    conditions: rawConditions,
    scope: composite ? "composite" : an?.output?.scope === "single" ? "single" : "unknown",
    frame: frame ? { subject: frame.subject, action: frame.action, object: frame.object, occurredAt: frame.occurredAt } : null,
  };
  const embedText = reportText(title, an?.summary_zh ?? null, a.title);

  // History founds no event and adds no heat; selected historical items still face Plane 4 anti-dup.
  // Pass queryVec=null so recallSelectedBackground/recallCards short-circuit at ¥0 when no candidate cards exist.
  if (historical) {
    const receipts: number[] = [];
    const commitHistorical = async (selection: SelectionValue, replaces?: { ids: string[]; title: string }) => {
      const pub = await sql.begin(async (tx) => {
        await lockCurrentRevision(tx, articleId, a.revision);
        await markGrouped(articleId, a.revision, selection, tx);
        for (const rid of receipts) await completeReceipt(tx, rid);
        return finalizePublicationTx(tx, articleId, replaces);
      });
      syncSelectedIndexAfterCommit(articleId, null, a.source_id, a.discovered_at, embedText, a.title, null, pub);
      return pub.retired;
    };
    if (!reader) {
      const { selection, replaces } = await resolvePlane4(null, null, queryView, null, a.body_text, receipts, { historical: true });
      const retired = await commitHistorical(selection, replaces);
      return { verdict: "historical", ...(retired ? { retired } : {}) };
    }
    const retired = await withSelectionArbitrationLock(async () => {
      await activeEditorialIndex.ensureLoaded();
      const { selection, replaces } = await resolvePlane4(reader, null, queryView, null, a.body_text, receipts, { historical: true });
      return withEditorialCommitLock(() => commitHistorical(selection, replaces));
    });
    return { verdict: "historical", ...(retired ? { retired } : {}) };
  }

  // Explicitly insufficient or failed-relevance material supplies no event identity.
  if (unsupported) {
    await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, articleId, a.revision);
      await markGrouped(articleId, a.revision, { addsValue: false, reason: "材料不足以确认当前消息" }, tx);
      await finalizePublicationTx(tx, articleId);
    });
    activeEditorialIndex.removeSelectedEntry(articleId);
    return { verdict: "standalone" };
  }
  if (!an || an.relevance !== "pass") {
    await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, articleId, a.revision);
      await markGrouped(articleId, a.revision, { addsValue: false, reason: "未通过内容分析" }, tx);
      await finalizePublicationTx(tx, articleId);
    });
    activeEditorialIndex.removeSelectedEntry(articleId);
    return { verdict: "standalone" };
  }

  // Established membership: revisions keep their fact and only recheck Plane 4 when materially changed.
  const kept = !recovery && !composite ? await currentMembership(articleId) : null;
  if (kept) {
    if (!recheckSelection) {
      const runKept = async () => {
        const receipts: number[] = [];
        let replaces: { ids: string[]; title: string } | undefined;
        if (reader && isIndependentSelectedSource(a.source_id) && addedValue !== false) {
          const echo = await checkIndependentEcho(reader, kept.factId);
          receipts.push(...echo.receipts);
          replaces = echo.replaces;
        }
        return withEditorialCommitLock(async () => {
          const res = await sql.begin(async (tx) => {
            await lockCurrentRevision(tx, articleId, a.revision);
            await markGrouped(articleId, a.revision, undefined, tx);
            await syncArticleEventCopyTx(tx, articleId);
            for (const rid of receipts) await completeReceipt(tx, rid);
            return finalizePublicationTx(tx, articleId, replaces);
          });
          syncSelectedIndexAfterCommit(articleId, kept.factId, a.source_id, a.discovered_at, embedText, a.title, null, res);
          return res;
        });
      };
      const pub = reader
        ? await withSelectionArbitrationLock(runKept)
        : await runKept();
      return { verdict: "kept", factId: kept.factId, storyId: kept.storyId, ...(pub.retired ? { retired: pub.retired } : {}) };
    }

    // Non-selected kept revisions short-circuit immediately without LLM/embedding calls.
    if (!reader) {
      await sql.begin(async (tx) => {
        await lockCurrentRevision(tx, articleId, a.revision);
        await markGrouped(articleId, a.revision, NO_SELECTED_COVERAGE, tx);
        await syncArticleEventCopyTx(tx, articleId);
        await finalizePublicationTx(tx, articleId);
      });
      activeEditorialIndex.removeSelectedEntry(articleId);
      return { verdict: "kept", factId: kept.factId, storyId: kept.storyId };
    }

    // Selected kept revision: re-evaluate Plane 4 once under selection lock (factHasCard / empty-pool short-circuit at ¥0).
    const receipts: number[] = [];
    const commitKept = async (selection: SelectionValue, replaces?: { ids: string[]; title: string }) => {
      const committed = await sql.begin(async (tx) => {
        await lockCurrentRevision(tx, articleId, a.revision);
        const lateManual = await manualDecision(tx, articleId);
        await markGrouped(articleId, a.revision, lateManual ? { addsValue: true, reason: "人工确认的归属" } : selection, tx);
        if (!lateManual) {
          await recordDecision(tx, articleId, kept.factId, kept.storyId, "kept", [], receipts[0] ?? null);
        }
        await syncArticleEventCopyTx(tx, articleId);
        for (const rid of receipts) await completeReceipt(tx, rid);
        const pub = await finalizePublicationTx(tx, articleId, lateManual ? undefined : replaces);
        return { lateManual, pub };
      });
      syncSelectedIndexAfterCommit(articleId, kept.factId, a.source_id, a.discovered_at, embedText, a.title, null, committed.pub);
      return committed;
    };
    const committed = await withSelectionArbitrationLock(async () => {
      await activeEditorialIndex.ensureLoaded();
      const { selection, replaces } = await resolvePlane4(reader, kept.factId, queryView, null, a.body_text, receipts);
      return withEditorialCommitLock(() => commitKept(selection, replaces));
    });
    return committed.lateManual
      ? { verdict: "manual", factId: committed.lateManual.factId }
      : { verdict: "kept", factId: kept.factId, storyId: kept.storyId, ...(committed.pub.retired ? { retired: committed.pub.retired } : {}) };
  }

  // Extract canonical signature and compute 256d INT8 embedding concurrently (outside commit lock).
  const sig = extractSignature({
    id: a.id,
    title: a.title,
    titleZh: an.title_zh,
    summaryZh: an.summary_zh,
    bodyHead: a.body_text ? safeSliceCodePoints(a.body_text, 300) : null,
    url: a.url,
    sourceId: a.source_id,
    firstParty: a.first_party,
    scope: composite ? "composite" : an.output?.scope ?? "unknown",
    subjects: an.subjects ?? null,
    factFrame: queryView.frame,
    publishedAt: a.published_at,
    discoveredAt: a.discovered_at,
    publicationTime: a.publication_time,
    xPost: a.x_post ? { tweetId: a.x_post.tweetId, replyTo: a.x_post.replyTo, quotedTweetId: quotedTweetId(a.x_post) } : null,
  });

  let queryVec: Int8Vector | null = null;
  if (!recovery && embeddingsAvailable()) {
    try {
      queryVec = await embedEditorialText(articleId, embedText);
    } catch (error) {
      if (reader || !isOutageLike(error)) throw error;
      queryVec = null;
    }
  }

  if (!recovery) await index.ensureLoaded();

  const receipts: number[] = [];

  // Composite (multi-topic roundup): never founds or joins a fact/story; only records mention links and runs Plane 4.
  if (composite) {
    const recalled = activeEditorialIndex.recallFactCandidates(sig, queryVec, 8);
    let cands: CandidateView[] = [];
    let verdicts = new Map<number, Verdict>();
    if (recalled.length > 0) {
      cands = await candidateViews(
        recalled.slice(0, 5).map((f) => ({ factId: f.factId, storyId: f.storyId, factTitle: f.factTitle, score: 0.8 })),
      );
      if (cands.length > 0) {
        try {
          const judged = await judgeGray(articleId, queryView, cands, "fact");
          verdicts = judged.verdicts;
          receipts.push(judged.receiptId);
        } catch (error) {
          if (reader || !isOutageLike(error)) throw error;
        }
      }
    }
    const commitComposite = async (selection: SelectionValue, replaces?: { ids: string[]; title: string }) => {
      const committed = await sql.begin(async (tx) => {
        await lockCurrentRevision(tx, articleId, a.revision);
        const lateManual = await manualDecision(tx, articleId);
        if (lateManual) {
          await markGrouped(articleId, a.revision, { addsValue: true, reason: "人工确认的归属" }, tx);
          for (const rid of receipts) await completeReceipt(tx, rid);
          const pub = await finalizePublicationTx(tx, articleId);
          return { lateManual, pub };
        }
        for (const c of cands) {
          const v = verdicts.get(c.factId);
          if (v && v.relation !== "UNRELATED" && v.confidence >= TIE_MIN_CONFIDENCE) {
            await tx`INSERT INTO fact_articles (fact_id, article_id, role, created_at) VALUES (${c.factId}, ${articleId}, 'mention', ${observedAt})
                     ON CONFLICT (fact_id, article_id) DO NOTHING`;
          }
        }
        await recordDecision(
          tx,
          articleId,
          null,
          null,
          "roundup",
          cands.map((c) => ({ id: c.factId, score: round3(c.score), ...verdicts.get(c.factId) })),
          receipts[0] ?? null,
        );
        await markGrouped(articleId, a.revision, selection, tx);
        for (const rid of receipts) await completeReceipt(tx, rid);
        const pub = await finalizePublicationTx(tx, articleId, replaces);
        return { lateManual: null, pub };
      });
      syncSelectedIndexAfterCommit(articleId, null, a.source_id, a.discovered_at, embedText, a.title, queryVec, committed.pub);
      return committed;
    };

    const runCompositePlane4 = async () => {
      const { selection, replaces } = await resolvePlane4(reader, null, queryView, queryVec, a.body_text, receipts);
      return withEditorialCommitLock(() => commitComposite(selection, replaces));
    };
    const committed = reader
      ? await withSelectionArbitrationLock(runCompositePlane4)
      : await runCompositePlane4();
    for (const id of left) await enqueue(QUEUES.digest, { storyId: id }, { singletonKey: `story:${id}` });
    return committed.lateManual
      ? { verdict: "manual", factId: committed.lateManual.factId }
      : { verdict: "roundup", ...(committed.pub.retired ? { retired: committed.pub.retired } : {}) };
  }

  // Single editorial report:
  // - Non-selected (`reader === null`, ~92%): concurrent gray LLM + short commit lock with incremental verdict caching.
  // - Selection candidates (`reader !== null`, ~8%): embedding HTTP already ran concurrently; post-embedding match +
  //   Plane 4 + commit serialize under `withSelectionArbitrationLock` so Plane 4 LLM is never paid twice or overturned.
  const newTitle = collapseWhitespace(String(frame?.title ?? "")) || collapseWhitespace(title);

  interface SingleMatch {
    verdict: GroupResult["verdict"];
    factId: number | null;
    storyId: number | null;
    decisionCandidates: DecisionCandidate[];
    fromGrayFact?: boolean;
  }
  type SingleEvaluation = SingleMatch & {
    selection: SelectionValue;
    replaces?: { ids: string[]; title: string };
  };

  // Per-article verdict caches preserve every paid gray-zone LLM answer across incremental retries
  // so no previously judged candidate is ever billed twice; `blockedFactIds` holds facts whose
  // mid-flight evidence became incompatible under complete-link conflict checks.
  const cachedFactVerdicts = new Map<number, Verdict>();
  const cachedStoryVerdicts = new Map<number, Verdict>();
  const blockedFactIds = new Set<number>();

  const matchSingle = async (): Promise<SingleMatch> => {
    const { sameUrl, referenced } = await relatedPosts(a, recovery);
    let verdict: GroupResult["verdict"] = "new-story";
    let factId: number | null = null;
    let storyId: number | null = null;
    let fromGrayFact = false;
    const decisionCandidates: DecisionCandidate[] = [];

    if (sameUrl) {
      verdict = "same-url";
      factId = Number(sameUrl.fact_id);
      storyId = Number(sameUrl.story_id);
      decisionCandidates.push({ id: factId, score: 1, relation: "SAME_OCCURRENCE", confidence: 1 });
    } else {
      const recalledFacts = index
        .recallFactCandidates(sig, queryVec, 24)
        .filter((f) => !blockedFactIds.has(f.factId));
      const seenFactIds = new Set(recalledFacts.map((f) => f.factId));
      for (const ref of referenced) {
        const fid = Number(ref.fact_id);
        if (!seenFactIds.has(fid) && !blockedFactIds.has(fid)) {
          const indexed = index.getFact(fid);
          if (indexed) {
            recalledFacts.push(indexed);
            seenFactIds.add(fid);
          }
        }
      }

      const factPlan = evaluateFactAttach(sig, queryVec, recalledFacts);
      const judgedFactIds = new Set<number>();
      const judgedStoryIds = new Set<number>();

      if (factPlan.kind === "AUTO_MERGE" && factPlan.mergeFactIds.length > 0) {
        // Pick canonical surviving target fact: prefer an already-selected fact, else lowest factId (monotonic).
        const byId = new Map(recalledFacts.map((f) => [f.factId, f]));
        const targets = factPlan.mergeFactIds
          .map((id) => byId.get(id))
          .filter((f): f is IndexedFact => !!f);
        targets.sort((x, y) => Number(y.selected) - Number(x.selected) || x.factId - y.factId);
        const primary = targets[0]!;
        factId = primary.factId;
        storyId = primary.storyId;
        verdict = "same-fact";

        for (const s of factPlan.scored.slice(0, 6)) {
          decisionCandidates.push({
            id: s.factId,
            score: round3(s.cos || s.sim),
            ...(s.factId === factId ? { relation: "SAME_OCCURRENCE", confidence: 1 } : {}),
          });
        }
      } else if (factPlan.kind === "GRAY_FACT" && factPlan.grayCandidates.length > 0) {
        const cands = await candidateViews(
          factPlan.grayCandidates.map((g) => ({
            factId: g.factId,
            storyId: g.storyId,
            factTitle: index.getFact(g.factId)?.factTitle ?? "",
            score: g.cos || g.sim,
          })),
          recovery,
        );
        if (cands.length > 0) {
          const uncached = cands.filter((c) => !cachedFactVerdicts.has(c.factId));
          if (uncached.length > 0) {
            try {
              const judged = await judgeGray(articleId, queryView, uncached, "fact", recovery);
              receipts.push(judged.receiptId);
              for (const [fid, v] of judged.verdicts) cachedFactVerdicts.set(fid, v);
            } catch (error) {
              // 6h outage degradation: non-selected /all degrades to conservative 0%-HardFP deterministic;
              // selection candidates MUST stay pending until a provider returns.
              if (reader || !isOutageLike(error)) throw error;
            }
          }
          const verdicts = new Map<number, Verdict>();
          for (const c of cands) {
            const v = cachedFactVerdicts.get(c.factId);
            if (v) verdicts.set(c.factId, v);
          }
          if (verdicts.size > 0) {
            for (const c of cands) {
              const v = verdicts.get(c.factId);
              if (!v) continue;
              judgedFactIds.add(c.factId);
              decisionCandidates.push({
                id: c.factId,
                score: round3(c.score),
                relation: v.relation,
                confidence: v.confidence,
              });
              const core = index.getStoryCore(c.storyId);
              if (!core || core.factId === c.factId) judgedStoryIds.add(c.storyId);
            }

            const occ = sameOccurrence(cands, verdicts).find(
              (c) => (verdicts.get(c.factId)?.confidence ?? 0) >= GRAY_SAME_OCC_MIN_CONF,
            );
            if (occ) {
              const targetFact = index.getFact(occ.factId);
              const compat = targetFact ? completeLinkFactCompatible(sig, targetFact) : null;
              // Guardrail #3b: GRAY_FACT explicitly allows LLM-confirmed DIFF_OCC recovery within fact span,
              // while still refusing HARD_D / HARD_M if concurrent evidence arrived during judgeGray.
              if (targetFact && compat && compat.worstLevel !== "HARD_D" && compat.worstLevel !== "HARD_M" && withinFactSpan(sig, targetFact)) {
                factId = occ.factId;
                storyId = occ.storyId;
                verdict = "same-fact";
                fromGrayFact = true;
              } else {
                storyId = occ.storyId;
                verdict = "new-fact-in-story";
              }
            } else {
              const dev = storyForDevelopment(cands, verdicts, GRAY_SAME_STORY_MIN_CONF);
              if (dev) {
                storyId = dev.storyId;
                verdict = "new-fact-in-story";
              }
            }
          }
        }
      }

      // Story Core Launch Anchor attachment (bounded star-graph, zero multi-hop chaining).
      if (factId === null && storyId === null) {
        const storyCores = index
          .recallStoryCores(sig, queryVec, 16)
          .filter((core) => !judgedStoryIds.has(core.storyId) && !judgedFactIds.has(core.factId));
        // Include X reply/quote referenced story cores if not yet evaluated.
        const seenStories = new Set(storyCores.map((c) => c.storyId));
        for (const ref of referenced) {
          const sid = Number(ref.story_id);
          if (!seenStories.has(sid) && !judgedStoryIds.has(sid)) {
            const core = index.getStoryCore(sid);
            if (core) {
              storyCores.push(core);
              seenStories.add(sid);
            }
          }
        }

        const storyPlan = evaluateStoryAttach(sig, queryVec, storyCores);
        if (storyPlan.kind === "ATTACH_STORY" && storyPlan.storyId !== undefined) {
          verdict = "new-fact-in-story";
          storyId = storyPlan.storyId;
          if (storyPlan.coreFactId !== undefined) {
            decisionCandidates.push({ id: storyPlan.coreFactId, score: 1, relation: "SAME_STORY", confidence: 1 });
          }
        } else if (storyPlan.kind === "GRAY_STORY" && storyPlan.grayCandidates.length > 0) {
          const coreCands = await candidateViews(
            storyPlan.grayCandidates.map((g) => ({
              factId: g.coreFactId,
              storyId: g.storyId,
              factTitle: index.getFact(g.coreFactId)?.factTitle ?? "",
              score: g.cos || g.sim,
            })),
            recovery,
          );
          if (coreCands.length > 0) {
            const uncached = coreCands.filter((c) => !cachedStoryVerdicts.has(c.factId));
            if (uncached.length > 0) {
              try {
                const judged = await judgeGray(articleId, queryView, uncached, "story", recovery);
                receipts.push(judged.receiptId);
                for (const [fid, v] of judged.verdicts) cachedStoryVerdicts.set(fid, v);
              } catch (error) {
                if (reader || !isOutageLike(error)) throw error;
              }
            }
            const verdicts = new Map<number, Verdict>();
            for (const c of coreCands) {
              const v = cachedStoryVerdicts.get(c.factId);
              if (v) verdicts.set(c.factId, v);
            }
            if (verdicts.size > 0) {
              for (const c of coreCands) {
                const v = verdicts.get(c.factId);
                if (!v) continue;
                decisionCandidates.push({
                  id: c.factId,
                  score: round3(c.score),
                  relation: v.relation,
                  confidence: v.confidence,
                });
              }
              // If gray story LLM found a confident SAME_OCCURRENCE on a conflict-free core, merge into its fact;
              // otherwise accept confident SAME_STORY (>= 0.82) as a new fact in that story.
              const occ = sameOccurrence(coreCands, verdicts).find(
                (c) => (verdicts.get(c.factId)?.confidence ?? 0) >= GRAY_SAME_STORY_MIN_CONF,
              );
              if (occ) {
                const core = index.getFact(occ.factId);
                const compatible = Boolean(core && !blockedFactIds.has(occ.factId) && completeLinkFactCompatible(sig, core).ok);
                if (compatible) {
                  factId = occ.factId;
                  storyId = occ.storyId;
                  verdict = "same-fact";
                } else {
                  storyId = occ.storyId;
                  verdict = "new-fact-in-story";
                }
              } else {
                const dev = coreCands
                  .filter((c) => {
                    const v = verdicts.get(c.factId);
                    return (developmentAnchor(c) || index.getStoryCore(c.storyId)?.factId === c.factId)
                      && v?.relation === "SAME_STORY"
                      && v.confidence >= GRAY_SAME_STORY_MIN_CONF;
                  })
                  .sort((x, y) => (verdicts.get(y.factId)!.confidence - verdicts.get(x.factId)!.confidence) || (y.score - x.score))[0];
                if (dev) {
                  storyId = dev.storyId;
                  verdict = "new-fact-in-story";
                }
              }
            }
          }
        }
      }
    }

    return { verdict, factId, storyId, decisionCandidates, fromGrayFact };
  };

  /** Commits the evaluated single-report grouping inside `withEditorialCommitLock` and updates in-memory index. */
  const commitSingleLocked = async (ev: SingleEvaluation): Promise<Decision> => {
    let { verdict, factId, storyId } = ev;
    const { decisionCandidates, selection, replaces } = ev;

    // Predict post-commit evidenceVersion so deferred rematch enqueues atomically inside the commit tx.
    const existingTargetFact = factId !== null ? index.getFact(factId) : undefined;
    const predictedEvidenceVersion = !existingTargetFact
      ? 1
      : existingTargetFact.evidenceVersion
        + ((!existingTargetFact.hasFirstParty && sig.firstParty)
            || (!!sig.sourceId && !existingTargetFact.repSigs.some((s) => s.sourceId === sig.sourceId))
          ? 1
          : 0);

    // Atomic write under the article's row lock: membership, heat, decision, markGrouped, receipts,
    // public projection, echo retirement, and deferred rematch all commit or roll back together.
    const written = await sql.begin(async (tx) => {
      if (recovery) {
        await lockRecoveryGraph(tx);
        await verifyRecoverySnapshot(tx, recovery);
        const { graph } = recovery;
        if ((storyId !== null && !graph.storyIds.includes(storyId))
          || (factId !== null && !graph.factIds.includes(factId))
          || decisionCandidates.some((candidate) => !graph.factIds.includes(candidate.id))
          || replaces?.ids.some((id) => !graph.articleIds.includes(id))) {
          throw new RecoveryGroupRejected("unowned grouping target");
        }
        await checkRecoveryReceipts(tx, recovery.job);
      }
      await lockCurrentRevision(tx, articleId, a.revision);
      const lateManual = !recovery && await manualDecision(tx, articleId);
      if (lateManual) {
        await markGrouped(articleId, a.revision, { addsValue: true, reason: "人工确认的归属" }, tx);
        for (const id of receipts) await completeReceipt(tx, id);
        const pub = await finalizePublicationTx(tx, articleId);
        return { manual: lateManual, factId: null, storyId: null, pub, followUp: undefined };
      }
      if (storyId !== null) {
        const [current] = await tx`SELECT id FROM stories WHERE id = ${storyId} AND merged_into IS NULL FOR UPDATE`;
        if (!current) throw new Error("Grouping target changed; retry against the current story");
      }
      let resolvedFactId = factId;
      if (resolvedFactId !== null && verdict === "same-fact") {
        // Ensure the target fact still holds live report evidence (prevents late LLM writeback into an emptied fact).
        const [liveFact] = await tx`
          SELECT 1 FROM fact_articles fa
          LEFT JOIN publications p ON p.article_id = fa.article_id
          WHERE fa.fact_id = ${resolvedFactId} AND fa.role IN ('primary', 'report')
            AND p.visibility IS DISTINCT FROM 'withdrawn'
          LIMIT 1`;
        if (!liveFact) {
          if (recovery) throw new RecoveryGroupRejected("fact lost its editorial evidence");
          resolvedFactId = null;
          verdict = "new-fact-in-story";
        }
      }
      const reportContext = [a.title, an.title_zh, an.summary_zh].filter(Boolean).join("\n");
      const story = storyId ?? (await createStory(tx, newTitle, observedAt, reportContext));
      const fact = resolvedFactId ?? (await createFact(tx, story, newTitle, frame, observedAt, reportContext));
      const [hasPrimary] = await tx<{ n: number }[]>`SELECT count(*) AS n FROM fact_articles WHERE fact_id = ${fact} AND role = 'primary'`;
      const role = a.first_party && Number(hasPrimary?.n ?? 0) === 0 ? "primary" : "report";
      const suppressEvidence = Boolean(an?.output?.suppressOriginal);
      const evidence = suppressEvidence
        ? null
        : [frame?.evidence, ...(Array.isArray(frame?.conditions) ? frame.conditions.map((c: { quote?: string }) => c.quote) : [])]
            .filter((x): x is string => typeof x === "string" && !!x)
            .join("\n") || null;
      await tx`
        INSERT INTO fact_articles (fact_id, article_id, role, evidence, created_at)
        VALUES (${fact}, ${articleId}, ${role}, ${evidence}, ${observedAt})
        ON CONFLICT (fact_id, article_id) DO NOTHING`;
      await recordSignal(tx, story, articleId, source, "editorial", observedAt);
      const decisionId = await recordDecision(tx, articleId, fact, story, verdict, decisionCandidates, receipts[0] ?? null);
      await markGrouped(articleId, a.revision, selection, tx);
      for (const id of receipts) await completeReceipt(tx, id);
      const followUp: RematchTask | undefined = recovery ? undefined : {
        articleId,
        factId: fact,
        storyId: story,
        evidenceVersion: predictedEvidenceVersion,
        text: embedText,
        minScore: THRESHOLDS.signalMinCos,
        tweetId: a.x_post?.tweetId ?? undefined,
      };
      if (recovery) await recordRecoveryMember(tx, recovery.job, { storyId: story, factId: fact, decisionId });
      const scope = recovery && {
        ...recovery.graph,
        articleIds: [...recovery.graph.articleIds, articleId],
        storyIds: [...recovery.graph.storyIds, story],
        factIds: [...recovery.graph.factIds, fact],
      };
      const pub = await finalizePublicationTx(tx, articleId, replaces, followUp && { defer: deferRematch, task: followUp }, scope);
      if (recovery) await recoveryGraph(tx);
      return { manual: null, factId: fact, storyId: story, pub, followUp };
    });

    if (written.manual) {
      syncSelectedIndexAfterCommit(articleId, written.manual.factId ?? null, a.source_id, a.discovered_at, embedText, a.title, queryVec, written.pub);
      return { verdict: "manual", factId: written.manual.factId };
    }

    if (recovery) return { verdict, factId: written.factId!, storyId: written.storyId!, retired: written.pub.retired };

    // Update in-memory ActiveEditorialIndex + 60d selected pool atomically inside the commit lock
    // so the very next concurrent commit immediately observes this fact and card.
    index.upsertMember(written.factId!, written.storyId!, sig, queryVec, {
      factTitle: newTitle,
      selected: Boolean(written.pub.shown?.selected && written.pub.shown.visibility === "public"),
    });
    syncSelectedIndexAfterCommit(articleId, written.factId!, a.source_id, a.discovered_at, embedText, a.title, queryVec, written.pub);
    const actualEvidenceVersion = index.getFact(written.factId!)?.evidenceVersion ?? predictedEvidenceVersion;
    if (written.followUp) written.followUp.evidenceVersion = actualEvidenceVersion;

    return {
      verdict,
      factId: written.factId!,
      storyId: written.storyId!,
      ...(written.pub.retired ? { retired: written.pub.retired } : {}),
      followUp: written.followUp,
    };
  };

  const executeSingle = async (): Promise<Decision> => {
    // Plane 4 result is computed at most once under `withSelectionArbitrationLock` (never discarded on retry).
    // Only if a ¥0 `factHasCard` bypass was invalidated by a concurrent version conflict on that fact do we
    // evaluate Plane 4 against the new `factId` (still at most 1 paid call total).
    let plane4: {
      selection: SelectionValue;
      replaces?: { ids: string[]; title: string };
      usedFactCardBypass: boolean;
      factId: number | null;
    } | null = reader ? null : { selection: NO_SELECTED_COVERAGE, usedFactCardBypass: false, factId: null };

    const ensurePlane4 = async (factId: number | null): Promise<{ selection: SelectionValue; replaces?: { ids: string[]; title: string } }> => {
      if (!reader) return { selection: NO_SELECTED_COVERAGE };
      if (!plane4 || (plane4.usedFactCardBypass && factId !== plane4.factId)) {
        const before = receipts.length;
        const resolved = await resolvePlane4(reader, factId, queryView, queryVec, a.body_text, receipts, { recovery });
        const usedFactCardBypass = receipts.length === before
          && factId !== null
          && ((!isIndependentSelectedSource(a.source_id) && resolved.selection.reason === "同一新闻的代表报道候选")
            || Boolean(independentOfEcho(a.source_id)));
        plane4 = { ...resolved, usedFactCardBypass, factId };
        return resolved;
      }
      // If `factId` changed on a non-selected drift retry onto a fact that already holds a live,
      // foldable ordinary selected card, honor the exact `factHasCard` contract at ¥0 without re-calling LLM.
      // Never apply to author echo accounts (`independentOfEcho`), whose independent-article suppression takes priority.
      if (factId !== null && factId !== plane4.factId && !isIndependentSelectedSource(a.source_id) && !independentOfEcho(a.source_id)) {
        if (await factHasCard(factId, articleId, recovery)) {
          plane4 = { selection: { addsValue: true, reason: "同一新闻的代表报道候选" }, usedFactCardBypass: true, factId };
          return { selection: plane4.selection };
        }
      }
      return { selection: plane4.selection, replaces: plane4.replaces };
    };

    if (recovery) {
      const match = await matchSingle();
      const selection = await ensurePlane4(match.factId);
      return withEditorialCommitLock(() => commitSingleLocked({ ...match, ...selection }));
    }

    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
      if (attempt === MAX_CONFLICT_RETRIES) {
        return withEditorialCommitLock(async () => {
          const match = await matchSingle();
          const { selection, replaces } = await ensurePlane4(match.factId);
          return commitSingleLocked({ ...match, selection, replaces });
        });
      }
      const snapshotVersion = index.mutationVersion;
      const match = await matchSingle();
      const { selection, replaces } = await ensurePlane4(match.factId);
      const ev: SingleEvaluation = { ...match, selection, replaces };
      const attemptRes = await withEditorialCommitLock(async () => {
        const drift = index.mutationsSince(snapshotVersion);
        // If an editor merged/retired our chosen existing target story mid-flight, let commitSingleLocked's
        // DB row lock fail fast ("Grouping target changed; retry against the current story") rather than
        // burning a second LLM call inside the same job attempt.
        if (ev.storyId !== null && !index.getStoryCore(ev.storyId)) {
          return { retry: false as const, decision: await commitSingleLocked(ev) };
        }
        if (drift.overflow || (drift.hadReset && ev.storyId === null)) return { retry: true as const };

        // Complete-link compatibility recheck whenever our chosen fact gained new evidence mid-flight
        // (either via in-process commit drift or via DB sync/reloadDirty reset).
        if (ev.factId !== null) {
          const updatedFact = index.getFact(ev.factId);
          if (!updatedFact) return { retry: true as const };
          if (ev.verdict === "same-fact" && (drift.hadReset || drift.factIds.has(ev.factId))) {
            const compat = completeLinkFactCompatible(sig, updatedFact);
            const stillCompatible = ev.fromGrayFact
              ? compat.worstLevel !== "HARD_D" && compat.worstLevel !== "HARD_M" && withinFactSpan(sig, updatedFact)
              : compat.ok;
            if (!stillCompatible) {
              blockedFactIds.add(ev.factId);
              return { retry: true as const };
            }
          }
        }

        // Reconcile any newly committed facts against `sig` in RAM (<0.05ms) before committing.
        // For `reader !== null`, `withSelectionArbitrationLock` ensures any drifted fact came from a
        // non-selected report, so attaching never alters or overturns `ev.selection`.
        if (ev.factId === null && drift.factIds.size > 0) {
          const newFacts = [...drift.factIds]
            .filter((id) => !blockedFactIds.has(id))
            .map((id) => index.getFact(id))
            .filter((f): f is IndexedFact => !!f);
          if (newFacts.length > 0) {
            const deltaFact = evaluateFactAttach(sig, queryVec, newFacts);
            if (deltaFact.kind === "AUTO_MERGE" && deltaFact.mergeFactIds.length > 0) {
              const byId = new Map(newFacts.map((f) => [f.factId, f]));
              const targets = deltaFact.mergeFactIds
                .map((id) => byId.get(id))
                .filter((f): f is IndexedFact => !!f)
                .sort((x, y) => Number(y.selected) - Number(x.selected) || x.factId - y.factId);
              const primary = targets[0]!;
              ev.factId = primary.factId;
              ev.storyId = primary.storyId;
              ev.verdict = "same-fact";
              // Reconcile same-fact independent/echo mutual exclusion at ¥0 when fast-attaching onto a drifted fact.
              if (reader) {
                const echoIndep = independentOfEcho(a.source_id);
                if (echoIndep) {
                  const [sameFactArticle] = await factCards(articleId, primary.factId, [echoIndep]);
                  if (sameFactArticle) {
                    ev.selection = { addsValue: false, reason: alreadyOnCard(sameFactArticle.title) };
                    ev.replaces = undefined;
                  }
                } else if (isIndependentSelectedSource(a.source_id) && ev.selection.addsValue) {
                  const echoes = echoesOfIndependent(a.source_id);
                  if (echoes.length) {
                    const sameFactEchoes = await factCards(articleId, primary.factId, echoes);
                    if (sameFactEchoes.length) {
                      const merged = new Set([...(ev.replaces?.ids ?? []), ...sameFactEchoes.map((e) => e.article_id)]);
                      ev.replaces = { ids: [...merged], title: reader.view.title };
                    }
                  }
                }
              }
            } else if (deltaFact.kind === "GRAY_FACT") {
              return { retry: true as const };
            } else if (!isRollingUrl(a.url) || a.x_post?.replyTo || quotedTweetId(a.x_post)) {
              const lateRelated = await relatedPosts(a, recovery);
              if (lateRelated.sameUrl || lateRelated.referenced.some((r) => drift.factIds.has(Number(r.fact_id)))) {
                return { retry: true as const };
              }
            }
          }
        }

        if (ev.factId === null && ev.storyId === null && drift.storyIds.size > 0) {
          const newCores = [...drift.storyIds]
            .map((id) => index.getStoryCore(id))
            .filter((c): c is IndexedFact => !!c);
          if (newCores.length > 0) {
            const deltaStory = evaluateStoryAttach(sig, queryVec, newCores);
            if (deltaStory.kind === "ATTACH_STORY" && deltaStory.storyId !== undefined) {
              ev.storyId = deltaStory.storyId;
              ev.verdict = "new-fact-in-story";
              if (deltaStory.coreFactId !== undefined) {
                ev.decisionCandidates.push({ id: deltaStory.coreFactId, score: 1, relation: "SAME_STORY", confidence: 1 });
              }
            } else if (deltaStory.kind === "GRAY_STORY") {
              return { retry: true as const };
            }
          }
        }

        return { retry: false as const, decision: await commitSingleLocked(ev) };
      });
      if (!attemptRes.retry) return attemptRes.decision;
    }
    throw new Error("unreachable");
  };

  const result = reader ? await withSelectionArbitrationLock(executeSingle) : await executeSingle();

  if (!recovery && result.storyId !== undefined) {
    const redirected = await redirectEmptiedStories(articleId, result.storyId);
    if (redirected.length) result.redirected = redirected;
  }

  return result;
}
