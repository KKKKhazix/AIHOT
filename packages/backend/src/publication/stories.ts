// Stories (events) and the hot ranking through the public read layer. The website sees heat values;
// v1 and MCP only see ranks and counts.
import { STORY_INDEX_MIN_SOURCES, type HeatPoint, type HotResponse, type StoriesArchiveResponse, type StoryArchiveEntry, type StoryDetail, type StoryReportView, type TopicLink } from "@aihot/contracts/site";
import { SITE } from "@aihot/site";
import { sql } from "../db.ts";
import { survivingStory } from "../events/identity.ts";
import { isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";
import { cached, cachedByKey } from "../lib/cache.ts";
import { proxiedImage, proxiedImageSet } from "../media/imgproxy.ts";
import { behindSources, currentSignals, HEAT_WINDOW_HOURS, heatSeries, sourceClocks, type HotRanking } from "../events/hot.ts";
export { HEAT_WINDOW_HOURS };
import { relatedEvidence, RELATED_MIN_REPORTS } from "../events/related.ts";
import { pickRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeIdentity } from "./representative.ts";
import { compositeCondition, evidenceCondition, listedCondition, storyReportCondition } from "./scope.ts";
import { publicSourceName } from "./rules.ts";
import { latestHotRanking, rankingParticipants } from "./hot.ts";
import { storyOriginSummaries, storyTexts, type StoryText } from "./story-text.ts";
import { topicsOfStoryFromReports } from "./topics.ts";
import { COVER_IMAGE_JOIN } from "./items.ts";
import { mentionsIn } from "./mentions.ts";
import { itemUrl, storyUrl, v1StoryApiUrl } from "./links.ts";

export type StoryLookup = { kind: "found"; storyId: number; publicId: string } | { kind: "merged"; storyId: number; target: string } | { kind: "not_found" };

function storyStatusFor(latestAt: Date | null, now: number): "active" | "watching" | "settled" {
  if (!latestAt) return "settled";
  const age = now - latestAt.getTime();
  if (age < 24 * 3600 * 1000) return "active";
  if (age < 72 * 3600 * 1000) return "watching";
  return "settled";
}

export async function resolveStory(publicId: string): Promise<StoryLookup> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(publicId)) return { kind: "not_found" };
  const [s] = await sql<{ id: number; merged_into: number | null }[]>`SELECT id, merged_into FROM stories WHERE public_id = ${publicId}`;
  let targetId: number | null = s ? (s.merged_into ?? null) : null;
  if (!s) {
    const [alias] = await sql<{ story_id: number }[]>`SELECT story_id FROM story_aliases WHERE public_id = ${publicId}`;
    if (!alias) return { kind: "not_found" };
    targetId = alias.story_id;
  }
  if (targetId) {
    const [target] = await survivingStory(targetId);
    return target ? { kind: "merged", storyId: target.id, target: target.public_id } : { kind: "not_found" };
  }
  return { kind: "found", storyId: s!.id, publicId };
}

interface ReportRow extends RepresentativeIdentity {
  role: string;
  originalTitle: string | null;
  tags: string[];
  body_mode: "full" | "summary";
  score: number | null;
  timeline_at: Date;
  id: string;
  title: string;
  summary: string | null;
  url: string;
  selected: boolean;
  at: Date;
  source_id: string;
  source_name: string;
  first_party: boolean;
  fact_id: number;
}

/**
 * Every report linked to the story's facts that has a public page (rules.hasItemPage: editorial source,
 * summarised or not), mentions included (an article's other events). New grouping only links
 * pool-eligible articles; imported hot stories also carry reports the pool leaves out. hot_signal
 * material only adds heat and is not listed.
 */
async function storyReports(storyId: number, now: Date): Promise<ReportRow[]> {
  return sql<ReportRow[]>`
    SELECT DISTINCT ON (p.article_id) p.article_id AS id, p.title, p.original_title AS "originalTitle", p.tags, p.summary, p.url, p.selected,
      coalesce(p.published_at, p.discovered_at) AS at, s.id AS source_id, s.name AS source_name,
      (s.tier = 'T1') AS first_party, f.id AS fact_id,
      CASE WHEN ${compositeCondition()} THEN 'mention' ELSE fa.role END AS role, p.body_mode, p.score, p.timeline_at, ${REPRESENTATIVE_COLUMNS}
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = ${storyId} AND ${storyReportCondition(now)}
    ORDER BY p.article_id, (fa.role = 'primary') DESC, (fa.role <> 'mention') DESC, f.id`;
}

function reportView(r: ReportRow): StoryReportView {
  return {
    id: r.id,
    title: r.title,
    summary: r.summary,
    source: { id: r.source_id, name: publicSourceName(r.source_name), firstParty: r.first_party },
    publishedAt: r.at.toISOString(),
    selected: r.selected,
  };
}

/** The story's public heading, its reports newest first, and its developments. */
async function storyContent(storyId: number, now: Date, textClock?: Date) {
  const [[s], reports, facts, texts] = await Promise.all([
    sql<{ public_id: string; title: string; latest_at: Date | null }[]>`SELECT public_id::text, title, latest_at FROM stories WHERE id = ${storyId}`,
    storyReports(storyId, now),
    sql<{ id: number; public_id: string; title: string }[]>`SELECT id, public_id, title FROM facts WHERE story_id = ${storyId}`,
    storyTexts([storyId], textClock),
  ]);
  if (!s || !reports.length) return null;
  reports.sort((a, b) => b.at.getTime() - a.at.getTime() || a.id.localeCompare(b.id));

  const primaryReports = reports.filter((r) => r.role !== "mention");
  const latestReport = primaryReports[0];
  if (!latestReport) return null;
  const byFact = Map.groupBy(primaryReports, (report) => report.fact_id);
  const developments = facts
    .filter((f) => byFact.has(f.id))
    .map((f) => {
      const members = byFact.get(f.id)!;
      const selected = members.filter((r) => r.selected);
      const rep = pickRepresentative(selected.length ? selected : members);
      const first = members.reduce((m, r) => (r.at < m ? r.at : m), members[0]!.at);
      return { factId: f.public_id, title: f.title, firstReportAt: first.toISOString(), reportCount: members.length, representative: rep };
    })
    .sort((a, b) => Date.parse(b.firstReportAt) - Date.parse(a.firstReportAt));

  const firstReportAt = primaryReports[primaryReports.length - 1]!.at;
  const text = texts.get(storyId)!;
  // Historical stories without listed evidence retain their latest readable report.
  const latest = text.latest ?? latestReport;
  const latestAt = latest.at;
  // Without a digest or a summary of its own, the story opens with its first development's representative report.
  const origin = developments[developments.length - 1]?.representative;
  const excerpt = !text.digest && !text.summary && origin?.summary ? { itemId: origin.id, text: origin.summary, sourceId: origin.source_id, sourceName: publicSourceName(origin.source_name) } : null;
  const head = {
    publicId: s.public_id,
    title: s.title,
    status: storyStatusFor(latestAt, now.getTime()),
    reportCount: reports.length,
    sourceCount: new Set(reports.map((r) => r.source_id)).size,
    firstReportAt: firstReportAt.toISOString(),
    latestAt: latestAt.toISOString(),
    digest: text.digest,
    digestPublishedAt: text.digestPublishedAt?.toISOString() ?? null,
    digestUpdatedAt: text.digestUpdatedAt?.toISOString() ?? null,
    summary: text.summary,
    excerpt,
    latest: latest.title,
    latestReport: { id: latest.id },
  };
  const signalLatestAt = s.latest_at && s.latest_at.getTime() > latestAt.getTime() ? s.latest_at : latestAt;
  return { head, reports, primaryReports, developments, signalLatestAt: signalLatestAt.toISOString() };
}

async function relatedStories(storyId: number, now: Date) {
  return sql<{ public_id: string; title: string; relation: "storyline" | "related" }[]>`
    SELECT st.public_id::text, st.title, l.relation FROM story_links l JOIN stories st ON st.id = l.other_id
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER (WHERE valid) AS reports, bool_and(valid) AS unchanged
      FROM ${relatedEvidence(sql`l.story_id`, sql`l.other_id`, now)} evidence
    ) support ON l.relation = 'related'
    WHERE l.story_id = ${storyId} AND st.merged_into IS NULL
      AND (l.relation <> 'related' OR support.unchanged IS NOT FALSE OR support.reports >= ${RELATED_MIN_REPORTS})
      AND EXISTS (
      SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      JOIN sources s ON s.id = p.source_id
      WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${storyReportCondition(now)}
    ) ORDER BY st.latest_at DESC NULLS LAST, st.id DESC LIMIT 8`;
}

function storyRanking(storyId: number, ranking: HotRanking | null) {
  const entry = ranking?.entries.find((entry) => entry.storyId === storyId);
  return ranking && entry
    ? { rank: entry.rank, rankingHeat: { heat: entry.heat, computedAt: ranking.computedAt } }
    : { rank: null };
}

/** Keep the first and latest direct reports. Between them, prefer the best covered
 * other development. A representative's time and source always travel together. */
function keyReports({ primaryReports, developments }: NonNullable<Awaited<ReturnType<typeof storyContent>>>): StoryReportView[] {
  if (primaryReports.length < 2) return [];
  const first = primaryReports.at(-1)!;
  const last = primaryReports.find(r => r.title !== first.title || r.summary !== first.summary);
  if (!last) return [];
  const middle = developments
    .filter(({ representative: r }) => r.at > first.at && r.at < last.at && r.fact_id !== first.fact_id && r.fact_id !== last.fact_id)
    .sort((a, b) => b.reportCount - a.reportCount)[0]?.representative;
  return (middle ? [first, middle, last] : [first, last]).map(reportView);
}

/** The public fields the share image draws, from the same reports and ranking as the story page. */
export async function loadStoryShare(storyId: number, now?: Date) {
  const content = await storyContent(storyId, now ?? new Date(), now);
  return content && { ...content.head, timeline: keyReports(content), signalLatestAt: content.signalLatestAt, rank: storyRanking(storyId, await latestHotRanking()).rank };
}

const clocks = cached(sourceClocks, { freshMs: 30_000, maxStaleMs: 30_000, listenHealthy: isCacheNotifyConnected, requireListen: true });

async function whyAndPartial(storyId: number, now: Date) {
  const behind = behindSources(await clocks.get(), now.getTime(), true);
  return sql<{ p48: number; p6: number; r24: number; partial: number }[]>`
    WITH cs AS (SELECT * FROM ${currentSignals()} c WHERE story_id = ${storyId} AND observed_at <= ${now})
    SELECT count(DISTINCT participant_key) FILTER (WHERE observed_at > ${now}::timestamptz - interval '48 hours') AS p48,
           count(DISTINCT participant_key) FILTER (WHERE observed_at > ${now}::timestamptz - interval '6 hours'
             AND participant_key NOT IN (SELECT participant_key FROM cs x WHERE x.observed_at <= ${now}::timestamptz - interval '6 hours')) AS p6,
           count(*) FILTER (WHERE kind = 'editorial' AND observed_at > ${now}::timestamptz - interval '24 hours') AS r24,
           count(*) FILTER (WHERE source_id = ANY(${behind}::text[]) AND observed_at > ${now}::timestamptz - interval '48 hours') AS partial
    FROM cs`;
}

export async function loadStoryDetail(storyId: number, clock?: Date, knownRanking?: HotRanking): Promise<StoryDetail | null> {
  const now = clock ?? new Date();
  const content = await storyContent(storyId, now, clock);
  if (!content) return null;
  const { head, reports, primaryReports, developments } = content;
  const [[why], ranking, heat, related, mentions] = await Promise.all([
    whyAndPartial(storyId, now), knownRanking ?? latestHotRanking(), heatSeries(storyId, now),
    relatedStories(storyId, now), mentionsIn([head.digest ?? head.summary ?? head.excerpt?.text]),
  ]);
  return {
    ...head,
    whyHot: {
      participants48h: Number(why?.p48 ?? 0),
      newParticipants6h: Number(why?.p6 ?? 0),
      recentReports24h: Number(why?.r24 ?? 0),
      observationComplete: !why?.partial,
      ...storyRanking(storyId, ranking),
    },
    developments: developments.map((d) => ({ ...d, representative: reportView(d.representative) })),
    officialReports: reports.filter((r) => r.role !== "mention" && r.first_party).slice(0, 12).map(reportView),
    timeline: reports.slice(0, 100).map(reportView),
    heat: heat.map((h): HeatPoint => ({ hour: h.hour.toISOString(), heat: Number(h.heat), participants: h.participants })),
    related: related.map((r) => ({ publicId: r.public_id, title: r.title, relation: r.relation })),
    topics: topicsOfStoryFromReports(primaryReports),
    mentions,
  };
}

const SPARK_HOURS = 24;

/** Hourly heat of the ranked stories over the day before the ranking, one slot per hour. */
async function sparklines(storyIds: number[], at: Date): Promise<Map<number, Array<number | null>>> {
  const end = Math.floor(at.getTime() / 3600000) * 3600000;
  const start = end - SPARK_HOURS * 3600000;
  const rows = storyIds.length
    ? await sql<{ story_id: number; hour: Date; heat: string }[]>`
        SELECT story_id, hour, heat FROM story_heat_hourly
        WHERE story_id = ANY(${storyIds}::bigint[]) AND complete AND hour >= ${new Date(start)} AND hour <= ${new Date(end)}`
    : [];
  const out = new Map<number, Array<number | null>>(storyIds.map((id) => [id, Array.from({ length: SPARK_HOURS + 1 }, () => null)]));
  for (const r of rows) {
    const slot = Math.round((r.hour.getTime() - start) / 3600000);
    const line = out.get(Number(r.story_id));
    if (line && slot >= 0 && slot <= SPARK_HOURS) line[slot] = Number(r.heat);
  }
  return out;
}

const hotOptions = { freshMs: 60_000, maxStaleMs: 120_000, maxKeys: 16, listenHealthy: isCacheNotifyConnected, requireListen: true };
const hotCovers = cachedByKey((ranking: HotRanking) => String(ranking.id), queryHotCovers, hotOptions);

/** A picture per story from its public full-text reports, the representative first, wide enough for a card. */
async function queryHotCovers({ entries }: HotRanking) {
  const at = new Date();
  const ids = entries.map((e) => e.storyId);
  const reps = entries.map((e) => e.representativeItemId).filter((id): id is string => !!id);
  const rows = await sql<{ story_id: number; m: { url: string; width?: number; height?: number } }[]>`
    SELECT DISTINCT ON (p.story_id) p.story_id, img.m
    FROM facts f JOIN publications p ON p.fact_id = f.id JOIN articles a ON a.id = p.article_id
    ${COVER_IMAGE_JOIN}
    WHERE f.story_id = ANY(${ids}::bigint[]) AND p.story_id = f.story_id AND ${listedCondition(at)} AND p.body_mode <> 'summary'
    ORDER BY p.story_id, (p.article_id::text = ANY(${reps}::text[])) DESC, p.first_party DESC, p.selected DESC, coalesce(p.score, 0) DESC, p.article_id`;
  const covers = new Map(rows.map((c) => [Number(c.story_id), { url: c.m.url, width: typeof c.m.width === "number" ? c.m.width : null, height: typeof c.m.height === "number" ? c.m.height : null }]));
  return covers;
}

/** The card clips its text to a few lines; complete public words belong to the event page. */
export function cardText(text: string | null, max = 480): string | null {
  const chars = text ? Array.from(text) : null;
  return chars && chars.length > max ? chars.slice(0, max).join("") + "…" : text;
}

const hotTexts = cachedByKey((ranking: HotRanking) => String(ranking.id), (ranking) => storyTexts(ranking.entries.map((e) => e.storyId)), hotOptions);

registerLocalCacheInvalidator(scope => {
  if (matchesCacheScope(scope, ["lists", "hot", "stories"])) {
    hotCovers.clear();
    hotTexts.clear();
    storiesArchiveIndex.clear();
  }
  if (matchesCacheScope(scope, [], false)) clocks.clear();
});

export const STORIES_ARCHIVE_PAGE_SIZE = 30;

export interface StoryArchiveIndexRow {
  id: number;
  publicId: string;
  title: string;
  sourceCount: number;
  reportCount: number;
  firstReportAt: Date | null;
  latestAt: Date | null;
}

async function readStoriesArchiveIndex(now: Date): Promise<StoryArchiveIndexRow[]> {
  const rows = await sql<{
    id: number;
    public_id: string;
    title: string;
    source_count: number;
    report_count: number;
    first_report_at: Date | null;
    latest_at: Date | null;
  }[]>`
    SELECT st.id, st.public_id::text AS public_id, st.title,
      members.sources::int AS source_count,
      members.reports::int AS report_count,
      members.first_report_at,
      coalesce(members.latest_at, st.latest_at) AS latest_at
    FROM stories st JOIN LATERAL (
      SELECT count(DISTINCT p.source_id) AS sources,
        count(DISTINCT p.article_id) AS reports,
        min(coalesce(p.published_at, p.discovered_at)) FILTER (WHERE fa.role <> 'mention' AND NOT ${compositeCondition()}) AS first_report_at,
        max(coalesce(p.published_at, p.discovered_at)) AS latest_at
      FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      JOIN sources s ON s.id = p.source_id
      WHERE f.story_id = st.id AND ${storyReportCondition(now)}
    ) members ON true
    WHERE st.merged_into IS NULL AND EXISTS (
      SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${listedCondition(now)})
      AND members.sources >= ${STORY_INDEX_MIN_SOURCES}
    ORDER BY coalesce(members.latest_at, st.latest_at) DESC NULLS LAST, st.id DESC`;
  return rows.map((r) => ({
    id: Number(r.id),
    publicId: r.public_id,
    title: r.title,
    sourceCount: Number(r.source_count),
    reportCount: Number(r.report_count),
    firstReportAt: r.first_report_at,
    latestAt: r.latest_at,
  }));
}

const storiesArchiveIndex = cached(() => readStoriesArchiveIndex(new Date()), {
  freshMs: 60_000, maxStaleMs: 180_000, listenHealthy: isCacheNotifyConnected,
});

/** Indexable multi-source stories ordered newest first; reads afresh when a clock is supplied. */
export function getStoriesArchiveIndex(now?: Date): Promise<StoryArchiveIndexRow[]> {
  return now ? readStoriesArchiveIndex(now) : storiesArchiveIndex.get();
}

const ARCHIVE_STORY_TOPICS = 3;

/** Batch-loads top topics for a page of stories from their public evidence reports. */
export async function storyTopicsByStoryId(storyIds: number[], now: Date): Promise<Map<number, TopicLink[]>> {
  if (storyIds.length === 0) return new Map();
  const rows = await sql<{ story_id: number; title: string; originalTitle: string | null; tags: string[] }[]>`
    SELECT DISTINCT ON (f.story_id, p.article_id) f.story_id, p.title, p.original_title AS "originalTitle", p.tags
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = ANY(${storyIds}::bigint[]) AND ${evidenceCondition()} AND ${storyReportCondition(now)}
    ORDER BY f.story_id, p.article_id`;
  const byStory = Map.groupBy(rows, (r) => Number(r.story_id));
  return new Map(storyIds.map((id) => [id, topicsOfStoryFromReports(byStory.get(id) ?? []).slice(0, ARCHIVE_STORY_TOPICS)]));
}

/** Latest coverage timestamp matching the archive index sort key (never bumped by digest rewrites). */
export function effectiveStoryLatestAt(row: StoryArchiveIndexRow, text?: StoryText): Date | null {
  return row.latestAt ?? text?.latest?.at ?? null;
}

/** Status badge for a story archive entry at `now`. */
export function archiveStoryStatus(latestAt: Date | null, now: number): "active" | "watching" | "settled" {
  return storyStatusFor(latestAt, now);
}

/** Browseable paginated archive of indexable multi-source stories (Chinese edition). */
export async function loadStoriesArchive(page: number, now?: Date): Promise<StoriesArchiveResponse | null> {
  if (!Number.isInteger(page) || page < 1) return null;
  const rows = await getStoriesArchiveIndex(now);
  const pageCount = Math.max(1, Math.ceil(rows.length / STORIES_ARCHIVE_PAGE_SIZE));
  if (page > pageCount) return null;
  const at = now ?? new Date();
  const slice = rows.slice((page - 1) * STORIES_ARCHIVE_PAGE_SIZE, page * STORIES_ARCHIVE_PAGE_SIZE);
  const ids = slice.map((r) => r.id);
  const [texts, topicsMap] = await Promise.all([
    storyTexts(ids, now),
    storyTopicsByStoryId(ids, at),
  ]);
  const needOrigin = ids.filter((id) => {
    const t = texts.get(id);
    return !t?.digest && !t?.summary;
  });
  const origins = needOrigin.length ? await storyOriginSummaries(needOrigin, at) : new Map<number, string>();
  const entries: StoryArchiveEntry[] = slice.map((r) => {
    const t = texts.get(r.id);
    const latestAt = effectiveStoryLatestAt(r, t);
    return {
      publicId: r.publicId,
      title: r.title,
      summary: cardText(t?.digest ?? t?.summary ?? origins.get(r.id) ?? null, 240),
      status: storyStatusFor(latestAt, at.getTime()),
      sourceCount: r.sourceCount,
      reportCount: r.reportCount,
      firstReportAt: r.firstReportAt?.toISOString() ?? null,
      latestAt: latestAt?.toISOString() ?? null,
      topics: topicsMap.get(r.id) ?? [],
    };
  });
  return {
    entries,
    page,
    pageCount,
    pageSize: STORIES_ARCHIVE_PAGE_SIZE,
    total: rows.length,
    latestAt: entries[0]?.latestAt ?? rows[0]?.latestAt?.toISOString() ?? null,
  };
}

/** Last page of the Chinese multi-source stories archive (always >= 1). */
export async function storiesArchiveLastPage(now?: Date): Promise<number> {
  const rows = await getStoriesArchiveIndex(now);
  return Math.max(1, Math.ceil(rows.length / STORIES_ARCHIVE_PAGE_SIZE));
}

/** `clip`: English pages clip after translating (publication/english.ts hot). */
export async function loadHot(clip: (text: string | null) => string | null = cardText, knownRanking?: HotRanking): Promise<HotResponse> {
  const ranking = knownRanking ?? await latestHotRanking();
  if (!ranking) return { computedAt: null, windowHours: 48, entries: [] };
  const at = new Date(ranking.computedAt);
  const [sparks, covers, participants, texts] = await Promise.all([
    sparklines(
      ranking.entries.map((e) => e.storyId),
      at,
    ),
    hotCovers(ranking),
    rankingParticipants(ranking),
    hotTexts(ranking),
  ]);
  const fallbackIds = ranking.entries
    .filter((e) => {
      const text = texts.get(e.storyId);
      return !text?.digest && !text?.summary && !!e.representativeItemId;
    })
    .map((e) => e.representativeItemId!)
    .slice(0, 10);
  // Single-source stories skip digest generation; fall back to their representative report's summary
  // via a single <=10 row PK lookup (compatible with historical hot_rankings JSONB and /en/hot).
  const repSummaries = fallbackIds.length
    ? new Map(
        (await sql<{ article_id: string; summary: string }[]>`
          SELECT article_id, summary FROM publications
          WHERE article_id = ANY(${fallbackIds}::text[]) AND visibility = 'public' AND summary IS NOT NULL`
        ).map((r) => [r.article_id, r.summary]),
      )
    : new Map<string, string>();
  return {
    computedAt: ranking.computedAt,
    windowHours: 48,
    entries: ranking.entries.map((e) => {
      const picture = covers.get(e.storyId);
      const coverUrl = picture ? proxiedImage(picture.url, "full") : null;
      const text = texts.get(e.storyId);
      const fallbackSummary = e.representativeItemId ? repSummaries.get(e.representativeItemId) ?? null : null;
      return {
        rank: e.rank,
        story: { publicId: e.storyPublicId, title: e.title },
        heat: e.heat,
        trend: e.trend,
        trendPct: e.trendPct,
        badges: e.badges,
        participantCount: e.participantCount,
        sourceCount: e.sourceCount,
        sourceNames: [...new Set(e.sourceNames.map(publicSourceName))],
        participants: participants(e),
        spark: sparks.get(e.storyId) ?? [],
        summary: clip(text?.digest ?? text?.summary ?? fallbackSummary),
        latest: text?.latest?.title ?? null,
        cover: picture && coverUrl ? { url: coverUrl, srcSet: proxiedImageSet(picture.url, "hero") ?? undefined, width: picture.width, height: picture.height } : null,
      };
    }),
  };
}

// v1 shapes (ranks and counts only; no heat values)

export async function v1HotTopics() {
  const ranking = await latestHotRanking();
  const items = (ranking?.entries ?? []).map((e) => {
    const links = {
      aihot: e.representativeItemId ? itemUrl(e.representativeItemId) : storyUrl(e.storyPublicId),
      original: e.representativeUrl ?? storyUrl(e.storyPublicId),
      story: storyUrl(e.storyPublicId),
    };
    return {
      rank: e.rank,
      id: e.representativeItemId ?? e.storyPublicId,
      storyPublicId: e.storyPublicId,
      title: e.title,
      source: { name: e.representativeSource ?? e.sourceNames[0] ?? SITE.name },
      links,
      sourceCount: e.sourceCount,
      signalCount: e.signalCount,
      participantCount: e.participantCount,
      sourceNames: e.sourceNames,
      latestAt: new Date(e.latestAt).toISOString(),
    };
  });
  return { schemaVersion: 1 as const, count: items.length, items };
}

export async function v1Story(storyId: number) {
  const now = new Date();
  const content = await storyContent(storyId, now);
  if (!content) return null;
  const { head, reports } = content;
  const neighbors = (await relatedStories(storyId, now)).map((r) => {
    const links = { aihot: storyUrl(r.public_id), api: v1StoryApiUrl(r.public_id) };
    return { publicId: r.public_id, title: r.title, relation: r.relation, links };
  });
  return {
    schemaVersion: 1 as const,
    story: {
      publicId: head.publicId,
      title: head.title,
      status: head.status === "settled" ? ("settled" as const) : ("active" as const),
      sourceCount: head.sourceCount,
      reportCount: head.reportCount,
      firstReportAt: head.firstReportAt,
      latestAt: head.latestAt,
      latest: head.latest,
      digest: head.digest,
      digestUpdatedAt: head.digestUpdatedAt,
      links: { aihot: storyUrl(head.publicId) },
      reports: reports.slice(0, 50).map((r) => ({
        id: r.id,
        title: r.title,
        summary: r.summary,
        source: { id: r.source_id, name: r.source_name, firstParty: r.first_party },
        publishedAt: r.at.toISOString(),
        links: { aihot: itemUrl(r.id), original: r.url },
      })),
      storyline: neighbors.filter((n) => n.relation === "storyline"),
      related: neighbors.filter((n) => n.relation === "related"),
    },
  };
}
