// Cron-style schedules (Asia/Shanghai), the engine's and then the site's modules'. Each run is recorded in
// job_runs; missed slots run once.
import { collectionEnabled } from "@aihot/backend/config";
import { BEIJING_TIMEZONE } from "@aihot/contracts/time";
import type { PgBoss } from "pg-boss";
import { ensureQueue, recordRun } from "@aihot/backend/jobs/queue";
import { serverModules, type Scheduled } from "@aihot/backend/modules";
import { sweepUnprocessed } from "@aihot/backend/jobs/content";
import { translatePending } from "@aihot/backend/editorial/translate";
import { translateEnglish } from "@aihot/backend/editorial/english";
import { ENGLISH } from "@aihot/contracts/english";
import { adaptIntervals, scheduleDueSources } from "@aihot/backend/sources/collect";
import { scheduleMpReconcile } from "@aihot/backend/sources/mp";
import { followXRenames } from "@aihot/backend/sources/x-renames";
import { dajialaConfigured } from "@aihot/backend/providers/dajiala";
import { refreshSourceIcons } from "@aihot/backend/sources/icons";
import { computeHotRanking, snapshotHeat } from "@aihot/backend/events/hot";
import { linkRelatedStories } from "@aihot/backend/events/consolidate";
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
import { sourceHealthWeekly } from "@aihot/backend/operations/reports";

const ENGINE_SCHEDULES: Scheduled[] = [
  { name: "content.sweep", cron: "*/5 * * * *", run: sweepUnprocessed },
  // Full-text translations of newly selected items (model calls; off with MODEL_CALLS_ENABLED=false).
  { name: "content.translate", cron: "*/5 * * * *", run: () => translatePending() },
  // English for what the site shows in Chinese, on a site with an English edition (model calls, as above).
  { name: "content.english", cron: "2-59/5 * * * *", run: () => translateEnglish(), when: () => ENGLISH !== null },
  { name: "hot.rank", cron: "*/5 * * * *", run: () => computeHotRanking() },
  { name: "hot.snapshot", cron: "2 * * * *", run: () => snapshotHeat() },
  { name: "stories.links", cron: "12 * * * *", run: linkRelatedStories },
  // Every issue that is due and not written yet, each from its edition time (site/site.ts EDITION_TIMES)
  // at the next half hour; a missed or failed one at the next run.
  { name: "reports.compose", cron: "0,30 * * * *", missed: "once", run: () => composeDueReports() },
  // Checked when the job actually runs, which can be later than scheduled: Feishu refuses custom-bot sends then.
  { name: "reports.notify", cron: "*/5 * * * *", run: async () => (feishuBusyUntil(new Date()) ? {} : pushDueReports()), when: reportPushConfigured },
  // The deletions the privacy notice promises, once their retention periods are over.
  { name: "ops.retention", cron: "30 3 * * *", missed: "once", run: () => dailyRetention() },
  // IndexNow for added, changed and removed discovery URLs, hourly so a new story or report reaches Bing,
  // and the AI answers that search it, within the hour (off unless INDEXNOW_SUBMIT_ENABLED).
  { name: "seo.indexnow", cron: "50 * * * *", missed: "once", run: () => submitIndexNow() },
  // Baidu's push for URLs new since the last run, within its daily quota (off unless BAIDU_PUSH_ENABLED).
  { name: "seo.baidu-push", cron: "55 * * * *", missed: "once", run: () => submitBaiduPush() },
  // Work a stopped process left half way becomes visible, and unknown paid requests get their one
  // automatic release; ops.alerts runs in parallel and sees the result by its next run at the latest.
  { name: "ops.recover", cron: "*/10 * * * *", run: () => recoverStaleWork() },
  { name: "ops.alerts", cron: "3-59/10 * * * *", run: () => checkAlerts() },
  // One message with other follow-ups and their actual impact (nothing when there are none).
  { name: "ops.digest", cron: "0 9 * * *", missed: "once", run: () => sendDigest() },
  // Feedback that did not reach the internal Feishu chat when it was sent (off with FEISHU_INTERNAL_ENABLED).
  { name: "feedback.forward", cron: "*/10 * * * *", run: () => forwardPendingFeedback() },
  { name: "ops.backup", cron: "10 4 * * *", missed: "once", run: () => runBackup(), when: backupConfigured },
  { name: "reports.source-health", cron: "0 9 * * 1", missed: "once", run: () => sourceHealthWeekly() },
  { name: "sources.schedule", cron: "* * * * *", run: () => scheduleDueSources(), when: collectionEnabled },
  { name: "sources.adapt-intervals", cron: "25 4 * * *", missed: "once", run: adaptIntervals, when: collectionEnabled },
  // X accounts quiet for three days: checked weekly so a renamed one is followed to its new handle (SocialData, paid per lookup).
  { name: "sources.x-renames", cron: "55 4 * * 1", missed: "once", run: () => followXRenames(), when: collectionEnabled },
  // Icons are read from the sources' own sites, so they stop with collection.
  { name: "sources.icons", cron: "40 4 * * *", missed: "once", run: () => refreshSourceIcons(), when: collectionEnabled },
  // WeChat official accounts through Dajiala (paid), each once per its interval; only with its key.
  { name: "sources.mp-reconcile", cron: "*/15 * * * *", run: () => scheduleMpReconcile(), when: () => collectionEnabled() && dajialaConfigured() },
];

export async function registerSchedules(boss: PgBoss) {
  const schedules = [...ENGINE_SCHEDULES, ...serverModules().flatMap((m) => m.schedules ?? [])].filter((s) => s.when?.() ?? true);
  for (const s of schedules) {
    const queue = `cron.${s.name}`;
    // Every scheduled run is already archived in job_runs (30–90 d); keep 24 h to match the admin 24 h failed-jobs view.
    await ensureQueue(queue, { notify: true, policy: "singleton", retryLimit: 1, expireInSeconds: 3600, deleteAfterSeconds: 86_400 });
    await boss.schedule(queue, s.cron, {}, { tz: BEIJING_TIMEZONE, missed: s.missed ?? "skip" });
    // Notifications wake idle cron workers; polling also picks up missed notifications.
    await boss.work(queue, { pollingIntervalSeconds: 30 }, async () => recordRun(s.name, s.run));
  }
  // Retired or disabled timers must leave no queued work behind, including queues an earlier release
  // already unscheduled. pg-boss deletes the queue's jobs and schedules; job_runs retains its audit.
  const current = new Set(schedules.map((s) => `cron.${s.name}`));
  for (const old of await boss.getQueues()) {
    if (old.name.startsWith("cron.") && !current.has(old.name)) await boss.deleteQueue(old.name);
  }
}
