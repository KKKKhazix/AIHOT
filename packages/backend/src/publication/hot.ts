// The latest hot ranking through the public read layer. A stored entry is shown only while its
// representative is still listed evidence of the story (regrouping or a withdrawal can undo it before
// the next ranking); the web shows heat values, machine exits only ranks (stories.ts).
import { isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";
import { HOT_FACE_LIMIT, type HeatPoint, type HotParticipant, type HotStripEntry } from "@aihot/contracts/site";
import { sql } from "../db.ts";
import {
  HEAT_HISTORY_MS, heatSeries, hourlyHeat, queryRankingHistory, storedHotRanking, tierRank,
  type HeatReading, type HotEntry, type HotRanking, type RankedReading,
} from "../events/hot.ts";
import { cached, cachedByKey } from "../lib/cache.ts";
import { proxiedImage, proxiedImageSet } from "../media/imgproxy.ts";
import { publicSourceName } from "./rules.ts";
import { evidenceCondition, listedCondition } from "./scope.ts";

const rankingOptions = { freshMs: 60_000, maxStaleMs: 120_000, listenHealthy: isCacheNotifyConnected, requireListen: true };
const ranking = cached(queryLatestHotRanking, rankingOptions);

export function latestHotRanking(): Promise<HotRanking | null> {
  return ranking.get();
}

/** Search links follow the same current public evidence as every hot-ranking surface. */
export async function hotSearchLinks() {
  const ranking = await latestHotRanking();
  return (ranking?.entries ?? []).slice(0, 5).map(e => ({ rank: e.rank, title: e.title, to: `/story/${e.storyPublicId}` }));
}

async function queryLatestHotRanking(): Promise<HotRanking | null> {
  const row = await storedHotRanking();
  if (!row) return null;
  const now = new Date();
  const entries = row.entries;
  const current = entries.length ? await sql<{ story_id: number; article_id: string; story_title: string; url: string; source_name: string; latest_at: Date }[]>`
    SELECT DISTINCT ON (f.story_id, p.article_id) f.story_id, p.article_id, st.title AS story_title, p.url, s.name AS source_name,
      latest.at AS latest_at
    FROM facts f JOIN stories st ON st.id = f.story_id JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    JOIN LATERAL (
      SELECT max(coalesce(p.published_at, p.discovered_at)) AS at
      FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${listedCondition(now)}
    ) latest ON true
    WHERE f.story_id IN ${sql(entries.map((entry) => entry.storyId))} AND st.merged_into IS NULL AND p.article_id IN ${sql(entries.map((entry) => entry.representativeItemId ?? ""))}
      AND ${evidenceCondition()} AND ${listedCondition(now)}
    ORDER BY f.story_id, p.article_id, (fa.role = 'primary') DESC, f.id` : [];
  const valid = new Map(current.map((report) => [`${report.story_id}:${report.article_id}`, report]));
  // Regrouping can invalidate a saved representative before the next heat refresh. Do not link the
  // event to a report it no longer holds; the next normal ranking can choose its replacement.
  const visible = entries.flatMap((entry) => {
    const report = valid.get(`${entry.storyId}:${entry.representativeItemId}`);
    return report ? [{ ...entry, title: report.story_title, latestAt: report.latest_at.toISOString(), representativeUrl: report.url, representativeSource: report.source_name }] : [];
  });
  return { ...row, entries: visible };
}

/** Participants' public names and faces across the whole ranking, shared by the home strip and the hot page. */
const participantsCache = cachedByKey((ranking: HotRanking) => String(ranking.id), queryRankingParticipants, { ...rankingOptions, maxKeys: 16 });

export function rankingParticipants(ranking: HotRanking) {
  return participantsCache(ranking);
}

registerLocalCacheInvalidator((scope) => {
  if (matchesCacheScope(scope, ["hot"], false)) rankingHistory.clear();
  if (matchesCacheScope(scope, ["lists", "hot"])) {
    ranking.clear();
    participantsCache.clear();
  }
});


async function queryRankingParticipants(ranking: HotRanking) {
  const ids = ranking.entries.map((e) => e.storyId);
  // A participant's face: the source's icon, else the avatar on that account's latest post in the story.
  // A null lookup key skips the article read; an ON guard can still fetch it before filtering.
  const faces = await sql<{ id: string; name: string; icon_url: string | null; avatar: string | null }[]>`
    SELECT DISTINCT ON (s.id) s.id, s.name, s.icon_url, a.x_post->>'avatarUrl' AS avatar
    FROM story_signals ss JOIN sources s ON s.id = ss.source_id
    LEFT JOIN articles a ON a.id = CASE WHEN s.icon_url IS NULL THEN ss.article_id END AND a.x_post ? 'avatarUrl'
      AND NOT EXISTS (SELECT 1 FROM publications p WHERE p.article_id = a.id AND (p.suppress_original OR p.visibility <> 'public'))
    WHERE ss.story_id = ANY(${ids}::bigint[])
    ORDER BY s.id, (a.id IS NULL), a.discovered_at DESC, a.id DESC`;
  const facesById = new Map(faces.map((f) => [f.id, { name: f.name, icon: f.icon_url ?? f.avatar }]));
  return (e: HotEntry): HotParticipant[] => {
    const people = e.participants
      .map((p, i) => {
        const live = facesById.get(p.sourceId);
        return { p, i, name: live?.name ?? p.name, icon: live?.icon ?? null };
      })
      .sort((x, y) => Number(y.p.kind === "editorial") - Number(x.p.kind === "editorial") || tierRank(x.p.tier) - tierRank(y.p.tier) || Number(!!y.icon) - Number(!!x.icon) || x.i - y.i);
    // A publisher's blog and its X account share a public name: listed once, with the first face.
    const named = new Map<string, (typeof people)[number]>();
    for (const person of people) {
      const name = publicSourceName(person.name);
      if (!named.has(name)) named.set(name, person);
    }
    // Every name stays for the tooltip; only visible faces carry image URLs.
    return [...named].map(([name, { p, icon }], i): HotParticipant => {
      const person: HotParticipant = { sourceId: p.sourceId, name, kind: p.kind };
      if (p.kind === "editorial" && i < HOT_FACE_LIMIT) {
        person.iconUrl = proxiedImage(icon, "avatar");
        const srcSet = proxiedImageSet(icon, "avatar");
        if (srcSet) person.iconSrcSet = srcSet;
      }
      return person;
    });
  };
}

// Per-round history contains numbers and times only. The card and detail use the same closed
// interval and always append the currently readable entry, outside the shared history cache.
const rankingHistory = cachedByKey((r: HotRanking) => String(r.id), queryRankingHistory, {
  freshMs: 3600_000, maxStaleMs: 3600_000, maxKeys: 1, requireListen: true,
});

const asPoint = (r: HeatReading): HeatPoint => ({ hour: r.hour.toISOString(), heat: r.heat, participants: r.participants });

function heatHistory(hours: HeatReading[], ranked: RankedReading[], from: number, end: Date, current?: HotEntry): HeatPoint[] {
  const readings: HeatReading[] = ranked.filter(p => +p.hour >= from && p.hour <= end);
  if (current) readings.push({ hour: end, heat: current.heat, participants: current.participantCount });
  // An hourly job and a ranking published seconds into that minute are one observation.
  // Keep every real publication, even when two of them share a minute.
  let i = 0;
  for (const point of hours) {
    const t = +point.hour;
    if (t < from || t > +end || (current && +end < t + 60_000)) continue;
    while (i < ranked.length && +ranked[i]!.until <= t) i++;
    if (i < ranked.length && +ranked[i]!.hour < t + 60_000) continue;
    readings.push(point);
  }
  return readings.sort((a, b) => +a.hour - +b.hour).map(asPoint);
}

export async function storyHeat(storyId: number, now: Date, knownRanking?: HotRanking) {
  const ranking = knownRanking ?? await latestHotRanking();
  const current = ranking?.entries.find(e => e.storyId === storyId);
  const end = ranking && current ? new Date(ranking.computedAt) : now;
  const from = +end - HEAT_HISTORY_MS;
  const [hourly, prior] = await Promise.all([
    hourlyHeat([storyId], new Date(from), now),
    ranking && rankingHistory(ranking),
  ]);
  const hours = hourly.get(storyId) ?? [];
  return {
    ranking,
    heat: (await heatSeries(storyId, now, hours)).map(asPoint),
    history: heatHistory(hours, prior?.get(storyId) ?? [], from, end, current),
  };
}

const SPARK_HOURS = 24;

/** The original 25 hourly slots and the published readings for the same entries, in one batch. */
export async function sparklines(ranking: HotRanking, entries = ranking.entries) {
  const at = new Date(ranking.computedAt);
  const from = +at - SPARK_HOURS * 3600_000;
  const start = Math.floor(from / 3600_000) * 3600_000;
  const [hourly, prior] = await Promise.all([
    hourlyHeat(entries.map(e => e.storyId), new Date(start), at),
    rankingHistory(ranking),
  ]);
  return new Map(entries.map(e => {
    const hours = hourly.get(e.storyId) ?? [];
    const spark = Array<number | null>(SPARK_HOURS + 1).fill(null);
    for (const h of hours) spark[(+h.hour - start) / 3600_000] = h.heat;
    return [e.storyId, { spark, heatHistory: heatHistory(hours, prior.get(e.storyId) ?? [], from, at, e) }];
  }));
}

/** Home "current hot" strip: 3–5 entries from the same ranking, hidden when there are fewer than 3. */
export async function loadHotStrip(): Promise<HotStripEntry[] | null> {
  const ranking = await latestHotRanking();
  if (!ranking || ranking.entries.length < 3) return null;
  const entries = ranking.entries.slice(0, 5);
  const [participants, sparks] = await Promise.all([rankingParticipants(ranking), sparklines(ranking, entries)]);
  return entries.map((e) => ({
    computedAt: ranking.computedAt,
    heatHistory: sparks.get(e.storyId)!.heatHistory,
    rank: e.rank,
    title: e.title,
    heat: e.heat,
    trend: e.trend,
    storyPublicId: e.storyPublicId,
    itemId: e.representativeItemId,
    participants: participants(e),
    participantCount: e.participantCount,
  }));
}
