// Worker process: queues and schedules for collection, processing, events, reports and ops, and the site's
// modules (site/modules/server.ts).
import { assertProductionSecrets, collectionEnabled } from "@aihot/backend/config";
import { setHotImageCacheLimit } from "@aihot/backend/media/images";
import { setOriginConcurrencyLimit } from "@aihot/backend/lib/http-fetch";
import { dispatchLocalCacheInvalidation, listenPublicCache } from "@aihot/backend/lib/cache-notify";
import { closeDb, setDbSessionTimeouts } from "@aihot/backend/db";
import { getBoss, registerRecoveryBatch, stopBoss, workModuleQueues } from "@aihot/backend/jobs/queue";
import { stopScheduler } from "@aihot/backend/jobs/scheduler";
import { installModules, startModules, stopModules } from "@aihot/backend/modules";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { enqueueApprovedRecoveryInputs, registerContentJobs } from "@aihot/backend/jobs/content";
import { registerSourceJobs } from "@aihot/backend/jobs/sources";
import { registerEventJobs, registerRecoveryGroupJob } from "@aihot/backend/jobs/events";
import { registerNotifyJobs } from "@aihot/backend/jobs/notify";
import { registerPublicationJobs } from "@aihot/backend/jobs/publication";
import { logError } from "@aihot/backend/lib/log-error";
import { startSearchIndexMaintainer } from "@aihot/backend/publication/search-index";
import { registerSchedules } from "./schedules.ts";
import { ensureContentTargets } from "@aihot/backend/notify/deliver";
import { startHeartbeat } from "@aihot/backend/operations/heartbeat";
import { closeInterruptedRuns } from "@aihot/backend/jobs/runs";
import { newContentSince } from "@aihot/backend/operations/new-content";
import { recoveryGroup } from "@aihot/backend/operations/recovery-group";

setDbSessionTimeouts({ statementTimeoutMs: 120_000, idleInTransactionTimeoutMs: 60_000 });
setHotImageCacheLimit(0);
setOriginConcurrencyLimit(4);
if (recoveryGroup && SERVER_MODULES.length) throw new Error("Recovery grouping requires a worker without server modules");
installModules(SERVER_MODULES);
assertProductionSecrets([["auth", "IMG_PROXY_SIGN_SECRET"]]);

if (!newContentSince) {
  await ensureContentTargets();
  await closeInterruptedRuns();
}
const boss = await getBoss({ supervise: !newContentSince });
await registerRecoveryBatch(boss);
await enqueueApprovedRecoveryInputs();
const clearLocalCaches = () => dispatchLocalCacheInvalidation("all");
const stopCacheListener = await listenPublicCache(dispatchLocalCacheInvalidation, { onConnect: clearLocalCaches, onDisconnect: clearLocalCaches });
await registerContentJobs(boss);
if (collectionEnabled()) await registerSourceJobs(boss);
if (!newContentSince) {
  await registerEventJobs(boss);
  await registerNotifyJobs(boss);
  await registerPublicationJobs(boss);
  await workModuleQueues(boss);
} else if (recoveryGroup) {
  await registerRecoveryGroupJob(boss);
}
await registerSchedules(boss);
const stopHeartbeat = startHeartbeat("worker");
if (!newContentSince) await startModules();
const release = process.env.AIHOT_RELEASE ?? "dev";
const stopSearchIndex = startSearchIndexMaintainer((err) => {
  console.error(JSON.stringify({ level: "error", svc: "worker", release, msg: "search index refresh failed", err: logError(err) }));
});
console.log(JSON.stringify({ level: "info", svc: "worker", release, msg: "worker started", pid: process.pid, newContentSince }));

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  const started = performance.now();
  console.log(JSON.stringify({ level: "info", svc: "worker", release, msg: "worker stopping" }));
  const searchIndexStopped = stopSearchIndex();
  await Promise.all([stopScheduler(), stopBoss()]);
  await stopCacheListener();
  await searchIndexStopped;
  if (!newContentSince) await stopModules();
  await stopHeartbeat();
  const closing = performance.now();
  await closeDb();
  console.log(JSON.stringify({ level: "info", svc: "worker", release, msg: "worker stopped", elapsedMs: Math.round(performance.now() - started),
    databaseCloseMs: Math.round(performance.now() - closing) }));
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
