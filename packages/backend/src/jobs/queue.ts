// Job queue on PostgreSQL (pg-boss). Every queue is declared here with the data its jobs carry and its
// retry policy: business code enqueues by name, the worker registers one handler per queue (jobs/*.ts),
// and both sides are checked against JobData, so a payload cannot drift between producer and consumer.
// A module declares its own queues (modules.ts ModuleQueue), typed by the queue in the same way.
import type { RematchTask } from "../events/signals.ts";
import { newContentSince } from "../operations/new-content.ts";
import { parseRecoveryJob, recoveryGroup, type RecoveryGroupJob, type RecoveryGroupQueue } from "../operations/recovery-group.ts";
import { PgBoss, type SendOptions, type WorkOptions } from "pg-boss";
import { config } from "../config.ts";
import { sql, type Db } from "../db.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import { notifyPublicCache } from "../lib/cache-notify.ts";
import { failureKind } from "../providers/receipts.ts";
import { errorSignature, logError } from "../lib/log-error.ts";
import { notifyServerError, serverModules, type ModuleQueue } from "../modules.ts";
import { runOwner } from "./runs.ts";

let boss: PgBoss | null = null;
let starting: Promise<PgBoss> | null = null;
let supervising = false;

export interface JobData {
  [name: RecoveryGroupQueue]: RecoveryGroupJob;
  "content.analyze": { articleId: string; attemptTag?: string };
  "content.extract-body": { articleId: string };
  "content.english-demand": { kind: "item"; id: string } | { kind: "story"; storyId: number };
  "events.group": { articleId: string; signalOnly?: boolean; regroup?: boolean };
  "events.group-signal": { articleId: string; signalOnly?: boolean; regroup?: boolean };
  "events.rematch": RematchTask;
  "events.digest": { storyId: number };
  "sources.fetch": { sourceId: string; force?: boolean };
  "sources.fetch-x": { key: string; sourceIds: string[] };
  "notify.selected": { articleId: string; attempt?: number };
  "publication.republish-source": { sourceId: string };
  "media.prepare": { articleId: string } | { url: string; mode: string; format?: "avif" | "mp4" };
}
export type QueueName = Exclude<keyof JobData, RecoveryGroupQueue>;

export const QUEUES = {
  analyze: "content.analyze",
  extractBody: "content.extract-body",
  englishDemand: "content.english-demand",
  group: "events.group",
  groupSignal: "events.group-signal",
  digest: "events.digest",
  rematch: "events.rematch",
  fetchSource: "sources.fetch",
  fetchXShard: "sources.fetch-x",
  notifySelected: "notify.selected",
  republishSource: "publication.republish-source",
  prepareMedia: "media.prepare",
} as const satisfies Record<string, QueueName>;

/**
 * Queue order (pg-boss serves higher priority first): live work before history, so a new source's
 * first import or a backfill never holds up today's news; discussion evidence waits behind reports
 * in the serial grouping queue, history behind both.
 */
export function articlePriority({ historical, signal = false }: { historical: boolean; signal?: boolean }): number {
  return historical ? -2 : signal ? -1 : 0;
}

export type QueueOptions = NonNullable<Parameters<PgBoss["createQueue"]>[1]>;

/**
 * Queues whose failed jobs hold receipt IDs that retryBlockedJobs() looks up after an admin releases
 * a held model receipt. They MUST keep pg-boss's 7-day default deleteAfterSeconds so manual billing
 * checks days later still find and resume the failed job.
 */
export const RECEIPT_RECOVERY_QUEUES: readonly QueueName[] = [
  QUEUES.analyze,
  QUEUES.extractBody,
  QUEUES.group,
  QUEUES.groupSignal,
  QUEUES.digest,
];

/** Minimum retention across all queues so the admin "failed in last 24h" panel stays complete. */
export const MIN_QUEUE_DELETE_AFTER_SECONDS = 86_400;

// Recovery jobs have their own priority band. Keep older rows in the original queue and out of fetches.
const NEW_CONTENT_PRIORITY = 1_000_000;
const newContentQueues = new Set<QueueName>([QUEUES.fetchSource, QUEUES.extractBody, QUEUES.analyze]);
const recoveryQueueOptions: QueueOptions = { policy: "short", retryLimit: 0, expireInSeconds: 600 };

function allowedQueue(name: string): boolean {
  if (name.startsWith("events.group.recovery.")) return name === recoveryGroup?.queue;
  return !newContentSince || newContentQueues.has(name as QueueName);
}

/** Bind the physical queue name and the persisted ownership records to one immutable manifest. */
export async function registerRecoveryBatch(boss: PgBoss) {
  if (!recoveryGroup) return;
  const batch = recoveryGroup;
  const existingQueue = await boss.getQueue(batch.queue);
  await sql.begin(async (tx) => {
    const [boundary] = await tx<{ valid: boolean }[]>`
      SELECT ${batch.startedAt}::timestamptz <= now() AS valid`;
    if (!boundary?.valid) throw new Error("Recovery batch start is in the future");
    const [previous] = await tx<{ same: boolean }[]>`
      SELECT value = ${tx.json(batch)} AS same FROM settings WHERE key = ${batch.key} FOR UPDATE`;
    if (previous ? !previous.same : !!existingQueue) throw new Error("Recovery queue or batch manifest is already in use");
    if (existingQueue && (existingQueue.retryLimit !== 0 || existingQueue.policy !== "short" || existingQueue.deadLetter)) {
      throw new Error("Invalid recovery queue policy");
    }
    // The shared queues have used this priority band since T. Drain the older runnable
    // work at R, but keep the terminal history of jobs sent by the same isolation configuration.
    const [collision] = await tx`
      SELECT FROM pgboss.job WHERE name = ANY(${[...newContentQueues]}::text[]) AND priority >= ${NEW_CONTENT_PRIORITY}
        AND (created_on < ${batch.since}::timestamptz
          OR NOT coalesce(starts_with(singleton_key, ${batch.since + ":"}), false)
          OR (created_on < ${batch.startedAt}::timestamptz AND state IN ('created', 'retry', 'active')))
      LIMIT 1`;
    if (collision) throw new Error("Recovery priority band contains a pre-existing or unrecognized shared job");
    if (!previous) {
      const [water] = await tx<{ valid: boolean }[]>`
        SELECT coalesce((SELECT max(id) FROM stories), 0) = ${batch.highWater.stories}
           AND coalesce((SELECT max(id) FROM facts), 0) = ${batch.highWater.facts}
           AND coalesce((SELECT max(id) FROM grouping_decisions), 0) = ${batch.highWater.decisions} AS valid`;
      if (!water?.valid) throw new Error("Recovery graph has changed since the approved boundary");
      await tx`INSERT INTO settings (key, value, updated_by) VALUES (${batch.key}, ${tx.json(batch)}, 'recovery-group')`;
    }
  });
  await ensureQueue(batch.queue);
}

/**
 * Queue definitions in one place; created on first use by any process and reconciled on worker startup.
 * High-volume non-receipt queues (fetch, X shard fetch, media prep, cron, purge, internal dispatch)
 * tighten completed/failed retention from 7 days to 24 hours so pgboss.job_common shrinks by ~75%
 * while keeping the 24h failed-job dashboard intact. Receipt-recovery queues keep the 7-day default.
 */
export const QUEUE_OPTIONS: Record<QueueName, QueueOptions> = {
  [QUEUES.analyze]: { notify: true, policy: "short", retryLimit: 4, retryDelay: 30, retryBackoff: true, expireInSeconds: 600 },
  [QUEUES.extractBody]: { notify: true, policy: "short", retryLimit: 2, retryDelay: 120, expireInSeconds: 300 },
  [QUEUES.englishDemand]: { notify: true, policy: "short", retryLimit: 1, retryDelay: 60, expireInSeconds: 180, deleteAfterSeconds: MIN_QUEUE_DELETE_AFTER_SECONDS },
  [QUEUES.group]: { notify: true, policy: "short", retryLimit: 4, retryDelay: 20, retryBackoff: true, expireInSeconds: 600 },
  [QUEUES.groupSignal]: { notify: true, policy: "short", retryLimit: 4, retryDelay: 20, retryBackoff: true, expireInSeconds: 600 },
  [QUEUES.rematch]: { notify: true, retryLimit: 2, retryDelay: 30, expireInSeconds: 600, deleteAfterSeconds: MIN_QUEUE_DELETE_AFTER_SECONDS },
  [QUEUES.digest]: { notify: true, policy: "short", retryLimit: 3, retryDelay: 60, retryBackoff: true, expireInSeconds: 900 },
  [QUEUES.fetchSource]: { notify: true, policy: "short", retryLimit: 0, expireInSeconds: 600, deleteAfterSeconds: MIN_QUEUE_DELETE_AFTER_SECONDS },
  [QUEUES.fetchXShard]: { notify: true, policy: "short", retryLimit: 0, expireInSeconds: 900, deleteAfterSeconds: MIN_QUEUE_DELETE_AFTER_SECONDS },
  [QUEUES.notifySelected]: { notify: true, policy: "short", retryLimit: 0, expireInSeconds: 300 },
  [QUEUES.republishSource]: { notify: true, policy: "short", retryLimit: 2, retryDelay: 60, expireInSeconds: 3600 },
  [QUEUES.prepareMedia]: { notify: true, policy: "short", retryLimit: 1, retryDelay: 120, expireInSeconds: 600, deleteAfterSeconds: MIN_QUEUE_DELETE_AFTER_SECONDS },
};

const INTERNAL_SEND_IT_QUEUE = "__pgboss__send-it";
const INTERNAL_DELETE_AFTER_SECONDS = MIN_QUEUE_DELETE_AFTER_SECONDS;

const ensured = new Set<string>();

/** Only the worker owns timer dispatch and queue maintenance; other processes submit work. */
export async function getBoss({ supervise = false } = {}): Promise<PgBoss> {
  if (boss) return boss;
  starting ??= (async () => {
    const b = new PgBoss({ connectionString: config.databaseUrl, max: 4, schema: "pgboss", application_name: "aihot-jobs", schedule: supervise, useListenNotify: supervise, supervise });
    b.on("error", (err) => console.error("[pg-boss]", logError(err)));
    try {
      await b.start();
      boss = b;
      supervising = supervise;
      if (supervise) {
        const sendIt = await b.getQueue(INTERNAL_SEND_IT_QUEUE);
        if (sendIt && sendIt.deleteAfterSeconds !== INTERNAL_DELETE_AFTER_SECONDS) {
          await b.updateQueue(INTERNAL_SEND_IT_QUEUE, { deleteAfterSeconds: INTERNAL_DELETE_AFTER_SECONDS });
        }
      }
      return b;
    } catch (error) {
      await b.stop({ graceful: false }).catch((cleanup) => console.error("[pg-boss] startup cleanup", logError(cleanup)));
      throw error;
    } finally {
      // A temporary connection error must not leave every caller sharing a rejected promise.
      starting = null;
    }
  })();
  return starting;
}

/** Let in-flight backups and paid calls finish; process supervisors wait longer for cleanup. */
export const STOP_TIMEOUT_MS = 470_000;

export async function stopBoss(): Promise<void> {
  shutdownSignal.abort();
  if (boss) {
    const draining = boss;
    const started = performance.now();
    // Producer-only processes (such as JSON-printing CLI scripts) have no workers to drain;
    // avoid polluting their stdout while still logging drain progress for worker processes.
    const reportDrain = supervising || draining.getWipData({ includeInternal: true }).length > 0;
    const report = (phase: "start" | "waiting" | "complete") => {
      if (!reportDrain) return;
      // Read this process's workers, including scheduled/internal work. Never log payloads or errors:
      // they can contain credentials and reader data. Multiple workers on one queue count together.
      const queues = new Map<string, { queue: string; count: number; oldestMs: number }>();
      const now = Date.now();
      for (const work of draining.getWipData({ includeInternal: true })) {
        if (!work.count) continue;
        const item = queues.get(work.name) ?? { queue: work.name, count: 0, oldestMs: 0 };
        item.count += work.count;
        item.oldestMs = Math.max(item.oldestMs, work.lastJobStartedOn === null ? 0 : Math.max(0, now - work.lastJobStartedOn));
        queues.set(work.name, item);
      }
      const jobs = [...queues.values()].sort((a, b) => a.queue.localeCompare(b.queue));
      console.log(JSON.stringify({ level: "info", msg: "queue drain", phase,
        elapsedMs: Math.round(performance.now() - started), count: jobs.reduce((sum, job) => sum + job.count, 0), jobs }));
    };
    report("start");
    const progress = setInterval(() => report("waiting"), 10_000);
    progress.unref();
    try {
      await draining.stop({ graceful: true, timeout: STOP_TIMEOUT_MS });
      report("complete");
    } finally {
      clearInterval(progress);
    }
  }
  boss = null;
  starting = null;
  supervising = false;
  ensured.clear();
}

function queueOptionsChanged(existing: Awaited<ReturnType<PgBoss["getQueue"]>>, options: QueueOptions): boolean {
  if (!existing) return false;
  if (options.notify !== undefined && existing.notify !== options.notify) return true;
  if (options.expireInSeconds !== undefined && existing.expireInSeconds !== options.expireInSeconds) return true;
  if (options.retentionSeconds !== undefined && existing.retentionSeconds !== options.retentionSeconds) return true;
  if (options.deleteAfterSeconds !== undefined && existing.deleteAfterSeconds !== options.deleteAfterSeconds) return true;
  if (options.retryLimit !== undefined && existing.retryLimit !== options.retryLimit) return true;
  if (options.retryDelay !== undefined && existing.retryDelay !== options.retryDelay) return true;
  if (options.retryBackoff !== undefined && existing.retryBackoff !== options.retryBackoff) return true;
  return false;
}

export async function ensureQueue(name: string, options: QueueOptions = name === recoveryGroup?.queue
  ? recoveryQueueOptions : QUEUE_OPTIONS[name as keyof typeof QUEUE_OPTIONS] ?? {}): Promise<void> {
  if (name.startsWith("events.group.recovery.") && !allowedQueue(name)) throw new Error("Unapproved recovery queue");
  if (name.startsWith("cron.")) {
    throw new Error(`Refusing to create pg-boss cron queue "${name}": register scheduled tasks in packages/backend/src/jobs/scheduler.ts instead`);
  }
  if (ensured.has(name)) return;
  const b = await getBoss();
  const existing = await b.getQueue(name);
  if (!existing) {
    await b.createQueue(name, options);
  } else if (supervising && queueOptionsChanged(existing, options)) {
    const { policy: _policy, partition: _partition, ...updatable } = options;
    await b.updateQueue(name, updatable);
  }
  ensured.add(name);
}

function queueDb(tx: Db) {
  return { executeSql: async (text: string, values?: unknown[]) => ({ rows: await tx.unsafe(text, (values ?? []) as never[]) }) };
}

/** Enqueues a job. With `tx`, the job commits atomically with the caller's business write. */
export async function enqueue<Q extends keyof JobData>(name: Q, data: JobData[Q], options: SendOptions = {}, tx?: Db): Promise<string | null> {
  if (!allowedQueue(name)) return null;
  if (name === recoveryGroup?.queue) {
    const job = parseRecoveryJob(data);
    if (!tx) throw new Error("Recovery grouping enqueue must be transactional");
    options = { singletonKey: `${job.batch}:${job.articleId}:${job.revision}:${job.analysisId}`, retryLimit: 0 };
  }
  await ensureQueue(name);
  const b = await getBoss();
  if (newContentSince) options = {
    ...options, priority: NEW_CONTENT_PRIORITY + 100 + (options.priority ?? 0),
    ...(options.singletonKey ? { singletonKey: `${newContentSince.toISOString()}:${options.singletonKey}` } : {}),
  };
  // A source edit commits its rules with this job, even if there are no articles to republish.
  if (name === QUEUES.republishSource && tx) await notifyPublicCache("all", tx);
  return b.send(name, data, tx ? { ...options, db: queueDb(tx) } : options);
}

/** Enqueues a job on a module's queue. With `tx`, the job commits atomically with the caller's business write. */
export async function enqueueOn<T extends object>(queue: ModuleQueue<T>, data: T, options: SendOptions = {}, tx?: Db): Promise<string | null> {
  if (recoveryGroup || queue.name.startsWith("events.group.recovery.")) return null;
  await ensureQueue(queue.name, { notify: true, ...queue.options });
  const b = await getBoss();
  return b.send(queue.name, data, tx ? { ...options, db: queueDb(tx) } : options);
}

/** A receipt release also wakes jobs (e.g. grouping/embeddings) that exhausted their queue retries.
 * The release must follow the failed attempt's start: it may arrive while that attempt is finishing,
 * but cannot keep reviving attempts started after it.
 * Reading the durable audit also recovers a crash between the release and this sweep.
 */
export async function retryReleasedReceiptJobs(): Promise<number> {
  if (newContentSince) return 0;
  const [release] = await sql`SELECT 1 FROM audit_log WHERE action = 'receipt.release'
    AND created_at > now() - interval '8 days' LIMIT 1`;
  if (!release) return 0;
  const b = await getBoss();
  return sql.begin(async (tx) => {
    const jobs = await tx<{ id: string; name: string }[]>`
      SELECT j.id, j.name FROM pgboss.job j
      WHERE j.name = ANY(${[...RECEIPT_RECOVERY_QUEUES]}) AND j.state = 'failed'
        AND EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'receipt.release'
                    AND a.subject = 'receipt:' || (j.output->>'receiptId') AND a.created_at > j.started_on)
      ORDER BY j.completed_on LIMIT 200 FOR UPDATE OF j SKIP LOCKED`;
    for (const job of jobs) await b.retry(job.name, job.id, { db: queueDb(tx) });
    return jobs.length;
  });
}

/** The worker's handler for one queue (jobs/*.ts), called with each job's data. */
export async function work<Q extends keyof JobData>(boss: PgBoss, name: Q, options: WorkOptions, handler: (data: JobData[Q]) => Promise<unknown>): Promise<void> {
  if (!allowedQueue(name)) return;
  if (name === recoveryGroup?.queue) options = { ...options, localConcurrency: 1 };
  await ensureQueue(name);
  await boss.work<JobData[Q]>(name, { notifyPollingIntervalSeconds: 60, ...options,
    ...(newContentSince ? { minPriority: NEW_CONTENT_PRIORITY } : {}),
  }, async ([job]) => {
    if (!job) return undefined;
    const started = performance.now();
    try {
      return await handler(job.data);
    } catch (error) {
      if (failureKind(error) !== "budget") {
        const logged = logError(error);
        const sig = errorSignature({ scope: "worker", type: logged.type, message: logged.message, top: logged.top });
        console.error(JSON.stringify({ level: "error", svc: "worker", release: process.env.AIHOT_RELEASE ?? "dev", msg: "queue job failed", job: name, ms: Math.round(performance.now() - started), sig, err: logged }));
        notifyServerError({ source: "worker", phase: "job", msg: "queue job failed", job: name, ms: Math.round(performance.now() - started), error });
      }
      throw error;
    }
  });
}

/** The worker's handlers for the site's modules' queues. */
export async function workModuleQueues(boss: PgBoss): Promise<void> {
  if (recoveryGroup) return;
  for (const queue of serverModules().flatMap((m) => m.queues ?? [])) {
    await ensureQueue(queue.name, { notify: true, ...queue.options });
    await boss.work(queue.name, { notifyPollingIntervalSeconds: 60, ...queue.worker, perJobResults: true }, async (jobs) => {
      const started = performance.now();
      try {
        const output = await queue.run(jobs.map(job => job.data) as never[]);
        return jobs.map(job => ({ id: job.id, status: "completed" as const, output }));
      } catch (error) {
        if (failureKind(error) !== "budget") {
          const logged = logError(error);
          const sig = errorSignature({ scope: "worker", type: logged.type, message: logged.message, top: logged.top });
          console.error(JSON.stringify({ level: "error", svc: "worker", release: process.env.AIHOT_RELEASE ?? "dev", msg: "module queue failed", job: queue.name, ms: Math.round(performance.now() - started), sig, err: logged }));
          notifyServerError({ source: "worker", phase: "job", msg: "module queue failed", job: queue.name, ms: Math.round(performance.now() - started), error });
        }
        throw error;
      }
    });
  }
}

// Scheduled task bookkeeping: every run leaves a row, so operators see the latest result.

export async function recordRun<T>(job: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const [row] = await sql<{ id: number }[]>`INSERT INTO job_runs (job, detail) VALUES (${job}, ${sql.json({ owner: await runOwner() })}) RETURNING id`;
  try {
    const result = await fn();
    const detail = result && typeof result === "object" && !Array.isArray(result) ? result : { result };
    await sql`UPDATE job_runs SET status = 'ok', finished_at = now(), detail = ${sql.json(detail as never)} || jsonb_build_object('owner', detail->'owner') WHERE id = ${row!.id} AND status = 'running'`;
    return result;
  } catch (error) {
    // A paid-call budget is an expected pause, not a failure: record it as skipped so the runs page
    // keeps its alarms for real failures. Other errors stay failures.
    const skipped = failureKind(error) === "budget";
    if (!skipped) {
      const logged = logError(error);
      const sig = errorSignature({ scope: "worker", type: logged.type, message: logged.message, top: logged.top });
      console.error(JSON.stringify({ level: "error", svc: "worker", release: process.env.AIHOT_RELEASE ?? "dev", msg: "scheduled job failed", job, ms: Math.round(performance.now() - started), sig, err: logged }));
      notifyServerError({ source: "worker", phase: "job", msg: "scheduled job failed", job, ms: Math.round(performance.now() - started), error });
    }
    await sql`UPDATE job_runs SET status = ${skipped ? "skipped" : "failed"}, finished_at = now(), error = ${String(error).slice(0, 4000)} WHERE id = ${row!.id} AND status = 'running'`;
    throw error;
  }
}
