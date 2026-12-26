// What an issue carries. A period carries its selected reports: public, not backfill, attributed by
// the later of arrival and release, and not released long after they happened. The daily is computed
// by rule, without a model judging anything: one entry per event, its most authoritative report with
// the event's other developments listed under it; an event an earlier issue covered comes back only
// with a new fact; an event with an official post and enough independent participants (fact-level
// editorial consensus, or story-level window heat for an uncovered event) is carried even when none
// of its reports was selected; entries rank by importance (score, the day's independent participants,
// first-hand), and the first one leads. Sections are the industry pack's (industry/taxonomy.ts
// CATEGORIES). A thin issue's highlights are filled from the window's best reports it left out
// (dailyPicks).
import { addDays } from "@aihot/contracts/time";
import { SELECTION } from "@aihot/industry/selection";
import { CATEGORIES, RELEASE } from "@aihot/industry/taxonomy";
import { isRelease } from "../editorial/vocabulary.ts";
import { survivingStory } from "../events/identity.ts";
import { sql, type Tx } from "../db.ts";
import { lockRecoveryGraph, recoveryArticleCondition, recoveryGraph, type RecoveryGraph } from "../events/recovery.ts";
import { recoveryGroup } from "../operations/recovery-group.ts";
import { currentSignals } from "../events/hot.ts";
import { pickRepresentative, representativePriority, REPRESENTATIVE_COLUMNS, type RepresentativeIdentity } from "../publication/representative.ts";
import { factSources } from "../publication/coverage.ts";
import { evidenceCondition, listedCondition, ownFactEvidenceCondition } from "../publication/scope.ts";

export interface ReportSectionDef { key: string; label: string }

/** Each distinct report section in pack order, keyed by the first immutable category key that owns it. */
export const SECTIONS: readonly ReportSectionDef[] = (() => {
  const seen = new Map<string, ReportSectionDef>();
  for (const c of CATEGORIES) if (!seen.has(c.section)) seen.set(c.section, { key: c.key, label: c.section });
  return [...seen.values()];
})();
/** Each category's section; several categories may share one, in the order the pack lists them. */
export const SECTION_OF: Record<string, string> = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.section]));
export const SECTION_KEY_ORDER: readonly string[] = SECTIONS.map((s) => s.key);
export const SECTION_KEY_OF: Record<string, string> = Object.fromEntries(
  CATEGORIES.map((c) => [c.key, SECTIONS.find((s) => s.label === c.section)!.key]),
);
/** An item without a category goes into the section of the industry category, else into the last one. */
const DEFAULT_SECTION_DEF = SECTIONS.find((s) => s.label === SECTION_OF.industry) ?? SECTIONS.at(-1)!;
export const sectionOf = (category: string | null) => SECTION_OF[category ?? ""] ?? DEFAULT_SECTION_DEF.label;
export const sectionKeyOf = (category: string | null) => SECTION_KEY_OF[category ?? ""] ?? DEFAULT_SECTION_DEF.key;

/** A daily's size: the entries readers get in full, and the one-line flashes after them. */
export const MAIN_ENTRIES = 12;
export const FLASH_ENTRIES = 10;
/** No source fills a daily: at most this many main entries lead with the same source. */
const PER_SOURCE = 2;
/** A follow-up of a covered event takes a full entry when this many sources carry its new facts. */
const FOLLOW_UP_SOURCES = 4;
/** The pack's `commentary` categories (how-tos, opinions): a follow-up of theirs is a flash, whoever wrote it. */
const COMMENTARY = new Set<string>(CATEGORIES.filter((c) => "commentary" in c).map((c) => c.key));
/** Earlier issues a daily remembers. */
const MEMORY_DAYS = 7;

export interface ReportEntry {
  itemId: string;
  factId: string | null;
  storyPublicId: string | null;
  title: string;
  summary: string;
  sourceName: string;
  sourceUrl: string;
  sourceId: string;
  firstParty: boolean;
  /** Official first-hand maker or spokesperson (representativePriority < 3); replaces role-text checks. */
  official?: boolean;
  role: string;
  score: number | null;
  publishedAt: string;
}

export interface Candidate extends ReportEntry {
  category: string | null;
  factKey: string;
}

/** Another development of an entry's event, or a report of the launch it was merged with. */
export type RelatedReport = Pick<ReportEntry, "itemId" | "factId" | "storyPublicId" | "title" | "sourceName" | "sourceUrl" | "sourceId">;

/** One event of a daily as stored. */
export interface DailyEntry extends ReportEntry {
  /** Sources that reported the event by the cutoff, this one included. */
  sources: number;
  related?: RelatedReport[];
  /** The latest earlier issue that covered this event. */
  followUp?: string;
  /** Carried for its official post and independent coverage, though none of its reports was selected. */
  fillIn?: true;
  /** Event aligned into the pack's headline release kind from same-fact or sibling-official release evidence. */
  release?: true;
}

/** An entry while its issue is edited: what ranking and the editors need besides what is stored. */
export interface EditionEntry {
  entry: DailyEntry;
  category: string | null;
  tags: string[];
  storyId: number | null;
  /** For an entry without an event of its own (a roundup): the events it mentions. */
  mentions: Set<number>;
  sourceIds: Set<string>;
  /** Representative priority: 0 for T1, 1–2 for verified official accounts and people. */
  authority: number;
  importance: number;
  /** The earlier issue's entry for this event, when there was one. */
  previous: { key: string; title: string } | null;
}

type ReportRow = RepresentativeIdentity & {
  id: string; title: string; summary: string | null; url: string; category: string | null; tags: string[]; score: number | null;
  first_party: boolean; body_mode: "full" | "summary"; timeline_at: Date;
  source_id: string; source_name: string; source_kind: string;
  fact_id: number | null; fact_public_id: string | null; story_id: number | null; story_public_id: string | null;
};

const REPORT_FIELDS = sql`p.article_id AS id, p.title, p.summary, p.url, p.category, p.tags, p.score, (s.tier = 'T1') AS first_party, p.body_mode, p.timeline_at,
  ${REPRESENTATIVE_COLUMNS}, s.id AS source_id, s.name AS source_name, s.kind AS source_kind,
  f.id AS fact_id, f.public_id AS fact_public_id, live_st.id AS story_id, live_st.public_id::text AS story_public_id`;

/** Resolves f.story_id through any merged_into chain to the surviving live story. */
const LIVE_STORY_JOIN = sql`LEFT JOIN LATERAL (${survivingStory(sql`f.story_id`)}) live_st ON f.story_id IS NOT NULL`;

export interface RecoveryEditionRead {
  tx: Tx;
  graph: RecoveryGraph;
}

export async function withRecoveryEdition<T>(read: (scope: RecoveryEditionRead) => Promise<T>): Promise<T> {
  const { value } = await sql.begin(async (tx) => {
    await lockRecoveryGraph(tx);
    await tx`SELECT pg_advisory_xact_lock(hashtext('report_candidates'))`;
    return { value: await read({ tx, graph: await recoveryGraph(tx) }) };
  });
  return value;
}

/** Keep validated graph members and post-boundary standalone editorial material. */
function reportScope(scope: RecoveryEditionRead | undefined) {
  if (!scope) return sql``;
  const since = recoveryGroup!.since;
  return sql`AND (p.visible_after IS NULL OR p.visible_after >= ${since}::timestamptz)
    AND EXISTS (
      SELECT FROM articles a JOIN sources s ON s.id = a.source_id
      JOIN LATERAL (SELECT x.* FROM analyses x WHERE x.article_id = a.id
        ORDER BY x.input_revision DESC, x.id DESC LIMIT 1) an ON true
      WHERE a.id = p.article_id AND ${recoveryArticleCondition(sql, since)}
        AND (p.article_id = ANY(${scope.graph.articleIds}::text[]) OR (
          p.story_id IS NULL AND p.fact_id IS NULL
          AND NOT EXISTS (SELECT FROM fact_articles WHERE article_id = a.id)
          AND NOT EXISTS (SELECT FROM story_signals WHERE article_id = a.id)
          AND NOT EXISTS (SELECT FROM grouping_decisions WHERE article_id = a.id)
        ))
    )`;
}

function reportSignals(scope: RecoveryEditionRead | undefined) {
  if (!scope) return currentSignals();
  return sql`(SELECT * FROM story_signals
    WHERE story_id = ANY(${scope.graph.storyIds}::bigint[]) AND article_id = ANY(${scope.graph.articleIds}::text[])
      AND kind = 'editorial' AND observed_at >= ${recoveryGroup!.since}::timestamptz)`;
}

/**
 * The selected reports a period [start, end) carries. Each counts once, in the period readers first saw
 * it: by arrival, or by release when that came later (a release after the cutoff belongs to the next
 * issue, never to one already out). A report that arrived more than a day before the period began and
 * was released only within it is old news there.
 */
export async function periodReports(start: Date, end: Date, scope?: RecoveryEditionRead): Promise<ReportRow[]> {
  if (recoveryGroup && !scope) return withRecoveryEdition((read) => periodReports(start, end, read));
  const query = (tx: Tx) => tx<ReportRow[]>`
      SELECT ${REPORT_FIELDS}
      FROM publications p JOIN sources s ON s.id = p.source_id
      LEFT JOIN facts f ON f.id = p.fact_id AND ${ownFactEvidenceCondition()}
      ${LIVE_STORY_JOIN}
      -- Attribute each item by the later of arrival and release; either range can use its index.
      WHERE p.visibility = 'public' AND p.selected AND NOT p.backfill
        AND (
          (p.visible_after <= p.timeline_at AND p.timeline_at >= ${start} AND p.timeline_at < ${end})
          OR (p.visible_after > p.timeline_at AND p.visible_after >= ${start} AND p.visible_after < ${end})
        )
        AND p.timeline_at >= ${start}::timestamptz - interval '24 hours' ${reportScope(scope)}`;
  if (scope) return query(scope.tx);
  return sql.begin("isolation level read committed", async (tx) => {
    // Attribute releases only after all in-flight publications have settled.
    await tx`SELECT pg_advisory_xact_lock(hashtext('report_candidates'))`;
    return query(tx);
  });
}

function roleOf(kind: string, official: boolean): string {
  if (official) return kind === "x_search" ? "X·官方" : "官方";
  if (kind === "x_search") return "X·KOL";
  if (kind === "mp_account") return "公众号";
  return "媒体";
}

function reportEntry(r: ReportRow): ReportEntry {
  const official = representativePriority(r) < 3;
  return {
    itemId: r.id, factId: r.fact_public_id, storyPublicId: r.story_public_id, title: r.title, summary: r.summary ?? "",
    sourceName: r.source_name, sourceUrl: r.url, sourceId: r.source_id, firstParty: r.first_party, official,
    role: roleOf(r.source_kind, official), score: r.score, publishedAt: r.timeline_at.toISOString(),
  };
}

const asRelated = (e: ReportEntry): RelatedReport => ({
  itemId: e.itemId, factId: e.factId, storyPublicId: e.storyPublicId, title: e.title, sourceName: e.sourceName, sourceUrl: e.sourceUrl, sourceId: e.sourceId,
});

const factKeyOf = (r: ReportRow) => r.fact_public_id ?? `a:${r.id}`;

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row]);
  return out;
}

/** A weekly's or monthly's candidates: each fact once, by its representative, best scored first. */
export async function candidates(start: Date, end: Date): Promise<Candidate[]> {
  const rows = await periodReports(start, end);
  return [...groupBy(rows, factKeyOf)]
    .map(([factKey, members]): Candidate => {
      const r = pickRepresentative(members);
      return { ...reportEntry(r), category: r.category, factKey };
    })
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

/**
 * A weekly's or monthly's candidates, compiled from the dailies dated startDate…endDate: each event
 * once, by its most reported entry (then the first day's, the original news, then the most
 * authoritative) in the reports' current public wording, ranked by how the dailies treated it (lead,
 * highlight, the days it was carried), its coverage and its best score. Reports withdrawn since drop out.
 */
export async function periodEntries(startDate: string, endDate: string): Promise<{ entries: Candidate[]; issues: number; hasEntries: boolean }> {
  if (recoveryGroup) return { entries: [], issues: 0, hasEntries: false };
  const issues = await sql<{ key: string; content: Record<string, any> }[]>`
    SELECT key, content FROM reports WHERE kind = 'daily' AND key >= ${startDate} AND key <= ${endDate} ORDER BY key`;
  const carried = issues.flatMap((issue) => (issue.content.sections ?? []).flatMap((s: any) => (s.items ?? []).filter((it: any) => it.itemId).map((it: any) => ({
    id: String(it.itemId),
    key: issue.key,
    sources: Number(it.sources) || 1,
    lead: issue.content.leadItemId === it.itemId,
    highlight: (issue.content.highlights ?? []).includes(it.itemId),
  }))));
  if (carried.length === 0) return { entries: [], issues: issues.length, hasEntries: false };
  const rows = await sql<ReportRow[]>`
    SELECT ${REPORT_FIELDS}
    FROM publications p JOIN sources s ON s.id = p.source_id
    LEFT JOIN facts f ON f.id = p.fact_id AND ${ownFactEvidenceCondition()}
    ${LIVE_STORY_JOIN}
    WHERE p.article_id = ANY(${[...new Set(carried.map((c) => c.id))]}::text[]) AND p.visibility = 'public' AND p.eligible`;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const events = groupBy(carried.filter((c) => byId.has(c.id)), (c) => {
    const r = byId.get(c.id)!;
    return r.story_id === null ? `a:${r.id}` : `s:${r.story_id}`;
  });
  const ranked = [...events.values()].map((cs) => {
    const authority = (c: { id: string }) => representativePriority(byId.get(c.id)!);
    const main = byId.get([...cs].sort((a, b) => b.sources - a.sources || a.key.localeCompare(b.key) || authority(a) - authority(b))[0]!.id)!;
    const rank = Math.max(...cs.map((c) => byId.get(c.id)!.score ?? 0)) + 5 * Math.log2(1 + Math.max(...cs.map((c) => c.sources)))
      + (cs.some((c) => c.lead) ? 6 : 0) + (cs.some((c) => c.highlight) ? 3 : 0) + 4 * (new Set(cs.map((c) => c.key)).size - 1);
    return { candidate: { ...reportEntry(main), category: main.category, factKey: factKeyOf(main) }, rank };
  });
  ranked.sort((a, b) => b.rank - a.rank || a.candidate.itemId.localeCompare(b.candidate.itemId));
  return { entries: ranked.map((r) => r.candidate), issues: issues.length, hasEntries: true };
}

/** Every report an issue cites: its entries, what is listed under them, its flashes. */
export function citedIn(content: Record<string, any>): Array<Record<string, any>> {
  const entries = [...(content.sections ?? []).flatMap((s: any) => s.items ?? []), ...(content.flashes ?? [])];
  return [...entries, ...entries.flatMap((e: any) => e.related ?? [])];
}

/** A report a thin issue's highlights are filled with scored at least what any source needs to be selected. */
const PICK_FLOOR = Math.min(...Object.values(SELECTION.thresholds));

/**
 * Reports to fill a thin issue's highlights with (a weekend's issue often carries a single entry): the
 * window's best scored editorial reports the editors did not select, best first (then the earlier), one per
 * event, none of an event this issue or the week's issues carried or their highlights showed, and none
 * scored below PICK_FLOOR. Every selected report is already a candidate of its own issue (periodReports),
 * which may be the next one; and what highlights showed never keeps a report out of a later issue's body
 * (citedIn leaves them out): a report confirmed after the cutoff, or an official post on the same news, is
 * carried in full there. A report withdrawn later stays cited and is shown as withdrawn, as an entry is.
 */
export async function dailyPicks(date: string, start: Date, end: Date, issue: EditionEntry[], count: number, scope?: RecoveryEditionRead): Promise<ReportEntry[]> {
  if (count <= 0) return [];
  if (recoveryGroup && !scope) return withRecoveryEdition((read) => dailyPicks(date, start, end, issue, count, read));
  const db = scope?.tx ?? sql;
  const memory = await dailyMemory(date, true, scope);
  const cited = issue.flatMap((e) => [e.entry, ...(e.entry.related ?? [])]);
  const keys = new Set([...memory.keys, ...cited.flatMap((c) => [c.factId, `a:${c.itemId}`]).filter((k): k is string => !!k)]);
  const storyIds = new Set<number>([...memory.stories.keys(), ...issue.map((e) => e.storyId).filter((id): id is number => id !== null)]);
  const storyPublicIds = new Set<string>(cited.map((c) => c.storyPublicId).filter((id): id is string => !!id));
  const rows = await db<ReportRow[]>`
    SELECT ${REPORT_FIELDS}
    FROM publications p JOIN sources s ON s.id = p.source_id
    LEFT JOIN facts f ON f.id = p.fact_id AND ${ownFactEvidenceCondition()}
    ${LIVE_STORY_JOIN}
    WHERE ${listedCondition(end)} AND NOT p.selected AND s.participation_mode = 'editorial' AND NOT p.backfill
      AND p.timeline_at >= ${start} AND p.timeline_at < ${end} AND p.score >= ${PICK_FLOOR}
      ${reportScope(scope)}
    ORDER BY p.score DESC, p.timeline_at, p.article_id`;
  const picks: ReportEntry[] = [];
  const events = new Set<string>();
  for (const r of rows) {
    const event = r.story_id === null ? factKeyOf(r) : `s:${r.story_id}`;
    if (events.has(event) || keys.has(factKeyOf(r)) || keys.has(`a:${r.id}`)) continue;
    if (r.story_id !== null && (storyIds.has(r.story_id) || (r.story_public_id && storyPublicIds.has(r.story_public_id)))) continue;
    events.add(event);
    picks.push(reportEntry(r));
    if (picks.length === count) break;
  }
  return picks;
}

/**
 * What the issues of the week before `date` carried: their facts and reports, which are not repeated,
 * and their events with the latest issue and headline that covered each; with `picks`, also what their
 * highlights were filled with (dailyPicks). Facts and events are also read from the cited reports'
 * current grouping, so a later merge or regrouping still counts.
 */
export async function dailyMemory(date: string, picks = false, scope?: RecoveryEditionRead): Promise<{ keys: Set<string>; stories: Map<number, { key: string; title: string }> }> {
  if (recoveryGroup && !scope) return withRecoveryEdition((read) => dailyMemory(date, picks, read));
  const db = scope?.tx ?? sql;
  const issues = await db<{ key: string; content: Record<string, any> }[]>`
    SELECT key, content FROM reports r WHERE kind = 'daily' AND key < ${date} AND key >= ${addDays(date, -MEMORY_DAYS)}
      ${scope ? sql`AND r.window_start >= ${recoveryGroup!.since}::timestamptz
        AND EXISTS (SELECT FROM settings WHERE key = ${recoveryGroup!.key + ".edition."} || r.key
          AND value = jsonb_build_array(r.id, r.revision))` : sql``}
    ORDER BY key DESC`;
  const keys = new Set<string>();
  const cited = new Map<string, { key: string; title: string }>();
  for (const issue of issues) {
    for (const it of [...citedIn(issue.content), ...(picks ? issue.content.picks ?? [] : [])]) {
      if (!scope && it.factId) keys.add(String(it.factId));
      if (!it.itemId) continue;
      if (!scope) keys.add(`a:${it.itemId}`);
      if (!cited.has(it.itemId)) cited.set(it.itemId, { key: issue.key, title: String(it.title ?? "") });
    }
  }
  const stories = new Map<number, { key: string; title: string }>();
  if (cited.size === 0) return { keys, stories };
  const current = await db<{ id: string; fact_public_id: string | null; story_id: number | null }[]>`
    SELECT p.article_id AS id, f.public_id AS fact_public_id, live_st.id AS story_id FROM publications p
    LEFT JOIN facts f ON f.id = p.fact_id AND ${ownFactEvidenceCondition()}
    ${LIVE_STORY_JOIN}
    WHERE p.article_id = ANY(${[...cited.keys()]}::text[]) ${reportScope(scope)}`;
  for (const c of current) {
    if (scope) keys.add(`a:${c.id}`);
    if (c.fact_public_id) keys.add(c.fact_public_id);
    if (c.story_id === null) continue;
    const at = cited.get(c.id)!;
    const seen = stories.get(c.story_id);
    if (!seen || seen.key < at.key) stories.set(c.story_id, at);
  }
  return { keys, stories };
}

/** Minimum independent participants for a missed fact (fact-level consensus, official story heat, or non-official consensus). */
const MISSED_FACT_PARTICIPANTS = 3;
const MISSED_STORY_PARTICIPANTS = 6;
/** Story-heat fill-ins require the chosen representative to clear the industry's full-understanding floor. */
const MISSED_STORY_SCORE_FLOOR = SELECTION.understandFloor;
/**
 * Non-official mega-stories (regulatory rulings, M&A, security incidents, scoops with no maker post)
 * qualify when they reach broad independent consensus across the window and are non-commentary news.
 */
const MISSED_CONSENSUS_PARTICIPANTS = 10;
const MISSED_CONSENSUS_SCORE_FLOOR = 65;

/**
 * Facts the selection missed although the event is clearly news: no selected report, active in the
 * window and begun at most a day before it. Qualifies via:
 * 1) an official post with fact-level consensus (≥ 3 participants) or uncovered story-level window
 *    heat (≥ 6 participants, representative strictly above `SELECTION.understandFloor`), or
 * 2) for an uncovered story without an official missed fact, high independent window consensus
 *    (≥ 10 participants), non-commentary category, and representative score ≥ 65.
 * Each comes with its listed editorial reports, from which the issue takes the most authoritative one.
 */
async function missedFacts(start: Date, end: Date, coveredStories: ReadonlySet<number>, scope?: RecoveryEditionRead): Promise<Array<{ key: string; rows: ReportRow[] }>> {
  const db = scope?.tx ?? sql;
  const excludedStories = [...coveredStories];
  const found = await db<{ fact_id: number; via_fact: boolean; story_parts: number }[]>`
    WITH active AS (
      SELECT DISTINCT fa.fact_id, live_st.id AS story_id
      FROM fact_articles fa
      JOIN facts f ON f.id = fa.fact_id
      ${LIVE_STORY_JOIN}
      JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
      WHERE ${evidenceCondition()} AND ${listedCondition(end)} AND s.participation_mode = 'editorial' AND NOT p.backfill
        AND p.timeline_at >= ${start} AND p.timeline_at < ${end} ${reportScope(scope)}
    ),
    fact_stats AS (
      SELECT a.fact_id, a.story_id,
             count(DISTINCT cs.participant_key)::int AS fact_parts,
             min(cs.observed_at) AS min_obs
      FROM active a
      JOIN fact_articles fa ON fa.fact_id = a.fact_id
      JOIN publications p ON p.article_id = fa.article_id
      -- Look up heat evidence by article. Flattening this join can rescan the full signal history for each candidate.
      JOIN LATERAL (
        SELECT cs.participant_key, cs.observed_at FROM ${reportSignals(scope)} cs
        WHERE cs.article_id = fa.article_id AND cs.observed_at < ${end}
        OFFSET 0
      ) cs ON true
      WHERE ${evidenceCondition()} ${reportScope(scope)}
        AND NOT EXISTS (SELECT 1 FROM fact_articles sfa JOIN publications sp ON sp.article_id = sfa.article_id
                        WHERE sfa.fact_id = fa.fact_id AND sfa.role <> 'mention' AND sp.selected AND sp.visibility = 'public')
      GROUP BY a.fact_id, a.story_id
      HAVING min(cs.observed_at) >= ${start}::timestamptz - interval '24 hours'
    ),
    -- Compute the day's story totals once instead of re-aggregating them for each candidate fact.
    story_stats AS MATERIALIZED (
      SELECT cs.story_id, count(DISTINCT cs.participant_key)::int AS story_parts
      FROM ${reportSignals(scope)} cs
      WHERE cs.story_id IN (
        SELECT DISTINCT story_id FROM fact_stats
        WHERE story_id IS NOT NULL AND NOT (story_id = ANY(${excludedStories}::bigint[]))
      )
        AND cs.observed_at >= ${start} AND cs.observed_at < ${end}
      GROUP BY cs.story_id
    )
    SELECT fs.fact_id, (fs.fact_parts >= ${MISSED_FACT_PARTICIPANTS}) AS via_fact, coalesce(ss.story_parts, 0)::int AS story_parts
    FROM fact_stats fs
    LEFT JOIN story_stats ss ON ss.story_id = fs.story_id
    WHERE fs.fact_parts >= ${MISSED_FACT_PARTICIPANTS}
       OR coalesce(ss.story_parts, 0) >= ${MISSED_STORY_PARTICIPANTS}`;
  if (found.length === 0) return [];
  const statsByFact = new Map(found.map((f) => [f.fact_id, f]));
  const rows = await db<ReportRow[]>`
    SELECT ${REPORT_FIELDS}
    FROM fact_articles fa JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
    JOIN facts f ON f.id = fa.fact_id ${LIVE_STORY_JOIN}
    WHERE fa.fact_id = ANY(${found.map((f) => f.fact_id)}::bigint[]) AND ${evidenceCondition()} AND ${listedCondition(end)}
      AND s.participation_mode = 'editorial' AND s.tier <> 'EXCLUDE_MP' AND NOT p.backfill AND p.timeline_at < ${end} ${reportScope(scope)}`;
  const groups = [...groupBy(rows, factKeyOf)].map(([key, members]) => ({
    key, members, rep: pickRepresentative(members), stat: statsByFact.get(members[0]!.fact_id!)!,
  }));
  const official = groups.filter(({ rep, stat }) =>
    representativePriority(rep) < 3 && (stat.via_fact || (rep.score ?? 0) > MISSED_STORY_SCORE_FLOOR),
  );
  const officialStories = new Set(official.map(({ rep }) => rep.story_id).filter((id): id is number => id !== null));
  const consensus = groups.filter(({ rep, stat }) =>
    representativePriority(rep) >= 3
    && stat.story_parts >= MISSED_CONSENSUS_PARTICIPANTS
    && (rep.story_id === null || !officialStories.has(rep.story_id))
    && !COMMENTARY.has(rep.category ?? "")
    && (rep.score ?? 0) >= MISSED_CONSENSUS_SCORE_FLOOR,
  );
  return [...official, ...consensus].map(({ key, members }) => ({ key, rows: members }));
}

/** The window's public reports the editors scored: none means judging did not run there, not a quiet day. */
async function judgedReports(start: Date, end: Date, scope?: RecoveryEditionRead): Promise<number> {
  const db = scope?.tx ?? sql;
  const [row] = await db<{ n: number }[]>`
    SELECT count(*)::int AS n FROM publications p
    WHERE ${listedCondition(end)} AND p.score IS NOT NULL AND NOT p.backfill AND p.timeline_at >= ${start} AND p.timeline_at < ${end} ${reportScope(scope)}`;
  return row!.n;
}

/**
 * How much an event matters to a reader of the day: the best score among its selected reports, its
 * heat as the independent participants who discussed it within the issue's window (as the hot list
 * counts them: 1 → 5, 3 → 10, 7 → 15, 15 → 20), a first-hand post, and less for an event an earlier
 * issue already covered.
 */
function importance(e: { score: number | null; participants: number; official: boolean; followUp: boolean }): number {
  return (e.score ?? 50) + 5 * Math.log2(1 + e.participants) + (e.official ? 5 : 0) - (e.followUp ? 6 : 0);
}

interface Fact { key: string; rows: ReportRow[]; selected: boolean; sources: string[]; at: number }

/**
 * The daily's events for the window [start, end), most important first, before the editors' pass:
 * selected reports and missed facts, minus what the week's issues already carried, one entry per event.
 */
export async function dailyEdition(date: string, start: Date, end: Date, scope?: RecoveryEditionRead): Promise<{ entries: EditionEntry[]; stats: Record<string, number> }> {
  if (recoveryGroup && !scope) return withRecoveryEdition((read) => dailyEdition(date, start, end, read));
  const db = scope?.tx ?? sql;
  const [memory, selected, judged] = await Promise.all([dailyMemory(date, false, scope), periodReports(start, end, scope), judgedReports(start, end, scope)]);
  const coveredStories = new Set<number>([
    ...memory.stories.keys(),
    ...selected.map((r) => r.story_id).filter((id): id is number => id !== null),
  ]);
  const missed = await missedFacts(start, end, coveredStories, scope);
  const raw = [
    ...[...groupBy(selected, factKeyOf)].map(([key, rows]) => ({ key, rows, selected: true })),
    ...missed.map((m) => ({ ...m, selected: false })),
  ];
  const kept = raw.filter((f) => !memory.keys.has(f.key) && !f.rows.some((r) => memory.keys.has(`a:${r.id}`)));
  const factIds = [...new Set(kept.map((f) => f.rows[0]!.fact_id).filter((id): id is number => id !== null))];
  const sourcesOf = await factSources(factIds, end, db);
  const facts: Fact[] = kept.map((f) => {
    const id = f.rows[0]!.fact_id;
    return {
      ...f,
      sources: [...new Set([...(id === null ? [] : sourcesOf.get(id) ?? []), ...f.rows.map((r) => r.source_id)])],
      at: Math.min(...f.rows.map((r) => r.timeline_at.getTime())),
    };
  });

  // One entry per event: its most reported fact leads (then the earliest, as the hot list chooses), and
  // the event's other facts are listed under it.
  const events = [...groupBy(facts, (f) => (f.rows[0]!.story_id === null ? `f:${f.key}` : `s:${f.rows[0]!.story_id}`)).values()];
  const storyIds = [...new Set(events.map((fs) => fs[0]!.rows[0]!.story_id).filter((id): id is number => id !== null))];
  const loose = events.filter((fs) => fs[0]!.rows[0]!.story_id === null).flatMap((fs) => fs.flatMap((f) => f.rows.map((r) => r.id)));
  const [talk, named, releaseFactRows] = await Promise.all([
    storyIds.length
      ? db<{ story_id: number; participants: number }[]>`
        SELECT cs.story_id, count(DISTINCT cs.participant_key)::int AS participants FROM ${reportSignals(scope)} cs
        WHERE cs.story_id = ANY(${storyIds}::bigint[]) AND cs.observed_at >= ${start} AND cs.observed_at < ${end}
        GROUP BY cs.story_id`
      : [],
    // A report without an event of its own is a roundup when the event graph linked it to the facts it mentions.
    loose.length && !scope
      ? db<{ article_id: string; story_id: number }[]>`
        SELECT DISTINCT fa.article_id, f.story_id FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id
        WHERE fa.article_id = ANY(${loose}::text[]) AND f.story_id IS NOT NULL`
      : [],
    RELEASE && factIds.length
      ? db<{ fact_id: number }[]>`
        SELECT DISTINCT p.fact_id FROM publications p
        WHERE p.fact_id = ANY(${factIds}::bigint[]) AND ${listedCondition(end)} AND ${ownFactEvidenceCondition()}
          AND NOT p.backfill AND p.timeline_at < ${end} AND p.category = ${RELEASE.category} AND ${RELEASE.tag} = ANY(p.tags) ${reportScope(scope)}`
      : [],
  ]);
  const participants = new Map(talk.map((t) => [t.story_id, t.participants]));
  const releaseFacts = new Set(releaseFactRows.map((r) => r.fact_id));

  const entries = events.map((fs): EditionEntry => {
    const ordered = [...fs].sort((a, b) => b.sources.length - a.sources.length || a.at - b.at || a.key.localeCompare(b.key));
    const reps = ordered.map((f) => pickRepresentative(f.rows));
    const rep = reps[0]!;
    const sourceIds = new Set(fs.flatMap((f) => f.sources));
    const storyId = rep.story_id;
    const previous = storyId === null ? null : memory.stories.get(storyId) ?? null;
    const score = Math.max(rep.score ?? 0, ...fs.filter((f) => f.selected).flatMap((f) => f.rows.map((r) => r.score ?? 0)));
    // When a post of the pack's lead category (RELEASE.leadCategory) leads a headline release event whose same fact or sibling
    // official fact explicitly announces the release, keep the event in the release section and count.
    const officialReleasePriority = Math.min(
      3,
      ...fs.flatMap((f) => f.rows.filter((r) => isRelease(r.category, r.tags)).map((r) => representativePriority(r))),
    );
    const alignedRelease = RELEASE?.leadCategory !== undefined && rep.category === RELEASE.leadCategory && !previous && (
      (rep.fact_id !== null && releaseFacts.has(rep.fact_id)) || officialReleasePriority < 3
    );
    const category = alignedRelease ? RELEASE!.category : rep.category;
    const tags = alignedRelease && !rep.tags.includes(RELEASE!.tag) ? [RELEASE!.tag, ...rep.tags] : rep.tags;
    const authority = alignedRelease ? Math.min(representativePriority(rep), officialReleasePriority) : representativePriority(rep);
    const entry: DailyEntry = {
      ...reportEntry(rep),
      ...(alignedRelease ? { release: true as const, ...(authority < 3 ? { official: true } : {}) } : {}),
      sources: sourceIds.size,
      ...(reps.length > 1 ? { related: reps.slice(1).map((r) => asRelated(reportEntry(r))) } : {}),
      ...(previous ? { followUp: previous.key } : {}),
      ...(fs.every((f) => !f.selected) ? { fillIn: true as const } : {}),
    };
    const ids = new Set(fs.flatMap((f) => f.rows.map((r) => r.id)));
    return {
      entry, category, tags, storyId, sourceIds, authority, previous,
      mentions: new Set(storyId === null ? named.filter((n) => ids.has(n.article_id)).map((n) => n.story_id) : []),
      importance: importance({
        score,
        participants: storyId === null ? sourceIds.size : participants.get(storyId) ?? sourceIds.size,
        official: fs.some((f) => f.rows.some((r) => representativePriority(r) < 3)),
        followUp: !!previous,
      }),
    };
  });
  entries.sort((a, b) => b.importance - a.importance || a.entry.itemId.localeCompare(b.entry.itemId));
  return {
    entries,
    stats: { judgedReports: judged, selectedReports: selected.length, facts: raw.length, repeatsSuppressed: raw.length - kept.length, fillIns: kept.filter((f) => !f.selected).length, events: entries.length },
  };
}

/**
 * The issue from the ranked entries, by rule: a roundup that mentions events of this issue is listed
 * under the most important of them; a follow-up of a covered event takes a full entry only when the
 * party itself acted (not as commentary) or four or more sources carry its new facts, else it is a flash;
 * then the most important entries in full, at most two per source, and the next ones as flashes. The
 * first entry leads the issue and the next three are its highlights.
 */
export function arrangeDaily(entries: EditionEntry[]): { main: EditionEntry[]; flashes: EditionEntry[]; stats: Record<string, number> } {
  const byStory = new Map(entries.filter((e) => e.storyId !== null).map((e) => [e.storyId!, e]));
  const under = new Map<EditionEntry, EditionEntry[]>();
  for (const e of entries) {
    const named = [...e.mentions].map((id) => byStory.get(id)).filter((h): h is EditionEntry => !!h);
    if (named.length === 0) continue;
    const host = named.reduce((a, b) => (b.importance > a.importance ? b : a));
    under.set(host, [...(under.get(host) ?? []), e]);
  }
  const folded = new Set([...under.values()].flat());
  const live = entries.filter((e) => !folded.has(e)).map((e): EditionEntry => {
    const roundups = under.get(e);
    if (!roundups) return e;
    const sourceIds = new Set([...e.sourceIds, ...roundups.flatMap((r) => [...r.sourceIds])]);
    const related = [...(e.entry.related ?? []), ...roundups.flatMap((r) => [asRelated(r.entry), ...(r.entry.related ?? [])])];
    return { ...e, sourceIds, entry: { ...e.entry, sources: sourceIds.size, related } };
  });
  const earned = (e: EditionEntry) => !e.previous || (e.authority < 3 && !COMMENTARY.has(e.category ?? "")) || e.entry.sources >= FOLLOW_UP_SOURCES;
  // A day of nothing but follow-ups still has entries in full.
  const full = live.some(earned) ? earned : () => true;
  const main: EditionEntry[] = [];
  const rest: EditionEntry[] = [];
  const perSource = new Map<string, number>();
  for (const e of live) {
    const n = perSource.get(e.entry.sourceId) ?? 0;
    if (main.length < MAIN_ENTRIES && n < PER_SOURCE && full(e)) {
      main.push(e);
      perSource.set(e.entry.sourceId, n + 1);
    } else rest.push(e);
  }
  const flashes = rest.slice(0, FLASH_ENTRIES);
  return { main, flashes, stats: { roundupsFolded: folded.size, followUpsAsFlashes: live.filter((e) => !full(e)).length, left: rest.length - flashes.length } };
}
