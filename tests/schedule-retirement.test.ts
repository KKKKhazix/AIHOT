// Scheduler retirement, in-process EventLoopScheduler semantics (cron matching, missed: "once"
// catch-up, non-reentrant singleton lock, graceful shutdown drain, createdAt migration), and
// high-frequency job_runs throttling (work/anomaly/error/recovery/heartbeat), on PostgreSQL + pg-boss.
import "./setup.ts";
import { pollFor } from "./poll.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { getBoss, MIN_QUEUE_DELETE_AFTER_SECONDS, QUEUE_OPTIONS, RECEIPT_RECOVERY_QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import {
  latestCronSlotBetween,
  matchesCron,
  parseCron,
  scheduleCreatedAt,
  startScheduler,
  stopScheduler,
  WORKER_SCHEDULES_KEY,
} from "@aihot/backend/jobs/scheduler";
import { installModules } from "@aihot/backend/modules";
import { runsOverview } from "@aihot/backend/admin/runs";
import { ENGINE_SCHEDULES, registerSchedules } from "../apps/worker/src/schedules.ts";

after(async () => {
  await stopScheduler(5_000);
  await stopBoss();
  await closeDb();
});

test("parseCron and matchesCron evaluate Beijing-time 5-field expressions accurately", () => {
  const everyFive = parseCron("*/5 * * * *");
  // 2026-06-15 09:05:00 Beijing = 2026-06-15T01:05:00Z
  assert.equal(matchesCron(everyFive, Date.parse("2026-06-15T01:05:00Z")), true);
  assert.equal(matchesCron(everyFive, Date.parse("2026-06-15T01:06:00Z")), false);

  const offsetStep = parseCron("2-59/5 * * * *");
  assert.equal(matchesCron(offsetStep, Date.parse("2026-06-15T01:02:00Z")), true);
  assert.equal(matchesCron(offsetStep, Date.parse("2026-06-15T01:07:00Z")), true);
  assert.equal(matchesCron(offsetStep, Date.parse("2026-06-15T01:05:00Z")), false);

  // Monday 09:00 Beijing (2026-06-15 is Monday)
  const monday9 = parseCron("0 9 * * 1");
  assert.equal(matchesCron(monday9, Date.parse("2026-06-15T01:00:00Z")), true);
  assert.equal(matchesCron(monday9, Date.parse("2026-06-16T01:00:00Z")), false);

  // Sunday accepts both 0 and 7 (2026-06-14 is Sunday)
  const sunday = parseCron("30 3 * * 7");
  assert.equal(matchesCron(sunday, Date.parse("2026-06-13T19:30:00Z")), true);

  // latestCronSlotBetween finds the latest slot strictly after `after` up to `upTo`
  const halfHour = parseCron("0,30 * * * *");
  const slot = latestCronSlotBetween(halfHour, Date.parse("2026-06-15T01:00:00Z"), Date.parse("2026-06-15T02:15:00Z"));
  assert.equal(slot, Date.parse("2026-06-15T02:00:00Z"));
  assert.equal(latestCronSlotBetween(halfHour, Date.parse("2026-06-15T02:00:00Z"), Date.parse("2026-06-15T02:15:00Z")), null);

  assert.throws(() => parseCron("* * *"));
  assert.throws(() => parseCron("60 * * * *"));
});

test("all legacy cron.* queues are retired from pg-boss while worker.schedules, business queues and job_runs history remain", async () => {
  const boss = await getBoss({ supervise: true });
  const retired = ["cron.retired.scheduled", "cron.retired.unscheduled", "cron.paused", "cron.renamed.old"];
  const retiredBusiness = ["sources.mp"];
  for (const name of [...retired, ...retiredBusiness, "cron.kept", "cron.renamed.new", "business.kept"]) {
    await boss.createQueue(name);
    await boss.send(name, { fixture: true }, { startAfter: "2099-01-01" });
  }
  for (const name of [retired[0]!, "cron.paused", "cron.renamed.old", "cron.kept"]) await boss.schedule(name, "0 0 1 1 *");
  const legacyCreatedOn = (await boss.getSchedules("cron.kept"))[0]?.createdOn;
  assert.ok(legacyCreatedOn, "legacy pg-boss schedule has createdOn prior to migration");

  for (const name of retired) {
    await sql`INSERT INTO job_runs (job, status, finished_at) VALUES (${name.slice("cron.".length)}, 'failed', now())`;
  }
  await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES
    ('kept', now() - interval '2 days', now() - interval '2 days', 'failed'),
    ('renamed.new', now() - interval '1 hour', now() - interval '1 hour', 'failed'),
    ('renamed.new', now(), now(), 'ok')`;
  installModules([{ name: "test", schedules: [
    { name: "kept", cron: "0 0 1 1 *", run: async () => ({}) },
    { name: "renamed.new", cron: "0 0 1 1 *", run: async () => ({}) },
    { name: "paused", cron: "0 0 1 1 *", when: () => false, run: async () => ({}) },
  ] }]);

  const handle = await registerSchedules(boss, { autoTick: false });
  const sendIt = await boss.getQueue("__pgboss__send-it");
  if (sendIt) assert.equal(sendIt.deleteAfterSeconds, MIN_QUEUE_DELETE_AFTER_SECONDS);
  for (const [name, opts] of Object.entries(QUEUE_OPTIONS)) {
    if (opts.deleteAfterSeconds !== undefined) {
      assert.ok(
        opts.deleteAfterSeconds >= MIN_QUEUE_DELETE_AFTER_SECONDS,
        `${name} deleteAfterSeconds (${opts.deleteAfterSeconds}) must be >= ${MIN_QUEUE_DELETE_AFTER_SECONDS} to preserve the 24h failed-jobs view`,
      );
    }
  }
  for (const name of RECEIPT_RECOVERY_QUEUES) {
    const secs = QUEUE_OPTIONS[name].deleteAfterSeconds;
    assert.ok(
      secs === undefined || secs >= 7 * 86_400,
      `${name} carries paid-receipt recovery jobs and must keep at least 7 days of failed-job retention (got ${secs})`,
    );
  }

  // Every cron.* queue and retired business queue must be gone from pg-boss (0 cron polling loops!).
  const schedules = await boss.getSchedules();
  for (const name of [...retired, ...retiredBusiness, "cron.kept", "cron.renamed.new"]) {
    assert.ok(!schedules.some((s) => s.name === name), `${name} must not remain in pgboss.schedule`);
    assert.equal(await boss.getQueue(name), null, `${name} leaves no pg-boss execution queue`);
    assert.equal((await sql`SELECT id FROM pgboss.job WHERE name = ${name}`).length, 0);
  }
  // Non-cron business queues must remain untouched.
  assert.ok(await boss.getQueue("business.kept"));
  assert.equal((await sql`SELECT id FROM pgboss.job WHERE name = 'business.kept'`).length, 1);

  // Active schedules live in settings['worker.schedules'] and preserve migrated createdOn.
  const [regRow] = await sql<{ value: Record<string, { cron: string; createdAt: string }> }[]>`
    SELECT value FROM settings WHERE key = ${WORKER_SCHEDULES_KEY}`;
  assert.ok(regRow?.value.kept && regRow?.value["renamed.new"]);
  assert.equal(regRow?.value.paused, undefined);
  assert.equal(regRow?.value["retired.scheduled"], undefined);
  const migratedCreated = await scheduleCreatedAt("kept");
  assert.equal(migratedCreated?.toISOString(), legacyCreatedOn.toISOString(), "migrated schedule preserves legacy createdOn");

  // Overview shows only active jobs from worker.schedules while retired durable history stays in job_runs.
  await sql`INSERT INTO job_runs (job, status, finished_at) VALUES ('hot.rank', 'failed', now())`;
  const overview = await runsOverview();
  const fixtureNames = new Set([...retired, "cron.kept", "cron.renamed.new"].map((name) => name.slice("cron.".length)));
  const jobs = overview.jobs.filter((j) => fixtureNames.has(j.job));
  assert.deepEqual(jobs.map((j) => j.job), ["kept", "renamed.new"]);
  assert.deepEqual(jobs.filter((j) => j.status === "failed").map((j) => j.job), ["kept"]);
  assert.deepEqual(jobs.map((j) => [j.failed_24h, j.runs_24h]), [[0, 0], [1, 2]]);
  for (const name of retired) {
    const job = name.slice("cron.".length);
    assert.equal((await sql`SELECT id FROM job_runs WHERE job = ${job}`).length, 1);
    assert.ok(overview.timeline.some((r) => r.job === job && r.status === "failed"));
  }
  await handle.stop(2_000);
});

test("EventLoopScheduler handles missed: once catch-up, non-reentrant locking, graceful drain, and job_runs throttling", async () => {
  const boss = await getBoss({ supervise: true });
  const baseNow = Date.parse("2026-06-15T02:15:00Z"); // 10:15 Beijing

  // Seed a missed: "once" checkpoint 1 hour earlier (09:15 Beijing) -> missed 09:30 and 10:00, should catch up 10:00 once.
  await sql`INSERT INTO settings (key, value, updated_by)
    VALUES (${WORKER_SCHEDULES_KEY}, ${sql.json({ "test.missed": { cron: "0,30 * * * *", createdAt: new Date(baseNow - 86_400_000).toISOString(), lastSlot: new Date(baseNow - 3600_000).toISOString() } })}, 'test')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;

  let missedRuns = 0;
  let releaseLock: () => void = () => {};
  const lockBlocked = new Promise<void>((r) => { releaseLock = r; });
  let slowStarted!: () => void;
  const slowStartedPromise = new Promise<void>((r) => { slowStarted = r; });
  let slowCalls = 0;

  let probeMode: "ok" | "fail_check" | "throw" = "ok";
  let workCount = 0;

  const handle = await startScheduler(
    boss,
    [
      {
        name: "test.missed",
        cron: "0,30 * * * *",
        missed: "once",
        run: async () => { missedRuns += 1; return { ran: missedRuns }; },
      },
      {
        name: "test.singleton",
        cron: "* * * * *",
        run: async () => {
          slowCalls += 1;
          slowStarted();
          await lockBlocked;
          return { ok: true };
        },
      },
      {
        name: "test.throttled",
        cron: "* * * * *",
        quietHeartbeatMs: 3600_000,
        hasWork: (r) => Number((r as { worked?: number })?.worked ?? 0) > 0,
        isAnomaly: (r) => Number((r as { failing?: number })?.failing ?? 0) > 0,
        run: async () => {
          if (probeMode === "throw") throw new Error("boom");
          if (probeMode === "fail_check") return { failing: 1 };
          const w = workCount;
          workCount = 0;
          return { worked: w, failing: 0 };
        },
      },
    ],
    { now: () => baseNow, autoTick: true },
  );

  // Wait for the async missed: "once" catch-up to finish and advance lastSlot to 10:00 Beijing (02:00Z).
  await pollFor(() => missedRuns === 1, "missed: once startup catch-up");
  const savedSlot = await pollFor(async () => {
    const [row] = await sql<{ slot: string | null }[]>`SELECT value->'test.missed'->>'lastSlot' AS slot FROM settings WHERE key = ${WORKER_SCHEDULES_KEY}`;
    return row?.slot === "2026-06-15T02:00:00.000Z" ? row.slot : null;
  }, "missed: once lastSlot checkpoint");
  assert.equal(savedSlot, "2026-06-15T02:00:00.000Z");

  // Trigger tick 1: starts test.singleton (held open) and persists baseline row for test.throttled.
  const countRuns = async () => (await sql<{ id: number; status: string; detail: Record<string, any> }[]>`
    SELECT id, status, detail FROM job_runs WHERE job = 'test.throttled' ORDER BY id`);
  const tick1 = handle.tickAt(baseNow + 60_000);
  await slowStartedPromise;
  await pollFor(async () => (await countRuns()).length === 1, "tick1 persists baseline throttled row");
  // Trigger tick 2 while test.singleton is still in flight: singleton skips; throttled idle tick writes 0 rows!
  await handle.tickAt(baseNow + 120_000);
  assert.equal(slowCalls, 1, "non-reentrant lock prevents overlapping runs of the same task");
  assert.equal((await countRuns()).length, 1, "idle second tick does not insert a duplicate job_runs row");

  // Work tick persists immediately.
  workCount = 3;
  await handle.tickAt(baseNow + 180_000);
  assert.equal((await countRuns()).length, 2, "work tick persists immediately");

  // Another idle tick stays quiet.
  await handle.tickAt(baseNow + 240_000);
  assert.equal((await countRuns()).length, 2, "idle tick after work stays quiet");

  // Anomaly tick persists every minute, and recovery back to healthy persists immediately!
  probeMode = "fail_check";
  await handle.tickAt(baseNow + 300_000);
  await handle.tickAt(baseNow + 360_000);
  assert.equal((await countRuns()).length, 4, "each anomalous tick persists for exact incident duration");
  probeMode = "ok";
  await handle.tickAt(baseNow + 420_000);
  assert.equal((await countRuns()).length, 5, "recovery from anomaly persists immediately");
  await handle.tickAt(baseNow + 480_000);
  assert.equal((await countRuns()).length, 5, "healthy tick after recovery goes back to quiet");

  // Failure persists immediately and next healthy tick persists recovery immediately.
  probeMode = "throw";
  await handle.tickAt(baseNow + 540_000);
  let rows = await countRuns();
  assert.equal(rows.length, 6);
  assert.equal(rows.at(-1)!.status, "failed");
  probeMode = "ok";
  await handle.tickAt(baseNow + 600_000);
  rows = await countRuns();
  assert.equal(rows.length, 7);
  assert.equal(rows.at(-1)!.status, "ok");

  // Graceful drain waits for in-flight test.singleton before returning.
  let drained = false;
  const stopPromise = handle.stop(5_000).then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false, "stop() waits for in-flight scheduled task");
  releaseLock();
  await Promise.all([tick1, stopPromise]);
  assert.equal(drained, true, "stop() resolves once in-flight task finishes");
});

test("EventLoopScheduler retries failed missed: once tasks once, catches up failed pre-cutover runs, and ops.recover detects object counters", async () => {
  const boss = await getBoss({ supervise: true });
  const baseNow = Date.parse("2026-06-15T02:15:00Z"); // 10:15 Beijing

  // Clean prior test state and simulate pre-cutover + rollback-redeploy migration:
  // - test.cutover-failed: last OK was yesterday, latest 10:00 run FAILED -> must catch up
  // - test.cutover-interrupted: last OK was yesterday, latest 10:00 run was interrupted ('skipped') -> must catch up
  // - test.rollback-done: saved lastSlot is stale (yesterday), but rollback worker completed 10:00 ('ok') -> must NOT re-run
  await sql`INSERT INTO settings (key, value, updated_by)
    VALUES (${WORKER_SCHEDULES_KEY}, ${sql.json({
      "test.rollback-done": { cron: "0 * * * *", createdAt: new Date(baseNow - 48 * 3_600_000).toISOString(), lastSlot: new Date(baseNow - 24 * 3_600_000).toISOString() },
    })}, 'test')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await sql`DELETE FROM job_runs WHERE job IN ('test.retry-once', 'test.cutover-failed', 'test.cutover-interrupted', 'test.rollback-done')`;
  await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES
    ('test.cutover-failed', ${new Date(baseNow - 24 * 3_600_000)}, ${new Date(baseNow - 24 * 3_600_000)}, 'ok'),
    ('test.cutover-failed', ${new Date(Date.parse("2026-06-15T02:00:00Z"))}, ${new Date(Date.parse("2026-06-15T02:00:05Z"))}, 'failed'),
    ('test.cutover-interrupted', ${new Date(baseNow - 24 * 3_600_000)}, ${new Date(baseNow - 24 * 3_600_000)}, 'ok'),
    ('test.cutover-interrupted', ${new Date(Date.parse("2026-06-15T02:00:00Z"))}, ${new Date(Date.parse("2026-06-15T02:00:05Z"))}, 'skipped'),
    ('test.rollback-done', ${new Date(Date.parse("2026-06-15T02:00:00Z"))}, ${new Date(Date.parse("2026-06-15T02:00:05Z"))}, 'ok')`;

  let retryAttempts = 0;
  let cutoverRuns = 0;
  let interruptedRuns = 0;
  let rollbackRuns = 0;
  const handle = await startScheduler(
    boss,
    [
      {
        name: "test.retry-once",
        cron: "0,30 * * * *",
        missed: "once",
        run: async () => {
          retryAttempts += 1;
          if (retryAttempts === 1) throw new Error("transient upload glitch");
          return { attempt: retryAttempts };
        },
      },
      {
        name: "test.cutover-failed",
        cron: "0 * * * *",
        missed: "once",
        run: async () => {
          cutoverRuns += 1;
          return { recovered: true };
        },
      },
      {
        name: "test.cutover-interrupted",
        cron: "0 * * * *",
        missed: "once",
        run: async () => {
          interruptedRuns += 1;
          return { recovered: true };
        },
      },
      {
        name: "test.rollback-done",
        cron: "0 * * * *",
        missed: "once",
        run: async () => {
          rollbackRuns += 1;
          return { duplicate: true };
        },
      },
    ],
    { now: () => baseNow, autoTick: true, retryDelayMs: 10 },
  );

  // Neither pre-cutover 'failed' nor shutdown-interrupted 'skipped' rows may suppress missed: once catch-up at 10:00 Beijing (02:00Z).
  // Conversely, a slot completed ('ok') by an older release during a rollback must NOT re-run on redeploy.
  await pollFor(() => cutoverRuns === 1 && interruptedRuns === 1, "cutover catches up failed and interrupted slots once");
  assert.equal(rollbackRuns, 0, "slot already completed (ok) during rollback must not re-run on redeploy");
  const [rbSlot] = await sql<{ slot: string | null }[]>`
    SELECT value->'test.rollback-done'->>'lastSlot' AS slot FROM settings WHERE key = ${WORKER_SCHEDULES_KEY}`;
  assert.equal(rbSlot?.slot, "2026-06-15T02:00:00.000Z");

  // Trigger test.retry-once at 10:30 Beijing (02:30Z): fails attempt 1, automatically retries once, succeeds on attempt 2.
  await handle.tickAt(Date.parse("2026-06-15T02:30:00Z"));
  assert.equal(retryAttempts, 2, "missed: once schedule automatically retries once after transient failure");
  const retryRows = await sql<{ status: string }[]>`SELECT status FROM job_runs WHERE job = 'test.retry-once' ORDER BY id`;
  assert.deepEqual(retryRows.map((r) => r.status), ["failed", "ok"]);
  const [slotRow] = await sql<{ slot: string | null }[]>`
    SELECT value->'test.retry-once'->>'lastSlot' AS slot FROM settings WHERE key = ${WORKER_SCHEDULES_KEY}`;
  assert.equal(slotRow?.slot, "2026-06-15T02:30:00.000Z");

  // Verify ops.recover hasWork predicate detects all object-shaped counters.
  const recover = ENGINE_SCHEDULES.find((s) => s.name === "ops.recover")!;
  assert.ok(recover.hasWork, "ops.recover defines hasWork");
  assert.equal(recover.hasWork!({ runs: { jobs: 0, fetches: 0 }, receipts: 0, released: { released: 0, requeued: 0 }, jobs: 0, grouping: { enqueued: 0, published: 0 }, deliveries: { unknown: 0, failed: 0 } }), false);
  assert.equal(recover.hasWork!({ runs: { jobs: 1, fetches: 0 } }), true);
  assert.equal(recover.hasWork!({ runs: { jobs: 0, fetches: 1 } }), true);
  assert.equal(recover.hasWork!({ released: { released: 1, requeued: 0 } }), true);
  assert.equal(recover.hasWork!({ released: { released: 0, requeued: 1 } }), true);
  assert.equal(recover.hasWork!({ deliveries: { unknown: 1, failed: 0 } }), true);
  assert.equal(recover.hasWork!({ deliveries: { unknown: 0, failed: 1 } }), true);

  await handle.stop(2_000);
});
