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
import { completeReceipt, failedReceiptId, failureKind } from "../providers/receipts.ts";
import { publishArticle, publishArticleTx, republishTx } from "../publication/publish.ts";
import { independentOfEcho, isIndependentSelectedSource } from "../publication/rules.ts";
import { latestCompositeCondition } from "../publication/scope.ts";
import { syncArticleEventCopyTx } from "./copy.ts";
import {
  completeLinkFactCompatible,
  evaluateFactAttach,
  evaluateStoryAttach,
  THRESHOLDS,
  withinFactSpan,
  type IndexedFact,
} from "./graph.ts";
import { activeEditorialIndex, signalWaitingRing } from "./index.ts";
import { mergeStoryInto } from "./merge.ts";
import { candidateViews, relatedPosts } from "./recall.ts";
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
  HISTORICAL_ARCHIVE_REASON,
  NO_SELECTED_COVERAGE,
  readerOf,
  retireCardTx,
  type Reader,
} from "./selection-value.ts";
import { extractSignature, safeSliceCodePoints } from "./signature.ts";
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
): Promise<{ verdicts: Map<number, Verdict>; receiptId: number }> {
  const res = await chatJson({
    ...(await modelRoute("group")),
    purpose: "group_gray",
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
): Promise<string[] | undefined> {
  const shown = await republishTx(tx, articleId);
  if (rematch?.defer) await enqueue(QUEUES.rematch, rematch.task, {}, tx);
  if (!replaces || !shown?.selected || shown.visibility !== "public") return undefined;
  for (const id of replaces.ids) await retireCardTx(tx, id, replaces.title);
  return replaces.ids;
}

// Entry

let editorialSerial: Promise<void> = Promise.resolve();

function withEditorialSerial<T>(fn: () => Promise<T>): Promise<T> {
  const run = editorialSerial.then(fn);
  editorialSerial = run.then(() => {}, () => {});
  return run;
}

export async function groupArticle(articleId: string, opts: GroupOptions = {}): Promise<GroupResult> {
  if (opts.signalOnly) {
    return groupSignal(articleId, { regroup: opts.regroup, deferRematch: opts.deferRematch });
  }
  const { followUp, ...result } = await withEditorialSerial(() => runGroupArticle(articleId, opts));
  if (followUp && !opts.deferRematch) Object.assign(result, await finishRematch(followUp));
  return result;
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
    // An unfinished decision (new material, a failure, an explicit regroup, a revision) withdraws its old
    // public seat in this transaction. Ordinary repeats of a completed identity reuse it without withdrawal.
    if (current.grouping_status !== "complete") await publishArticleTx(tx, articleId);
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
  opts: { historical?: boolean; excludeFacts?: number[] } = {},
): Promise<{ selection: SelectionValue; replaces?: { ids: string[]; title: string } }> {
  if (!reader) {
    return { selection: opts.historical ? { addsValue: true, reason: HISTORICAL_ARCHIVE_REASON } : NO_SELECTED_COVERAGE };
  }

  // Author echo account (e.g. X post): check author's independent article first before paying for selection_value.
  if (independentOfEcho(reader.sourceId)) {
    const echo = await checkIndependentEcho(reader, ownFactId, queryVec);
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
    const echo = await checkIndependentEcho(reader, ownFactId, queryVec);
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
): Promise<Decision> {
  const [a] = await sql<ArticleRow[]>`
    SELECT a.id, a.revision, a.title, a.url, a.published_at, a.publication_time, a.discovered_at, a.grouped_at, a.body_text, a.x_post, a.backfill, a.processing_state,
           s.id AS source_id, s.name AS source_name, s.signal_group_id, (s.tier = 'T1') AS first_party, s.participation_mode
    FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id = ${articleId}`;
  if (a && a.revision !== revision) throw new GroupingSupersededError("Grouping input changed before it was read");
  if (!a) return { verdict: "skipped" };

  const observedAt = a.published_at ?? a.discovered_at;
  const source = { id: a.source_id, signal_group_id: a.signal_group_id };

  // Manual decisions always win over any model decision.
  const manual = await manualDecision(sql, articleId);
  if (manual) {
    await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, articleId, a.revision);
      await markGrouped(articleId, a.revision, { addsValue: true, reason: "人工确认的归属" }, tx);
      await finalizePublicationTx(tx, articleId);
    });
    signalWaitingRing.remove(a.id);
    return { verdict: "manual", factId: manual.factId };
  }

  const [an] = await sql<{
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
  const left = composite || unsupported || historical
    ? await sql.begin(async (tx) => {
        await lockCurrentRevision(tx, articleId, a.revision);
        return resetAutomatic(tx, articleId);
      })
    : [];
  for (const sid of left) activeEditorialIndex.invalidateStory(sid);

  const reader = a.participation_mode === "editorial" ? await readerOf(articleId) : null;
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
    const { selection, replaces } = await resolvePlane4(reader, null, queryView, null, a.body_text, receipts, { historical: true });
    const retired = await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, articleId, a.revision);
      await markGrouped(articleId, a.revision, selection, tx);
      for (const rid of receipts) await completeReceipt(tx, rid);
      return finalizePublicationTx(tx, articleId, replaces);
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
    return { verdict: "standalone" };
  }
  if (!an || an.relevance !== "pass") {
    await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, articleId, a.revision);
      await markGrouped(articleId, a.revision, { addsValue: false, reason: "未通过内容分析" }, tx);
      await finalizePublicationTx(tx, articleId);
    });
    return { verdict: "standalone" };
  }

  // Established membership: revisions keep their fact and only recheck Plane 4 when materially changed.
  const kept = !composite ? await currentMembership(articleId) : null;
  if (kept) {
    if (!recheckSelection) {
      const receipts: number[] = [];
      let replaces: { ids: string[]; title: string } | undefined;
      if (reader && isIndependentSelectedSource(a.source_id) && addedValue !== false) {
        const echo = await checkIndependentEcho(reader, kept.factId);
        receipts.push(...echo.receipts);
        replaces = echo.replaces;
      }
      const retired = await sql.begin(async (tx) => {
        await lockCurrentRevision(tx, articleId, a.revision);
        await markGrouped(articleId, a.revision, undefined, tx);
        await syncArticleEventCopyTx(tx, articleId);
        for (const rid of receipts) await completeReceipt(tx, rid);
        return finalizePublicationTx(tx, articleId, replaces);
      });
      return { verdict: "kept", factId: kept.factId, storyId: kept.storyId, ...(retired ? { retired } : {}) };
    }

    // Non-selected kept revisions short-circuit immediately without LLM/embedding calls.
    if (!reader) {
      await sql.begin(async (tx) => {
        await lockCurrentRevision(tx, articleId, a.revision);
        await markGrouped(articleId, a.revision, NO_SELECTED_COVERAGE, tx);
        await syncArticleEventCopyTx(tx, articleId);
        await finalizePublicationTx(tx, articleId);
      });
      return { verdict: "kept", factId: kept.factId, storyId: kept.storyId };
    }

    // Selected kept revision: re-evaluate Plane 4 (factHasCard / empty-pool recall short-circuit at ¥0).
    const receipts: number[] = [];
    const { selection, replaces } = await resolvePlane4(reader, kept.factId, queryView, null, a.body_text, receipts);

    const committed = await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, articleId, a.revision);
      const lateManual = await manualDecision(tx, articleId);
      await markGrouped(articleId, a.revision, lateManual ? { addsValue: true, reason: "人工确认的归属" } : selection, tx);
      if (!lateManual) {
        await recordDecision(tx, articleId, kept.factId, kept.storyId, "kept", [], receipts[0] ?? null);
      }
      await syncArticleEventCopyTx(tx, articleId);
      for (const rid of receipts) await completeReceipt(tx, rid);
      const retired = await finalizePublicationTx(tx, articleId, lateManual ? undefined : replaces);
      return { lateManual, retired };
    });
    return committed.lateManual
      ? { verdict: "manual", factId: committed.lateManual.factId }
      : { verdict: "kept", factId: kept.factId, storyId: kept.storyId, ...(committed.retired ? { retired: committed.retired } : {}) };
  }

  // Extract canonical signature and compute 256d INT8 embedding (outage falls back to D0 only for non-selected /all).
  const sig = extractSignature({
    id: a.id,
    title: a.title,
    titleZh: an.title_zh,
    summaryZh: an.summary_zh,
    bodyHead: a.body_text ? safeSliceCodePoints(a.body_text, 300) : null,
    url: a.url,
    sourceId: a.source_id,
    sourceName: a.source_name,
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
  if (embeddingsAvailable()) {
    try {
      queryVec = (await ensureInt8Embeddings([{ id: articleId, text: embedText }])).get(articleId) ?? null;
    } catch (error) {
      if (reader || !isOutageLike(error)) throw error;
      queryVec = null;
    }
  }

  await activeEditorialIndex.ensureLoaded();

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
    const { selection, replaces } = await resolvePlane4(reader, null, queryView, queryVec, a.body_text, receipts);
    const committed = await sql.begin(async (tx) => {
      await lockCurrentRevision(tx, articleId, a.revision);
      const lateManual = await manualDecision(tx, articleId);
      if (lateManual) {
        await markGrouped(articleId, a.revision, { addsValue: true, reason: "人工确认的归属" }, tx);
        for (const rid of receipts) await completeReceipt(tx, rid);
        await finalizePublicationTx(tx, articleId);
        return { lateManual, retired: undefined };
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
      const retired = await finalizePublicationTx(tx, articleId, replaces);
      return { lateManual: null, retired };
    });
    for (const id of left) await enqueue(QUEUES.digest, { storyId: id }, { singletonKey: `story:${id}` });
    return committed.lateManual
      ? { verdict: "manual", factId: committed.lateManual.factId }
      : { verdict: "roundup", ...(committed.retired ? { retired: committed.retired } : {}) };
  }

  // Single editorial report: Tier 0 exact URL -> Plane 2 CG-UF Fact -> Story Core Launch Anchor -> Plane 4 Selection Value.
  const newTitle = collapseWhitespace(String(frame?.title ?? "")) || collapseWhitespace(title);
  const { sameUrl, referenced } = await relatedPosts(a);

  let verdict: GroupResult["verdict"] = "new-story";
  let factId: number | null = null;
  let storyId: number | null = null;
  const decisionCandidates: DecisionCandidate[] = [];

  if (sameUrl) {
    verdict = "same-url";
    factId = Number(sameUrl.fact_id);
    storyId = Number(sameUrl.story_id);
    decisionCandidates.push({ id: factId, score: 1, relation: "SAME_OCCURRENCE", confidence: 1 });
  } else {
    const recalledFacts = activeEditorialIndex.recallFactCandidates(sig, queryVec, 24);
    const seenFactIds = new Set(recalledFacts.map((f) => f.factId));
    for (const ref of referenced) {
      const fid = Number(ref.fact_id);
      if (!seenFactIds.has(fid)) {
        const indexed = activeEditorialIndex.getFact(fid);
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
          factTitle: activeEditorialIndex.getFact(g.factId)?.factTitle ?? "",
          score: g.cos || g.sim,
        })),
      );
      if (cands.length > 0) {
        let verdicts: Map<number, Verdict> | null = null;
        try {
          const judged = await judgeGray(articleId, queryView, cands, "fact");
          verdicts = judged.verdicts;
          receipts.push(judged.receiptId);
        } catch (error) {
          // 6h outage degradation: non-selected /all degrades to conservative 0%-HardFP deterministic;
          // selection candidates MUST stay pending until a provider returns.
          if (reader || !isOutageLike(error)) throw error;
        }
        if (verdicts) {
          for (const c of cands) {
            judgedFactIds.add(c.factId);
            const v = verdicts.get(c.factId);
            decisionCandidates.push({
              id: c.factId,
              score: round3(c.score),
              relation: v?.relation,
              confidence: v?.confidence,
            });
            const core = activeEditorialIndex.getStoryCore(c.storyId);
            if (!core || core.factId === c.factId) judgedStoryIds.add(c.storyId);
          }

          const occ = sameOccurrence(cands, verdicts).find(
            (c) => (verdicts!.get(c.factId)?.confidence ?? 0) >= GRAY_SAME_OCC_MIN_CONF,
          );
          if (occ) {
            const targetFact = activeEditorialIndex.getFact(occ.factId);
            if (targetFact && withinFactSpan(sig, targetFact)) {
              factId = occ.factId;
              storyId = occ.storyId;
              verdict = "same-fact";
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
      const storyCores = activeEditorialIndex
        .recallStoryCores(sig, queryVec, 16)
        .filter((core) => !judgedStoryIds.has(core.storyId) && !judgedFactIds.has(core.factId));
      // Include X reply/quote referenced story cores if not yet evaluated.
      const seenStories = new Set(storyCores.map((c) => c.storyId));
      for (const ref of referenced) {
        const sid = Number(ref.story_id);
        if (!seenStories.has(sid) && !judgedStoryIds.has(sid)) {
          const core = activeEditorialIndex.getStoryCore(sid);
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
            factTitle: activeEditorialIndex.getFact(g.coreFactId)?.factTitle ?? "",
            score: g.cos || g.sim,
          })),
        );
        if (coreCands.length > 0) {
          let verdicts: Map<number, Verdict> | null = null;
          try {
            const judged = await judgeGray(articleId, queryView, coreCands, "story");
            verdicts = judged.verdicts;
            receipts.push(judged.receiptId);
          } catch (error) {
            if (reader || !isOutageLike(error)) throw error;
          }
          if (verdicts) {
            for (const c of coreCands) {
              const v = verdicts.get(c.factId);
              decisionCandidates.push({
                id: c.factId,
                score: round3(c.score),
                relation: v?.relation,
                confidence: v?.confidence,
              });
            }
            // If gray story LLM found a confident SAME_OCCURRENCE on a conflict-free core, merge into its fact;
            // otherwise accept confident SAME_STORY (>= 0.82) as a new fact in that story.
            const occ = sameOccurrence(coreCands, verdicts).find(
              (c) => (verdicts!.get(c.factId)?.confidence ?? 0) >= GRAY_SAME_STORY_MIN_CONF,
            );
            if (occ) {
              const core = activeEditorialIndex.getFact(occ.factId);
              const compatible = Boolean(core && completeLinkFactCompatible(sig, core).ok);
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
                  const v = verdicts!.get(c.factId);
                  return (developmentAnchor(c) || activeEditorialIndex.getStoryCore(c.storyId)?.factId === c.factId)
                    && v?.relation === "SAME_STORY"
                    && v.confidence >= GRAY_SAME_STORY_MIN_CONF;
                })
                .sort((x, y) => (verdicts!.get(y.factId)!.confidence - verdicts!.get(x.factId)!.confidence) || (y.score - x.score))[0];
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

  // Plane 4: decoupled selection reading-value & independent-source echo handling (runs ONLY for reader !== null).
  const { selection, replaces } = await resolvePlane4(reader, factId, queryView, queryVec, a.body_text, receipts);

  // Predict post-commit evidenceVersion so deferred rematch enqueues atomically inside the commit tx.
  const existingTargetFact = factId !== null ? activeEditorialIndex.getFact(factId) : undefined;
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
    await lockCurrentRevision(tx, articleId, a.revision);
    const lateManual = await manualDecision(tx, articleId);
    if (lateManual) {
      await markGrouped(articleId, a.revision, { addsValue: true, reason: "人工确认的归属" }, tx);
      for (const id of receipts) await completeReceipt(tx, id);
      await finalizePublicationTx(tx, articleId);
      return { manual: lateManual, factId: null, storyId: null, retired: undefined, followUp: undefined };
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
    await recordDecision(tx, articleId, fact, story, verdict, decisionCandidates, receipts[0] ?? null);
    await markGrouped(articleId, a.revision, selection, tx);
    for (const id of receipts) await completeReceipt(tx, id);
    const followUp: RematchTask = {
      articleId,
      factId: fact,
      storyId: story,
      evidenceVersion: predictedEvidenceVersion,
      text: embedText,
      minScore: THRESHOLDS.signalMinCos,
      tweetId: a.x_post?.tweetId ?? undefined,
    };
    const retired = await finalizePublicationTx(tx, articleId, replaces, { defer: deferRematch, task: followUp });
    return { manual: null, factId: fact, storyId: story, retired, followUp };
  });

  if (written.manual) return { verdict: "manual", factId: written.manual.factId };

  // Update in-memory ActiveEditorialIndex immediately so subsequent reports and rematch see the new evidence.
  activeEditorialIndex.upsertMember(written.factId!, written.storyId!, sig, queryVec, {
    factTitle: newTitle,
    selected: Boolean(reader && selection.addsValue),
  });
  const actualEvidenceVersion = activeEditorialIndex.getFact(written.factId!)?.evidenceVersion ?? predictedEvidenceVersion;
  if (written.followUp) written.followUp.evidenceVersion = actualEvidenceVersion;

  const result: Decision = {
    verdict,
    factId: written.factId!,
    storyId: written.storyId!,
    ...(written.retired ? { retired: written.retired } : {}),
    followUp: written.followUp,
  };
  const redirected = await redirectEmptiedStories(articleId, result.storyId!);
  if (redirected.length) result.redirected = redirected;

  return result;
}
