// Duplicate reports of one news fact ("另外 N 家也报道了"). Members must pass the same visibility, pool
// eligibility and parent-page filters as the card they open under.
import { isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";
import { cachedByKey } from "../lib/cache.ts";
import type { CategoryKey, ChannelKey } from "@aihot/contracts/taxonomy";
import type { GroupReportsResponse } from "@aihot/contracts/site";
import { sql } from "../db.ts";
import { categoryCondition, channelCondition, tagCondition } from "./items.ts";
import { evidenceCondition, listedCondition } from "./scope.ts";
import { publicSourceName } from "./rules.ts";

export interface GroupReportsQuery {
  factPublicId: string;
  /** The event's other facts folded into the same timeline row (GroupInfo.alsoFactIds): their reports come along. */
  also?: string[];
  channel: ChannelKey;
  category: CategoryKey | null;
  tag: string | null;
}

/** A fact has a few dozen reports at most; the cap only bounds an odd one. */
const MAX_REPORTS = 100;
/** A row folds a handful of facts; more than this is not a row's list. */
export const MAX_ALSO_FACTS = 20;

/** The public reports of the fact (and of the facts folded with it) under the filters, newest first; null when there are none. */
export async function loadGroupReports(q: GroupReportsQuery, now?: Date): Promise<GroupReportsResponse | null> {
  return now ? read(q, now) : current(q);
}

const current = cachedByKey((id: GroupReportsQuery) => JSON.stringify([id.factPublicId, id.also ?? [], id.channel, id.category, id.tag]), (id) => read(id, new Date()), {
  freshMs: 60_000, maxStaleMs: 120_000, maxKeys: 500, listenHealthy: isCacheNotifyConnected, requireListen: true,
});

registerLocalCacheInvalidator((scope) => {
  if (matchesCacheScope(scope, ["lists"])) {
    current.clear();
  }
});

async function read(q: GroupReportsQuery, now: Date): Promise<GroupReportsResponse | null> {
  const members = await sql<{ id: string; title: string; timeline_at: Date; url: string; source_id: string; source_name: string }[]>`
    SELECT DISTINCT p.article_id AS id, p.title, p.timeline_at, p.url, s.id AS source_id, s.name AS source_name
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.public_id IN ${sql([q.factPublicId, ...(q.also ?? [])])} AND ${evidenceCondition()} AND ${listedCondition(now)}
      ${channelCondition(q.channel)} ${categoryCondition(q.category)} ${tagCondition(q.tag)}
    ORDER BY p.timeline_at DESC, p.article_id ASC
    LIMIT ${MAX_REPORTS}`;
  if (members.length === 0) return null;
  return {
    factId: q.factPublicId,
    reports: members.map((m) => ({
      id: m.id,
      title: m.title,
      source: { id: m.source_id, name: publicSourceName(m.source_name) },
      timelineAt: m.timeline_at.toISOString(),
      originalUrl: m.url,
    })),
  };
}
