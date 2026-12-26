// Lightweight in-process Beijing-time cron scheduler for the single resident worker process.
// Replaces per-schedule pg-boss queues (42× polling loops + job/schedule WAL) with one minute-aligned
// timer, per-task non-reentrant locking, `missed: "once"` checkpoints in `settings['worker.schedules']`,
// graceful shutdown drain, and `job_runs` write throttling for idle high-frequency heartbeats.
import { beijingParts } from "@aihot/contracts/time";
import { newContentSince } from "../operations/new-content.ts";
import type { PgBoss } from "pg-boss";
import { sql } from "../db.ts";
import { errorSignature, logError } from "../lib/log-error.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import { notifyServerError, type Scheduled } from "../modules.ts";
import { failureKind } from "../providers/receipts.ts";
import { recordRun, STOP_TIMEOUT_MS } from "./queue.ts";
import { runOwner } from "./runs.ts";

export const WORKER_SCHEDULES_KEY = "worker.schedules";

const MINUTE_MS = 60_000;
/** Cap missed-slot catch-up lookback (35 days covers monthly and weekly cron expressions). */
const MAX_LOOKBACK_MINUTES = 35 * 24 * 60;
/** Cap event-loop stall catch-up in one tick to 60 minutes (still fires each due task at most once). */
const MAX_STALL_MINUTES = 60;
/** Default backoff before a `missed: "once"` schedule performs its one automatic retry (matching legacy pg-boss retryLimit: 1). */
const DEFAULT_ONCE_RETRY_DELAY_MS = 30_000;

export interface ScheduleState {
  cron: string;
  createdAt: string;
  lastSlot?: string;
}

export type ScheduleRegistry = Record<string, ScheduleState>;

export interface ParsedCron {
  expression: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseField(raw: string, min: number, max: number, normalize?: (v: number) => number): { values: Set<number>; wildcard: boolean } {
  const values = new Set<number>();
  const wildcard = raw === "*";
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`empty cron field item in "${raw}"`);
    const [rangePart, stepPart] = trimmed.split("/");
    if (trimmed.split("/").length > 2) throw new Error(`invalid cron step "${trimmed}"`);
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0) throw new Error(`invalid cron step "${trimmed}"`);
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart!.includes("-")) {
      const [lo, hi] = rangePart!.split("-");
      if (rangePart!.split("-").length !== 2) throw new Error(`invalid cron range "${trimmed}"`);
      start = Number(lo);
      end = Number(hi);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) throw new Error(`invalid cron range "${trimmed}"`);
    } else {
      start = Number(rangePart);
      if (!Number.isInteger(start)) throw new Error(`invalid cron value "${trimmed}"`);
      end = stepPart === undefined ? start : max;
    }
    if (start < min || end > max) throw new Error(`cron value out of range [${min}, ${max}] in "${trimmed}"`);
    for (let v = start; v <= end; v += step) {
      values.add(normalize ? normalize(v) : v);
    }
  }
  if (!values.size) throw new Error(`empty cron field "${raw}"`);
  return { values, wildcard };
}

/** Parses a standard 5-field cron expression (minute hour dom month dow, Asia/Shanghai). */
export function parseCron(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`expected 5 cron fields, got "${expression}"`);
  const minutes = parseField(fields[0]!, 0, 59);
  const hours = parseField(fields[1]!, 0, 23);
  const daysOfMonth = parseField(fields[2]!, 1, 31);
  const months = parseField(fields[3]!, 1, 12);
  const daysOfWeek = parseField(fields[4]!, 0, 7, (v) => (v === 7 ? 0 : v));
  return {
    expression,
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    domWildcard: daysOfMonth.wildcard,
    dowWildcard: daysOfWeek.wildcard,
  };
}

/** Whether the Beijing-time calendar minute of `instantMs` matches `cron`. */
export function matchesCron(cron: ParsedCron, instantMs: number): boolean {
  const p = beijingParts(instantMs);
  if (!cron.minutes.has(p.minute) || !cron.hours.has(p.hour) || !cron.months.has(p.month)) return false;
  const dom = cron.daysOfMonth.has(p.day);
  const dow = cron.daysOfWeek.has(p.weekday);
  return !cron.domWildcard && !cron.dowWildcard ? (dom || dow) : (dom && dow);
}

export function floorToMinute(ms: number): number {
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

/** Latest minute slot strictly after `afterMinuteMs` and at or before `upToMinuteMs` matching `cron`. */
export function latestCronSlotBetween(cron: ParsedCron, afterMinuteMs: number, upToMinuteMs: number): number | null {
  const hi = floorToMinute(upToMinuteMs);
  const lo = Math.max(floorToMinute(afterMinuteMs) + MINUTE_MS, hi - MAX_LOOKBACK_MINUTES * MINUTE_MS);
  if (hi < lo) return null;
  for (let t = hi; t >= lo; t -= MINUTE_MS) {
    if (matchesCron(cron, t)) return t;
  }
  return null;
}

interface ThrottleState {
  lastPersistedAt: number;
  lastWasError: boolean;
  lastWasAnomaly: boolean;
}

/**
 * Runs a scheduled task and records its outcome in `job_runs`.
 * Low-frequency tasks (no `quietHeartbeatMs`) keep full `recordRun` semantics with an in-flight
 * `running` row for crash recovery; high-frequency tasks write a single row only on first run,
 * real work, anomaly, error/skip, recovery, or periodic heartbeat.
 */
export async function recordScheduledRun(schedule: Scheduled, throttle: ThrottleState): Promise<void> {
  if (schedule.quietHeartbeatMs === undefined) {
    await recordRun(schedule.name, schedule.run);
    return;
  }
  const startedAt = new Date();
  const started = performance.now();
  try {
    const result = await schedule.run();
    const finishedAt = new Date();
    const worked = schedule.hasWork ? schedule.hasWork(result) : false;
    const anomalous = schedule.isAnomaly ? schedule.isAnomaly(result) : false;
    const dueHeartbeat = throttle.lastPersistedAt === 0 || (finishedAt.getTime() - throttle.lastPersistedAt >= schedule.quietHeartbeatMs);
    const recovered = throttle.lastWasError || (throttle.lastWasAnomaly && !anomalous);
    if (worked || anomalous || recovered || dueHeartbeat) {
      const detail = result && typeof result === "object" && !Array.isArray(result) ? result : { result };
      const owner = await runOwner();
      await sql`INSERT INTO job_runs (job, started_at, finished_at, status, detail)
                VALUES (${schedule.name}, ${startedAt}, ${finishedAt}, 'ok', ${sql.json({ ...detail, owner } as never)})`;
      throttle.lastPersistedAt = finishedAt.getTime();
    }
    throttle.lastWasError = false;
    throttle.lastWasAnomaly = anomalous;
  } catch (error) {
    const skipped = failureKind(error) === "budget";
    if (!skipped) {
      const logged = logError(error);
      const sig = errorSignature({ scope: "worker", type: logged.type, message: logged.message, top: logged.top });
      console.error(JSON.stringify({ level: "error", svc: "worker", release: process.env.AIHOT_RELEASE ?? "dev", msg: "scheduled job failed", job: schedule.name, ms: Math.round(performance.now() - started), sig, err: logged }));
      notifyServerError({ source: "worker", phase: "job", msg: "scheduled job failed", job: schedule.name, ms: Math.round(performance.now() - started), error });
    }
    const finishedAt = new Date();
    const owner = await runOwner();
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status, detail, error)
              VALUES (${schedule.name}, ${startedAt}, ${finishedAt}, ${skipped ? "skipped" : "failed"}, ${sql.json({ owner })}, ${String(error).slice(0, 4000)})`;
    throttle.lastPersistedAt = finishedAt.getTime();
    throttle.lastWasError = true;
    throw error;
  }
}

export interface SchedulerHandle {
  /** Stops firing new runs and waits for in-flight scheduled runs to finish (up to `timeoutMs`). */
  stop: (timeoutMs?: number) => Promise<void>;
  /** Fires all tasks matching `instantMs` (used by the minute timer and deterministic tests). */
  tickAt: (instantMs: number) => Promise<void>;
  /** Currently active scheduled task names. */
  names: readonly string[];
}

interface Entry {
  schedule: Scheduled;
  parsed: ParsedCron;
  throttle: ThrottleState;
}

let activeScheduler: SchedulerHandle | null = null;

async function persistLastSlot(name: string, slotIso: string): Promise<void> {
  await sql`
    UPDATE settings
    SET value = jsonb_set(value, ARRAY[${name}, 'lastSlot']::text[], to_jsonb(${slotIso}::text), true),
        updated_by = 'worker',
        updated_at = now()
    WHERE key = ${WORKER_SCHEDULES_KEY}
      AND value ? ${name}
      AND coalesce(value->${name}->>'lastSlot', '') < ${slotIso}`;
}

/** Reads a scheduled task's creation timestamp from the active worker schedule registry. */
export async function scheduleCreatedAt(job: string): Promise<Date | undefined> {
  const [row] = await sql<{ created_at: string | null }[]>`
    SELECT value->${job}->>'createdAt' AS created_at
    FROM settings WHERE key = ${WORKER_SCHEDULES_KEY}`;
  if (!row?.created_at) return undefined;
  const ms = Date.parse(row.created_at);
  return Number.isFinite(ms) ? new Date(ms) : undefined;
}

/**
 * Starts the single-process minute scheduler for `schedules`:
 * 1. Reconciles active schedules in `settings['worker.schedules']` (preserving legacy `createdOn`).
 * 2. Purges all historical `cron.*` schedules/queues and explicitly retired queues from pg-boss.
 * 3. Fires `missed: "once"` catch-up runs asynchronously and starts the minute-aligned tick loop.
 */
export async function startScheduler(
  boss: PgBoss,
  schedules: readonly Scheduled[],
  opts: { now?: () => number; autoTick?: boolean; retiredQueues?: readonly string[]; retryDelayMs?: number } = {},
): Promise<SchedulerHandle> {
  if (activeScheduler) {
    await activeScheduler.stop(5_000);
  }
  const nowFn = opts.now ?? Date.now;
  const autoTick = opts.autoTick ?? true;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_ONCE_RETRY_DELAY_MS;
  const entries: Entry[] = schedules.map((schedule) => ({
    schedule,
    parsed: parseCron(schedule.cron),
    throttle: { lastPersistedAt: 0, lastWasError: false, lastWasAnomaly: false },
  }));

  // 1. Load prior registry + any legacy pg-boss schedules (to preserve createdOn on first migration).
  const [[savedRow], legacySchedules] = await Promise.all([
    sql<{ value: ScheduleRegistry }[]>`SELECT value FROM settings WHERE key = ${WORKER_SCHEDULES_KEY}`,
    boss.getSchedules(),
  ]);
  const prev: ScheduleRegistry = savedRow?.value && typeof savedRow.value === "object" ? savedRow.value : {};
  const legacyCreated = new Map<string, string>();
  for (const ls of legacySchedules) {
    if (!ls.name.startsWith("cron.")) continue;
    const job = ls.name.slice("cron.".length);
    const iso = ls.createdOn?.toISOString();
    if (iso && (!legacyCreated.has(job) || iso < legacyCreated.get(job)!)) legacyCreated.set(job, iso);
  }

  const nowMs = nowFn();
  const nowIso = new Date(nowMs).toISOString();
  const currentMinute = floorToMinute(nowMs);
  const currentMinuteIso = new Date(currentMinute).toISOString();

  // For all `missed: "once"` tasks, read latest successful (`ok`) `job_runs` row so both first cutover
  // and rollback-then-redeploy pick `max(saved lastSlot, latest ok run)` — never re-running a slot
  // that an older release already completed, and never letting failed/interrupted rows suppress catch-up.
  const onceNames = entries
    .filter((e) => e.schedule.missed === "once")
    .map((e) => e.schedule.name);
  const seededLastRun = new Map<string, string>();
  if (onceNames.length) {
    const rows = await sql<{ job: string; last_at: Date }[]>`
      SELECT job, max(started_at) AS last_at FROM job_runs
      WHERE job = ANY(${onceNames}::text[]) AND status = 'ok' GROUP BY job`;
    for (const r of rows) seededLastRun.set(r.job, new Date(floorToMinute(r.last_at.getTime())).toISOString());
  }

  const legacyFloor = (name: string): string | undefined => {
    const iso = legacyCreated.get(name);
    if (!iso) return undefined;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? new Date(floorToMinute(ms)).toISOString() : undefined;
  };

  const registry: ScheduleRegistry = {};
  const missedRuns: Array<{ entry: Entry; slotMs: number }> = [];
  for (const entry of entries) {
    const { name, cron, missed } = entry.schedule;
    const createdAt = prev[name]?.createdAt ?? legacyCreated.get(name) ?? nowIso;
    if (missed === "once") {
      const savedSlot = prev[name]?.lastSlot;
      const okSlot = seededLastRun.get(name);
      const latestCompleted = savedSlot && okSlot ? (okSlot > savedSlot ? okSlot : savedSlot) : (savedSlot ?? okSlot);
      let priorSlot = latestCompleted ?? legacyFloor(name) ?? currentMinuteIso;
      if (newContentSince && Date.parse(priorSlot) < newContentSince.getTime()) {
        priorSlot = newContentSince.toISOString();
      }
      registry[name] = { cron, createdAt, lastSlot: priorSlot };
      const afterMs = Date.parse(priorSlot);
      if (Number.isFinite(afterMs)) {
        const missedSlot = latestCronSlotBetween(entry.parsed, afterMs, currentMinute);
        if (missedSlot !== null) missedRuns.push({ entry, slotMs: missedSlot });
      }
    } else {
      registry[name] = { cron, createdAt };
    }
  }

  await sql`
    INSERT INTO settings (key, value, updated_by)
    VALUES (${WORKER_SCHEDULES_KEY}, ${sql.json(registry as never)}, 'worker')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;

  // 2. Purge all legacy `cron.*` schedules/queues and explicitly retired non-cron queues from pg-boss.
  //    Durable run history in `job_runs` is untouched.
  if (!newContentSince) {
    const retired = new Set(opts.retiredQueues ?? ["sources.mp", "free-tokens.verify-page"]);
    for (const old of await boss.getQueues()) {
      if (old.name.startsWith("cron.") || retired.has(old.name)) await boss.deleteQueue(old.name);
    }
    for (const ls of legacySchedules) {
      if (ls.name.startsWith("cron.")) await boss.unschedule(ls.name, ls.key).catch(() => {});
    }
  }

  // 3. Per-task non-reentrant execution + minute-aligned tick loop + graceful drain.
  const running = new Map<string, { startedAt: number; promise: Promise<void> }>();
  const stopController = new AbortController();
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastTickMinute = currentMinute;

  const waitRetryDelay = (ms: number): Promise<boolean> => {
    if (ms <= 0) return Promise.resolve(!stopping && !shutdownSignal.signal.aborted);
    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(t);
        stopController.signal.removeEventListener("abort", onAbort);
        shutdownSignal.signal.removeEventListener("abort", onAbort);
        resolve(ok);
      };
      const onAbort = () => done(false);
      const t = setTimeout(() => done(!stopping && !shutdownSignal.signal.aborted), ms);
      t.unref();
      stopController.signal.addEventListener("abort", onAbort, { once: true });
      shutdownSignal.signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  const launch = (entry: Entry, slotMs: number): Promise<void> | null => {
    const { name, missed } = entry.schedule;
    if (stopping || shutdownSignal.signal.aborted || (newContentSince && slotMs < newContentSince.getTime())) return null;
    if (running.has(name)) return null; // non-reentrant singleton guard
    const startedAt = nowFn();
    const slotIso = new Date(slotMs).toISOString();
    const maxAttempts = missed === "once" || entry.schedule.quietHeartbeatMs === undefined ? 2 : 1;
    const promise = (async () => {
      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          let ranTask = false;
          try {
            await recordScheduledRun(
              { ...entry.schedule, run: async () => { ranTask = true; return entry.schedule.run(); } },
              entry.throttle,
            );
            if (missed === "once") await persistLastSlot(name, slotIso).catch(() => {});
            return;
          } catch (error) {
            // If failure happened before the task ran (e.g. transient DB error inserting job_runs),
            // log and notify explicitly so no failure disappears without a trace.
            if (!ranTask && failureKind(error) !== "budget") {
              console.error(JSON.stringify({
                level: "error", svc: "worker", release: process.env.AIHOT_RELEASE ?? "dev",
                msg: "scheduled job bookkeeping failed", job: name, attempt, err: logError(error),
              }));
              notifyServerError({ source: "worker", phase: "job", msg: "scheduled job bookkeeping failed", job: name, error });
            }
            const budgetSkip = failureKind(error) === "budget";
            const aborted = stopping || shutdownSignal.signal.aborted;
            if (!aborted && !budgetSkip && attempt < maxAttempts) {
              const proceed = await waitRetryDelay(retryDelayMs);
              if (proceed) continue;
            }
            // Advance checkpoint only after final attempt (or budget skip) and never on deploy abort.
            if (missed === "once" && !stopping && !shutdownSignal.signal.aborted) {
              await persistLastSlot(name, slotIso).catch(() => {});
            }
            return;
          }
        }
      } finally {
        running.delete(name);
      }
    })();
    running.set(name, { startedAt, promise });
    return promise;
  };

  const tickAt = async (instantMs: number): Promise<void> => {
    if (stopping || shutdownSignal.signal.aborted) return;
    const slot = floorToMinute(instantMs);
    const launched: Promise<void>[] = [];
    for (const entry of entries) {
      if (matchesCron(entry.parsed, slot)) {
        const p = launch(entry, slot);
        if (p) launched.push(p);
      }
    }
    await Promise.all(launched);
  };

  const scheduleNextTick = () => {
    if (!autoTick || stopping || shutdownSignal.signal.aborted) return;
    const nextMinute = lastTickMinute + MINUTE_MS;
    const delayMs = Math.max(50, nextMinute - nowFn() + 50);
    timer = setTimeout(() => {
      timer = null;
      if (stopping || shutdownSignal.signal.aborted) return;
      const nowSlot = floorToMinute(nowFn());
      if (nowSlot > lastTickMinute) {
        const from = Math.max(lastTickMinute + MINUTE_MS, nowSlot - MAX_STALL_MINUTES * MINUTE_MS);
        const due = new Map<string, { entry: Entry; slotMs: number }>();
        for (let t = from; t <= nowSlot; t += MINUTE_MS) {
          for (const entry of entries) {
            if (matchesCron(entry.parsed, t)) due.set(entry.schedule.name, { entry, slotMs: t });
          }
        }
        lastTickMinute = nowSlot;
        for (const { entry, slotMs } of due.values()) launch(entry, slotMs);
      }
      scheduleNextTick();
    }, delayMs);
    timer.unref();
  };

  // Fire `missed: "once"` catch-up runs asynchronously without blocking worker startup.
  if (autoTick) {
    for (const { entry, slotMs } of missedRuns) launch(entry, slotMs);
    scheduleNextTick();
  }

  const handle: SchedulerHandle = {
    names: entries.map((e) => e.schedule.name),
    tickAt,
    stop: async (timeoutMs = STOP_TIMEOUT_MS) => {
      stopping = true;
      stopController.abort();
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (activeScheduler === handle) activeScheduler = null;
      if (!running.size) return;
      const started = performance.now();
      const report = (phase: "start" | "waiting" | "complete") => {
        const now = Date.now();
        const jobs = [...running.entries()]
          .map(([job, info]) => ({ job, elapsedMs: Math.max(0, now - info.startedAt) }))
          .sort((a, b) => a.job.localeCompare(b.job));
        console.log(JSON.stringify({
          level: "info", msg: "scheduler drain", phase,
          elapsedMs: Math.round(performance.now() - started), count: jobs.length, jobs,
        }));
      };
      report("start");
      const progress = setInterval(() => report("waiting"), 10_000);
      progress.unref();
      let timeout: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          Promise.allSettled([...running.values()].map((r) => r.promise)),
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, timeoutMs);
            timeout.unref();
          }),
        ]);
        report("complete");
      } finally {
        clearInterval(progress);
        if (timeout) clearTimeout(timeout);
      }
    },
  };
  activeScheduler = handle;
  return handle;
}

/** Stops the active in-process worker scheduler and drains in-flight tasks. */
export async function stopScheduler(timeoutMs = STOP_TIMEOUT_MS): Promise<void> {
  if (activeScheduler) await activeScheduler.stop(timeoutMs);
}
