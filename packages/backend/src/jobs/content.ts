// Content processing: body extraction when the source needs it → analysis → publish → event grouping.
// Every article reaches the queues through queueProcessing, which records when it was queued. A failed
// step records when to try again, and the sweep (content.sweep) is the timer that queues it then; it
// also queues articles whose job was never created or has waited half an hour. A provider outage makes
// an article wait and retry with backoff; only a permanent refusal, exhausted retries or a report with
// nothing to judge on end in "failed", which the admin re-queues in bulk.
import type { PgBoss } from "pg-boss";
import { newContentSince, withinNewContentWindow } from "../operations/new-content.ts";
import { approvedRecoveryJob, recoveryGroup, RecoveryGroupRejected, type RecoveryGroupJob } from "../operations/recovery-group.ts";
import { ENGLISH } from "@aihot/contracts/english";
import { sql, type Db, type Tx } from "../db.ts";
import { extractArticleBody, pageFetchable } from "../content/extract.ts";
import { analyzeArticle } from "../editorial/analyze.ts";
import { translateEnglishDemand } from "../editorial/english.ts";
import { ANALYSIS_PURPOSES } from "../editorial/models.ts";
import { isHistorical, NOTHING_TO_JUDGE } from "../content/materials.ts";
import { publishArticle, republishTx } from "../publication/publish.ts";
import { recoveryInput } from "../events/recovery.ts";
import { BudgetExceededError, failedReceiptId, failureKind } from "../providers/receipts.ts";
import { editorialPolicy } from "../modules.ts";
import { readsWholePost, sourceFetchesBody } from "../sources/uses.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import { articlePriority, enqueue, QUEUES, work } from "./queue.ts";

/** Minutes to wait after the n-th failed attempt; one more failure after the last ends in "failed". */
const RETRY_MINUTES = [5, 10, 20, 40, 60, 120, 240, 360];
/** Unusable model output is retried less: each retry is a paid call. */
const MAX_OUTPUT_FAILURES = 3;
/** Extraction gives up after this many errors and the article is judged on what it has. */
const MAX_EXTRACT_FAILURES = 3;
/** An article queued this long ago is queued again, in case its job was lost. */
const QUEUED_STALE = "30 minutes";

type Step = "extract" | "analyze";

interface Route {
  step: Step;
  /** Not an editorial source: no analysis; the post goes straight to event grouping as discussion evidence. */
  signal: boolean;
  historical: boolean;
}

/**
 * The article's next step: its body first while none is confirmed and the source asks for full text,
 * when there is only a title or a feed summary (the analysis judges the whole article), or when an X
 * post links an X Article (fetched before judging; a discussion post only while it is news, as
 * history adds no heat). A post of a source a module reads (sources.uses) is fetched like a report
 * while it is news: the module reads all of it.
 */
type RouteRow = {
  body_status: string;
  participation_mode: string;
  kind: string;
  config: Record<string, unknown>;
  uses: string[];
  url: string;
  title: string;
  excerpt: string | null;
  body_text: string | null;
  bare: boolean;
  backfill: boolean;
  published_at: Date | null;
  discovered_at: Date;
};

const routeRows = sql`
    SELECT a.id, a.body_status, s.participation_mode, s.kind, s.config, s.uses, a.url, a.title, a.excerpt, a.body_text,
           (coalesce(a.body_text, '') = '' AND a.x_post IS NULL) AS bare,
           a.backfill, a.published_at, a.discovered_at
    FROM articles a JOIN sources s ON s.id = a.source_id`;

function route(row: RouteRow): Route {
  const historical = isHistorical(row);
  const signal = row.participation_mode !== "editorial";
  const whole = readsWholePost(row, { title: row.title, excerpt: row.excerpt, bodyText: row.body_text, url: row.url }) && (!signal || !historical);
  const pending = row.body_status === "pending";
  const wantsBody = sourceFetchesBody(row.kind, row.config);
  const needsPage = whole && pageFetchable(row.url, row.kind) && (wantsBody || row.bare);
  const needsXArticle = row.kind === "x_search" && (whole || (row.participation_mode === "hot_signal" && !historical));
  return { step: pending && (needsPage || needsXArticle) ? "extract" : "analyze", signal, historical };
}

/**
 * The one way to hand an article to processing. `attemptTag` makes an explicit re-evaluation a new
 * (paid) request; the same tag reuses its receipt. With `db`, the job commits with the caller's write.
 * Posts of non-editorial sources skip the analysis queue: they only need recording and grouping.
 */
export async function queueProcessing(articleId: string, opts: { step?: Step; attemptTag?: string; db?: Db } = {}): Promise<string | null> {
  const db = opts.db ?? sql;
  const [row] = await db<RouteRow[]>`${routeRows} WHERE a.id = ${articleId}`;
  if (!row || !withinNewContentWindow(row.published_at, row.discovered_at) || (newContentSince && opts.attemptTag)) return null;
  const r = route(row);
  const [queued] = await db<{ processing_attempt_tag: string | null }[]>`
    UPDATE articles SET processing_queued_at = now(), processing_attempt_tag = coalesce(${opts.attemptTag ?? null}, processing_attempt_tag)
    WHERE id = ${articleId} RETURNING processing_attempt_tag`;
  if (!queued) return null;
  // Extraction and the sweep only carry articleId; retain the current evaluation's paid identity.
  return enqueueRouted(articleId, r, opts.step ?? r.step, queued.processing_attempt_tag ?? undefined, opts.db);
}

function enqueueRouted(articleId: string, r: Route, step: Step, attemptTag: string | undefined, db?: Db) {
  if (step === "extract") return enqueue(QUEUES.extractBody, { articleId }, { singletonKey: articleId, priority: articlePriority({ historical: r.historical }) }, db);
  if (r.signal && !attemptTag) {
    return enqueue(QUEUES.groupSignal, { articleId, signalOnly: true }, { singletonKey: articleId, priority: articlePriority(r) }, db);
  }
  const tagged = !!attemptTag;
  return enqueue(QUEUES.analyze, tagged ? { articleId, attemptTag } : { articleId },
    { singletonKey: tagged ? `manual:analyze:${articleId}:${attemptTag}` : articleId, priority: articlePriority({ historical: r.historical }) }, db);
}

/**
 * Whether processed material goes on to event grouping: an editorial report its analysis passed
 * (history too, which groupArticle settles without founding events), or a discussion post while it is
 * news. Everything else is finished once processed, and its grouping stays pending.
 */
export function needsGrouping(m: { participationMode: string; historical: boolean; relevance?: string | null }): boolean {
  return m.participationMode === "editorial" ? m.relevance === "pass" : m.participationMode === "hot_signal" && !m.historical;
}

/**
 * A post of a non-editorial source: recorded (hot_signal material only feeds heat; isolated material
 * never reaches public surfaces). Returns whether it is discussion evidence to group.
 */
export async function settleNonEditorial(articleId: string): Promise<{ group: boolean }> {
  const [row] = await sql<{ participation_mode: string; backfill: boolean; published_at: Date | null; discovered_at: Date; has_pub: boolean }[]>`
    UPDATE articles a SET processing_state = 'skipped', processing_attempts = 0, processing_retry_at = NULL, processing_queued_at = NULL
    FROM sources s WHERE s.id = a.source_id AND a.id = ${articleId} AND s.participation_mode <> 'editorial'
    RETURNING s.participation_mode, a.backfill, a.published_at, a.discovered_at,
      EXISTS (SELECT 1 FROM publications p WHERE p.article_id = a.id) AS has_pub`;
  if (!row) return { group: false };
  // Non-editorial material (hot_signal / isolated) never creates new publication rows; only an
  // existing row (from an editorial source later downgraded) is updated so old visibility retracts.
  if (row.has_pub) await publishArticle(articleId);
  return { group: needsGrouping({ participationMode: row.participation_mode, historical: isHistorical(row) }) };
}

async function processingInput(articleId: string) {
  const [row] = await sql<{ participation_mode: string; revision: number; backfill: boolean; published_at: Date | null; discovered_at: Date }[]>`
    SELECT s.participation_mode, a.revision, a.backfill, a.published_at, a.discovered_at FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id = ${articleId}`;
  return row ? { ...row, historical: isHistorical(row) } : null;
}

/**
 * The analysis job: the article's current revision through analysis and publication; failures wait,
 * retry or end in "failed" (afterFailure). attemptTag makes an explicit re-evaluation a new (paid)
 * request; the same tag reuses its receipt.
 */
export async function processArticle(articleId: string, opts: { attemptTag?: string } = {}): Promise<{ state: string; retryAt?: Date }> {
  const row = await processingInput(articleId);
  if (!row) return { state: "missing" };
  if (!withinNewContentWindow(row.published_at, row.discovered_at) || (newContentSince && opts.attemptTag)) return { state: "outside-new-content-window" };
  // A deliberate application of the approved version can use its existing analysis. The
  // normal sweep still selects only unprocessed material; this path never scans a backlog.
  const approved = approvedRecoveryJob(articleId);
  if (approved && approved.revision === row.revision) {
    const [settled] = await sql`
      SELECT FROM articles a JOIN LATERAL (
        SELECT id, input_revision, relevance FROM analyses x WHERE x.article_id = a.id
        ORDER BY input_revision DESC, id DESC LIMIT 1
      ) an ON true WHERE a.id = ${articleId} AND a.processing_state = 'analyzed'
        AND a.revision = ${approved.revision} AND an.input_revision = a.revision AND an.id = ${approved.analysisId} AND an.relevance = 'pass'`;
    if (settled) return publishForRecovery(articleId, approved);
  }
  try {
    return await processRevision(articleId, row, opts);
  } catch (error) {
    return afterFailure(articleId, row.revision, error);
  }
}

async function enqueueRecoveryInput(tx: Tx, approved: RecoveryGroupJob) {
  // Pg-boss's short policy deduplicates created jobs only. Serialize this check with
  // the publication producer and retain prior attempts, including failed jobs.
  const [article] = await tx<{ revision: number; grouping_status: string }[]>`
    SELECT revision, grouping_status FROM articles WHERE id = ${approved.articleId} FOR UPDATE`;
  if (!article) return "missing";
  if (article.revision !== approved.revision) return "revision-mismatch";
  if (article.grouping_status === "complete") return "complete";
  if (!(await recoveryInput(tx, approved))) return "ineligible";
  const queue = recoveryGroup!.queue;
  const [job] = await tx`SELECT FROM pgboss.job WHERE name = ${queue} AND data = ${tx.json(approved)} LIMIT 1`;
  if (job) return "already-enqueued";
  return await enqueue(queue, approved, {}, tx) ? "enqueued" : "already-enqueued";
}

/** At startup, submit only the already-published versions explicitly approved in the manifest. */
export async function enqueueApprovedRecoveryInputs(): Promise<void> {
  if (!recoveryGroup) return;
  const { articles, batch, since } = recoveryGroup;
  const samples = [];
  for (const [index, article] of articles.entries()) {
    const status = await sql.begin((tx) => enqueueRecoveryInput(tx, { ...article, batch, since }));
    samples.push({ sample: index + 1, status });
  }
  console.log(JSON.stringify({ level: "info", msg: "recovery grouping enrollment", batch, samples }));
}

async function publishForRecovery(articleId: string, approved: RecoveryGroupJob | null): Promise<{ state: string }> {
  try {
    return await sql.begin(async (tx) => {
      await republishTx(tx, articleId);
      if (approved) await enqueueRecoveryInput(tx, approved);
      return { state: "pass" };
    });
  } catch (error) {
    // Analysis is already settled. Surface the publication/enqueue failure without purchasing it again.
    if (error instanceof RecoveryGroupRejected) return { state: "recovery-held" };
    console.error(JSON.stringify({ level: "error", msg: "Recovery publication transaction failed" }));
    return { state: "recovery-publication-failed" };
  }
}

async function processRevision(articleId: string, row: NonNullable<Awaited<ReturnType<typeof processingInput>>>, opts: { attemptTag?: string }): Promise<{ state: string }> {
  if (row.participation_mode !== "editorial") {
    // Normally queued straight for grouping (queueProcessing); an explicit re-evaluation lands here.
    const { group } = await settleNonEditorial(articleId);
    if (group) await enqueue(QUEUES.groupSignal, { articleId, signalOnly: true }, { singletonKey: articleId, priority: articlePriority({ signal: true, historical: row.historical }) });
    return { state: "skipped" };
  }
  try {
    const result = await analyzeArticle(articleId, { attemptTag: opts.attemptTag });
    if (!result) return { state: "missing" };
    // Only a title or a feed summary: the article page first; extraction queues the analysis again.
    if (result.needsBody || !result.output) {
      await queueProcessing(articleId, { step: "extract" });
      return { state: "fetching-body" };
    }
    if (result.stale) return { state: "stale" }; // the newer revision has its own job
    const willGroup = needsGrouping({ participationMode: row.participation_mode, historical: row.historical, relevance: result.output.relevance });
    if (willGroup && !newContentSince) {
      // Brand-new editorial reports publish once after grouping settles fact_id/story_id/selected,
      // eliminating redundant double publications/pool_search writes and cache purges. Existing
      // rows (revisions, re-evaluations, withdrawals) publish immediately so stale copy retracts at once.
      const [existingPub] = await sql`SELECT 1 FROM publications WHERE article_id = ${articleId}`;
      if (existingPub || result.output.withdrawn) await publishArticle(articleId);
      await enqueue(QUEUES.group, { articleId }, { singletonKey: articleId, priority: articlePriority({ signal: false, historical: row.historical }) });
    } else if (recoveryGroup && willGroup) {
      const approved = approvedRecoveryJob(articleId);
      const published = await publishForRecovery(articleId, approved?.analysisId === result.analysisId ? approved : null);
      if (published.state !== "pass") return published;
    } else {
      await publishArticle(articleId);
    }
    await sql`UPDATE articles SET processing_attempts = 0, processing_retry_at = NULL, processing_queued_at = NULL
              WHERE id = ${articleId} AND revision = ${row.revision}`;
    return { state: result.output.relevance };
  } catch (error) {
    if (shutdownSignal.signal.aborted) throw error;
    if (error instanceof RecoveryGroupRejected) return { state: "recovery-held" };
    if (failureKind(error) === "unknown") {
      // The provider may have billed this request: stop; ops.recover releases it once and requeues the article.
      await sql`UPDATE articles SET processing_state = 'failed', processing_error = ${`receipt ${failedReceiptId(error)} outcome unknown`}
                WHERE id = ${articleId} AND revision = ${row.revision}`;
      return { state: "unknown-receipt" };
    }
    throw error;
  }
}

/** Waits and retries for passing trouble; marks "failed" for refusals and exhausted retries. */
async function afterFailure(articleId: string, revision: number, error: unknown): Promise<{ state: string; retryAt?: Date }> {
  // Let pg-boss retry this job after restart, reusing settled receipts. A deploy is not an article
  // failure and must neither consume processing_attempts nor turn an incomplete chain terminal.
  if (shutdownSignal.signal.aborted) throw error;
  const message = String(error instanceof Error ? error.message : error).slice(0, 500);
  const kind = failureKind(error);
  if (kind === "busy" || kind === "budget") {
    // Not the article's fault: the same request is in flight, or the budget window is full.
    const seconds = error instanceof BudgetExceededError ? error.retryAfterSeconds : 60;
    const retryAt = new Date(Date.now() + seconds * 1000);
    await sql`UPDATE articles SET processing_state = 'new', processing_error = ${message}, processing_retry_at = ${retryAt}, processing_queued_at = NULL
              WHERE id = ${articleId} AND revision = ${revision}`;
    return { state: "waiting", retryAt };
  }
  const [a] = await sql<{ processing_attempts: number }[]>`SELECT processing_attempts FROM articles WHERE id = ${articleId} AND revision = ${revision}`;
  if (!a) return { state: "stale" };
  const attempts = a.processing_attempts + 1;
  const refused = kind === "refused";
  const exhausted = attempts > RETRY_MINUTES.length || (kind === "unusable" && attempts >= MAX_OUTPUT_FAILURES);
  if (refused || exhausted) {
    await sql`UPDATE articles SET processing_state = 'failed', processing_error = ${message}, processing_attempts = ${attempts},
                processing_retry_at = NULL, processing_queued_at = NULL WHERE id = ${articleId} AND revision = ${revision}`;
    return { state: "failed" };
  }
  const retryAt = new Date(Date.now() + RETRY_MINUTES[attempts - 1]! * 60_000);
  await sql`UPDATE articles SET processing_state = 'new', processing_error = ${message}, processing_attempts = ${attempts},
              processing_retry_at = ${retryAt}, processing_queued_at = NULL WHERE id = ${articleId} AND revision = ${revision}`;
  return { state: "retrying", retryAt };
}

export async function registerContentJobs(boss: PgBoss) {
  await work(boss, QUEUES.analyze, { localConcurrency: 6, pollingIntervalSeconds: 2 }, ({ articleId, attemptTag }) => processArticle(articleId, { attemptTag }));
  if (ENGLISH !== null) {
    await work(boss, QUEUES.englishDemand, { localConcurrency: 1, pollingIntervalSeconds: 2 }, (target) => translateEnglishDemand(target));
  }
}

/**
 * Graceful degradation onto the excerpt needs an excerpt: with no body, no excerpt and no post there
 * is nothing left to judge the article on, and completing it "unconfirmed" would strand it analyzed
 * but unjudged with no path back (an analysis of nothing commits no model call). Such an extraction
 * ends the article as a failure a requeue can retry once the page is fetchable again. Only an editorial
 * source's article is judged: discussion posts and those a module reads are recorded and grouped without.
 * A fetch that broke, rather than a page without a body, keeps its own error.
 */
async function failIfNothingToJudge(articleId: string, revision: number, error = NOTHING_TO_JUDGE): Promise<boolean> {
  const [row] = await sql<{ failed: boolean }[]>`
    UPDATE articles a SET processing_state = 'failed', processing_error = ${error},
      processing_attempts = 0, processing_retry_at = NULL, processing_queued_at = NULL
    FROM sources s WHERE s.id = a.source_id AND s.participation_mode = 'editorial'
      AND a.id = ${articleId} AND a.revision = ${revision} AND a.body_status <> 'ok'
      AND coalesce(a.body_text, '') = '' AND coalesce(a.excerpt, '') = '' AND a.x_post IS NULL
    RETURNING true AS failed`;
  return !!row?.failed;
}

/**
 * Body extraction before analysis. Failures are retried a few times; after that the article is judged
 * on the excerpt it has ("unconfirmed" body, never a wrong one) — or fails when there is no excerpt.
 */
export async function registerExtractionJobs(boss: PgBoss) {
  await work(boss, QUEUES.extractBody, { localConcurrency: 4, pollingIntervalSeconds: 2 }, async ({ articleId }) => {
    const [input] = await sql<{ revision: number; published_at: Date | null; discovered_at: Date }[]>`
      SELECT revision, published_at, discovered_at FROM articles WHERE id = ${articleId}`;
    if (!input) return { state: "missing" };
    if (!withinNewContentWindow(input.published_at, input.discovered_at)) return { state: "outside-new-content-window" };
    try {
      const state = await extractArticleBody(articleId);
      // Extraction's failures do not count against the analysis that follows (a new revision starts over anyway).
      if (state !== "skipped") await sql`UPDATE articles SET processing_attempts = 0, processing_retry_at = NULL WHERE id = ${articleId} AND revision = ${input.revision}`;
      // An unreadable page ("unconfirmed") degrades onto the excerpt — unless there is none to judge on.
      if (state === "unconfirmed" && (await failIfNothingToJudge(articleId, input.revision))) return { state: "failed" };
      // A newer revision may still need a body after this task's result was discarded.
      await queueProcessing(articleId);
      return { state };
    } catch (error) {
      // A deploy is not the article's failure: pg-boss retries this job after the restart, as for analysis.
      if (shutdownSignal.signal.aborted) throw error;
      const message = String(error instanceof Error ? error.message : error).slice(0, 500);
      const [a] = await sql<{ processing_attempts: number }[]>`
        UPDATE articles SET processing_attempts = processing_attempts + 1, processing_error = ${`extract: ${message}`},
          processing_queued_at = NULL, processing_retry_at = now() + interval '10 minutes'
        WHERE id = ${articleId} AND revision = ${input.revision} AND body_status <> 'ok' RETURNING processing_attempts`;
      if (!a) {
        await queueProcessing(articleId);
        return { state: "skipped" };
      }
      if (a.processing_attempts < MAX_EXTRACT_FAILURES) return { state: "retrying" };
      await sql`UPDATE articles SET body_status = 'unconfirmed', processing_attempts = 0, processing_retry_at = NULL
        WHERE id = ${articleId} AND revision = ${input.revision} AND body_status = 'pending'`;
      if (await failIfNothingToJudge(articleId, input.revision, `extract: ${message}`)) return { state: "failed" };
      await queueProcessing(articleId);
      return { state: "unconfirmed" };
    }
  });
}

/**
 * The retry timer (content.sweep): articles waiting for processing whose retry time has come, whose
 * job was never created (a crash between write and enqueue), or whose job has waited half an hour
 * (pg-boss refuses the duplicate while it still exists). Returns the jobs actually created.
 */
export async function sweepUnprocessed(): Promise<{ enqueued: number }> {
  return sql.begin(async tx => {
    const rows = await tx<(RouteRow & { id: string })[]>`${routeRows}
      WHERE a.processing_state = 'new' AND a.created_at < now() - interval '3 minutes'
        AND (${newContentSince}::timestamptz IS NULL OR (a.published_at >= ${newContentSince} AND a.discovered_at >= ${newContentSince} AND a.processing_attempt_tag IS NULL))
        AND (a.processing_retry_at IS NULL OR a.processing_retry_at <= now())
        AND (a.processing_queued_at IS NULL OR a.processing_queued_at < now() - ${QUEUED_STALE}::interval)
      ORDER BY a.discovered_at DESC LIMIT 500 FOR UPDATE OF a SKIP LOCKED`;
    if (!rows.length) return { enqueued: 0 };
    const stamped = await tx<{ id: string; processing_attempt_tag: string | null }[]>`
      UPDATE articles SET processing_queued_at = now() WHERE id = ANY(${rows.map(r => r.id)}::text[]) RETURNING id, processing_attempt_tag`;
    const tags = new Map(stamped.map(r => [r.id, r.processing_attempt_tag]));
    let enqueued = 0;
    for (const row of rows) {
      const r = route(row);
      if (await enqueueRouted(row.id, r, r.step, tags.get(row.id) ?? undefined, tx)) enqueued++;
    }
    return { enqueued };
  });
}

/**
 * After a receipt is released (operations/recover.ts), the article that stopped on it goes straight
 * back to processing: one action, not two. Returns whether it was queued.
 */
export async function resumeAfterRelease(receipt: { purpose: string; subject: string | null }, db: Db): Promise<boolean> {
  const isAnalysisStep = ANALYSIS_PURPOSES.has(receipt.purpose) || Boolean(editorialPolicy().analysisPurposes?.includes(receipt.purpose));
  const article = isAnalysisStep ? /^article:([^@:#]+)/.exec(receipt.subject ?? "")?.[1] : undefined;
  if (!article) return false;
  const [a] = await db`UPDATE articles SET processing_state = 'new', processing_attempts = 0, processing_retry_at = NULL, processing_error = NULL
                        WHERE id = ${article} AND processing_state = 'failed' RETURNING id`;
  return !!a && !!(await queueProcessing(article, { step: "analyze", db }));
}

/** How the runs page groups failures: the message with ids and numbers masked. */
export const failureGroupSql = (column = "processing_error") =>
  sql.unsafe(`regexp_replace(left(coalesce(${column}, '(no message)'), 120), '[0-9a-f]{8,}|[0-9]{4,}', '…', 'g')`);

/**
 * Admin: failed articles of the last 30 days back into processing, all or one failure group. The
 * first ones are queued now; the sweep picks up the rest within minutes.
 */
export async function requeueFailed(group: string | null): Promise<{ requeued: number }> {
  const rows = await sql<{ id: string }[]>`
    UPDATE articles SET processing_state = 'new', processing_attempts = 0, processing_retry_at = NULL, processing_error = NULL
    WHERE processing_state = 'failed' AND discovered_at > now() - interval '30 days'
      AND (${group}::text IS NULL OR ${failureGroupSql()} = ${group})
    RETURNING id`;
  for (const r of rows.slice(0, 500)) await queueProcessing(r.id);
  return { requeued: rows.length };
}
