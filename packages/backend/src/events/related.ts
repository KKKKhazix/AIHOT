// Saved bridge judgements remain evidence after the recall window; an explicit change to the
// judgement, publication or fact membership can invalidate them without deleting the link history.
// A judgement counts for the story its fact is in now, as links are made, so a story merge carries it along.
// Which judgement ties a report to another story is written once here, for making links
// (linkRelatedStories) and for reading them. This module stays free of paid providers so public reads
// can safely import relatedEvidence().
import { inBatches, sql } from "../db.ts";
import { groupingEvidenceCondition, latestCompositeCondition, storyReportCondition } from "../publication/scope.ts";
import { TIE_MIN_CONFIDENCE, TIE_RELATIONS } from "./relate.ts";

export const RELATED_MIN_REPORTS = 2;
const LINK_WINDOW_DAYS = 60;

type Fragment = ReturnType<typeof sql>;

/**
 * Each report's latest grouping judgement, among the decisions `scope` (a condition on `d`) admits. A
 * revision that kept its membership is not one: it neither renews nor revokes the ties judged before it.
 */
export function latestJudgements(scope: Fragment) {
  return sql`SELECT DISTINCT ON (d.article_id) d.id, d.article_id, d.verdict, d.candidates FROM grouping_decisions d
    WHERE d.verdict <> 'kept' AND ${scope} ORDER BY d.article_id, d.id DESC`;
}

const bridgeVerdicts = sql`('same-fact', 'same-card', 'same-url', 'new-fact-in-story', 'new-story')`;

function firmCandidate(c: Fragment) {
  return sql`${c}->>'relation' IN ${sql(TIE_RELATIONS)} AND (${c}->>'confidence')::numeric >= ${TIE_MIN_CONFIDENCE}`;
}

/** Judgement `d` firmly tied its report to candidate `c`, one of `d.candidates` (relate.ts firmlyTied). */
export function firmTie(d: Fragment, c: Fragment) {
  return sql`${d}.verdict IN ${bridgeVerdicts} AND ${firmCandidate(c)}`;
}

/** One row per known bridge report, with its current validity. Missing history proves no revocation. */
export function relatedEvidence(story: Fragment, other: Fragment, now: Date) {
  return sql`(
    WITH judged AS (
      SELECT DISTINCT d.id, d.article_id, d.fact_id FROM facts own
      JOIN grouping_decisions d ON d.fact_id = own.id
      CROSS JOIN LATERAL jsonb_array_elements(d.candidates) c
      JOIN facts candidate ON candidate.id = (c->>'id')::bigint
      WHERE own.story_id IN (${story}, ${other}) AND ${firmTie(sql`d`, sql`c`)}
        AND ((own.story_id = ${story} AND candidate.story_id = ${other})
          OR (own.story_id = ${other} AND candidate.story_id = ${story}))),
    latest AS (${latestJudgements(sql`d.article_id IN (SELECT article_id FROM judged)`)})
    SELECT j.article_id, bool_or((j.id = latest.id
      AND ${storyReportCondition(now)} AND NOT ${latestCompositeCondition(sql`j.article_id`)}
      AND EXISTS (SELECT 1 FROM fact_articles fa WHERE fa.article_id = j.article_id
        AND fa.fact_id = j.fact_id AND fa.role IN ('primary', 'report'))) IS TRUE) AS valid
    FROM judged j JOIN latest ON latest.article_id = j.article_id
    LEFT JOIN publications p ON p.article_id = j.article_id LEFT JOIN sources s ON s.id = p.source_id
    GROUP BY j.article_id
  )`;
}

// Retain both generations of tie judgements. For a report with a bridge, its latest
// non-kept judgement also matters: deleting a revocation would make the old link valid again.
function hasBridge(d: Fragment) {
  return sql`${d}.verdict IN ${bridgeVerdicts} AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${d}.candidates) = 'array' THEN ${d}.candidates END) c
    WHERE (${firmCandidate(sql`c`)}) OR (c->>'relation' IN ('same-event', 'same-product', 'same-company')
      AND coalesce((c->>'confidence')::double precision, 0) >= 0.72))`;
}

export function pruneGroupingDecisions(before: Date): Promise<number> {
  return inBatches(5000, limit => sql`DELETE FROM grouping_decisions WHERE ctid IN (
    SELECT d.ctid FROM grouping_decisions d WHERE d.created_at < ${before}
      AND NOT (${hasBridge(sql`d`)})
      -- Kept for good: the newest decision placing a report in each story (redirectEmptiedStories
      -- finds a regrouped report's old stories here, so their addresses keep redirecting) and roundup
      -- marks (linkRelatedStories never links a story started by a roundup).
      AND d.verdict <> 'roundup'
      AND (d.story_id IS NULL OR EXISTS (SELECT 1 FROM grouping_decisions s
        WHERE s.article_id = d.article_id AND s.story_id = d.story_id AND s.id > d.id))
      AND (d.verdict = 'kept'
        OR EXISTS (SELECT 1 FROM grouping_decisions n WHERE n.article_id = d.article_id AND n.id > d.id AND n.verdict <> 'kept')
        OR NOT EXISTS (SELECT 1 FROM grouping_decisions b WHERE b.article_id = d.article_id AND b.id < d.id AND ${hasBridge(sql`b`)}))
    LIMIT ${limit} FOR UPDATE OF d)`);
}

/** A story whose non-mention evidence includes an older roundup report is never linked as related. */
const startedByRoundup = (story: Fragment) => sql`EXISTS (
  SELECT 1 FROM facts rf
  JOIN fact_articles r ON r.fact_id = rf.id
  JOIN grouping_decisions d ON d.article_id = r.article_id AND d.verdict = 'roundup'
  WHERE rf.story_id = ${story} AND r.role <> 'mention' AND ${groupingEvidenceCondition(sql`r.article_id`)})`;

/**
 * Stories that stay apart although reports tie them (a reaction, a development, a comparison) list
 * each other as related events: at least two reports whose latest non-kept judgement falls in the
 * active window, each firmly tied to a fact of the other story, none of them a roundup, neither
 * story started by one. Public reads dynamically re-verify saved bridge evidence via relatedEvidence().
 */
export async function linkRelatedStories(): Promise<{ added: number }> {
  const [row] = await sql<{ added: number }[]>`
    WITH latest AS (${latestJudgements(sql`d.created_at > now() - make_interval(days => ${LINK_WINDOW_DAYS})`)}),
    ties AS (
      SELECT DISTINCT l.article_id, own.story_id AS a, other.story_id AS b
      FROM latest l
      JOIN fact_articles fa ON fa.article_id = l.article_id AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
      JOIN facts own ON own.id = fa.fact_id
      CROSS JOIN LATERAL jsonb_array_elements(l.candidates) c
      JOIN facts other ON other.id = (c->>'id')::bigint
      WHERE ${firmTie(sql`l`, sql`c`)} AND other.story_id <> own.story_id),
    pairs AS (
      SELECT least(a, b) AS x, greatest(a, b) AS y FROM ties GROUP BY 1, 2 HAVING count(DISTINCT article_id) >= ${RELATED_MIN_REPORTS}),
    linked AS (
      SELECT p.x, p.y FROM pairs p
      JOIN stories sx ON sx.id = p.x AND sx.merged_into IS NULL
      JOIN stories sy ON sy.id = p.y AND sy.merged_into IS NULL
      WHERE NOT ${startedByRoundup(sql`p.x`)} AND NOT ${startedByRoundup(sql`p.y`)}),
    added AS (
      INSERT INTO story_links (story_id, other_id, relation)
      SELECT x, y, 'related' FROM linked UNION ALL SELECT y, x, 'related' FROM linked
      ON CONFLICT (story_id, other_id) DO NOTHING RETURNING 1)
    SELECT count(*)::int AS added FROM added`;
  return { added: row?.added ?? 0 };
}
