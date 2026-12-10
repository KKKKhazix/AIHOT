// Selected candidates waiting for a news identity: one reader-impact view for alerts and the admin.
import type { AdminRuns, BeforeJson } from "@aihot/contracts/admin";
import { sql } from "../db.ts";
import { alreadyAutoReleased } from "../providers/receipts.ts";

export const GROUPING_WARN_AFTER_MS = 10 * 60_000;
type WaitingNews = Omit<BeforeJson<AdminRuns>["grouping"]["items"][number], "since"> & { since: Date };

export async function waitingSelectedNews(): Promise<WaitingNews[]> {
  const rows = await sql<Array<Omit<WaitingNews, "recovery"> & { receipt_status: string | null; released: boolean }>>`
    SELECT p.article_id AS "articleId", p.title,
           -- Waiting since it became a candidate, its last revision or an admin's regroup request (requestRegroup's job).
           greatest(coalesce(p.selected_ready_at, p.discovered_at), revision.created_at) AS since,
           a.grouping_status = 'failed' AS failed, a.grouping_receipt_id AS "receiptId", a.grouping_error AS error,
           r.status AS receipt_status,
           ${alreadyAutoReleased} AS released
    FROM publications p JOIN articles a ON a.id = p.article_id LEFT JOIN receipts r ON r.id = a.grouping_receipt_id
    LEFT JOIN article_revisions revision ON revision.article_id = a.id AND revision.revision = a.revision
    WHERE p.selection_candidate AND p.eligible AND p.visibility = 'public' AND a.grouping_status <> 'complete'
    UNION ALL
    -- Brand-new analyzed editorial selection candidates awaiting single-publish grouping (before a publications row exists).
    SELECT a.id AS "articleId", coalesce(nullif(trim(o.fields->>'title'), ''), nullif(trim(an.title_zh), ''), a.title) AS title,
           greatest(coalesce(an.created_at, a.discovered_at), revision.created_at) AS since,
           a.grouping_status = 'failed' AS failed, a.grouping_receipt_id AS "receiptId", a.grouping_error AS error,
           r.status AS receipt_status,
           ${alreadyAutoReleased} AS released
    FROM articles a
    JOIN sources s ON s.id = a.source_id
    JOIN LATERAL (
      SELECT relevance, selected, title_zh, created_at, output FROM analyses x
      WHERE x.article_id = a.id ORDER BY input_revision DESC, id DESC LIMIT 1
    ) an ON true
    LEFT JOIN editorial_overrides o ON o.article_id = a.id
    LEFT JOIN receipts r ON r.id = a.grouping_receipt_id
    LEFT JOIN article_revisions revision ON revision.article_id = a.id AND revision.revision = a.revision
    WHERE a.grouping_status <> 'complete' AND a.processing_state = 'analyzed'
      AND s.participation_mode = 'editorial' AND s.tier <> 'EXCLUDE_MP'
      AND an.relevance = 'pass' AND an.selected
      AND (NOT a.backfill OR a.published_at IS NOT NULL)
      AND coalesce(o.visibility, 'public') = 'public'
      AND coalesce(o.fields->>'selected', 'true') <> 'false'
      AND NOT coalesce((an.output->>'withdrawn')::boolean, false)
      AND NOT EXISTS (SELECT 1 FROM publications p WHERE p.article_id = a.id)
    ORDER BY since, "articleId"`;
  if (!rows.length) return [];
  const jobs = await sql<{ id: string; manual: Date | null; running: boolean }[]>`
    SELECT data->>'articleId' AS id, max(created_on) FILTER (WHERE singleton_key LIKE 'manual:group:%') AS manual,
           bool_or(state IN ('created', 'retry', 'active')) AS running
    FROM pgboss.job WHERE name IN ('events.group','events.group-signal') AND data->>'articleId' = ANY(${rows.map(r => r.articleId)}::text[])
    GROUP BY data->>'articleId'`;
  const byArticle = new Map(jobs.map(job => [job.id, job]));
  return rows.map<WaitingNews>(({ receipt_status, released, ...row }) => {
    const job = byArticle.get(row.articleId);
    return { ...row, since: job?.manual && job.manual > row.since ? job.manual : row.since,
      recovery: receipt_status === "unknown" ? (released ? "manual" : "receipt")
        : !row.failed || job?.running || receipt_status === "pending" ? "automatic" : "manual" };
  }).sort((a, b) => a.since.getTime() - b.since.getTime() || a.articleId.localeCompare(b.articleId));
}

export function groupingOverview(items: WaitingNews[], now = Date.now()): BeforeJson<AdminRuns>["grouping"] {
  return {
    waiting: items.length,
    needsAttention: items.filter((item) => now - item.since.getTime() >= GROUPING_WARN_AFTER_MS).length,
    items: items.slice(0, 30),
  };
}
