import "./setup.ts";
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { flushAgentEvents } from "@aihot/backend/notify/agent";
import { checkAlertHeartbeat, startWorkerWatchdog } from "@aihot/backend/operations/watch";
import { pollFor } from "./poll.ts";

const start = Date.now();
const at = (minute: number) => start + minute * 60_000;
const wakes: string[] = [], told: string[] = [];
let status = 200, noticeStatus = 200;
let overlap: (() => Promise<void>) | undefined;
const write = (key: string, when: number, value: Record<string, string> = {}) =>
  sql`INSERT INTO settings (key, value, updated_at) VALUES (${key}, ${sql.json(value)}, ${new Date(when)})
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=EXCLUDED.updated_at`;
async function tick(minute: number) {
  await write("heartbeat.worker", at(minute), { startedAt: new Date(at(-120)).toISOString() });
  await checkAlertHeartbeat(at(minute));
}

beforeEach(async t => {
  assert.ok("mock" in t);
  await sql`DELETE FROM settings WHERE key IN ('heartbeat.worker','watchdog.alerts','alerts.checked','alerts.state') OR key LIKE 'webhook.event.%'`;
  wakes.length = told.length = 0;
  status = noticeStatus = 200;
  overlap = undefined;
  process.env.FEISHU_INTERNAL_ENABLED = "true";
  process.env.WEBHOOK_HUB_URL = "http://127.0.0.1/events";
  process.env.WEBHOOK_HUB_KEY = "test-alert-watch";
  delete process.env.FEISHU_ALERT_WEBHOOK_URL;
  delete process.env.FEISHU_ALERT_CHAT_ID;
  delete process.env.FEISHU_INTERNAL_CHAT_ID;
  t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    await overlap?.();
    if (String(url) === "http://127.0.0.1/tell") {
      if (noticeStatus === 200) told.push(body.text);
      return new Response("{}", { status: noticeStatus });
    }
    assert.equal(String(url), process.env.WEBHOOK_HUB_URL);
    assert.equal(body.subject, "watchdog.alerts");
    assert.equal(body.type, "alert.now");
    wakes.push(body.id);
    return new Response(JSON.stringify({ event: 123, routed: ["ops"] }), { status });
  });
});
after(closeDb);

test("a missing, stopped, silent or just started worker cannot trigger a second incident", async () => {
  await write("alerts.checked", at(-70));
  await checkAlertHeartbeat(start);
  await write("heartbeat.worker", at(-6));
  await checkAlertHeartbeat(start);
  await write("heartbeat.worker", start, { stoppedAt: new Date(start).toISOString() });
  await checkAlertHeartbeat(start);
  await write("heartbeat.worker", start, { startedAt: new Date(at(-1)).toISOString() });
  await checkAlertHeartbeat(start);
  assert.deepEqual([wakes, told], [[], []]);
});

test("restarting workers cannot renew the same scan's startup grace", async () => {
  await write("alerts.checked", at(-10));
  for (const minute of [0, 10, 20, 29, 30, 40, 50, 60]) {
    await write("heartbeat.worker", at(minute), { startedAt: new Date(at(minute)).toISOString() });
    await checkAlertHeartbeat(at(minute));
    assert.equal(wakes.length, minute < 30 ? 0 : 1);
    assert.equal(told.length, minute < 50 ? 0 : 1);
  }
});

test("without a completion marker, count from first observation and recover silently", async () => {
  await tick(0);
  await tick(29);
  assert.equal(wakes.length, 0);
  await tick(30);
  assert.deepEqual(wakes, [`watchdog.alerts:${new Date(start).toISOString()}`]);
  await write("alerts.checked", at(35));
  await tick(36);
  assert.deepEqual(told, []);
});

test("an old state timestamp initializes the clock once, partial checks cannot clear it", async () => {
  await write("alerts.state", at(-20));
  await tick(0);
  await write("alerts.state", at(9));
  await tick(9);
  assert.equal(wakes.length, 0);
  await tick(10);
  await write("alerts.state", at(35));
  await tick(40);
  assert.deepEqual(wakes, [`watchdog.alerts:${new Date(at(-20)).toISOString()}`]);
  assert.equal(told.length, 1);
});

test("two API slots wake once after 30 minutes, tell once after an hour and once on real recovery", async () => {
  await write("alerts.checked", start);
  await write("alerts.state", at(29));
  await tick(29);
  assert.equal(wakes.length, 0);
  for (const minute of [30, 35, 59, 60, 100]) {
    overlap = () => checkAlertHeartbeat(at(minute));
    await Promise.all([tick(minute), tick(minute)]);
    assert.equal(wakes.length, 1);
    assert.equal(told.length, minute < 60 ? 0 : 1);
  }
  assert.match(told[0]!, /自动巡检没有按时完成/);
  await write("alerts.checked", at(105));
  overlap = () => checkAlertHeartbeat(at(105));
  await Promise.all([tick(105), tick(105)]);
  overlap = undefined;
  await tick(110);
  assert.equal(told.length, 2);
  assert.match(told[1]!, /已恢复/);
  await tick(135);
  assert.equal(new Set(wakes).size, 2, "a new outage has its own wake");
});

test("a recovery missed by the API starts a distinct wake without duplicate owner notices", async () => {
  await write("alerts.checked", start);
  await tick(60);
  await write("alerts.checked", at(70));
  await tick(130);
  assert.equal(new Set(wakes).size, 2);
  assert.equal(told.length, 1);
});

test("a temporary transport error uses the existing retry receipt without alerting the owner", async () => {
  await write("alerts.checked", start);
  status = 503;
  await tick(30);
  await tick(35);
  assert.equal(wakes.length, 1);
  status = 200;
  await flushAgentEvents();
  await tick(40);
  assert.deepEqual(wakes, [wakes[0], wakes[0]]);
  assert.deepEqual(told, []);
});

test("a pause stays quiet but an unmatched handoff still escalates and reports recovery once", async () => {
  status = 503;
  for (const [minute, key] of [[0, "paused"], [120, "unrouted"]] as const) {
    await write("alerts.checked", at(minute));
    await tick(minute);
    await tick(minute + 30);
    await sql`UPDATE settings SET value=value || ${sql.json({ accepted: true, [key]: true })}
      WHERE key LIKE 'webhook.event.%' AND value->>'accepted'='false'`;
    await tick(minute + 35);
    await tick(minute + 59);
    assert.equal(told.length, 0);
    await tick(minute + 60);
    await tick(minute + 65);
    assert.equal(told.length, key === "paused" ? 0 : 1);
    await write("alerts.checked", at(minute + 70));
    await tick(minute + 70);
    await tick(minute + 75);
  }
  assert.equal(wakes.length, 2);
  assert.equal(told.length, 2);
  assert.match(told[0]!, /尚未确认/);
  assert.match(told[1]!, /已恢复/);
});

test("a refused handoff warns earlier, and only delivered messages count", async () => {
  await write("alerts.checked", start);
  status = 401;
  noticeStatus = 503;
  await tick(30);
  noticeStatus = 200;
  await tick(35);
  await tick(60);
  assert.equal(told.length, 1);
  assert.match(told[0]!, /尚未确认/);
  await write("alerts.checked", at(65));
  noticeStatus = 503;
  await tick(65);
  noticeStatus = 200;
  await tick(70);
  await tick(75);
  assert.equal(told.length, 2);
  assert.match(told[1]!, /已恢复/);
});

test("the API timer checks the scan even while the worker is healthy", async t => {
  await write("alerts.checked", at(-35));
  await write("heartbeat.worker", Date.now());
  t.mock.timers.enable({ apis: ["setInterval"] });
  const timer = startWorkerWatchdog();
  try {
    t.mock.timers.tick(5 * 60_000);
    await pollFor(() => wakes.length > 0, "the scan watchdog woke the agent");
    assert.equal(wakes.length, 1);
  } finally {
    clearInterval(timer);
  }
});
