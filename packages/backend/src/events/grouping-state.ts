// Shared persistence for the editorial and discussion grouping paths. Each path owns its
// admission checks and downstream work. Both must respect the same revision and manual decisions.
import { sql, type Db, type Tx } from "../db.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import { failedReceiptId, failureKind } from "../providers/receipts.ts";
import type { Relation, SelectionValue } from "./relate.ts";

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

export interface GroupingArticle {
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

export class GroupingSupersededError extends Error {}

/** Call only after locking the current article and deciding to process this revision. */
export async function markGroupingPending(tx: Tx, articleId: string) {
  await tx`UPDATE articles SET grouping_status = 'pending', grouped_at = NULL, grouping_error = NULL, grouping_receipt_id = NULL WHERE id = ${articleId}`;
}

export async function readGroupingArticle(articleId: string, revision: number) {
  const [a] = await sql<GroupingArticle[]>`
    SELECT a.id, a.revision, a.title, a.url, a.published_at, a.publication_time, a.discovered_at, a.body_text,
           a.x_post, a.backfill, a.processing_state, s.id AS source_id, s.name AS source_name, s.signal_group_id,
           (s.tier = 'T1') AS first_party, s.participation_mode
    FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id = ${articleId}`;
  if (a && a.revision !== revision) throw new GroupingSupersededError("Grouping input changed before it was read");
  return a;
}

/** Late failures cannot undo completed decisions or affect replacement revisions. */
export async function recordGroupingFailure(articleId: string, revision: number, error: unknown) {
  const kind = failureKind(error);
  const waiting = shutdownSignal.signal.aborted || kind === "budget" || kind === "outage" || kind === "busy";
  await sql`
    UPDATE articles SET
      grouping_status = ${waiting ? "pending" : "failed"},
      grouped_at = NULL,
      grouping_receipt_id = ${failedReceiptId(error)},
      grouping_error = ${String(error).slice(0, 2000)}
    WHERE id = ${articleId} AND revision = ${revision} AND grouping_status <> 'complete' AND ${!(error instanceof GroupingSupersededError)}`;
}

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
