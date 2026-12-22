// Ops alerts reach the site's operators: a problem is announced once, repeated no more than its level
// allows (hourly for reader impact), closed with one recovery message.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { NOTHING_TO_JUDGE, upsertMaterial } from "@aihot/backend/content/materials";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { checkAlerts, collectFindings, providerStops, sendDigest } from "@aihot/backend/operations/alerts";
import { CAPABILITIES, invalidateModelCache, modelFor, modelRoute, stepsOnService } from "@aihot/backend/editorial/models";
import { installModules, serverModules } from "@aihot/backend/modules";
import { MODELS } from "@aihot/backend/providers/llm";
import { assertAccepted, paidRequest } from "@aihot/backend/providers/receipts";
import { READER_WORDING } from "@aihot/industry/wording";
import { ALERTS } from "@aihot/site";
import { resolveDelivery } from "@aihot/backend/notify/deliver";
import { runsOverview } from "@aihot/backend/admin/runs";

process.env.COLLECT_ENABLED = "false";
process.env.MODEL_CALLS_ENABLED = "false";

const DAY = 86_400_000;
const T = tag();
const SOURCE = `test-alerts-${T}`;
const stuckIds: string[] = [];
before(async () => {
  await getBoss(); // collectFindings reads the job tables
  await sql`INSERT INTO sources (id, name, kind, next_fetch_at) VALUES (${SOURCE}, 'Test alerts', 'rss', '2100-01-01')`;
  // Ten new articles that have waited three hours: new content is stuck, readers see nothing new.
  for (let i = 0; i < 10; i++) {
    const { articleId } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/${T}-${i}`, title: `stuck ${i}`, bodyStatus: "none", via: "fetch" });
    stuckIds.push(articleId);
  }
  // One left over from yesterday: it outlives this episode, so it must not be what dates it.
  const { articleId: straggler } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/${T}-old`, title: "stuck since yesterday", bodyStatus: "none", via: "fetch" });
  stuckIds.push(straggler);
  await sql`UPDATE articles SET discovered_at = now() - interval '3 hours', processing_state = 'new' WHERE id IN ${sql(stuckIds)}`;
  await sql`UPDATE articles SET discovered_at = now() - interval '40 hours' WHERE id = ${straggler}`;
});
after(async () => {
  await stopBoss();
  await closeDb();
});

test("an outage is announced once, repeated hourly, and closed with one recovery", async () => {
  process.env.COLLECT_ENABLED = "true";
  process.env.MODEL_CALLS_ENABLED = "true";
  try {
    const t0 = Date.now();
    const stuck = (sent: string[]) => sent.filter((k) => k.startsWith("content.process"));

    let r = await checkAlerts(t0);
    assert.deepEqual(stuck(r.sent), ["content.process"]);
    // The episode is dated from when it was first seen: the article left over from yesterday is a fact in
    // the detail, not the start of a backlog that built up in the last three hours.
    const [state] = await sql<{ value: Record<string, { since: string }> }[]>`SELECT value FROM settings WHERE key = 'alerts.state'`;
    assert.equal(Date.parse(state!.value["content.process"]!.since), t0, "the episode is not dated by the oldest waiting article");
    const finding = (await collectFindings(t0)).find((f) => f.key === "content.process")!;
    assert.match(finding.detail!, /最老的一篇 .* 收进/);
    r = await checkAlerts(t0 + 50 * 60_000);
    assert.deepEqual(stuck(r.sent), [], "no repeat within the hour");
    r = await checkAlerts(t0 + 61 * 60_000);
    assert.deepEqual(stuck(r.sent), ["content.process"], "hourly reminder while it lasts");

    await sql`UPDATE articles SET processing_state = 'analyzed' WHERE id IN ${sql(stuckIds)}`;
    r = await checkAlerts(t0 + 70 * 60_000);
    assert.deepEqual(stuck(r.sent), ["content.process:recovered"]);
    r = await checkAlerts(t0 + 80 * 60_000);
    assert.deepEqual(stuck(r.sent), []);
  } finally {
    process.env.COLLECT_ENABLED = "false";
    process.env.MODEL_CALLS_ENABLED = "false";
  }
});

// 10-26 16:00–19:00 the egress proxy dropped: a quarter of the sources fetched each hour failed while the others
// kept bringing articles, so the stall alert stayed quiet and nobody heard. A handful failing is theirs to follow up.
test("many sources failing within the hour is announced while the rest still collect", async () => {
  process.env.COLLECT_ENABLED = "true";
  const now = Date.now();
  const ids = Array.from({ length: 300 }, (_, i) => `${SOURCE}-fetch-${i}`);
  const run = (some: string[], status: "ok" | "failed", minutesAgo: number) => sql`
    INSERT INTO fetch_runs (source_id, started_at, finished_at, status, error)
    SELECT id, ${new Date(now - minutesAgo * 60_000)}, ${new Date(now - minutesAgo * 60_000)}, ${status},
      ${status === "failed" ? "Client network socket disconnected before secure TLS connection was established" : null}
    FROM unnest(${some}::text[]) id`;
  const fetching = async (at = now, open?: Parameters<typeof collectFindings>[1]) =>
    (await collectFindings(at, open)).find((f) => f.key === "content.fetch" || f.key === "content.provider");
  try {
    await sql`INSERT INTO sources (id, name, kind, next_fetch_at) SELECT id, id, 'rss', '2100-01-01' FROM unnest(${ids}::text[]) id`;
    await run(ids, "ok", 90);
    await run(ids.slice(60), "ok", 20);
    await run(ids.slice(0, 49), "failed", 20);
    assert.equal(await fetching(), undefined, "49 failing sources are each one's own follow-up");
    await run(ids.slice(49, 60), "failed", 15);
    const finding = await fetching();
    assert.equal(finding?.level, "now");
    assert.match(finding!.impact!, /300 个信源.*60 个/);
    assert.equal(finding!.since!.getTime(), now - 20 * 60_000, "dated by the first failure still standing");
    // A failing source is not fetched again for hours (its backoff), while the others keep being fetched: neither
    // time passing nor more successes elsewhere is recovery. Nor is pausing collection.
    const open = { "content.fetch": { title: finding!.title, since: finding!.since!.toISOString() } };
    const later = now + 2 * 3600_000;
    await run(ids.slice(60), "ok", -100);
    assert.equal((await fetching(later))?.key, "content.fetch", "still failing two hours on, with nothing refetched");
    process.env.COLLECT_ENABLED = "false";
    const resumed = now + 9 * 3600_000;
    assert.equal((await fetching(resumed, open))?.key, "content.fetch", "paused nine hours: nothing proven");
    process.env.COLLECT_ENABLED = "true";
    await run(ids.slice(60), "ok", -535);
    assert.equal((await fetching(resumed))?.key, "content.fetch", "resumed: the others fetched first prove nothing about these");
    await run(ids.slice(0, 60), "ok", -538);
    assert.equal(await fetching(resumed), undefined, "a source whose next fetch worked no longer counts");
    // A provider that answers with errors is its own outage (2026-11-21 SocialData).
    await sql`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, error)
      SELECT id, ${new Date(resumed)}, ${new Date(resumed)}, 'failed', 'socialdata HTTP 500: {"status":"error"}' FROM unnest(${ids.slice(0, 60)}::text[]) id`;
    const covered = ids[0]!;
    const unrelated = ids[60]!;
    await run([unrelated], "failed", -9 * 60);
    await sql`UPDATE sources SET health = 'failing', fail_count = 5 WHERE id IN ${sql([covered, unrelated])}`;
    const outage = await fetching(resumed + 60_000);
    assert.equal(outage?.level, "today");
    assert.deepEqual([outage?.key, outage?.owner], ["content.provider", "only"]);
    assert.match(outage!.title, /^SocialData 出故障/);
    assert.equal(outage!.since, undefined, "counted from the round that finds it, not from a failure that was already waiting");
    const followUps = async (at: number) => (await collectFindings(at)).filter(f => f.level === "later").map(f => f.key);
    const duringOutage = await followUps(resumed + 60_000);
    assert.ok(!duringOutage.includes(`sources.failing.${covered}`), "the provider outage already covers this source");
    assert.ok(duringOutage.includes(`sources.failing.${unrelated}`), "the independent timeout still needs its own follow-up");
    // 50 failing, one of them the provider's: the way out is what fails, still hourly.
    await sql`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, error)
      SELECT id, ${new Date(resumed + 90_000)}, ${new Date(resumed + 90_000)}, 'failed', 'Client network socket disconnected before secure TLS connection was established' FROM unnest(${ids.slice(0, 49)}::text[]) id`;
    await run(ids.slice(50, 60), "ok", -(9 * 60 + 1.5));
    await run([unrelated], "ok", -(9 * 60 + 1.5));
    assert.equal((await fetching(resumed + 100_000))?.level, "now");
    assert.ok((await followUps(resumed + 100_000)).includes(`sources.failing.${covered}`), "a different failure is visible after the provider outage");
    // A refused key is ours to fix: hourly, as any failure of the way out.
    await sql`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, error)
      SELECT id, ${new Date(resumed + 120_000)}, ${new Date(resumed + 120_000)}, 'failed', 'socialdata HTTP 401: {"message":"Unauthenticated."}' FROM unnest(${ids.slice(0, 60)}::text[]) id`;
    assert.equal((await fetching(resumed + 180_000))?.level, "now");
  } finally {
    await sql`DELETE FROM sources WHERE id IN ${sql(ids)}`;
    process.env.COLLECT_ENABLED = "false";
  }
});

test("individual timeouts do not turn a provider outage into an hourly alert about our connection", async () => {
  process.env.COLLECT_ENABLED = "true";
  const now = Date.now();
  const ids = Array.from({ length: 922 }, (_, i) => `${SOURCE}-provider-${i}`);
  const run = (sourceIds: string[], at: number, error: string | null) => sql`
    INSERT INTO fetch_runs (source_id, started_at, finished_at, status, error)
    SELECT id, ${new Date(at)}, ${new Date(at)}, ${error ? "failed" : "ok"}, ${error}
    FROM unnest(${sourceIds}::text[]) id`;
  const fetching = async (at: number) => (await collectFindings(at)).find(f => f.key === "content.fetch" || f.key === "content.provider");
  try {
    await sql`INSERT INTO sources (id, name, kind, next_fetch_at) SELECT id, id, 'rss', '2100-01-01' FROM unnest(${ids}::text[]) id`;
    await run(ids, now - 60_000, null);
    await run(ids.slice(0, 138), now, 'socialdata HTTP 500: {"status":"error"}');
    assert.equal(await fetching(now), undefined, "138 of 922 is still below the overall warning threshold");
    await run(ids.slice(138, 139), now + 1_000, "The operation was aborted due to timeout");
    const outage = await fetching(now + 1_000);
    assert.equal(outage?.level, "today");
    assert.match(outage!.title, /^SocialData 出故障/);
    await run(ids.slice(139, 188), now + 2_000, "The operation was aborted due to timeout");
    assert.equal((await fetching(now + 2_000))?.level, "now", "a sizeable set of other failures still needs investigation");
  } finally {
    await sql`DELETE FROM sources WHERE id IN ${sql(ids)}`;
    process.env.COLLECT_ENABLED = "false";
  }
});

// 2026-11-21..12-22 SocialData's outages sent the owner 41 messages, each saying there was nothing for him to do.
test("a provider outage is told once after a day, gaps under twelve hours included; our own failing beside it is told at once", async () => {
  process.env.COLLECT_ENABLED = "true";
  const now = Date.now();
  const HOUR = 3600_000;
  const ids = Array.from({ length: 400 }, (_, i) => `${SOURCE}-flap-${i}`);
  const outage = ids.slice(0, 100);
  const run = (sourceIds: string[], at: number, error: string | null) => sql`
    INSERT INTO fetch_runs (source_id, started_at, finished_at, status, error)
    SELECT id, ${new Date(at)}, ${new Date(at)}, ${error ? "failed" : "ok"}, ${error}
    FROM unnest(${sourceIds}::text[]) id`;
  const told = async (hours: number) => (await checkAlerts(now + hours * HOUR)).sent.filter((k) => /^content\.(fetch|provider)/.test(k));
  const SOCIALDATA_500 = 'socialdata HTTP 500: {"status":"error","message":"Failed to fetch data from Twitter"}';
  const fails = (hours: number) => run(outage, now + hours * HOUR, SOCIALDATA_500);
  const works = (hours: number) => run(outage, now + hours * HOUR, null);
  try {
    await sql`INSERT INTO sources (id, name, kind, next_fetch_at) SELECT id, id, 'rss', '2100-01-01' FROM unnest(${ids}::text[]) id`;
    // Failures already standing long before the outage do not start its day.
    await run(ids, now - 40 * HOUR, null);
    await run(ids.slice(0, 1), now - 30 * HOUR, SOCIALDATA_500);
    await run(outage.slice(1), now, SOCIALDATA_500);
    assert.deepEqual(await told(0), [], "nothing the owner can do: not told when it starts");
    await works(1);
    assert.deepEqual(await told(1), []);
    await fails(12.5);
    assert.deepEqual(await told(12.5), [], "back within twelve hours: the same outage");
    assert.deepEqual(await told(23.9), []);
    assert.deepEqual(await told(24), ["content.provider"], "it has lasted a day");
    assert.deepEqual(await told(49), [], "no reminder");
    await works(50);
    assert.deepEqual(await told(50), []);
    assert.deepEqual(await told(61.9), [], "gone for less than twelve hours: no recovery yet");
    assert.deepEqual(await told(62), ["content.provider:recovered"]);

    await fails(70);
    assert.deepEqual(await told(70), []);
    await works(71);
    assert.deepEqual(await told(71), []);
    assert.deepEqual(await told(83), [], "over before it was told: no recovery either");
    await fails(84);
    assert.deepEqual(await told(84), []);
    assert.deepEqual(await told(107), [], "a later outage counts its own day");
    await run(ids.slice(100, 200), now + 107.5 * HOUR, "TypeError: fetch failed");
    assert.deepEqual(await told(107.5), ["content.fetch"], "our own connection failing as well is told at once");
    // Our line works again and the provider still fails: ours is over at once, and the provider's day goes on.
    await run(ids.slice(100, 200), now + 107.8 * HOUR, null);
    await fails(107.8);
    assert.deepEqual(await told(107.8), ["content.fetch:recovered"], "our own outage does not wait to settle");
    assert.deepEqual(await told(108), ["content.provider"], "told though our own was told in between");
    await works(109);
    assert.deepEqual(await told(109), []);
    assert.deepEqual(await told(121), ["content.provider:recovered"]);
  } finally {
    await sql`DELETE FROM sources WHERE id IN ${sql(ids)}`;
    await sql`UPDATE settings SET value = value - 'content.fetch' - 'content.provider' WHERE key = 'alerts.state'`;
    process.env.COLLECT_ENABLED = "false";
  }
});

// 2026-12-05 X changed what its search returns: every fetch succeeded, original posts stopped for a day, and no
// check noticed because the other channels kept bringing articles.
test("editorial X that fetches well but brings almost nothing wakes the agent once per incident", async () => {
  process.env.COLLECT_ENABLED = "true";
  const now = Date.now();
  const HOUR = 3600_000;
  const x = `${SOURCE}-x`;
  const collected = async (label: string, n: number, at: number) => {
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, processing_state)
      SELECT id, ${x}, id, 'https://example.com/' || id, id, ${new Date(at)}, ${new Date(at)}, 'analyzed'
      FROM (SELECT ${`${x}-${label}-`} || i AS id FROM generate_series(1, ${n}::int) i) made`;
  };
  const fetched = (status: "ok" | "failed", n: number, at: number) => sql`INSERT INTO fetch_runs (source_id, started_at, finished_at, status)
    SELECT ${x}, ${new Date(at)}, ${new Date(at)}, ${status} FROM generate_series(1, ${n}::int)`;
  const found = async (at = now) => (await collectFindings(at)).find((f) => f.key.startsWith("content.x-empty:"));
  const round = async (at: number) => {
    const { open, sent } = await checkAlerts(at);
    assert.ok(!sent.some((key) => key.startsWith("content.x-empty")), "never the owner's");
    return open.filter((key) => key.startsWith("content.x-empty"));
  };
  try {
    await sql`INSERT INTO sources (id, name, kind, participation_mode, next_fetch_at) VALUES (${x}, 'X', 'x_search', 'editorial', '2100-01-01')`;
    await fetched("ok", 20, now - HOUR);
    await collected("week1", 9, now - 7 * DAY - HOUR);
    await collected("week2", 60, now - 14 * DAY - HOUR);
    await collected("week3", 9, now - 21 * DAY - HOUR);
    assert.equal(await found(), undefined, "too little usually comes in to say that nothing did");
    await collected("week1b", 11, now - 7 * DAY - HOUR);
    await collected("week3b", 11, now - 21 * DAY - HOUR);
    await collected("today", 3, now - HOUR);
    const finding = await found();
    assert.deepEqual([finding?.level, finding?.agentOnly], ["today", true]);
    assert.match(finding!.detail!, /只收进 3 篇.*中位数是 20 篇.*成功 100%/);

    // Fetches failing is an outage, which has its own alert.
    await fetched("failed", 20, now - HOUR);
    assert.equal(await found(), undefined);
    await fetched("ok", 1, now - HOUR);

    const first = await round(now);
    assert.equal(first.length, 1);
    assert.deepEqual(await round(now + 10 * 60_000), first, "the same incident keeps its key: the agent is not woken again");
    await collected("tomorrow", 1, now + 0.5 * HOUR);
    assert.equal(await found(now + 0.5 * HOUR), undefined, "a fifth of the usual is not almost nothing");
    assert.deepEqual(await round(now + 0.5 * HOUR), first);
    await sql`DELETE FROM articles WHERE id LIKE ${`${x}-tomorrow-%`}`;
    assert.deepEqual(await round(now + HOUR), first, "swinging around the line is the same incident");
    await collected("later", 40, now + 1.5 * HOUR);
    assert.deepEqual(await round(now + 2 * HOUR), first);
    assert.deepEqual(await round(now + 14 * HOUR), [], "over once a whole window has been normal");
  } finally {
    await sql`DELETE FROM articles WHERE source_id = ${x}`;
    await sql`DELETE FROM sources WHERE id = ${x}`;
    process.env.COLLECT_ENABLED = "false";
  }
});

// A restart, a paused valve, or old failures leaving the initial detection window cannot
// close an open incident. A partial repair must keep the remaining work visible.
test("content incidents survive restarts, pauses, aging failures and partial recovery", async () => {
  process.env.COLLECT_ENABLED = "true";
  process.env.MODEL_CALLS_ENABLED = "true";
  const now = Date.now();
  const sent = (result: Awaited<ReturnType<typeof checkAlerts>>) => result.sent.filter(k => k.startsWith("content.process"));
  try {
    await sql`UPDATE articles SET processing_state='new',discovered_at=${new Date(now - 3 * 3600_000)} WHERE id IN ${sql(stuckIds)}`;
    assert.deepEqual(sent(await checkAlerts(now)), ["content.process"]);
    await sql`INSERT INTO settings(key,value) VALUES('heartbeat.worker',${sql.json({ startedAt: new Date(now + 60_000).toISOString() })})`;
    assert.deepEqual(sent(await checkAlerts(now + 2 * 60_000)), [], "a restart does not resolve the backlog");
    assert.ok((await collectFindings(now + 2 * 60_000)).some(f => f.key === "content.process"));
    process.env.MODEL_CALLS_ENABLED = "false";
    assert.deepEqual(sent(await checkAlerts(now + 3 * 60_000)), [], "pausing processing is not recovery");
    process.env.MODEL_CALLS_ENABLED = "true";
    await sql`UPDATE articles SET discovered_at=${new Date(now - 3600_000)} WHERE id IN ${sql(stuckIds)}`;
    assert.deepEqual(sent(await checkAlerts(now + 4 * 60_000)), [], "requeued failed work is not complete before the two-hour waiting threshold");
    await sql`UPDATE articles SET processing_state='failed',discovered_at=${new Date(now - 2 * 3600_000)} WHERE id IN ${sql(stuckIds)}`;
    assert.deepEqual(sent(await checkAlerts(now + 2 * 3600_000)), ["content.process"], "unresolved failures do not age out");
    await sql`UPDATE articles SET processing_state='analyzed' WHERE id IN ${sql(stuckIds.slice(1))}`;
    assert.deepEqual(sent(await checkAlerts(now + 2 * 3600_000 + 60_000)), [], "one unfinished article still blocks recovery");
    await sql`UPDATE articles SET processing_error=${NOTHING_TO_JUDGE} WHERE id=${stuckIds[0]!}`;
    assert.deepEqual(sent(await checkAlerts(now + 2 * 3600_000 + 2 * 60_000)), ["content.process:recovered"], "a page that may never open does not");
  } finally {
    await sql`DELETE FROM settings WHERE key='heartbeat.worker'`;
    await sql`UPDATE articles SET processing_state='analyzed',processing_error=NULL WHERE id IN ${sql(stuckIds)}`;
    process.env.COLLECT_ENABLED = "false";
    process.env.MODEL_CALLS_ENABLED = "false";
  }
});

// Alerts about a paid service name the steps currently routed to it: the admin choice, else a valid
// environment choice, else the site default. Failed calls a step made before it moved do not list it;
// module steps count alike, and a step with nothing to do (an empty word list) is left out.
test("refusal and spent-budget alerts name the steps currently routed to the provider", async () => {
  const label = CAPABILITIES.score.label.split("（")[0]!;
  const fallback = CAPABILITIES.score.default;
  const other = Object.keys(MODELS).find((key) => MODELS[key]!.service !== MODELS[fallback]!.service)!;
  const services = [MODELS[fallback]!.service, MODELS[other]!.service];
  const installed = serverModules();
  const envs = Object.fromEntries(["SCORE_MODEL", "ALERT_TEST_MODEL"].map((key) => [key, process.env[key]]));
  const budgets = await sql`SELECT * FROM budgets WHERE service IN ${sql(services)}`;
  // Both services refused three scoring calls in the last hour and spent their daily budget.
  for (const service of services) {
    const [receipt] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,purpose,status)
      VALUES (${`alert-routing-${service}`},${service},'score_article','failed') RETURNING id`;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await sql`INSERT INTO receipt_attempts(receipt_id,service,attempt,status,error,origin)
        VALUES(${receipt!.id},${service},${attempt},'failed','HTTP 402 insufficient balance','live')`;
    }
    await sql`INSERT INTO budgets(service,per_minute,per_hour,per_day) VALUES(${service},0,0,3) ON CONFLICT(service) DO UPDATE SET per_day=3`;
  }
  try {
    for (const [route, env, admin, current] of [
      ["the site default", undefined, undefined, services[0]],
      ["an environment choice", other, undefined, services[1]],
      ["the admin choice over the environment", other, fallback, services[0]],
      ["a valid environment choice over an unknown admin choice", other, "unknown-model", services[1]],
      ["the default over an unknown environment choice", "unknown-model", undefined, services[0]],
    ] as const) {
      if (env === undefined) delete process.env.SCORE_MODEL; else process.env.SCORE_MODEL = env;
      await sql`DELETE FROM settings WHERE key = 'models.score'`;
      if (admin) await sql`INSERT INTO settings(key,value) VALUES ('models.score', ${sql.json({ model: admin })})`;
      invalidateModelCache();
      const findings = await collectFindings();
      for (const service of services) for (const key of [`provider.refused.${service}`, `budget.day.${service}`]) {
        assert.equal(findings.find((f) => f.key === key)!.impact!.includes(label), service === current, `${route}: ${key}`);
      }
    }
    installModules([...installed, { name: "alert-test", models: { alertTest: { label: "模块测试步骤（说明）", env: "ALERT_TEST_MODEL", purposes: [] } } }]);
    process.env.ALERT_TEST_MODEL = other;
    assert.ok((await providerStops(services[1]!)).includes("模块测试步骤"));
    const wording = CAPABILITIES.wording.label.split("（")[0]!;
    assert.equal((await providerStops(MODELS[await modelFor("wording")]!.service)).includes(wording), READER_WORDING.length > 0);
  } finally {
    installModules(installed);
    for (const [key, value] of Object.entries(envs)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await sql`DELETE FROM settings WHERE key = 'models.score'`;
    await sql`DELETE FROM receipts WHERE logical_key LIKE 'alert-routing-%'`;
    await sql`DELETE FROM budgets WHERE service IN ${sql(services)}`;
    if (budgets.length) await sql`INSERT INTO budgets ${sql(budgets)}`;
    invalidateModelCache();
  }
});

// Backup failures may overwrite the latest-attempt summary. Alert age must use the last successful
// run; repeated failures must not reset it. With no success ever, age starts at the first attempt.
test("backup failures still escalate after fifty hours without a success", async () => {
  Object.assign(process.env, {
    DB_BACKUP_STORE_SECRET_ID: "test-backup-key", DB_BACKUP_STORE_SECRET_KEY: "test-backup-secret",
    DB_BACKUP_STORE_BUCKET: "test-bucket", DB_BACKUP_STORE_REGION: "test-region",
  });
  const now = Date.now();
  const old = new Date(now - 51 * 3600_000);
  try {
    await sql`INSERT INTO settings (key, value) VALUES ('backup.last', ${sql.json({ at: new Date(now).toISOString(), uploaded: false, filesError: "tar failed" })})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('ops.backup', ${old}, ${old}, 'ok')`;
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('ops.backup', ${new Date(now)}, ${new Date(now)}, 'failed')`;
    const backup = async () => (await collectFindings(now)).filter((f) => f.key.startsWith("backup."));
    assert.equal((await backup())[0]?.level, "today", "the fresh failed attempt must not hide a stale successful backup");
    await sql`DELETE FROM job_runs WHERE job = 'ops.backup'`;
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('ops.backup', ${old}, ${old}, 'failed')`;
    await sql`DELETE FROM settings WHERE key = 'backup.last'`;
    assert.equal((await backup())[0]?.level, "today", "never-successful backups must also escalate");
    await sql`UPDATE job_runs SET started_at = ${new Date(now)}, finished_at = ${new Date(now)} WHERE job = 'ops.backup'`;
    assert.equal((await backup())[0]?.level, "later", "a first failed attempt does not claim two days of failure");
  } finally {
    for (const key of Object.keys(process.env)) if (key.startsWith("DB_BACKUP_STORE_")) delete process.env[key];
  }
});

// Baidu push failures: an hour of "please retry later" is not news; a day of them, or a revoked token that
// never heals, is a follow-up until one run succeeds again.
test("a Baidu push failing for a day is a follow-up; one success clears it", async () => {
  const now = Date.now();
  const hours = (h: number) => new Date(now - h * 3600_000);
  const finding = async () => (await collectFindings(now)).find((f) => f.key === "seo.baidu-push");
  try {
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('seo.baidu-push', ${hours(30)}, ${hours(30)}, 'ok')`;
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status, error)
      VALUES ('seo.baidu-push', ${hours(20)}, ${hours(20)}, 'failed', 'Error: Baidu push failed: 401 token is not valid')`;
    assert.equal(await finding(), undefined, "failing for less than a day can be Baidu having a bad hour");
    await sql`UPDATE job_runs SET started_at = ${hours(26)}, finished_at = ${hours(26)} WHERE job = 'seo.baidu-push' AND status = 'failed'`;
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status, error)
      VALUES ('seo.baidu-push', ${hours(1)}, ${hours(1)}, 'failed', 'Error: Baidu push failed: 401 token is not valid')`;
    const open = await finding();
    assert.equal(open?.level, "later");
    assert.match(open?.detail ?? "", /401 token is not valid/);
    await sql`INSERT INTO job_runs (job, started_at, finished_at, status) VALUES ('seo.baidu-push', ${hours(0.5)}, ${hours(0.5)}, 'ok')`;
    assert.equal(await finding(), undefined);
  } finally {
    await sql`DELETE FROM job_runs WHERE job = 'seo.baidu-push'`;
  }
});

// Failure cases: scoring succeeded but identity work failed outside processing_state; a short normal
// wait creates noise; withdrawn/rejected/completed items stay counted; unknown paid work is called
// harmless or automatically recoverable after its one automatic release has already been used;
// a successful repair leaves an alert open; the runs page cannot identify the affected news;
// a new material revision inherits the original candidate's old timestamp and immediately alerts.
test("selected identity delays show reader impact, recovery state and the affected articles", async () => {
  const now = Date.now();
  const source = "grouping-alert-source";
  const make = async (id: string, age: number, state: "pending" | "failed" | "complete", candidate = true, visibility = "public") => {
    const at = new Date(now - age * 60_000);
    await sql`INSERT INTO articles(id,source_id,identity_key,url,title,published_at,discovered_at,timeline_at,grouping_status,grouping_error)
      VALUES(${id},${source},${id},${`https://example.com/${id}`},${id},${at},${at},${at},${state},${state === "failed" ? "identity provider timed out" : null})`;
    await sql`INSERT INTO publications(article_id,source_id,title,summary,eligible,selected,selection_candidate,visibility,
      selected_ready_at,discovered_at,timeline_at,sort_at,url,category,channel)
      VALUES(${id},${source},${`新闻 ${id}`},'摘要',true,false,${candidate},${visibility},${at},${at},${at},${at},${`https://example.com/${id}`},'industry','news')`;
  };
  process.env.COLLECT_ENABLED = "true";
  process.env.MODEL_CALLS_ENABLED = "true";
  try {
    await sql`INSERT INTO sources(id,name,kind,tier,participation_mode) VALUES(${source},'Grouping alerts','rss','T1','editorial')`;
    await make("group-alert-brief", 2, "pending");
    await make("group-alert-revision", 48 * 60, "pending");
    await sql`INSERT INTO article_revisions(article_id,revision,title,created_at)
      VALUES('group-alert-revision',1,'current material revision',${new Date(now)})`;
    await make("group-alert-done", 30, "complete");
    await make("group-alert-rejected", 30, "failed", false);
    await make("group-alert-withdrawn", 30, "failed", true, "withdrawn");
    const finding = async () => (await collectFindings(now)).find((f) => f.key === "content.grouping");
    assert.equal(await finding(), undefined, "normal waits and content no longer eligible do not alert");

    await make("group-alert-failed", 20, "failed");
    let warning = await finding();
    assert.equal(warning?.level, "now");
    assert.match(warning!.impact!, /1 条.*精选/);
    assert.match(warning!.heals!, /人工|处理后/);
    assert.match(warning!.detail!, /group-alert-failed/);
    const runs = await runsOverview();
    assert.equal(runs.grouping.waiting, 3, "the runs page includes normal waits but no false candidates");
    assert.equal(runs.grouping.needsAttention, 1);
    assert.ok(runs.grouping.items.some((item) => item.articleId === "group-alert-failed" && item.recovery === "manual"));

    const [receipt] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,purpose,subject,status)
      VALUES('group-alert-receipt','deepseek','event_identity','article:group-alert-failed','unknown') RETURNING id`;
    await sql`UPDATE articles SET grouping_receipt_id=${receipt!.id} WHERE id='group-alert-failed'`;
    warning = await finding();
    assert.match(warning!.heals!, /自动/);
    assert.match(warning!.heals!, /30 分钟/);
    await sql`INSERT INTO receipt_attempts(receipt_id,service,attempt,status,error)
      VALUES(${receipt!.id},'deepseek',1,'failed','自动放行：结果未知超过 30 分钟，未核对是否计费')`;
    warning = await finding();
    assert.match(warning!.heals!, /人工|处理后/);
    assert.match(warning!.detail!, new RegExp(`#${receipt!.id}`));

    await checkAlerts(now);
    await sql`UPDATE articles SET grouping_status='complete' WHERE id IN ('group-alert-brief','group-alert-revision')`;
    await sql`UPDATE publications SET selected_ready_at=${new Date(now)} WHERE article_id='group-alert-failed'`;
    assert.ok((await finding())?.key, "restarting identity work must not hide an open incident for another ten minutes");
    assert.ok(!(await checkAlerts(now + 60_000)).sent.includes("content.grouping:recovered"));
    await sql`UPDATE articles SET grouping_status='complete',grouped_at=now(),grouping_receipt_id=NULL WHERE id='group-alert-failed'`;
    assert.equal(await finding(), undefined, "successful identity repair clears the reader-impact finding");
    assert.ok((await checkAlerts(now + 2 * 60_000)).sent.includes("content.grouping:recovered"));
    assert.equal((await runsOverview()).grouping.needsAttention, 0);
  } finally {
    process.env.COLLECT_ENABLED = "false";
    process.env.MODEL_CALLS_ENABLED = "false";
    await sql`DELETE FROM publications WHERE source_id=${source}`;
    await sql`DELETE FROM articles WHERE source_id=${source}`;
    await sql`DELETE FROM sources WHERE id=${source}`;
    await sql`DELETE FROM receipt_attempts WHERE receipt_id IN (SELECT id FROM receipts WHERE logical_key='group-alert-receipt')`;
    await sql`DELETE FROM receipts WHERE logical_key='group-alert-receipt'`;
    await sql`UPDATE settings SET value=value-'content.grouping' WHERE key='alerts.state'`;
  }
});

test("the ops digest does not describe unknown paid work as harmless or already retried", async () => {
  const lines: string[] = [];
  const log = console.log;
  const enabled = process.env.FEISHU_INTERNAL_ENABLED;
  process.env.FEISHU_INTERNAL_ENABLED = "false";
  try {
    await sql`INSERT INTO receipts(logical_key,service,purpose,status) VALUES('digest-unknown-impact','deepseek','event_identity','unknown')`;
    console.log = (value: unknown) => { lines.push(String(value)); };
    await sendDigest();
    const message = lines.join("\n");
    assert.match(message, /结果.*未知|结果.*确认/);
    assert.doesNotMatch(message, /以下事项不影响读者|自动重试过一次/);
  } finally {
    console.log = log;
    if (enabled === undefined) delete process.env.FEISHU_INTERNAL_ENABLED;
    else process.env.FEISHU_INTERNAL_ENABLED = enabled;
  }
});

// The request and alert layers must agree: TPM quota errors are temporary, spending
// refusals need attention, and an unrelated input error mentioning "balance" is not an outage.
test("provider alerts distinguish account refusals from throttling and input errors", async () => {
  const cases: [string, number, unknown, boolean][] = [
    ["zhipu", 429, { error: { code: "1113", message: "account unavailable" } }, true],
    ["dashscope", 429, { error: { code: "insufficient_quota", message: "You exceeded your current quota, please check your plan and billing details." } }, false],
    ["dashscope", 403, { code: "Arrearage" }, true],
    ["dashscope", 401, { code: "InvalidApiKey" }, true],
    ["dashscope", 429, { code: "BudgetLimitExceeded", message: "budget reached" }, true],
    ["llm", 429, { error: { message: "x".repeat(900), code: "credit_balance_exhausted" } }, true],
    ["mimo", 400, { error: { message: "invalid balance parameter" } }, false],
  ];
  for (const [service, status, body, expected] of cases) {
    const purpose = `alert-429-${tag()}`;
    try {
      let calls = 0;
      await assert.rejects(paidRequest({ service, purpose, identity: purpose }, async () => {
        calls++;
        assertAccepted(service, status, JSON.stringify(body));
        return { response: null };
      }));
      assert.equal(calls, 1);
      const finding = (await collectFindings()).find(f => f.key === `provider.refused.${service}`);
      assert.equal(!!finding, expected, `${service}: ${JSON.stringify(body)}`);
      if (finding) assert.equal(finding.owner, true, "only the owner can pay or fix the account");
    } finally {
      await sql`DELETE FROM receipts WHERE purpose=${purpose}`;
    }
  }
});

test("DashScope rechecks a model denial before alerting, and reuses a successful retry", async () => {
  const model = "qwen3.7-flash";
  const key = `provider.refused.dashscope:${model}`;
  const finding = async () => (await collectFindings()).find(f => f.key === key);
  const request = { service: "dashscope", model, purpose: `access-retry-${tag()}`, identity: tag() };
  const denied = () => assertAccepted("dashscope", 403, '{"error":{"code":"AccessDenied.Unpurchased"}}');
  try {
    let calls = 0;
    const recover = async () => {
      if (++calls === 1) denied();
      assert.equal(await finding(), undefined, "no notice while retrying");
      return { response: { ok: true } };
    };
    const result = await paidRequest(request, recover);
    assert.equal((await paidRequest(request, recover)).reused, true);
    assert.equal(calls, 2);
    const attempts = await sql`SELECT status FROM receipt_attempts WHERE receipt_id=${result.receiptId} ORDER BY attempt`;
    assert.deepEqual(attempts.map(a => a.status), ["failed", "received"]);
    assert.equal(await finding(), undefined);

    let refused = 0;
    await assert.rejects(paidRequest({ ...request, identity: tag() }, async () => {
      if (++refused > 1) assert.equal(await finding(), undefined, "no notice before the final answer");
      denied();
      return { response: null };
    }), /AccessDenied.Unpurchased/);
    assert.equal(refused, 3);
    const alert = await finding();
    assert.equal(alert?.owner, true);
    assert.match(alert!.heals!, /重试/);
    const now = Date.now();
    assert.ok((await checkAlerts(now)).sent.includes(key));
    // An account refusal comes in later, but another denial finishes before the next scan.
    await assert.rejects(paidRequest({ ...request, identity: tag() }, async () => {
      assertAccepted("dashscope", 403, '{"code":"Arrearage"}');
      return { response: null };
    }));
    await sql`UPDATE receipt_attempts SET started_at=now() + interval '1 second'
      WHERE receipt_id IN (SELECT id FROM receipts WHERE purpose=${request.purpose} AND attempts=3)`;
    assert.match((await finding())!.action!, /余额/);
    assert.ok((await checkAlerts(now + 60_000)).sent.includes(key), "debt must not wait for the daily reminder");
    assert.ok(!(await checkAlerts(now + 120_000)).sent.includes(key));
  } finally {
    await sql`DELETE FROM receipts WHERE purpose=${request.purpose}`;
    await sql`UPDATE settings SET value=value-${key}::text WHERE key='alerts.state'`;
  }
});

test("a retry interrupted by the caller deadline resurfaces unless the same model answers", async () => {
  const model = "qwen3.7-flash";
  const key = `provider.refused.dashscope:${model}`;
  const deadline = new AbortController();
  const request = { service: "dashscope", model, purpose: `deadline-${tag()}`, identity: tag(), deadline: deadline.signal };
  try {
    await assert.rejects(paidRequest(request, async () => {
      deadline.abort();
      assertAccepted("dashscope", 403, '{"code":"AccessDenied.Unpurchased"}');
      return { response: null };
    }), { name: "AbortError" });
    const [attempt] = await sql`SELECT error FROM receipt_attempts WHERE receipt_id IN (SELECT id FROM receipts WHERE purpose=${request.purpose})`;
    assert.doesNotMatch(attempt!.error, /(?:^| )HTTP 403/, "the previous worker must not alert during a rollout");
    const finding = async (now: number) => (await collectFindings(now)).find(f => f.key === key);
    assert.equal(await finding(Date.now()), undefined);
    const later = Date.now() + 120_000;
    assert.ok((await checkAlerts(later)).sent.includes(key));
    assert.match((await finding(later))!.heals!, /中断/);
    const [saved] = await sql`SELECT error FROM receipt_attempts WHERE receipt_id IN (SELECT id FROM receipts WHERE purpose=${request.purpose})`;
    assert.match(saved!.error, / HTTP 403:/, "the announced denial survives rollback to the previous worker");
    await paidRequest({ ...request, deadline: undefined }, async () => ({ response: { ok: true } }));
    assert.equal(await finding(later), undefined);
    assert.ok((await checkAlerts(later + 60_000)).sent.includes(`${key}:recovered`));
  } finally {
    await sql`DELETE FROM receipts WHERE purpose=${request.purpose}`;
  }
});

test("a server failure on retry does not establish restored model access", async () => {
  const request = { service: "dashscope", model: "qwen3.7-flash", purpose: `partial-retry-${tag()}`, identity: tag() };
  const key = `provider.refused.dashscope:${request.model}`;
  let calls = 0;
  try {
    await assert.rejects(paidRequest(request, async () => {
      if (++calls === 1) assertAccepted("dashscope", 403, '{"code":"AccessDenied.Unpurchased"}');
      assertAccepted("dashscope", 503, "down");
      return { response: null };
    }), /503/);
    assert.equal(calls, 2);
    const later = Date.now() + 120_000;
    assert.ok((await checkAlerts(later)).sent.includes(key));
    assert.ok((await checkAlerts(later + 3600_000)).open.includes(key));
    await paidRequest(request, async () => ({ response: { ok: true } }));
    assert.ok((await checkAlerts(later + 3600_000)).sent.includes(`${key}:recovered`));
  } finally {
    await sql`DELETE FROM receipts WHERE purpose=${request.purpose}`;
  }
});

// Window expiry, resending and an explicit drop are not successful delivery.
test("failed deliveries remain open after a day and through resend until confirmed", async () => {
  const now = Date.now();
  await sql`INSERT INTO notify_targets(key,purpose,kind) VALUES('lifecycle','content','log')`;
  const [d] = await sql<{ id: number }[]>`INSERT INTO deliveries(target_key,subject_kind,subject_id,dedupe_key,status,updated_at)
    VALUES('lifecycle','test','1','1','failed',now()-interval '23 hours') RETURNING id`;
  assert.ok((await checkAlerts(now)).open.includes("deliveries.failed"));
  assert.ok((await checkAlerts(now+25*3600_000)).open.includes("deliveries.failed"), "age does not resend the card");
  await sql`UPDATE deliveries SET status='sending',attempts=1,updated_at=now() WHERE id=${d!.id}`;
  assert.ok((await checkAlerts(now+25*3600_000+60_000)).open.includes("deliveries.failed"), "starting the resend is not arrival");
  await sql`UPDATE deliveries SET status='unknown' WHERE id=${d!.id}`;
  await resolveDelivery(d!.id, {outcome:"sent",note:"confirmed in group"}, "test");
  assert.ok((await checkAlerts(now+25*3600_000+120_000)).sent.includes("deliveries.failed:recovered"));
});

test("a refused provider stays open without a newer successful call", async () => {
  const now=Date.now();
  const [r]=await sql<{id:number}[]>`INSERT INTO receipts(logical_key,service,purpose,status) VALUES('lifecycle-refusal','deepseek','summarize_article','failed') RETURNING id`;
  for(let n=1;n<=3;n++) await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,status,error) VALUES(${r!.id},${n},'deepseek','failed','deepseek HTTP 402 insufficient balance')`;
  assert.ok((await checkAlerts(now)).open.includes("provider.refused.deepseek"));
  await sql`UPDATE receipt_attempts SET started_at=now()-interval '2 hours' WHERE receipt_id=${r!.id}`;
  assert.ok((await checkAlerts(now+2*3600_000)).open.includes("provider.refused.deepseek"), "silence cannot establish restored access");
  await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,status) VALUES(${r!.id},4,'deepseek','received')`;
  assert.ok((await checkAlerts(now+2*3600_000+60_000)).sent.includes("provider.refused.deepseek:recovered"));
});

test("a deliberately dropped delivery closes without claiming successful delivery", async () => {
  const now = Date.now();
  const [d] = await sql<{ id: number }[]>`INSERT INTO deliveries(target_key,subject_kind,subject_id,dedupe_key,status)
    VALUES('lifecycle','test','drop','drop','failed') RETURNING id`;
  await checkAlerts(now);
  await resolveDelivery(d!.id, { outcome: "drop", note: "owner accepted the missing old card" }, "test");
  const result = await checkAlerts(now + 60_000);
  assert.ok(result.sent.includes("deliveries.failed:closed"));
  assert.ok(!result.sent.includes("deliveries.failed:recovered"));
});

// Success on a different model proves neither the old allowance nor the old work recovered.
// Switching away changes the current impact, while the unresolved old limit remains explicit.
test("provider recovery follows the refused model and current routing", async () => {
  const now = Date.now();
  const before = process.env.PREFILTER_MODEL;
  const beforeFeedback = process.env.FEEDBACK_MODEL;
  process.env.PREFILTER_MODEL = "qwen3.7-flash";
  // The other step on this model stays away, so the prefilter's switch below leaves it unused.
  process.env.FEEDBACK_MODEL = "qwen3.8-flash";
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,model,purpose,status)
    VALUES('refusal-model-scope','dashscope','qwen3.7-flash','prefilter_article','failed') RETURNING id`;
  try {
    for (let attempt = 1; attempt <= 3; attempt++) await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,error)
      VALUES(${r!.id},${attempt},'dashscope','qwen3.7-flash','failed','dashscope HTTP 429: {"code":"BudgetLimitExceeded"}')`;
    await checkAlerts(now);
    await sql`UPDATE receipt_attempts SET started_at=now()-interval '2 hours' WHERE receipt_id=${r!.id}`;
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status)
      VALUES(${r!.id},4,'dashscope','qwen3.8-flash','received')`;
    assert.ok((await checkAlerts(now+2*3600_000)).open.includes('provider.refused.dashscope:qwen3.7-flash'), 'another model cannot prove recovery');
    let finding=(await collectFindings(now+2*3600_000)).find(f=>f.key==='provider.refused.dashscope:qwen3.7-flash')!;
    assert.match(finding.impact!, /精选预筛/);
    assert.doesNotMatch(finding.impact!, /结构抽取/);
    process.env.PREFILTER_MODEL = "qwen3.8-flash";
    invalidateModelCache();
    finding=(await collectFindings(now+2*3600_000)).find(f=>f.key==='provider.refused.dashscope:qwen3.7-flash')!;
    assert.equal(finding.level,'later');
    assert.match(finding.impact!, /当前.*未使用.*旧限制.*未验证/);
    assert.ok(!(await checkAlerts(now+2*3600_000+60_000)).sent.includes('provider.refused.dashscope:qwen3.7-flash:recovered'));
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status)
      VALUES(${r!.id},5,'dashscope','qwen3.7-flash','received')`;
    assert.ok((await checkAlerts(now+2*3600_000+120_000)).sent.includes('provider.refused.dashscope:qwen3.7-flash:recovered'));
  } finally {
    if (before===undefined) delete process.env.PREFILTER_MODEL; else process.env.PREFILTER_MODEL=before;
    if (beforeFeedback===undefined) delete process.env.FEEDBACK_MODEL; else process.env.FEEDBACK_MODEL=beforeFeedback;
    invalidateModelCache();
    await sql`DELETE FROM receipts WHERE id=${r!.id}`;
  }
});

// The evaluated fallback is an active route even when no primary uses that supplier.
test("provider impact includes the same evaluated fallback as modelRoute", async () => {
  const envs = Object.fromEntries(Object.values(CAPABILITIES).map(c => [c.env, process.env[c.env]]));
  MODELS["test-primary"] = { ...MODELS["deepseek-flash"]!, key: "test-primary" };
  MODELS["test-backup"] = { ...MODELS["glm-5.3-flash"]!, key: "test-backup", fallbackFor: { summarize: "test-primary" } };
  try {
    for (const c of Object.values(CAPABILITIES)) process.env[c.env] = "test-primary";
    invalidateModelCache();
    const route = await modelRoute("summarize");
    assert.equal(route.fallbackModel, "test-backup");
    const steps = await stepsOnService("zhipu", new Set(["glm-5.3-flash"]));
    assert.ok(steps.includes("标题摘要"), "the fallback can fail and stop articles even without a primary on this supplier");
    assert.ok(!steps.includes("精选评分"), "an unevaluated fallback is not invented for other steps");
  } finally {
    for (const [key, value] of Object.entries(envs)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    delete MODELS["test-primary"];
    delete MODELS["test-backup"];
    invalidateModelCache();
  }
});

test("a refusal first seen after switching models survives the first-hour window", async () => {
  const before = process.env.PREFILTER_MODEL;
  const beforeFeedback = process.env.FEEDBACK_MODEL;
  const now = Date.now();
  process.env.PREFILTER_MODEL = "qwen3.8-flash";
  process.env.FEEDBACK_MODEL = "qwen3.8-flash";
  invalidateModelCache();
  const key = "provider.refused.dashscope:qwen3.7-flash";
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,model,purpose,status)
    VALUES('refusal-already-switched','dashscope','qwen3.7-flash','prefilter_article','failed') RETURNING id`;
  try {
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,error,started_at)
      VALUES(${r!.id},1,'dashscope','qwen3.7-flash','failed','dashscope HTTP 429: {"code":"BudgetLimitExceeded"}',${new Date(now-60_000)})`;
    await checkAlerts(now);
    const finding = (await collectFindings(now+2*3600_000)).find(f => f.key===key);
    assert.equal(finding?.level, "later", "a switched-away limit is still unverified after the detection window");
    await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,started_at)
      VALUES(${r!.id},2,'dashscope','qwen3.7-flash','received',${new Date(now+2*3600_000)})`;
    const recovered = await checkAlerts(now+2*3600_000+60_000);
    assert.ok(!recovered.open.includes(key));
    assert.ok(!recovered.sent.includes(`${key}:recovered`), "an incident never announced separately has no unsolicited recovery notice");
  } finally {
    if (before===undefined) delete process.env.PREFILTER_MODEL; else process.env.PREFILTER_MODEL=before;
    if (beforeFeedback===undefined) delete process.env.FEEDBACK_MODEL; else process.env.FEEDBACK_MODEL=beforeFeedback;
    invalidateModelCache();
    await sql`DELETE FROM receipts WHERE id=${r!.id}`;
  }
});

test("content.collect accepts a healthy editorial source heartbeat without recent fetch_runs rows", async () => {
  process.env.COLLECT_ENABLED = "true";
  const now = Date.now();
  const quietMin = Math.min(Number(process.env.ALERT_QUIET_MINUTES || ALERTS.quietMinutes), 1440);
  const quietFetchMin = Math.min(Math.max(ALERTS.quietWhileFetchingMinutes, quietMin), 1440);
  const articleAgeMin = quietMin + Math.max(1, Math.min(30, Math.floor((quietFetchMin - quietMin) / 2)));
  const articleAt = new Date(now - articleAgeMin * 60_000);
  const oldRun = new Date(now - (quietMin + 60) * 60_000);
  const heartbeatSource = `${SOURCE}-hb-${tag()}`;
  try {
    await sql`DELETE FROM fetch_runs`;
    await sql`UPDATE articles SET discovered_at = ${articleAt}`;
    await sql`UPDATE sources SET last_ok_at = ${oldRun} WHERE enabled = true`;
    await sql`INSERT INTO sources (id, name, kind, health, last_ok_at, next_fetch_at)
      VALUES (${heartbeatSource}, 'Heartbeat Source', 'rss', 'ok', ${new Date(now - 10 * 60_000)}, '2100-01-01')`;
    await sql`INSERT INTO fetch_runs (source_id, started_at, finished_at, status)
      VALUES (${heartbeatSource}, ${oldRun}, ${oldRun}, 'ok')`;

    const healthy = (await collectFindings(now)).find((f) => f.key === "content.collect");
    assert.equal(healthy, undefined, "recent sources.last_ok_at heartbeat must suppress false content.collect stall alerts");

    // Once the heartbeat ages past quietMin too, content.collect must alert normally.
    await sql`UPDATE sources SET last_ok_at = ${oldRun} WHERE id = ${heartbeatSource}`;
    const stalled = (await collectFindings(now)).find((f) => f.key === "content.collect");
    assert.equal(stalled?.key, "content.collect", "stale last_ok_at and stale fetch_runs must trigger content.collect");
  } finally {
    await sql`DELETE FROM sources WHERE id = ${heartbeatSource}`;
    process.env.COLLECT_ENABLED = "false";
  }
});
