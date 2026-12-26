// Cron-style schedules (Asia/Shanghai), the engine's and then the site's modules'. Runs inside the
// single worker's EventLoopScheduler; high-frequency ticks throttle idle job_runs heartbeats to 1h.
import { collectionEnabled } from "@aihot/backend/config";
import { newContentSince } from "@aihot/backend/operations/new-content";
import type { PgBoss } from "pg-boss";
import { startScheduler, type SchedulerHandle } from "@aihot/backend/jobs/scheduler";
import { serverModules, type Scheduled } from "@aihot/backend/modules";
import { sweepUnprocessed } from "@aihot/backend/jobs/content";
import { publishDelayedUngrouped } from "@aihot/backend/jobs/events";
import { translatePending } from "@aihot/backend/editorial/translate";
import { translateEnglish } from "@aihot/backend/editorial/english";
import { ENGLISH } from "@aihot/contracts/english";
import { adaptIntervals, scheduleDueSources } from "@aihot/backend/sources/collect";
import { followXRenames } from "@aihot/backend/sources/x-renames";
import { refreshSourceIcons } from "@aihot/backend/sources/icons";
import { computeHotRanking, snapshotHeat } from "@aihot/backend/events/hot";
import { linkRelatedStories } from "@aihot/backend/events/related";
import { composeDueReports } from "@aihot/backend/reports/compose";
import { pushDueReports, reportPushConfigured } from "@aihot/backend/notify/reports";
import { feishuBusyUntil } from "@aihot/backend/notify/feishu";
import { dailyRetention } from "@aihot/backend/operations/retention";
import { submitIndexNow } from "@aihot/backend/operations/indexnow";
import { submitBaiduPush } from "@aihot/backend/operations/baidu-push";
import { checkAlerts, sendDigest } from "@aihot/backend/operations/alerts";
import { recoverStaleWork } from "@aihot/backend/operations/recover";
import { forwardPendingFeedback } from "@aihot/backend/operations/feedback";
import { backupConfigured, runBackup } from "@aihot/backend/operations/backup";
import { sendWeekly } from "@aihot/backend/operations/reports";

const QUIET_HEARTBEAT_MS = 3600_000;

const asRecord = (value: unknown): Record<string, any> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};

export const ENGINE_SCHEDULES: Scheduled[] = [
  {
    name: "content.sweep", cron: "*/5 * * * *",
    run: async () => ({ ...(await sweepUnprocessed()), published: newContentSince ? 0 : await publishDelayedUngrouped(2) }),
    quietHeartbeatMs: QUIET_HEARTBEAT_MS,
    hasWork: (r) => Number(asRecord(r).enqueued ?? 0) > 0 || Number(asRecord(r).published ?? 0) > 0,
  },
  // Full-text translations of newly selected items (model calls; off with MODEL_CALLS_ENABLED=false).
  { name: "content.translate", cron: "*/5 * * * *", run: () => translatePending(), quietHeartbeatMs: QUIET_HEARTBEAT_MS, hasWork: (r) => (asRecord(r).done?.length ?? 0) > 0 || Number(asRecord(r).quotes ?? 0) > 0 },
  // English for what the site shows in Chinese, on a site with an English edition (model calls, as above).
  { name: "content.english", cron: "2-59/5 * * * *", run: () => translateEnglish(), when: () => ENGLISH !== null, quietHeartbeatMs: QUIET_HEARTBEAT_MS, hasWork: (r) => Number(asRecord(r).stored ?? 0) > 0 || Number(asRecord(r).failed ?? 0) > 0 || Number(asRecord(r).calls ?? 0) > 0 },
  { name: "hot.rank", cron: "*/5 * * * *", run: () => computeHotRanking(), quietHeartbeatMs: QUIET_HEARTBEAT_MS, hasWork: (r) => Boolean(asRecord(r).changed) },
  { name: "hot.snapshot", cron: "2 * * * *", run: () => snapshotHeat() },
  { name: "stories.links", cron: "12 * * * *", run: linkRelatedStories },
  // Every issue that is due and not written yet, each from its edition time (site/site.ts EDITION_TIMES)
  // at the next half hour; a missed or failed one at the next run.
  { name: "reports.compose", cron: "0,30 * * * *", missed: "once", run: () => composeDueReports() },
  // Checked when the job actually runs, which can be later than scheduled: Feishu refuses custom-bot sends then.
  { name: "reports.notify", cron: "*/5 * * * *", run: async () => (feishuBusyUntil(new Date()) ? {} : pushDueReports()), when: reportPushConfigured, quietHeartbeatMs: QUIET_HEARTBEAT_MS, hasWork: (r) => Object.keys(asRecord(r)).length > 0 },
  // The deletions the privacy notice promises, once their retention periods are over.
  { name: "ops.retention", cron: "30 3 * * *", missed: "once", run: () => dailyRetention() },
  // IndexNow for added, changed and removed discovery URLs, hourly so a new story or report reaches Bing,
  // and the AI answers that search it, within the hour (off unless INDEXNOW_SUBMIT_ENABLED).
  { name: "seo.indexnow", cron: "50 * * * *", missed: "once", run: () => submitIndexNow() },
  // Baidu's push for URLs new since the last run, within its daily quota (off unless BAIDU_PUSH_ENABLED).
  { name: "seo.baidu-push", cron: "55 * * * *", missed: "once", run: () => submitBaiduPush() },
  // Work a stopped process left half way becomes visible, and unknown paid requests get their one
  // automatic release; ops.alerts runs in parallel and sees the result by its next run at the latest.
  {
    name: "ops.recover", cron: "*/10 * * * *", run: () => recoverStaleWork(), quietHeartbeatMs: QUIET_HEARTBEAT_MS,
    hasWork: (r) => {
      const o = asRecord(r);
      return Number(o.runs?.jobs ?? 0) > 0 || Number(o.runs?.fetches ?? 0) > 0
        || Number(o.receipts ?? 0) > 0
        || Number(o.released?.released ?? 0) > 0 || Number(o.released?.requeued ?? 0) > 0
        || Number(o.jobs ?? 0) > 0
        || Number(o.grouping?.enqueued ?? 0) > 0 || Number(o.grouping?.published ?? 0) > 0
        || Number(o.deliveries?.unknown ?? 0) > 0 || Number(o.deliveries?.failed ?? 0) > 0;
    },
  },
  { name: "ops.alerts", cron: "3-59/10 * * * *", run: () => checkAlerts(), quietHeartbeatMs: QUIET_HEARTBEAT_MS, hasWork: (r) => (asRecord(r).sent?.length ?? 0) > 0 },
  // One message with other follow-ups and their actual impact (nothing when there are none).
  { name: "ops.digest", cron: "0 9 * * *", missed: "once", run: () => sendDigest() },
  // What changed in the week and what the agents did, in one message (nothing when there is neither).
  { name: "ops.weekly", cron: "0 9 * * 1", missed: "once", run: () => sendWeekly() },
  // Feedback that did not reach the internal Feishu chat when it was sent (off with FEISHU_INTERNAL_ENABLED).
  { name: "feedback.forward", cron: "*/10 * * * *", run: () => forwardPendingFeedback(), quietHeartbeatMs: QUIET_HEARTBEAT_MS, hasWork: (r) => Number(asRecord(r).sent ?? 0) > 0 || Number(asRecord(r).failed ?? 0) > 0 },
  { name: "ops.backup", cron: "10 4 * * *", missed: "once", run: () => runBackup(), when: backupConfigured },
  { name: "sources.schedule", cron: "* * * * *", run: () => scheduleDueSources(), when: collectionEnabled, quietHeartbeatMs: QUIET_HEARTBEAT_MS, hasWork: (r) => Number(asRecord(r).enqueued ?? 0) > 0 || Number(asRecord(r).shards ?? 0) > 0 },
  { name: "sources.adapt-intervals", cron: "25 4 * * *", missed: "once", run: adaptIntervals, when: collectionEnabled },
  // X accounts quiet for three days: checked weekly so a renamed one is followed to its new handle (SocialData, paid per lookup).
  { name: "sources.x-renames", cron: "55 4 * * 1", missed: "once", run: () => followXRenames(), when: collectionEnabled },
  // Icons are read from the sources' own sites, so they stop with collection.
  { name: "sources.icons", cron: "40 4 * * *", missed: "once", run: () => refreshSourceIcons(), when: collectionEnabled },
];

const newContentSchedules = new Set(["sources.schedule", "content.sweep", "ops.recover", "reports.compose"]);

export async function registerSchedules(boss: PgBoss, opts?: { autoTick?: boolean }): Promise<SchedulerHandle> {
  const configured = newContentSince ? ENGINE_SCHEDULES.filter(s => newContentSchedules.has(s.name))
    : [...ENGINE_SCHEDULES, ...serverModules().flatMap((m) => m.schedules ?? [])];
  const schedules = configured.filter((s) => s.when?.() ?? true);
  return startScheduler(boss, schedules, { autoTick: opts?.autoTick });
}
