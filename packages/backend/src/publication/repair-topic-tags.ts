// Idempotent repair for already published reports. Repair internal tags and derived search terms only.
// Never re-run analysis, move seats, or replay the editorial ledger and delivery hooks.
import { audit } from "../audit.ts";
import { sql } from "../db.ts";
import { notifyPublicCache } from "../lib/cache-notify.ts";
import { compositeCondition, listedCondition, ownFactEvidenceCondition } from "./scope.ts";
import { publicationSearchText } from "./search-text.ts";
import { projectTopicTags, type TopicEvidence } from "./topic-subjects.ts";
import { needsSubjectFilter, previousSearchTags, searchTags } from "./topics.ts";

export async function repairTopicTags({ apply = false, now = new Date(), ids }: { apply?: boolean; now?: Date; ids?: string[] } = {}) {
  const result = { scanned: 0, proposed: 0, written: 0, conflicts: 0 };
  let cursor = "";
  for (;;) {
    const rows = await sql<(TopicEvidence & { id: string; revision: number; source: string; summary: string | null; subjects: string[]; search_text: string; direct: string | null })[]>`
      SELECT p.article_id AS id, p.revision, p.title, p.original_title AS "originalTitle", p.tags,
        s.name AS source, p.summary, p.search_text, ps.direct, coalesce(a.subjects, ARRAY[]::text[]) AS subjects,
        s.owner_entity_id AS owner, p.first_party AS "firstParty", f.subject AS "factSubject", o.fields->'tags' AS "manualTags"
      FROM publications p JOIN sources s ON s.id = p.source_id
      LEFT JOIN pool_search ps ON ps.article_id = p.article_id
      LEFT JOIN analyses a ON a.id = p.analysis_id
      LEFT JOIN editorial_overrides o ON o.article_id = p.article_id
      LEFT JOIN facts f ON f.id = p.fact_id AND ${ownFactEvidenceCondition()}
      WHERE ${listedCondition(now)} AND NOT ${compositeCondition()} AND p.article_id > ${cursor}
        AND ${ids ? sql`p.article_id = ANY(${ids}::text[])` : sql`true`}
      ORDER BY p.article_id LIMIT 500`;
    if (!rows.length) return result;
    cursor = rows.at(-1)!.id;
    result.scanned += rows.length;
    const changes = rows.flatMap(row => {
      const tags = projectTopicTags(row);
      const searchOnly = tags === row.tags;
      if (searchOnly && (Array.isArray(row.manualTags) || !row.subjects.length || !needsSubjectFilter(tags))) return [];
      const evidence = { title: row.title ?? "", originalTitle: row.originalTitle, tags };
      const kept = searchTags(evidence);
      const subjects = row.subjects.filter(id => kept.includes("entity:" + id));
      if (searchOnly && subjects.length === row.subjects.length) return [];
      const search = publicationSearchText({ ...row, tags });
      // Only rewrite exact historical projections (all subjects, then company-filtered
      // subjects). The publication and pool may be at different versions.
      let previous = row.search_text;
      if (searchOnly) {
        const oldTags = previousSearchTags(evidence);
        const base = publicationSearchText({ ...row, subjects: [] });
        const legacy = new Set([row.subjects, row.subjects.filter(id => oldTags.includes("entity:" + id))]
          .map(ids => [base, ...ids].join(" ").toLowerCase()).filter(text => text !== search));
        const stalePool = row.direct !== null && legacy.has(row.direct);
        if (!legacy.has(row.search_text) && !(row.search_text === search && stalePool)) return [];
        if (stalePool) previous = row.direct!;
      }
      return [{ row, tags, search, previous, subjects, searchOnly }];
    });
    result.proposed += changes.length;
    if (!apply || !changes.length) continue;
    await sql.begin(async tx => {
      let written = 0;
      for (const { row, tags, search, previous, subjects, searchOnly } of changes) {
        const updated = await tx`UPDATE publications AS p SET tags = ${tags}, search_text = ${search}, revision = p.revision + ${searchOnly ? 0 : 1}, updated_at = now()
          WHERE p.article_id = ${row.id} AND p.revision = ${row.revision} AND p.tags = ${row.tags} AND p.search_text = ${row.search_text} AND ${listedCondition(now)}`;
        if (!updated.count) continue;
        if (row.direct === previous && search !== previous) {
          await tx`UPDATE pool_search SET direct = ${search} WHERE article_id = ${row.id} AND direct = ${previous}`;
        }
        if (searchOnly) await audit("ops-script", "topic.repair", "content:" + row.id, "移除搜索中误收的主体", row.subjects, subjects, { db: tx });
        else await audit("ops-script", "topic.repair", "content:" + row.id, "校正公开报道的主题归属", row.tags, tags, { db: tx });
        await notifyPublicCache(`article:${row.id}`, tx);
        written++;
      }
      result.written += written;
      result.conflicts += changes.length - written;
      if (written) await notifyPublicCache("lists", tx);
    });
  }
}
