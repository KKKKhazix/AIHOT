// What the site tells readers about an event (the hot list and the event page), by the rule the digest is
// written by (events/digest.ts): its listed evidence. A digest stands while its saved evidence remains
// public and unchanged; the latest development is the newest listed evidence.
import { isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";
import { cachedByKey } from "../lib/cache.ts";
import { sql } from "../db.ts";
import { pickRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeIdentity } from "./representative.ts";
import { compositeCondition, evidenceCondition, listedCondition, storyReportCondition } from "./scope.ts";
import { digestInputsHashMatches, digestReports } from "./story-evidence.ts";

export interface StoryText {
  digest: string | null;
  digestPublishedAt: Date | null;
  digestUpdatedAt: Date | null;
  /** A saved event summary still supported verbatim by a current public report. */
  summary: string | null;
  /** Its title, link and time come from the one report. */
  latest: { id: string; title: string; at: Date } | null;
}

export async function storyTexts(storyIds: number[], now?: Date): Promise<Map<number, StoryText>> {
  if (storyIds.length === 1 && !now) {
    const id = storyIds[0]!;
    const text = await singleText(id);
    return text ? new Map([[id, text]]) : new Map();
  }
  return readTexts(storyIds, now ?? new Date());
}

const singleText = cachedByKey((id: number) => String(id), async (id) => (await readTexts([id], new Date())).get(id), {
  freshMs: 60_000, maxStaleMs: 120_000, maxKeys: 500, listenHealthy: isCacheNotifyConnected, requireListen: true,
});

registerLocalCacheInvalidator((scope) => {
  if (matchesCacheScope(scope, ["hot", "lists"])) {
    singleText.clear();
  }
});

async function readTexts(storyIds: number[], now: Date): Promise<Map<number, StoryText>> {
  if (storyIds.length === 0) return new Map();
  const rows = await sql<{ id: number; digest: string | null; digest_updated_at: Date | null; first_digest_at: Date | null; digest_version: number | null; article_ids: string[] | null; inputs_hash: string | null; current: boolean; summary: string | null; latest_id: string | null; latest_title: string; latest_at: Date }[]>`
    SELECT st.id, st.digest, st.digest_updated_at, st.digest_version, saved.article_ids, saved.inputs_hash,
      (SELECT created_at FROM story_digests WHERE story_id = st.id ORDER BY version LIMIT 1) AS first_digest_at,
      CASE WHEN EXISTS (
        SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
        WHERE f.story_id = st.id AND p.summary = st.summary AND ${evidenceCondition()} AND ${listedCondition(now)}
      ) THEN st.summary END AS summary,
      coalesce(st.digest = saved.digest, false) AND NOT EXISTS (
        SELECT 1 FROM unnest(saved.article_ids) AS input(article_id)
        WHERE NOT EXISTS (SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
          WHERE f.story_id = st.id AND p.article_id = input.article_id AND ${evidenceCondition()} AND ${listedCondition(now)})
      ) AS current,
      latest.id AS latest_id, latest.title AS latest_title, latest.at AS latest_at
    FROM stories st LEFT JOIN LATERAL (
      SELECT article_ids, inputs_hash, digest FROM story_digests
      WHERE story_id = st.id AND (st.digest_version IS NULL OR version = st.digest_version)
      ORDER BY version DESC LIMIT 1
    ) saved ON true LEFT JOIN LATERAL (
      SELECT p.article_id AS id, p.title, coalesce(p.published_at, p.discovered_at) AS at
      FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${listedCondition(now)}
      ORDER BY coalesce(p.published_at, p.discovered_at) DESC, p.article_id LIMIT 1
    ) latest ON true
    WHERE st.id = ANY(${storyIds}::bigint[])`;
  const reports = await digestReports(sql, rows.filter((r) => r.current && r.digest && r.inputs_hash).map((r) => Number(r.id)), now);
  const byStory = Map.groupBy(reports, (p) => Number(p.story_id));
  return new Map(rows.map((r) => {
    // New reports may extend an event without changing the evidence behind its saved digest.
    const saved = new Set(r.article_ids ?? []);
    const current = r.current && saved.size > 0 && !!r.inputs_hash
      && digestInputsHashMatches((byStory.get(Number(r.id)) ?? []).filter((p) => saved.has(p.id)), r.inputs_hash, r.digest_version);
    return [Number(r.id), {
      digest: current ? r.digest : null,
      digestPublishedAt: current ? r.first_digest_at : null,
      digestUpdatedAt: current ? r.digest_updated_at : null,
      summary: r.summary,
      latest: r.latest_id ? { id: r.latest_id, title: r.latest_title, at: r.latest_at } : null,
    }];
  }));
}

/**
 * For stories without a current digest or summary, resolves the fallback excerpt summary
 * (first development's representative report summary) matching loadStoryDetail/storyHeading.
 */
export async function storyOriginSummaries(storyIds: number[], now = new Date()): Promise<Map<number, string>> {
  if (storyIds.length === 0) return new Map();
  type Row = RepresentativeIdentity & {
    story_id: number;
    fact_id: number;
    id: string;
    summary: string | null;
    selected: boolean;
    body_mode: "full" | "summary";
    score: number | null;
    timeline_at: Date;
    at: Date;
    role: string;
  };
  const rows = await sql<Row[]>`
    SELECT DISTINCT ON (f.story_id, p.article_id) f.story_id, f.id AS fact_id, p.article_id AS id, p.summary, p.selected,
      p.body_mode, p.score, p.timeline_at, coalesce(p.published_at, p.discovered_at) AS at,
      CASE WHEN ${compositeCondition()} THEN 'mention' ELSE fa.role END AS role, ${REPRESENTATIVE_COLUMNS}
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = ANY(${storyIds}::bigint[]) AND ${storyReportCondition(now)}
    ORDER BY f.story_id, p.article_id, (fa.role = 'primary') DESC, (fa.role <> 'mention') DESC, f.id`;
  const byStory = Map.groupBy(rows.filter((r) => r.role !== "mention"), (r) => Number(r.story_id));
  const out = new Map<number, string>();
  for (const [storyId, reports] of byStory) {
    const byFact = Map.groupBy(reports, (r) => Number(r.fact_id));
    let earliestAt = Infinity;
    let originSummary: string | null = null;
    for (const members of byFact.values()) {
      const first = members.reduce((m, r) => (r.at < m ? r.at : m), members[0]!.at).getTime();
      if (first <= earliestAt) {
        const selected = members.filter((r) => r.selected);
        const rep = pickRepresentative(selected.length ? selected : members);
        earliestAt = first;
        originSummary = rep.summary;
      }
    }
    if (originSummary) out.set(storyId, originSummary);
  }
  return out;
}
