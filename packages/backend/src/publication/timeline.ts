// Selected news timeline: one row per event a day. Ordinary reports fold by fact, and the facts of one
// event that first appear on the same Beijing day fold into one row: the most reported fact leads and
// the others are its developments, as the daily lists them (reports/edition.ts). A digest that names
// only that event joins its row. Standalone and independent-source articles keep their own cards.
// Each fact stays at its first appearance.
import { isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";
import { STORY_INDEX_MIN_SOURCES, type GroupInfo, type GroupReport, type TimelineCard, type TimelineFilters, type TimelineResponse } from "@aihot/contracts/site";
import { BEIJING_TIMEZONE, beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { cachedByKey } from "../lib/cache.ts";
import { pickRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeRow } from "./representative.ts";
import { decodeCursor, encodeCursor, InvalidCursorError, queryBinding } from "../lib/cursor.ts";
import {
  ITEM_COLUMNS, ITEM_FROM, categoryCondition, channelCondition, tagCondition, toFeedItemSummary,
  type ItemRow,
} from "./items.ts";
import { publicSourceName } from "./rules.ts";
import { compositeCondition, digestStory, evidenceCondition, foldableSelectionCondition, listedCondition, ownFactEvidenceCondition, selectedCondition, storyReportCondition } from "./scope.ts";

export interface TimelineQuery extends TimelineFilters {
  cursor?: string | null;
  limit?: number;
  now?: Date;
}

/** A row of the timeline: its facts (none for a standalone article) and the digests folded under it. */
/** A row of the timeline: an event's facts of one day, a fact without an event, or a standalone item ("a" + its id). */
export interface Grouped {
  gk: string;
  anchor: number;
  facts: number[];
  digests: string[];
}

/**
 * A cursor is a place in the list as this version folds it. A tl2 cursor is a place in the list folded by
 * fact: followed here it would return an event's row under cards the page already shows for its facts, so
 * it is refused and the page starts over from the head.
 */
const CURSOR = "tl3";

const beijingDaySql = (at: ReturnType<typeof sql>) => sql`to_char(${at} AT TIME ZONE ${BEIJING_TIMEZONE}, 'YYYY-MM-DD')`;

function filterSql(q: TimelineQuery) {
  return sql`${channelCondition(q.channel)} ${categoryCondition(q.category)} ${tagCondition(q.tag)}`;
}

function binding(q: TimelineQuery): string {
  return queryBinding({ c: q.channel, k: q.category, t: q.tag });
}

/**
 * Public pool reports linked to the given facts, under the same
 * filters (non-selected included): the sets "另外 N 家也报道了" expands and the group counts come from.
 */
async function groupPool(q: TimelineQuery, now: Date, factIds: number[]) {
  if (!factIds.length) return [];
  return sql<{ fact_id: number; article_id: string; source_id: string; timeline_at: Date }[]>`
    SELECT DISTINCT f.id AS fact_id, p.article_id, p.source_id, p.timeline_at
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    WHERE f.id IN ${sql(factIds)}
      AND ${evidenceCondition()} AND ${listedCondition(now)} ${filterSql(q)}`;
}

/**
 * The selected set grouped into rows (an event's facts of one day, a fact without an event, or a
 * standalone item) with their anchor times, newest first. Timeline pages and day counts share these
 * anchors until publication changes.
 */
const groupedAnchors = cachedByKey(binding, (q: TimelineQuery) => queryGroupedAnchors(q, new Date()), { freshMs: 5_000, connectedFreshMs: 30_000, maxStaleMs: 60_000, maxKeys: 50, listenHealthy: isCacheNotifyConnected });

registerLocalCacheInvalidator((scope) => {
  if (matchesCacheScope(scope, ["lists"])) {
    groupedAnchors.clear();
  }
});


async function queryGroupedAnchors(q: TimelineQuery, now: Date): Promise<Grouped[]> {
  // A fact belongs to the day it first appeared, so it never splits across two days; the facts of one
  // event that share that day share a row. A multi-topic page linked to the facts of exactly one event
  // joins that event's row of its own day; any other standalone article keeps its card.
  const rows = await sql<{ gk: string; anchor_at: Date; facts: Array<number | string> | null; digests: string[] | null }[]>`
    WITH base AS MATERIALIZED (
      SELECT p.article_id, p.sort_at,
        CASE WHEN p.fact_id IS NOT NULL AND ${ownFactEvidenceCondition()} AND ${foldableSelectionCondition()} THEN p.fact_id END AS fact_id,
        (${compositeCondition()} AND ${foldableSelectionCondition()}) AS digest
      FROM publications p
      WHERE ${selectedCondition(now)} ${filterSql(q)}
    ),
    fact_cards AS (
      SELECT b.fact_id, min(b.sort_at) AS anchor_at FROM base b WHERE b.fact_id IS NOT NULL GROUP BY b.fact_id
    ),
    fact_rows AS (
      SELECT c.fact_id, c.anchor_at,
        CASE WHEN f.story_id IS NULL THEN 'f' || c.fact_id::text
          ELSE 's' || f.story_id::text || ':' || ${beijingDaySql(sql`c.anchor_at`)} END AS gk
      FROM fact_cards c JOIN facts f ON f.id = c.fact_id
    ),
    loose AS (
      SELECT b.article_id, b.sort_at, CASE WHEN b.digest THEN
        's' || ${digestStory(sql`b.article_id`)}::text || ':' || ${beijingDaySql(sql`b.sort_at`)} END AS host
      FROM base b WHERE b.fact_id IS NULL
    ),
    members AS (
      SELECT r.gk, r.anchor_at, r.fact_id, NULL::text AS digest_id FROM fact_rows r
      UNION ALL
      SELECT coalesce(h.gk, 'a' || l.article_id), l.sort_at, NULL::bigint, CASE WHEN h.gk IS NOT NULL THEN l.article_id END
      FROM loose l LEFT JOIN (SELECT DISTINCT gk FROM fact_rows) h ON h.gk = l.host
    )
    SELECT gk, min(anchor_at) AS anchor_at,
      array_agg(fact_id) FILTER (WHERE fact_id IS NOT NULL) AS facts,
      array_agg(digest_id) FILTER (WHERE digest_id IS NOT NULL) AS digests
    FROM members GROUP BY gk ORDER BY anchor_at DESC, gk COLLATE "C" DESC`;
  return rows.map((r) => ({ gk: r.gk, anchor: r.anchor_at.getTime(), facts: (r.facts ?? []).map(Number), digests: r.digests ?? [] }));
}

/** Counts requested Beijing days over anchors already sorted newest first. */
export function countTimelineDays(grouped: readonly { anchor: number }[], days: ReadonlySet<string>): Record<string, number> {
  const firstBelow = (bound: number) => {
    let lo = 0, hi = grouped.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (grouped[mid]!.anchor >= bound) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const counts: Record<string, number> = {};
  for (const day of days) {
    const start = beijingMidnight(day).getTime();
    const count = firstBelow(start) - firstBelow(start + 86_400_000);
    if (count) counts[day] = count;
  }
  return counts;
}

export async function loadTimeline(q: TimelineQuery): Promise<Omit<TimelineResponse, "hot">> {
  const now = q.now ?? new Date();
  const limit = Math.min(Math.max(q.limit ?? 20, 1), 40);
  const bind = binding(q);
  let after: { a: number; g: string } | null = null;
  if (q.cursor) {
    const c = decodeCursor<{ a: number; g: string; b: string }>(CURSOR, q.cursor);
    if (c.b !== bind || typeof c.a !== "number" || typeof c.g !== "string") throw new InvalidCursorError("cursor does not match this query");
    after = { a: c.a, g: c.g };
  }

  // A given clock (tests, replays) reads afresh.
  const grouped = q.now ? await queryGroupedAnchors(q, now) : await groupedAnchors(q);
  const start = after ? grouped.findIndex((g) => g.anchor < after!.a || (g.anchor === after!.a && g.gk < after!.g)) : 0;
  const groups = start < 0 ? [] : grouped.slice(start, start + limit + 1);

  const page = groups.slice(0, limit);
  const hasMore = groups.length > limit;
  const cards = await assembleRows(page, q, now);

  // Day header counts for the days on this page, over the full grouped set.
  const days = new Set(page.map((g) => beijingDate(g.anchor)));
  const dayCounts = countTimelineDays(grouped, days);

  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(CURSOR, { a: last.anchor, g: last.gk, b: bind }) : null;
  return { filters: { channel: q.channel, category: q.category, tag: q.tag }, cards, nextCursor, dayCounts };
}

/**
 * The rows as home shows them: for each event's day its lead (the most reported fact, as the daily
 * orders an event's facts), the day's other developments under it, and the counts "另外 N 家" shows.
 * The article page of a row's lead reads its row here too, so both say the same.
 */
async function assembleRows(page: Grouped[], q: TimelineQuery, now: Date): Promise<TimelineCard[]> {
  const factIds = [...new Set(page.flatMap((g) => g.facts))];

  // Read only ranking fields for the whole group; bodies, media and translations are hydrated for this page's representatives.
  type Member = RepresentativeRow & Pick<ItemRow, "id"> & { fact_id: number; fact_public_id: string | null; story_public_id: string | null; sort_at: Date };
  const [members, pool] = await Promise.all([
    factIds.length
      ? sql<Member[]>`
        SELECT p.fact_id, f.public_id AS fact_public_id, st.public_id::text AS story_public_id, p.article_id AS id, p.body_mode, p.score,
          p.timeline_at, p.sort_at, ${REPRESENTATIVE_COLUMNS}
        FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id LEFT JOIN stories st ON st.id = f.story_id
        WHERE p.fact_id IN ${sql(factIds)}
          AND ${selectedCondition(now)} AND ${ownFactEvidenceCondition()} AND ${foldableSelectionCondition()} ${filterSql(q)}`
      : Promise.resolve([] as Member[]),
    groupPool(q, now, factIds),
  ]);
  const planned: Array<{ key: string; anchorAt: string; id: string; group: GroupInfo | null; developments: Array<{ id: string; at: number | null }> }> = [];
  for (const g of page) {
    const anchorAt = new Date(g.anchor).toISOString();
    if (g.gk.startsWith("a")) {
      planned.push({ key: g.gk, anchorAt, id: g.gk.slice(1), group: null, developments: [] });
      continue;
    }
    // The most reported fact leads, then the earliest, as the daily orders an event's facts. Like an issue's
    // cutoff, the count stops at the end of the row's day: what is reported later does not change which fact
    // leads a day that is over.
    const dayEnd = beijingMidnight(beijingDate(g.anchor)).getTime() + 86_400_000;
    const facts = g.facts.flatMap((factId) => {
      const candidates = members.filter((m) => Number(m.fact_id) === factId);
      if (!candidates.length) return [];
      const reports = pool.filter((r) => Number(r.fact_id) === factId);
      return [{
        factId, candidates, reports, rep: pickRepresentative(candidates),
        sources: new Set(reports.filter((r) => r.timeline_at.getTime() < dayEnd).map((r) => r.source_id)).size,
        at: Math.min(...candidates.map((m) => m.sort_at.getTime())),
      }];
    }).sort((a, b) => b.sources - a.sources || a.at - b.at || a.factId - b.factId);
    const lead = facts[0];
    if (!lead) continue;
    const rep = lead.rep;
    // The other reports are those the row does not already name: a development listed under it is not counted again.
    const named = new Set(facts.slice(1).map((f) => f.rep.id));
    const reports = facts.flatMap((f) => f.reports).filter((r) => !named.has(r.article_id));
    const repSource = reports.find((r) => r.article_id === rep.id)?.source_id;
    const alsoFactIds = facts.slice(1).flatMap((f) => (f.rep.fact_public_id ? [f.rep.fact_public_id] : []));
    const group: GroupInfo | null = rep.fact_public_id ? {
      factId: rep.fact_public_id,
      ...(alsoFactIds.length ? { alsoFactIds } : {}),
      additionalSourceCount: new Set(reports.filter((r) => r.source_id !== repSource).map((r) => r.source_id)).size,
      reportCount: new Set(reports.map((r) => r.article_id)).size,
      memberIds: [...new Set([...facts.flatMap((f) => f.candidates.map((m) => m.id)), ...g.digests])].sort(),
    } : null;
    const developments = [...facts.slice(1).map((f) => ({ id: f.rep.id, at: f.at as number | null })), ...g.digests.map((id) => ({ id, at: null }))];
    // A lone report names no other; with developments under it the row still carries its members for the unread filter.
    const showGroup = !!group && (group.reportCount > 1 || developments.length > 0);
    // The row is the event's of that day: its key stays when another fact takes the lead.
    const key = rep.story_public_id ? `s:${rep.story_public_id}:${g.gk.slice(g.gk.indexOf(":") + 1)}` : rep.fact_public_id ? `f:${rep.fact_public_id}` : `a${rep.id}`;
    planned.push({ key, anchorAt, id: rep.id, group: showGroup ? group : null, developments });
  }

  // Recheck scope when hydrating: a withdrawal may commit after the narrow representative read.
  const shown = planned.flatMap((p) => [p.id, ...p.developments.map((d) => d.id)]);
  const rows = new Map(shown.length ? (await sql<ItemRow[]>`
    SELECT ${ITEM_COLUMNS} ${ITEM_FROM} WHERE p.article_id IN ${sql(shown)}
      AND ${selectedCondition(now)} ${filterSql(q)}`).map((row) => [row.id, row]) : []);
  const storyPublicIds = [...new Set(planned.map((p) => rows.get(p.id)?.story_public_id).filter((id): id is string => !!id))];
  const indexableStories = storyPublicIds.length
    ? new Set((await sql<{ public_id: string }[]>`
        SELECT st.public_id::text
        FROM stories st
        WHERE st.public_id::text = ANY(${storyPublicIds}::text[])
          AND st.merged_into IS NULL
          AND EXISTS (
            SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
            WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${listedCondition(now)}
          )
          AND (
            SELECT count(DISTINCT p.source_id)
            FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
            JOIN sources s ON s.id = p.source_id
            WHERE f.story_id = st.id AND ${storyReportCondition(now)}
          ) >= ${STORY_INDEX_MIN_SOURCES}
      `).map((r) => r.public_id))
    : new Set<string>();
  const cards: TimelineCard[] = planned.flatMap(({ id, key, anchorAt, group, developments }) => {
    const row = rows.get(id);
    if (!row) return [];
    const others: GroupReport[] = developments.flatMap(({ id: other, at }) => {
      const r = rows.get(other);
      return r ? [{
        id: r.id, title: r.title, source: { id: r.source_id, name: publicSourceName(r.source_name) },
        timelineAt: new Date(at ?? r.timeline_at.getTime()).toISOString(), originalUrl: r.url,
      }] : [];
    }).sort((a, b) => b.timelineAt.localeCompare(a.timelineAt) || a.id.localeCompare(b.id));
    const item = toFeedItemSummary(row);
    if (row.story_public_id && row.story_title && indexableStories.has(row.story_public_id)) {
      item.story = { publicId: row.story_public_id, title: row.story_title, indexable: true };
    }
    return [{ key, anchorAt, item, group, ...(others.length ? { developments: others } : {}) }];
  });
  return cards;
}

const UNFILTERED: TimelineFilters = { channel: "all", category: null, tag: null };
const rowsByFact = new WeakMap<Grouped[], Map<number, Grouped>>();

/** Home's unfiltered rows, newest first: read afresh at a given time, else as home has them cached. */
export const homeRows = (now?: Date): Promise<Grouped[]> => (now ? queryGroupedAnchors(UNFILTERED, now) : groupedAnchors(UNFILTERED));

/**
 * Rows another list keeps of home's, each with some of its facts and digests (a topic's): assembled as home
 * assembles its own, so the most reported of the facts kept leads and the counts are home's way.
 */
export function assembleKeptRows(rows: Grouped[], now: Date): Promise<TimelineCard[]> {
  return assembleRows(rows, UNFILTERED, now);
}

/**
 * The row of home's unfiltered timeline that an article leads: its group and developments, exactly as
 * the row shows them. Null when the article leads no row there (a development, a report that is not its
 * fact's representative, an independent source's own card) or its row names nothing besides it.
 */
export async function leadRowOf(articleId: string, factId: number, now?: Date): Promise<{ group: GroupInfo; developments?: GroupReport[] } | null> {
  const grouped = await homeRows(now);
  let byFact = rowsByFact.get(grouped);
  if (!byFact) {
    byFact = new Map(grouped.flatMap((g) => g.facts.map((f) => [f, g] as const)));
    rowsByFact.set(grouped, byFact);
  }
  const row = byFact.get(factId);
  if (!row) return null;
  const [card] = await assembleRows([row], UNFILTERED, now ?? new Date());
  if (!card || card.item.id !== articleId || !card.group) return null;
  return { group: card.group, ...(card.developments ? { developments: card.developments } : {}) };
}
