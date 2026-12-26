import type { Db, Tx } from "../db.ts";
import { sql } from "../db.ts";
import { stableJson } from "../lib/ids.ts";
import { approvedRecoveryJob, recoveryGroup, RecoveryGroupRejected, type RecoveryGroupJob } from "../operations/recovery-group.ts";

/** Applies to the a, an, p and s aliases of the current, published editorial analysis. */
export function recoveryArticleCondition(db: Db, since: string) {
  return db`a.published_at >= ${since}::timestamptz AND a.discovered_at >= ${since}::timestamptz
    AND a.created_at >= ${since}::timestamptz AND a.timeline_at >= ${since}::timestamptz
    AND a.publication_time = to_char(a.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    AND NOT a.backfill AND a.processing_state = 'analyzed' AND a.processing_attempt_tag IS NULL
    AND s.participation_mode = 'editorial' AND an.input_revision = a.revision AND an.relevance = 'pass'
    AND an.created_at >= ${since}::timestamptz AND (an.output->>'withdrawn') IS DISTINCT FROM 'true'
    AND p.published_at = a.published_at AND p.discovered_at = a.discovered_at AND p.timeline_at = a.timeline_at
    AND NOT p.backfill AND p.source_id = a.source_id AND p.analysis_id = an.id AND p.visibility = 'public' AND p.eligible
    AND NOT EXISTS (SELECT FROM grouping_overrides WHERE article_id = a.id)
    AND NOT EXISTS (SELECT FROM editorial_overrides WHERE article_id = a.id)
    AND NOT EXISTS (SELECT FROM media_displays m JOIN media_revocations r USING (url_hash) WHERE m.article_id = a.id)`;
}

function cleanInput(db: Db) {
  return db`NOT EXISTS (SELECT FROM fact_articles WHERE article_id = a.id)
    AND NOT EXISTS (SELECT FROM story_signals WHERE article_id = a.id)
    AND NOT EXISTS (SELECT FROM grouping_decisions WHERE article_id = a.id)
    AND NOT EXISTS (SELECT FROM selected_state WHERE article_id = a.id)
    AND NOT EXISTS (SELECT FROM selected_ledger WHERE article_id = a.id)`;
}

/** Verifies the article and every publication side effect before the initial projection. */
export async function cleanRecoveryProjection(db: Db, articleId: string): Promise<boolean> {
  const [row] = await db`
    SELECT 1 FROM articles a LEFT JOIN publications p ON p.article_id = a.id
    WHERE a.id = ${articleId} AND a.published_at >= ${recoveryGroup!.since}::timestamptz
      AND a.discovered_at >= ${recoveryGroup!.since}::timestamptz AND a.created_at >= ${recoveryGroup!.since}::timestamptz
      AND a.timeline_at >= ${recoveryGroup!.since}::timestamptz AND NOT a.backfill
      AND a.grouping_status = 'pending' AND ${cleanInput(db)}
      AND NOT EXISTS (SELECT FROM editorial_overrides WHERE article_id = a.id)
      AND NOT EXISTS (SELECT FROM grouping_overrides WHERE article_id = a.id)
      AND (p.article_id IS NULL OR (p.published_at = a.published_at AND p.discovered_at = a.discovered_at
        AND p.fact_id IS NULL AND p.story_id IS NULL AND NOT p.selected AND NOT p.backfill
        AND p.visibility = 'public' AND p.source_id = a.source_id))`;
  return !!row;
}

export async function recoveryInput(db: Db, job: RecoveryGroupJob): Promise<string | null> {
  const [row] = await db<{ version: string }[]>`
    SELECT concat_ws(':', a.xmin::text, an.xmin::text, p.xmin::text, s.xmin::text) AS version
    FROM articles a JOIN sources s ON s.id = a.source_id JOIN publications p ON p.article_id = a.id
    JOIN LATERAL (
      SELECT x.*, x.xmin FROM analyses x WHERE x.article_id = a.id ORDER BY x.input_revision DESC, x.id DESC LIMIT 1
    ) an ON true
    WHERE a.id = ${job.articleId} AND a.revision = ${job.revision} AND an.id = ${job.analysisId}
      AND ${recoveryArticleCondition(db, job.since)}
      AND (an.output->>'scope') = 'single' AND jsonb_typeof(an.output->'fact') = 'object'
      AND a.grouping_status = 'pending' AND a.grouped_at IS NULL AND a.selection_adds_value IS NULL
      AND a.grouping_receipt_id IS NULL AND a.grouping_error IS NULL
      AND NOT p.selected AND p.fact_id IS NULL AND p.story_id IS NULL AND p.visible_after IS NULL
      AND ${cleanInput(db)}
      AND NOT EXISTS (
        SELECT FROM articles old WHERE old.id <> a.id
          AND (old.url = a.url OR (old.source_id = a.source_id AND old.identity_key = a.identity_key))
          AND (old.published_at >= ${job.since}::timestamptz AND old.discovered_at >= ${job.since}::timestamptz
            AND old.created_at >= ${job.since}::timestamptz AND NOT old.backfill) IS NOT TRUE
      )`;
  return row?.version ?? null;
}

type OwnedMember = {
  articleId: string;
  revision: number;
  analysisId: number;
  storyId: number;
  factId: number;
  decisionId: number;
};

export interface RecoveryGraph {
  articleIds: string[];
  factIds: number[];
  storyIds: number[];
  version: string;
}

/** An ownership record is inserted in the transaction that creates the membership and decision. */
export async function recordRecoveryMember(tx: Tx, job: RecoveryGroupJob, ids: Pick<OwnedMember, "storyId" | "factId" | "decisionId">) {
  const { articleId, revision, analysisId } = job;
  const state = { articleId, revision, analysisId, ...ids };
  await tx`INSERT INTO settings (key, value, updated_by)
    VALUES (${recoveryGroup!.key + ".member." + articleId}, ${tx.json(state)}, 'recovery-group')`;
}

export async function recoveryGraph(db: Db): Promise<RecoveryGraph> {
  const batch = recoveryGroup!;
  const [state] = await db<{ same: boolean }[]>`
    SELECT value = ${db.json(batch)} AS same FROM settings WHERE key = ${batch.key}`;
  if (!state?.same) throw new RecoveryGroupRejected("batch registration changed");
  const records = await db<{ key: string; value: OwnedMember }[]>`
    SELECT key, value FROM settings WHERE starts_with(key, ${batch.key + ".member."}) ORDER BY key`;
  const owned = records.map(({ key, value }) => {
    const approved = value && approvedRecoveryJob(value.articleId);
    if (!approved || key !== batch.key + ".member." + value.articleId || approved.revision !== value.revision
      || approved.analysisId !== value.analysisId || !Number.isSafeInteger(value.storyId) || value.storyId <= batch.highWater.stories
      || !Number.isSafeInteger(value.factId) || value.factId <= batch.highWater.facts
      || !Number.isSafeInteger(value.decisionId) || value.decisionId <= batch.highWater.decisions) {
      throw new RecoveryGroupRejected("invalid batch ownership record");
    }
    return value;
  });
  const articleIds = owned.map((member) => member.articleId);
  const factIds = [...new Set(owned.map((member) => member.factId))];
  const storyIds = [...new Set(owned.map((member) => member.storyId))];
  const decisionIds = owned.map((member) => member.decisionId);
  if (!owned.length) return { articleIds, factIds, storyIds, version: "" };
  const rows = await db<{ article_id: string; version: string }[]>`
    SELECT a.id AS article_id,
      concat_ws(':', a.xmin::text, p.xmin::text, an.xmin::text, s.xmin::text, f.xmin::text, st.xmin::text,
        fa.xmin::text, ss.xmin::text, d.xmin::text) AS version
    FROM jsonb_to_recordset(${db.json(owned)}::jsonb)
      AS m("articleId" text, "revision" int, "analysisId" bigint, "factId" bigint, "storyId" bigint, "decisionId" bigint)
    JOIN articles a ON a.id = m."articleId" AND a.revision = m.revision
    JOIN sources s ON s.id = a.source_id JOIN publications p ON p.article_id = a.id
    JOIN LATERAL (
      SELECT x.*, x.xmin FROM analyses x WHERE x.article_id = a.id ORDER BY x.input_revision DESC, x.id DESC LIMIT 1
    ) an ON an.id = m."analysisId"
    JOIN facts f ON f.id = m."factId" AND p.fact_id = f.id
    JOIN stories st ON st.id = m."storyId" AND f.story_id = st.id AND p.story_id = st.id
    JOIN fact_articles fa ON fa.fact_id = f.id AND fa.article_id = a.id
    JOIN story_signals ss ON ss.story_id = st.id AND ss.article_id = a.id
    JOIN grouping_decisions d ON d.id = m."decisionId" AND d.article_id = a.id AND d.fact_id = f.id AND d.story_id = st.id
    WHERE ${recoveryArticleCondition(db, batch.since)}
      AND a.grouping_status = 'complete' AND a.grouped_at >= ${batch.startedAt}::timestamptz
      AND a.grouping_error IS NULL AND a.grouping_receipt_id IS NULL
      AND st.merged_into IS NULL AND st.origin = 'model' AND st.created_at >= ${batch.startedAt}::timestamptz
      AND st.first_report_at >= ${batch.since}::timestamptz AND NOT f.manual AND f.created_at >= ${batch.since}::timestamptz
      AND fa.role IN ('primary', 'report') AND NOT fa.manual AND fa.created_at >= ${batch.since}::timestamptz
      AND ss.kind = 'editorial' AND ss.source_id = a.source_id AND ss.observed_at >= ${batch.since}::timestamptz
      AND d.created_at >= ${batch.startedAt}::timestamptz
      AND EXISTS (SELECT FROM grouping_decisions first WHERE first.story_id = st.id
        AND first.id = ANY(${decisionIds}::bigint[]) AND first.verdict = 'new-story')
      AND EXISTS (SELECT FROM grouping_decisions first WHERE first.fact_id = f.id
        AND first.id = ANY(${decisionIds}::bigint[]) AND first.verdict IN ('new-story', 'new-fact-in-story'))
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(coalesce(d.candidates, '[]'::jsonb)) c
        WHERE (c->>'id')::bigint = ANY(${factIds}::bigint[]) IS NOT TRUE)
      AND NOT EXISTS (SELECT FROM fact_articles x WHERE (x.fact_id = f.id OR x.article_id = a.id)
        AND (x.fact_id, x.article_id) NOT IN (SELECT p2.fact_id, p2.article_id FROM publications p2
          WHERE p2.article_id = ANY(${articleIds}::text[]) AND p2.fact_id = ANY(${factIds}::bigint[])))
      AND NOT EXISTS (SELECT FROM story_signals x WHERE (x.story_id = st.id OR x.article_id = a.id)
        AND (x.story_id, x.article_id) NOT IN (SELECT p2.story_id, p2.article_id FROM publications p2
          WHERE p2.article_id = ANY(${articleIds}::text[]) AND p2.story_id = ANY(${storyIds}::bigint[])))
      AND NOT EXISTS (SELECT FROM publications x WHERE (x.story_id = st.id OR x.fact_id = f.id) AND NOT (x.article_id = ANY(${articleIds}::text[])))
      AND NOT EXISTS (SELECT FROM grouping_decisions x WHERE (x.story_id = st.id OR x.fact_id = f.id OR x.article_id = a.id)
        AND NOT (x.id = ANY(${decisionIds}::bigint[])))
      AND NOT EXISTS (SELECT FROM facts x WHERE x.story_id = st.id AND NOT (x.id = ANY(${factIds}::bigint[])))
      AND NOT EXISTS (SELECT FROM stories x WHERE x.merged_into = st.id)
      AND NOT EXISTS (SELECT FROM story_aliases x WHERE x.story_id = st.id)
      AND NOT EXISTS (SELECT FROM story_links x WHERE x.story_id = st.id OR x.other_id = st.id)
      AND NOT EXISTS (SELECT FROM story_digests x WHERE x.story_id = st.id)
      AND NOT EXISTS (SELECT FROM selected_ledger x WHERE x.article_id = a.id AND x.changed_at < ${batch.startedAt}::timestamptz)
    ORDER BY a.id`;
  if (rows.length !== owned.length) throw new RecoveryGroupRejected("batch graph has changed or contains an unowned association");
  return { articleIds, factIds, storyIds, version: stableJson([owned, rows]) };
}

/**
 * A row lock cannot prevent a new membership or alias from appearing after validation. Take
 * the graph's write locks for the final checks and write only, with no provider I/O while held.
 */
export async function lockRecoveryGraph(tx: Tx) {
  // Analysis publication, grouping and the scheduler share this lock in the recovery worker.
  await tx`SELECT pg_advisory_xact_lock(hashtext('recovery_group_graph'))`;
  await tx`LOCK TABLE analyses, articles, editorial_overrides, fact_articles, facts,
    grouping_decisions, grouping_overrides, media_displays, media_revocations, publications,
    selected_ledger, selected_state, settings, sources, stories, story_aliases, story_digests, story_links,
    story_signals, translations IN SHARE ROW EXCLUSIVE MODE NOWAIT`;
}

export interface RecoveryRead {
  db: Db;
  graph: RecoveryGraph;
  job: RecoveryGroupJob;
  inputVersion: string;
}

export async function verifyRecoverySnapshot(db: Db, scope: RecoveryRead) {
  const graph = await recoveryGraph(db);
  if (graph.version !== scope.graph.version || await recoveryInput(db, scope.job) !== scope.inputVersion) {
    throw new RecoveryGroupRejected("article or graph changed during evaluation");
  }
}

/** Provider requests run only after the read snapshot and its connection have been released. */
export async function verifyRecoveryBeforeModel(scope: RecoveryRead | undefined) {
  if (scope) await sql.begin("isolation level repeatable read read only", (db) => verifyRecoverySnapshot(db, scope));
}

export function recoveryCandidates(scope: RecoveryRead | undefined, article: ReturnType<typeof sql>, fact: ReturnType<typeof sql>) {
  return scope ? sql`AND ${article} = ANY(${scope.graph.articleIds}::text[]) AND ${fact} = ANY(${scope.graph.factIds}::bigint[])` : sql``;
}
