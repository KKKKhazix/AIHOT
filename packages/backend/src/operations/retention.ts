// Daily housekeeping: expired leases, old run history, events the hub took, feedback screenshots left behind,
// derived caches, aged-out recall vectors, and raw provider payloads on settled receipts past their review
// window (keeping every receipt row, logical key, request summary, usage and attempt ledger intact), plus the
// site's modules' own periods (their server.ts retention).
import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { config } from "../config.ts";
import { inBatches, sql } from "../db.ts";
import { pruneStoryHeatHourly } from "../events/hot.ts";
import { pruneGroupingDecisions } from "../events/related.ts";
import { compactSentDeliveryPayloads } from "../notify/deliver.ts";
import { READING_DAYS, RECALL_DAYS } from "../events/recall.ts";
import { expireFeedbackBans, feedbackScreenshotsDir, pruneFeedbackSubmissionState, screenshotsForwarded } from "./feedback.ts";
import { serverModules } from "../modules.ts";
import { pruneAcceptedAgentEvents } from "../notify/agent.ts";
import { pruneExpiredEmbeddings } from "../providers/embeddings.ts";
import { pruneExpiredMediaRevocations } from "../media/revocations.ts";
import { pruneCompletedReceiptResponses } from "../providers/receipts.ts";

const DAY_MS = 86_400_000;
/** Proxied images and share cards are derived disk caches behind the CDN; older items rebuild on demand. */
const DERIVED_CACHE_DAYS = 7;
/** Settled receipts keep raw provider payloads for a month of review before compacting to a marker. */
const RECEIPT_PAYLOAD_DAYS = 30;

/** Removes files under `dir` last written more than `maxAgeMs` ago. */
async function removeOlderThan(dir: string, maxAgeMs: number, now: number): Promise<number> {
  let removed = 0;
  const walk = async (d: string): Promise<void> => {
    const entries = await readdir(d, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        await walk(p);
        continue;
      }
      const info = await stat(p).catch(() => null);
      if (info && now - info.mtimeMs > maxAgeMs) {
        await unlink(p).catch(() => {});
        removed += 1;
      }
    }
  };
  await walk(dir);
  return removed;
}

export async function pruneOperationalData(now: Date) {
  // The modules' periods first (their aggregates before their deletions, as the engine's).
  const modules: Record<string, unknown> = {};
  for (const m of serverModules()) if (m.retention) Object.assign(modules, await m.retention(now));
  const leases = await sql`DELETE FROM delivery_leases WHERE expires_at < ${now}`;
  const expiredFeedbackBans = await sql.begin(tx => expireFeedbackBans(tx, now));
  const expiredFeedbackState = await pruneFeedbackSubmissionState(now);
  // Scheduled-task history: 30 days (failures 90) is enough for the runs view.
  const monthMs = 30 * DAY_MS;
  const monthAgo = new Date(+now - monthMs);
  const quarterAgo = new Date(+now - 90 * DAY_MS);
  const deletedJobRuns = await inBatches(5000, limit => sql`DELETE FROM job_runs WHERE id IN (
    SELECT id FROM job_runs WHERE status <> 'running' AND started_at < ${monthAgo}
      AND (status <> 'failed' OR started_at < ${quarterAgo}) LIMIT ${limit} FOR UPDATE)`);
  const deletedFetchRuns = await inBatches(5000, limit => sql`DELETE FROM fetch_runs WHERE id IN (
    SELECT f.id FROM fetch_runs f WHERE f.status <> 'running' AND f.started_at < ${quarterAgo}
      AND EXISTS (SELECT 1 FROM fetch_runs newer WHERE newer.source_id = f.source_id
        AND (newer.started_at, newer.id) > (f.started_at, f.id)) LIMIT ${limit} FOR UPDATE OF f)`);
  const deletedIngestEvents = await inBatches(5000, limit => sql`DELETE FROM ingest_events WHERE id IN (
    SELECT id FROM ingest_events WHERE created_at < ${quarterAgo} LIMIT ${limit} FOR UPDATE)`);
  const deletedStoryHeat = await pruneStoryHeatHourly(monthAgo);
  const deletedGroupingDecisions = await pruneGroupingDecisions(quarterAgo);
  const compactedDeliveryPayloads = await compactSentDeliveryPayloads(new Date(+now - 60 * DAY_MS));
  const derivedCacheMs = DERIVED_CACHE_DAYS * DAY_MS;
  // Events the hub took (notify/agent.ts): their readers look back a day (handoff counts) or a week (Token
  // 羊毛's effectiveness). Undelivered ones stay for their retries. An agent-only problem still open after
  // the month is handed over once more, which is wanted.
  const deletedAgentEvents = await pruneAcceptedAgentEvents(new Date(now.getTime() - monthMs));
  // Feedback screenshots that only wait to be forwarded (the database then keeps just the Feishu image
  // key). The forwarding sweep gives up after a week; anything older is removed, whether or not
  // forwarding ever ran for it. Without the internal chat they are the screenshots themselves and stay.
  const deletedScreenshots = screenshotsForwarded() ? await removeOlderThan(feedbackScreenshotsDir(), 8 * DAY_MS, now.getTime()) : 0;
  // Derived caches (proxied images, share cards and posters) are rebuilt on demand.
  const prunedCache = (await removeOlderThan(path.join(config.dataDir, "imgcache"), derivedCacheMs, now.getTime())) + (await removeOlderThan(path.join(config.dataDir, "ogcache"), derivedCacheMs, now.getTime()));
  const prunedMediaRevocations = await pruneExpiredMediaRevocations(now);
  const prunedReceiptPayloads = await pruneCompletedReceiptResponses(new Date(now.getTime() - RECEIPT_PAYLOAD_DAYS * DAY_MS));
  // Keep 65 days of editorial article vectors (60d active/reading window + 5d buffer) and prune any legacy kind='fact' rows.
  const prunedEmbeddings = await pruneExpiredEmbeddings({
    candidateBefore: new Date(now.getTime() - (RECALL_DAYS + 5) * DAY_MS),
    selectedBefore: new Date(now.getTime() - (READING_DAYS + 5) * DAY_MS),
  });
  return {
    ...modules,
    deletedLeases: leases.count,
    expiredFeedbackBans,
    expiredFeedbackState,
    deletedJobRuns,
    deletedFetchRuns,
    deletedIngestEvents,
    deletedStoryHeat,
    deletedGroupingDecisions,
    compactedDeliveryPayloads,
    deletedAgentEvents,
    deletedScreenshots,
    prunedCache,
    prunedMediaRevocations,
    prunedReceiptPayloads,
    prunedEmbeddings,
  };
}
