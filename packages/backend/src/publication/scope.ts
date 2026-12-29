// Public scope at read time. Every query that decides whether a report is public now,
// listed, selected, or evidence of its fact uses these predicates over `publications p` (and, for
// evidence, `fact_articles fa`); no other module spells visibility, the release time or the composite
// rule in SQL, and grouping takes the composite rule from here too. What a publication holds is
// derived once, at publish time, by publish.ts and rules.ts.
import { SELECTION } from "@aihot/industry/selection";
import { sql } from "../db.ts";
import { independentSelectedSources } from './rules.ts';

/** These reports share their fact's display slot; independent sources keep their own selected card. */
export function foldableSelectionCondition() {
  return sql`(NOT p.selected OR p.source_id <> ALL(${independentSelectedSources()}::text[]))`;
}

/**
 * Only confirmed news enters p.selected (publish.ts). The release timestamp also supports
 * historical imports and ensures every outlet uses the same actual publication time.
 */
export function releasedCondition(now: Date) {
  return sql`(NOT p.selected OR p.visible_after <= ${now})`;
}

/** Listed on public surfaces at `now`: public, pool eligible, and released by then. */
export function listedCondition(now: Date) {
  return sql`p.visibility = 'public' AND p.eligible AND ${releasedCondition(now)}`;
}

/**
 * Browsing 全部动态 on every exit (web list, v1 / MCP / Agent, the all RSS): listed and scoring at least
 * the industry's browse floor; searches reach every listed item. An unscored item (the model declined to score it) stays, as it does in the pool.
 */
export function browsedCondition(now: Date) {
  return sql`${listedCondition(now)} AND (p.score IS NULL OR p.score >= ${SELECTION.browseFloor})`;
}

/**
 * One news card for repeated headlines from the same source on the same fact. Prefer a released
 * selection, then the first original publication (discovery breaks ties). Keep separate angles,
 * other outlets and ungrouped items. X thread posts can share a headline but carry distinct text.
 * Compare within the request's filters and time window,
 * before applying any cursor, page limit or day count. Search still reaches each original.
 */
export function distinctBrowseCondition(now: Date, filters = sql``) {
  const candidates = sql`${browsedCondition(now)} ${filters}`;
  return sql`${candidates} AND (p.channel <> 'news' OR p.fact_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM (SELECT p.* FROM publications p WHERE ${candidates}) peer
    WHERE peer.channel = p.channel AND peer.fact_id = p.fact_id AND peer.source_id = p.source_id AND peer.title = p.title
      AND (NOT peer.selected, coalesce(peer.published_at, peer.discovered_at), peer.discovered_at, peer.article_id)
        < (NOT p.selected, coalesce(p.published_at, p.discovered_at), p.discovered_at, p.article_id)
  ))`;
}

/** Story reports include older editorial material outside the pool, but never withdrawn or not yet released content. */
export function storyReportCondition(now: Date) {
  return sql`p.visibility = 'public' AND s.participation_mode = 'editorial' AND ${releasedCondition(now)}`;
}

/** Selected set as the website shows it (home timeline, reading groups, topics): every selected report. */
export function selectedCondition(now: Date) {
  return sql`p.visibility = 'public' AND p.selected AND p.visible_after <= ${now}`;
}

/**
 * The selected set as machines receive it (v1, RSS, the sync ledger): the representative of ordinary
 * reports of each fact, plus any independently displayed selected articles (publish.ts settleSeats).
 */
export function seatedCondition(now: Date) {
  return sql`${selectedCondition(now)} AND p.seat`;
}

/** The report was published from a composite (multi-topic) analysis: it only mentions facts. */
export function compositeCondition() {
  return sql`EXISTS (SELECT 1 FROM analyses evidence_an WHERE evidence_an.id = p.analysis_id AND evidence_an.output->>'scope' = 'composite')`;
}

/** Whether an already-joined latest analysis alias represents a composite (multi-topic) report. */
export function isCompositeAnalysis(alias: ReturnType<typeof sql>) {
  return sql`(${alias}.output->>'scope' = 'composite') IS TRUE`;
}

/**
 * The one event a digest (a composite report) names, when every fact it names belongs to that event; else
 * null. Home folds such a digest into that event's row of its day, and a content group into that event's
 * card of the day.
 */
export function digestStory(article: ReturnType<typeof sql>) {
  return sql`(SELECT CASE WHEN count(DISTINCT digest_f.story_id) = 1 AND count(*) = count(digest_f.story_id) THEN min(digest_f.story_id) END
    FROM fact_articles digest_fa JOIN facts digest_f ON digest_f.id = digest_fa.fact_id WHERE digest_fa.article_id = ${article})`;
}

/**
 * The same rule over the latest analysis of report `article`, for grouping (recall, story roots,
 * consolidation) and for publish.ts when it picks a publication's fact. They decide from the newest
 * analysis, which `p.analysis_id` only points to once the publication is rebuilt from it, and recall
 * also meets reports without a publication. Missing scope is unknown, never composite.
 */
export function latestCompositeCondition(article: ReturnType<typeof sql>) {
  return sql`(SELECT scope_analysis.output->>'scope' = 'composite' FROM analyses scope_analysis
    WHERE scope_analysis.article_id = ${article}
    ORDER BY scope_analysis.input_revision DESC, scope_analysis.id DESC LIMIT 1) IS TRUE`;
}

/**
 * Evidence for a later identity decision: not a composite and not explicitly withdrawn.
 * A summary-only report or one awaiting publication keeps its existing eligibility.
 * Historical memberships and judgements are retained independently of this predicate.
 */
export function groupingEvidenceCondition(article: ReturnType<typeof sql>) {
  return sql`NOT ${latestCompositeCondition(article)} AND NOT EXISTS (
    SELECT 1 FROM publications grouping_publication
    WHERE grouping_publication.article_id = ${article} AND grouping_publication.visibility = 'withdrawn')`;
}

/** `fa` links report `p` to a fact as evidence: a primary or report membership, never a composite. */
export function evidenceCondition() {
  return sql`fa.role <> 'mention' AND NOT ${compositeCondition()}`;
}

/**
 * Report `p` is still evidence of its own fact (`publications.fact_id`, written at publish time): a
 * membership removed or turned into a mention since then no longer counts.
 */
export function ownFactEvidenceCondition() {
  return sql`EXISTS (SELECT 1 FROM fact_articles fa WHERE fa.fact_id = p.fact_id AND fa.article_id = p.article_id AND ${evidenceCondition()})`;
}
