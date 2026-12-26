// Slim candidate recall helpers backed by 256d INT8 embeddings (replaces the 60 MiB RecallVectors LRU).
// Used by selection-value.ts (60d selected coverage & independent echo cards), group.ts (sameUrl /
// X reply/quote lookup + candidateViews for gray-zone LLM), operations/retention.ts, and tests.
import { dotInt8, type Int8Vector } from "@aihot/contracts/grouping";
import { beijingDate } from "@aihot/contracts/time";
import { quotedTweetId } from "../content/posts.ts";
import { sql, type Db } from "../db.ts";
import { embeddingsAvailable, ensureInt8Embeddings } from "../providers/embeddings.ts";
import { pickRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeIdentity, type RepresentativeRow } from "../publication/representative.ts";
import { groupingEvidenceCondition, latestCompositeCondition, ownFactEvidenceCondition, seatedCondition, selectedCondition } from "../publication/scope.ts";
import { GROUP_BODY_CHARS, lexicalSimilarity, reportText, type CandidateView, type ReadingContext, type ReportView } from "./relate.ts";
import { activeEditorialIndex, type ActiveEditorialIndex, type SelectedBackgroundEntry } from "./index.ts";
import { recoveryCandidates, type RecoveryRead } from "./recovery.ts";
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
export const rootFactOf = (story: ReturnType<typeof sql> | number, recovery?: RecoveryRead) => sql`(
  SELECT y.id FROM facts y
  JOIN fact_articles z ON z.fact_id = y.id AND z.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`z.article_id`)}
  JOIN publications q ON q.article_id = z.article_id
  WHERE y.story_id = ${story} ${recoveryCandidates(recovery, sql`z.article_id`, sql`y.id`)}
  ORDER BY coalesce(q.published_at, q.discovered_at), y.id
  LIMIT 1)`;

/** Legacy SQL helper kept for candidateViews and backward compatibility. */
export const mainFactOf = (story: ReturnType<typeof sql> | number, recovery?: RecoveryRead) => sql`(
  SELECT y.id FROM facts y
  JOIN fact_articles z ON z.fact_id = y.id AND z.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`z.article_id`)}
  JOIN publications q ON q.article_id = z.article_id
  WHERE y.story_id = ${story} ${recoveryCandidates(recovery, sql`z.article_id`, sql`y.id`)}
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

async function reportTexts(ids: string[], db: Db = sql): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db<{ id: string; orig_title: string; title: string; summary: string | null }[]>`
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
  recovery?: RecoveryRead,
): Promise<Map<string, number>> {
  const scores = new Map<string, number>();
  if (pool.length === 0) return scores;
  const ids = [...new Set(pool.map((r) => r.article_id))];
  const texts = await reportTexts(ids, recovery?.db);
  if (recovery || !embeddingsAvailable()) {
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

type ReadingHydratedRow = ReportView & { article_id: string; fact_id: number | null; body_text: string | null };

/**
 * Recalls top-3 selected coverage reports from the last READING_DAYS for Plane 4 selection_value_check.
 * Scores directly against the 60d in-memory selected pool in ActiveEditorialIndex (synced via <0.2ms
 * publications_updated_idx delta) and hydrates only the final top <= 6 IDs in one PK lookup.
 */
export async function recallSelectedBackground(
  queryId: string,
  queryText: string,
  minScore: number,
  excludeFacts: number[] = [],
  top = 3,
  queryVec?: Int8Vector | null,
  skipSources: string[] = [],
  now: Date = new Date(),
  recovery?: RecoveryRead & { index: ActiveEditorialIndex },
): Promise<Array<ReadingContext & { score: number; factId: number | null }>> {
  const nowMs = now.getTime();
  const cutoffMs = nowMs - READING_DAYS * 86_400_000;
  const index = recovery?.index ?? activeEditorialIndex;
  if (!recovery) {
    await index.ensureLoaded(now);
    await index.syncSelectedDelta(now);
  }

  const excludeSet = excludeFacts.length ? new Set(excludeFacts) : null;
  const skipSet = skipSources.length ? new Set(skipSources) : null;
  const candidates: SelectedBackgroundEntry[] = [];
  for (const entry of index.getSelectedEntries()) {
    if (entry.articleId === queryId) continue;
    if (entry.discoveredAtMs <= cutoffMs) continue;
    if (entry.visibleAfterMs > nowMs) continue;
    if (excludeSet && entry.factId !== null && excludeSet.has(entry.factId)) continue;
    if (skipSet && skipSet.has(entry.sourceId)) continue;
    candidates.push(entry);
  }
  // Preserve the ¥0 empty-pool short-circuit before ever embedding queryId.
  if (candidates.length === 0) return [];

  const scores = new Map<string, number>();
  if (recovery || !embeddingsAvailable()) {
    for (const c of candidates) {
      const s = lexicalSimilarity(queryText, c.text);
      if (s >= LEXICAL_MIN) scores.set(c.articleId, s);
    }
  } else {
    const missingItems: Array<{ id: string; text: string }> = [];
    if (!queryVec) missingItems.push({ id: queryId, text: queryText });
    for (const c of candidates) {
      if (!c.vec && c.text) missingItems.push({ id: c.articleId, text: c.text });
    }
    const computed = missingItems.length > 0 ? await ensureInt8Embeddings(missingItems) : new Map<string, Int8Vector>();
    const mine = queryVec ?? computed.get(queryId) ?? null;
    if (!mine) return [];
    for (const c of candidates) {
      let vec = c.vec;
      if (!vec) {
        vec = computed.get(c.articleId) ?? null;
        if (vec) c.vec = vec;
      }
      if (!vec) continue;
      const s = dotInt8(mine, vec);
      if (s >= minScore) scores.set(c.articleId, s);
    }
  }

  if (scores.size === 0) return [];
  const limit = Math.min(top, 3);
  // Keep up to 2 entries per fact (and limit + 6 total) so duplicate-fact siblings or a stale
  // withdrawn row never crowd out live distinct-fact candidates during PK hydration.
  const entryById = new Map(candidates.map((c) => [c.articleId, c]));
  const rankedIds: string[] = [];
  const perFact = new Map<number, number>();
  for (const [id] of [...scores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    if (rankedIds.length >= limit + 6) break;
    const fid = entryById.get(id)?.factId ?? null;
    if (fid !== null) {
      const seen = perFact.get(fid) ?? 0;
      if (seen >= 2) continue;
      perFact.set(fid, seen + 1);
    }
    rankedIds.push(id);
  }

  const db = recovery?.db ?? sql;
  const hydrated = await db<Array<ReadingHydratedRow & { is_released: boolean; visibility: string; selected: boolean; visible_after: Date | null; discovered_at: Date }>>`
    SELECT p.article_id, p.fact_id, (${selectedCondition(now)}) AS is_released,
      p.visibility, p.selected, p.visible_after, p.discovered_at,
      p.title, p.summary, s.name AS source, (s.tier = 'T1') AS "firstParty",
      p.published_at AS at, a.publication_time AS "publicationTime", an.output->>'scope' AS scope,
      f.conditions, left(a.body_text, ${GROUP_BODY_CHARS}) AS body_text
    FROM publications p
    JOIN articles a ON a.id = p.article_id
    JOIN sources s ON s.id = p.source_id
    LEFT JOIN analyses an ON an.id = p.analysis_id
    LEFT JOIN facts f ON f.id = p.fact_id
    WHERE p.article_id = ANY(${rankedIds}::text[]) ${recoveryCandidates(recovery, sql`p.article_id`, sql`p.fact_id`)}`;
  const byId = new Map(hydrated.map((r) => [r.article_id, r]));
  const picked: Array<ReadingContext & { score: number; factId: number | null }> = [];
  const seenFacts = new Set<number>();
  for (const id of rankedIds) {
    const row = byId.get(id);
    if (!row || row.visibility !== "public" || !row.selected || row.discovered_at.getTime() <= cutoffMs) {
      index.removeSelectedEntry(id, false);
      continue;
    }
    if (!row.is_released) {
      // Unreleased or future-scheduled card: refresh its release timestamp in memory without evicting it,
      // so it becomes eligible automatically once `visible_after` arrives even if `updated_at` stays fixed.
      const cached = index.getSelectedEntry(id);
      if (cached) cached.visibleAfterMs = row.visible_after ? row.visible_after.getTime() : Number.POSITIVE_INFINITY;
      continue;
    }
    if (picked.length === limit) break;
    const factId = row.fact_id === null ? null : Number(row.fact_id);
    if (factId !== null && seenFacts.has(factId)) continue;
    if (factId !== null) seenFacts.add(factId);
    const { article_id, fact_id: _fid, is_released: _rel, visibility: _v, selected: _s, visible_after: _va, discovered_at: _da, body_text, ...report } = row;
    picked.push({
      articleId: article_id,
      factId,
      score: scores.get(article_id)!,
      report,
      sourceText: body_text ?? null,
    });
  }
  return picked;
}

/** Hydrates candidate facts for gray-zone LLM judging or tests. */
export async function candidateViews(recalled: Recalled[], recovery?: RecoveryRead): Promise<CandidateView[]> {
  if (recalled.length === 0) return [];
  const db = recovery?.db ?? sql;
  const ids = recalled.map((r) => r.factId);
  type SelectedRow = RepresentativeRow & RepresentativeIdentity & {
    fact_id: number; title: string; summary: string | null; source: string; first_party: boolean; at: Date | null; publicationTime: string | null;
  };
  const [rows, selectedRows] = await Promise.all([db<{
    fact_id: number; story_id: number; fact_title: string; subject: string | null; action: string | null; object: string | null; occurred_at: Date | null; conditions: string | null;
    title: string; summary: string | null; source: string; first_party: boolean; at: Date | null; publicationTime: string | null; members: number; root_fact_id: number; main_fact_id: number;
  }[]>`
    SELECT DISTINCT ON (fa.fact_id) fa.fact_id, f.story_id, f.title AS fact_title, f.subject, f.action, f.object, f.occurred_at, f.conditions,
           p.title, p.summary, s.name AS source, (s.tier = 'T1') AS first_party, p.published_at AS at, a.publication_time AS "publicationTime",
           (SELECT count(*) FROM fact_articles x WHERE x.fact_id = fa.fact_id AND x.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`x.article_id`)} ${recoveryCandidates(recovery, sql`x.article_id`, sql`x.fact_id`)}) AS members,
           ${rootFactOf(sql`f.story_id`, recovery)} AS root_fact_id, ${mainFactOf(sql`f.story_id`, recovery)} AS main_fact_id
    FROM fact_articles fa
    JOIN facts f ON f.id = fa.fact_id
    JOIN publications p ON p.article_id = fa.article_id
    JOIN articles a ON a.id = p.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE fa.fact_id = ANY(${ids}) AND fa.role IN ('primary', 'report') AND ${groupingEvidenceCondition(sql`fa.article_id`)}
      ${recoveryCandidates(recovery, sql`fa.article_id`, sql`fa.fact_id`)}
    ORDER BY fa.fact_id, (fa.role = 'primary') DESC, p.timeline_at ASC`,
    db<SelectedRow[]>`
      SELECT p.fact_id, p.article_id, p.title, p.summary, p.body_mode, p.score, p.timeline_at,
        s.name AS source, (s.tier = 'T1') AS first_party, p.published_at AS at, a.publication_time AS "publicationTime",
        ${REPRESENTATIVE_COLUMNS}
      FROM publications p JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id
      WHERE p.fact_id = ANY(${ids}) AND ${selectedCondition(new Date())} AND ${ownFactEvidenceCondition()}
        ${recoveryCandidates(recovery, sql`p.article_id`, sql`p.fact_id`)}`,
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
export async function factCards(queryId: string, factId: number, only: string[], recovery?: RecoveryRead): Promise<CardRow[]> {
  const db = recovery?.db ?? sql;
  const rows = await db<Omit<CardRow, "score">[]>`
    SELECT ${CARD_COLUMNS} WHERE ${seatedCondition(new Date())} AND p.article_id <> ${queryId} AND p.fact_id = ${factId} AND p.source_id = ANY(${only})
      ${recoveryCandidates(recovery, sql`p.article_id`, sql`p.fact_id`)}`;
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
  recovery?: RecoveryRead,
): Promise<CardRow[]> {
  const db = recovery?.db ?? sql;
  const pool = await db<Omit<CardRow, "score">[]>`
    SELECT ${CARD_COLUMNS}
    WHERE ${seatedCondition(new Date())} AND p.article_id <> ${queryId}
      AND p.timeline_at BETWEEN ${new Date(at.getTime() - CARD_DAYS * 86_400_000)} AND ${new Date(at.getTime() + CARD_DAYS * 86_400_000)}
      AND (${ownFact}::bigint IS NULL OR p.fact_id IS DISTINCT FROM ${ownFact}::bigint)
      ${recoveryCandidates(recovery, sql`p.article_id`, sql`p.fact_id`)}
      ${sources.skip?.length ? sql`AND NOT p.source_id = ANY(${sources.skip})` : sql``}
      ${sources.only ? sql`AND p.source_id = ANY(${sources.only})` : sql``}`;
  const scores = await similarReports(queryId, queryText, pool, minScore, queryVec, recovery);
  return pool.filter((c) => scores.has(c.article_id)).map((c) => cardOf(c, scores.get(c.article_id)!))
    .sort((x, y) => y.score - x.score).slice(0, top);
}

/**
 * The live fact another report of the same non-rolling URL, or the X post this one replies to or
 * quotes, belongs to. Rolling changelog URLs (e.g. docs.deepseek.com/updates) are excluded from sameUrl.
 */
export async function relatedPosts(a: { id: string; url: string; x_post: { replyTo?: string | null; quoted?: { tweetId?: string | null; url?: string } | null } | null }, recovery?: RecoveryRead): Promise<{ sameUrl: PoolRow | null; referenced: PoolRow[] }> {
  const db = recovery?.db ?? sql;
  const scope = recoveryCandidates(recovery, sql`fa.article_id`, sql`fa.fact_id`);
  const sameUrl = isRollingUrl(a.url)
    ? null
    : (await db<PoolRow[]>`
        SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title
        FROM articles b JOIN fact_articles fa ON fa.article_id = b.id AND fa.role IN ('primary', 'report')
        JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
        WHERE b.url = ${a.url} AND b.id <> ${a.id} AND ${groupingEvidenceCondition(sql`fa.article_id`)} ${scope} ORDER BY fa.created_at LIMIT 1`)[0] ?? null;
  const quotedId = quotedTweetId(a.x_post);
  const ids = [a.x_post?.replyTo ?? null, quotedId].filter((x): x is string => !!x);
  const referenced = ids.length
    ? await db<PoolRow[]>`
        SELECT fa.article_id, fa.fact_id, f.story_id, f.title AS fact_title
        FROM articles b JOIN fact_articles fa ON fa.article_id = b.id AND fa.role IN ('primary', 'report')
        JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
        WHERE b.identity_key = ANY(${ids.map((id) => `x:${id}`)}) AND b.id <> ${a.id} AND ${groupingEvidenceCondition(sql`fa.article_id`)} ${scope}`
    : [];
  return { sameUrl, referenced };
}
