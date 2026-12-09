// Slim candidate recall helpers backed by 256d INT8 embeddings (replaces the 60 MiB RecallVectors LRU).
// Used by selection-value.ts (60d selected coverage & independent echo cards), group.ts (sameUrl /
// X reply/quote lookup + candidateViews for gray-zone LLM), operations/retention.ts, and tests.
import { dotInt8, type Int8Vector } from "@aihot/contracts/grouping";
import { beijingDate } from "@aihot/contracts/time";
import { quotedTweetId } from "../content/posts.ts";
import { sql } from "../db.ts";
import { embeddingsAvailable, ensureInt8Embeddings } from "../providers/embeddings.ts";
import { pickRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeIdentity, type RepresentativeRow } from "../publication/representative.ts";
import { groupingEvidenceCondition, latestCompositeCondition, ownFactEvidenceCondition, seatedCondition, selectedCondition } from "../publication/scope.ts";
import { GROUP_BODY_CHARS, lexicalSimilarity, reportText, type CandidateView, type ReadingContext, type ReportView } from "./relate.ts";
import { isRollingUrl } from "./signature.ts";

/** Active editorial recall window (extended from 14d to 60d to eliminate the 14d cliff). */
export const RECALL_DAYS = 60;
/** Selected reports stay reader coverage this long (an official re-introduction can come weeks after a launch). */
export const READING_DAYS = 60;
/** Window for independent-source echo / selected-card checks around a report's timeline date. */
export const CARD_DAYS = 7;

export interface PoolRow {
  article_id: string;
  fact_id: number;
  story_id: number;
  fact_title: string;
  revision?: number;
}

export interface Recalled {
  factId: number;
  storyId: number;
  factTitle: string;
  score: number;
}

/** Legacy SQL helper kept for candidateViews and backward compatibility. */
export const rootFactOf = (story: ReturnType<typeof sql> | number) => sql`(
  SELECT y.id FROM facts y
  JOIN fact_articles z ON z.fact_id = y.id AND z.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`z.article_id`)}
  JOIN publications q ON q.article_id = z.article_id
  WHERE y.story_id = ${story}
  ORDER BY coalesce(q.published_at, q.discovered_at), y.id
  LIMIT 1)`;

/** Legacy SQL helper kept for candidateViews and backward compatibility. */
export const mainFactOf = (story: ReturnType<typeof sql> | number) => sql`(
  SELECT y.id FROM facts y
  JOIN fact_articles z ON z.fact_id = y.id AND z.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`z.article_id`)}
  JOIN publications q ON q.article_id = z.article_id
  WHERE y.story_id = ${story}
  GROUP BY y.id
  ORDER BY count(DISTINCT q.source_id) DESC, min(coalesce(q.published_at, q.discovered_at)), y.id
  LIMIT 1)`;

export function cosine32(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const LEXICAL_MIN = 0.25;

async function reportTexts(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<{ id: string; orig_title: string; title: string; summary: string | null }[]>`
    SELECT a.id, a.title AS orig_title, coalesce(p.title, an.title_zh, a.title) AS title, coalesce(p.summary, an.summary_zh, '') AS summary
    FROM articles a
    LEFT JOIN publications p ON p.article_id = a.id
    LEFT JOIN LATERAL (SELECT title_zh, summary_zh FROM analyses x WHERE x.article_id = a.id ORDER BY input_revision DESC, id DESC LIMIT 1) an ON true
    WHERE a.id = ANY(${ids})`;
  return new Map(rows.map((r) => [r.id, reportText(r.title, r.summary, r.orig_title)]));
}

async function similarReports(
  queryId: string,
  queryText: string,
  pool: Array<{ article_id: string }>,
  minScore: number,
  queryVec?: Int8Vector | null,
): Promise<Map<string, number>> {
  const scores = new Map<string, number>();
  if (pool.length === 0) return scores;
  const ids = [...new Set(pool.map((r) => r.article_id))];
  const texts = await reportTexts(ids);
  if (!embeddingsAvailable()) {
    for (const [id, text] of texts) {
      const s = lexicalSimilarity(queryText, text);
      if (s >= LEXICAL_MIN) scores.set(id, s);
    }
    return scores;
  }
  const items = [
    ...(queryVec ? [] : [{ id: queryId, text: queryText }]),
    ...ids.map((id) => ({ id, text: texts.get(id) ?? "" })).filter((x) => x.text),
  ];
  const vecs = await ensureInt8Embeddings(items);
  const mine = queryVec ?? vecs.get(queryId);
  if (!mine) return scores;
  for (const r of pool) {
    const v = vecs.get(r.article_id);
    if (!v) continue;
    const s = dotInt8(mine, v);
    if (s >= minScore) scores.set(r.article_id, s);
  }
  return scores;
}

/** Each fact once, at its best score, most similar first. */
export function bestPerFact(items: Recalled[], top = Infinity): Recalled[] {
  const best = new Map<number, Recalled>();
  for (const it of items) {
    const prev = best.get(it.factId);
    if (!prev || it.score > prev.score) best.set(it.factId, it);
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, top);
}

/** Direct DB-backed recallFacts helper (kept for compatibility with tests/recall-pool.test.ts). */
export async function recallFacts(queryId: string, queryText: string, minScore: number, top: number, boost: PoolRow[] = []): Promise<Recalled[]> {
  const pool = await sql<PoolRow[]>`
    SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title, coalesce(p.revision, 0) AS revision
    FROM fact_articles fa
    JOIN facts f ON f.id = fa.fact_id
    JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
    JOIN articles a ON a.id = fa.article_id
    LEFT JOIN publications p ON p.article_id = a.id
    WHERE fa.role IN ('primary', 'report') AND NOT ${latestCompositeCondition(sql`a.id`)}
      AND p.visibility IS DISTINCT FROM 'withdrawn'
      AND GREATEST(a.discovered_at, a.created_at) > now() - make_interval(days => ${RECALL_DAYS})
      AND fa.article_id <> ${queryId}`;
  const scores = await similarReports(queryId, queryText, pool, minScore);
  const scored: Recalled[] = [];
  for (const r of pool) {
    const s = scores.get(r.article_id);
    if (s !== undefined) scored.push({ factId: Number(r.fact_id), storyId: Number(r.story_id), factTitle: r.fact_title, score: s });
  }
  for (const b of boost) scored.push({ factId: Number(b.fact_id), storyId: Number(b.story_id), factTitle: b.fact_title, score: 1 });
  return bestPerFact(scored, top);
}

type ReadingRow = ReportView & { article_id: string; revision: number; fact_id: number | null };

/** Recalls top-3 selected coverage reports from the last READING_DAYS for Plane 4 selection_value_check. */
export async function recallSelectedBackground(
  queryId: string,
  queryText: string,
  minScore: number,
  excludeFacts: number[] = [],
  top = 3,
  queryVec?: Int8Vector | null,
  skipSources: string[] = [],
): Promise<Array<ReadingContext & { score: number; factId: number | null }>> {
  const pool = await sql<ReadingRow[]>`
    SELECT p.article_id, p.revision, p.fact_id, p.title, p.summary, s.name AS source, (s.tier = 'T1') AS "firstParty",
      p.published_at AS at, a.publication_time AS "publicationTime", an.output->>'scope' AS scope,
      f.conditions
    FROM publications p
    JOIN articles a ON a.id = p.article_id
    JOIN sources s ON s.id = p.source_id
    LEFT JOIN analyses an ON an.id = p.analysis_id
    LEFT JOIN facts f ON f.id = p.fact_id
    WHERE ${selectedCondition(new Date())}
      AND p.article_id <> ${queryId}
      AND p.discovered_at > now() - make_interval(days => ${READING_DAYS})
      AND (${excludeFacts.length === 0} OR p.fact_id IS NULL OR NOT p.fact_id = ANY(${excludeFacts}::bigint[]))
      AND (${skipSources.length === 0} OR NOT p.source_id = ANY(${skipSources}::text[]))`;
  const scores = await similarReports(queryId, queryText, pool, minScore, queryVec);
  const picked: Array<ReadingRow & { score: number }> = [];
  const facts = new Set<number>();
  for (const r of pool.filter((row) => scores.has(row.article_id)).sort((a, b) => scores.get(b.article_id)! - scores.get(a.article_id)!)) {
    if (picked.length === Math.min(top, 3)) break;
    const fact = r.fact_id === null ? null : Number(r.fact_id);
    if (fact !== null && facts.has(fact)) continue;
    if (fact !== null) facts.add(fact);
    picked.push({ ...r, score: scores.get(r.article_id)! });
  }
  if (!picked.length) return [];
  const bodies = new Map((await sql<{ id: string; text: string | null }[]>`
    SELECT id, left(body_text, ${GROUP_BODY_CHARS}) AS text FROM articles WHERE id = ANY(${picked.map((r) => r.article_id)})`
  ).map((r) => [r.id, r.text]));
  return picked.map(({ article_id, revision: _rev, fact_id, score, ...report }) => ({
    articleId: article_id,
    factId: fact_id === null ? null : Number(fact_id),
    score,
    report,
    sourceText: bodies.get(article_id) ?? null,
  }));
}

/** Hydrates candidate facts for gray-zone LLM judging or tests. */
export async function candidateViews(recalled: Recalled[]): Promise<CandidateView[]> {
  if (recalled.length === 0) return [];
  const ids = recalled.map((r) => r.factId);
  type SelectedRow = RepresentativeRow & RepresentativeIdentity & {
    fact_id: number; title: string; summary: string | null; source: string; first_party: boolean; at: Date | null; publicationTime: string | null;
  };
  const [rows, selectedRows] = await Promise.all([sql<{
    fact_id: number; story_id: number; fact_title: string; subject: string | null; action: string | null; object: string | null; occurred_at: Date | null; conditions: string | null;
    title: string; summary: string | null; source: string; first_party: boolean; at: Date | null; publicationTime: string | null; members: number; root_fact_id: number; main_fact_id: number;
  }[]>`
    SELECT DISTINCT ON (fa.fact_id) fa.fact_id, f.story_id, f.title AS fact_title, f.subject, f.action, f.object, f.occurred_at, f.conditions,
           p.title, p.summary, s.name AS source, (s.tier = 'T1') AS first_party, p.published_at AS at, a.publication_time AS "publicationTime",
           (SELECT count(*) FROM fact_articles x WHERE x.fact_id = fa.fact_id AND x.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`x.article_id`)}) AS members,
           ${rootFactOf(sql`f.story_id`)} AS root_fact_id, ${mainFactOf(sql`f.story_id`)} AS main_fact_id
    FROM fact_articles fa
    JOIN facts f ON f.id = fa.fact_id
    JOIN publications p ON p.article_id = fa.article_id
    JOIN articles a ON a.id = p.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE fa.fact_id = ANY(${ids}) AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
    ORDER BY fa.fact_id, (fa.role = 'primary') DESC, p.timeline_at ASC`,
    sql<SelectedRow[]>`
      SELECT p.fact_id, p.article_id, p.title, p.summary, p.body_mode, p.score, p.timeline_at,
        s.name AS source, (s.tier = 'T1') AS first_party, p.published_at AS at, a.publication_time AS "publicationTime",
        ${REPRESENTATIVE_COLUMNS}
      FROM publications p JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id
      WHERE p.fact_id = ANY(${ids}) AND ${selectedCondition(new Date())} AND ${ownFactEvidenceCondition()}`,
  ]);
  const byFact = new Map(rows.map((r) => [Number(r.fact_id), r]));
  return recalled.flatMap((r) => {
    const row = byFact.get(r.factId);
    if (!row) return [];
    const selectedMembers = selectedRows.filter((p) => Number(p.fact_id) === r.factId);
    const selected = selectedMembers.length ? pickRepresentative(selectedMembers) : null;
    return [{
      factId: r.factId,
      storyId: Number(row.story_id),
      factTitle: row.fact_title,
      members: Number(row.members),
      storyRoot: Number(row.root_fact_id) === r.factId,
      storyMain: Number(row.main_fact_id) === r.factId,
      score: r.score,
      selected: selected !== null,
      selectedReport: selected ? { title: selected.title, summary: selected.summary, source: selected.source, firstParty: selected.first_party, at: selected.at, publicationTime: selected.publicationTime } : null,
      report: {
        title: row.title, source: row.source, firstParty: row.first_party, at: row.at, publicationTime: row.publicationTime, summary: row.summary,
        conditions: row.conditions,
        frame: { subject: row.subject, action: row.action, object: row.object, occurredAt: row.occurred_at ? beijingDate(row.occurred_at) : null },
      },
    }];
  });
}

export type CardRow = ReportView & { article_id: string; revision: number; source_id: string; fact_id: number | null; story_id: number | null; score: number };

const CARD_COLUMNS = sql`p.article_id, p.revision, p.source_id, p.fact_id, f.story_id, p.title, p.summary, s.name AS source, (s.tier = 'T1') AS "firstParty",
      p.published_at AS at, a.publication_time AS "publicationTime"
    FROM publications p JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id`;

const cardOf = (c: Omit<CardRow, "score">, score: number): CardRow =>
  ({ ...c, fact_id: c.fact_id === null ? null : Number(c.fact_id), story_id: c.story_id === null ? null : Number(c.story_id), score });

/** Cards of the given sources inside one fact (used by independent_echo in selection-value.ts). */
export async function factCards(queryId: string, factId: number, only: string[]): Promise<CardRow[]> {
  const rows = await sql<Omit<CardRow, "score">[]>`
    SELECT ${CARD_COLUMNS} WHERE ${seatedCondition(new Date())} AND p.article_id <> ${queryId} AND p.fact_id = ${factId} AND p.source_id = ANY(${only})`;
  return rows.map((c) => cardOf(c, 1));
}

export async function recallCards(
  queryId: string,
  queryText: string,
  at: Date,
  ownFact: number | null,
  sources: { skip?: string[]; only?: string[] },
  minScore: number,
  top: number,
  queryVec?: Int8Vector | null,
): Promise<CardRow[]> {
  const pool = await sql<Omit<CardRow, "score">[]>`
    SELECT ${CARD_COLUMNS}
    WHERE ${seatedCondition(new Date())} AND p.article_id <> ${queryId}
      AND p.timeline_at BETWEEN ${new Date(at.getTime() - CARD_DAYS * 86_400_000)} AND ${new Date(at.getTime() + CARD_DAYS * 86_400_000)}
      AND (${ownFact}::bigint IS NULL OR p.fact_id IS DISTINCT FROM ${ownFact}::bigint)
      ${sources.skip?.length ? sql`AND NOT p.source_id = ANY(${sources.skip})` : sql``}
      ${sources.only ? sql`AND p.source_id = ANY(${sources.only})` : sql``}`;
  const scores = await similarReports(queryId, queryText, pool, minScore, queryVec);
  return pool.filter((c) => scores.has(c.article_id)).map((c) => cardOf(c, scores.get(c.article_id)!))
    .sort((x, y) => y.score - x.score).slice(0, top);
}

/**
 * The live fact another report of the same non-rolling URL, or the X post this one replies to or
 * quotes, belongs to. Rolling changelog URLs (e.g. docs.deepseek.com/updates) are excluded from sameUrl.
 */
export async function relatedPosts(a: { id: string; url: string; x_post: { replyTo?: string | null; quoted?: { tweetId?: string | null; url?: string } | null } | null }): Promise<{ sameUrl: PoolRow | null; referenced: PoolRow[] }> {
  const sameUrl = isRollingUrl(a.url)
    ? null
    : (await sql<PoolRow[]>`
        SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title
        FROM articles b JOIN fact_articles fa ON fa.article_id = b.id AND fa.role IN ('primary', 'report')
        JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
        WHERE b.url = ${a.url} AND b.id <> ${a.id} AND ${groupingEvidenceCondition(sql`fa.article_id`)} ORDER BY fa.created_at LIMIT 1`)[0] ?? null;
  const quotedId = quotedTweetId(a.x_post);
  const ids = [a.x_post?.replyTo ?? null, quotedId].filter((x): x is string => !!x);
  const referenced = ids.length
    ? await sql<PoolRow[]>`
        SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title
        FROM articles b JOIN fact_articles fa ON fa.article_id = b.id AND fa.role IN ('primary', 'report')
        JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
        WHERE b.identity_key = ANY(${ids.map((id) => `x:${id}`)}) AND b.id <> ${a.id} AND ${groupingEvidenceCondition(sql`fa.article_id`)}`
    : [];
  return { sameUrl, referenced };
}
