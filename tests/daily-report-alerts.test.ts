import "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { beijingAt } from "@aihot/contracts/time";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { closeDb, sql } from "@aihot/backend/db";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { checkAlerts, collectFindings } from "@aihot/backend/operations/alerts";
import { publishArticle } from "@aihot/backend/publication/publish";
import { tag } from "./setup.ts";

const at = (date: string, time = "10:00") => beijingAt(date, time).getTime();
const key = (date: string) => `report.daily:${date}`;
const daily = (keys: string[]) => keys.filter(k => k.startsWith("report.daily"));
async function report(date: string) {
  await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at) VALUES('daily',${date},${new Date(at(date))},${new Date(at(date))},'{}',${new Date(at(date))})`;
}
before(async () => { await getBoss(); });
beforeEach(async () => {
  Object.assign(process.env, { COLLECT_ENABLED: "true", MODEL_CALLS_ENABLED: "true", FEISHU_INTERNAL_ENABLED: "false" });
  await sql`DELETE FROM reports`;
  await sql`DELETE FROM job_runs WHERE job='reports.compose'`;
  await sql`DELETE FROM settings WHERE key IN ('alerts.state','heartbeat.worker')`;
});
after(async () => { await stopBoss(); await closeDb(); });

test("midnight preserves a missing edition; each date recovers only when its report exists", async () => {
  let result = await checkAlerts(at("2026-10-06", "23:30"));
  assert.deepEqual(daily(result.sent), [key("2026-10-06")]);
  result = await checkAlerts(at("2026-10-07", "00:10"));
  assert.deepEqual(daily(result.open), [key("2026-10-06")]);
  assert.deepEqual(daily(result.sent), []);
  result = await checkAlerts(at("2026-10-07"));
  assert.deepEqual(daily(result.open).sort(), [key("2026-10-06"), key("2026-10-07")]);
  await report("2026-10-07");
  result = await checkAlerts(at("2026-10-07", "10:10"));
  assert.deepEqual(daily(result.sent), [`${key("2026-10-07")}:recovered`]);
  assert.deepEqual(daily(result.open), [key("2026-10-06")]);
  await report("2026-10-06");
  assert.deepEqual(daily((await checkAlerts(at("2026-10-07", "10:20"))).sent), [`${key("2026-10-06")}:recovered`]);
  assert.deepEqual(daily((await checkAlerts(at("2026-10-07", "10:30"))).sent), []);
});

test("recent gap detection uses report activity and each edition's overdue time", async () => {
  await sql`INSERT INTO job_runs(job,started_at,status) VALUES('reports.compose',${new Date(at("2026-10-05"))},'failed')`;
  await report("2026-10-06");
  const findings = await collectFindings(at("2026-10-07", "09:59"));
  assert.deepEqual(daily(findings.map(f => f.key)), [key("2026-10-05")]);
  await report("2026-09-01");
  assert.deepEqual(daily((await collectFindings(at("2026-10-07"))).map(f => f.key)),
    [1,2,3,4,5,7].map(d => key(`2026-10-0${d}`)));
});

test("open dates outlive disabled generation and restarts keep checking missing editions", async () => {
  await checkAlerts(at("2026-10-01"));
  process.env.MODEL_CALLS_ENABLED = "false";
  let result = await checkAlerts(at("2026-10-07"));
  assert.deepEqual(daily(result.open), [key("2026-10-01")]);
  assert.deepEqual(daily(result.sent), []);
  process.env.MODEL_CALLS_ENABLED = "true";
  await sql`INSERT INTO settings(key,value) VALUES('heartbeat.worker',${sql.json({ startedAt: new Date(at("2026-10-07")).toISOString() })})`;
  result = await checkAlerts(at("2026-10-07"));
  assert.deepEqual(daily(result.open), [key("2026-10-01"), key("2026-10-07")]);
  assert.ok(result.sent.includes(key("2026-10-01")), "a restart keeps checking the unresolved edition");
  await sql`DELETE FROM settings WHERE key='heartbeat.worker'`;
  result = await checkAlerts(at("2026-10-07"));
  assert.deepEqual(result.sent, [], "rechecking after the restart does not duplicate the reminder");
  process.env.COLLECT_ENABLED = "false";
  await report("2026-10-01");
  assert.ok((await checkAlerts(at("2026-10-07", "10:10"))).sent.includes(`${key("2026-10-01")}:recovered`));
});

test("an edition still missing past the scan window is closed once instead of reminded forever", async () => {
  await checkAlerts(at("2026-10-01"));
  let result = await checkAlerts(at("2026-10-08"));
  assert.ok(result.sent.includes(`${key("2026-10-01")}:expired`));
  assert.ok(!result.open.includes(key("2026-10-01")));
  result = await checkAlerts(at("2026-10-08", "12:00"));
  assert.ok(!result.sent.some(k => k.startsWith(key("2026-10-01"))));
});

test("missed hot stories with <= 1 editorial source surface as an agent-only follow-up and clear once covered", async () => {
  const T = tag();
  const nowMs = at("2026-10-09", "09:00");
  const inside = new Date(nowMs - 3600_000);
  const ed1 = `test-blind-ed1-${T}`;
  const ed2 = `test-blind-ed2-${T}`;
  const sigs = Array.from({ length: 10 }, (_, i) => `test-blind-sig-${i}-${T}`);
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
            VALUES (${ed1}, 'Ed 1', 'rss', 'T2', 'editorial', '2100-01-01'),
                   (${ed2}, 'Ed 2', 'rss', 'T2', 'editorial', '2100-01-01')`;
  for (const sid of sigs) {
    await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
              VALUES (${sid}, ${sid}, 'x_search', 'T2', 'hot_signal', '2100-01-01')`;
  }
  const [st] = await sql<{ id: number }[]>`
    INSERT INTO stories (public_id, title, first_report_at, latest_at)
    VALUES (${randomUUID()}, ${`Blind Spot Launch ${T}`}, ${inside}, ${inside}) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`
    INSERT INTO facts (public_id, story_id, title, subject, action, object)
    VALUES (${`bf${T}`}, ${st!.id}, 'Blind spot fact', 'Lab', 'launch', 'Model') RETURNING id`;

  for (let i = 0; i < 10; i++) {
    const sid = sigs[i]!;
    const { articleId } = await upsertMaterial({
      sourceId: sid, url: `https://example.com/blind-${T}-${i}`, title: `Sig ${i}`, bodyText: "b", bodyStatus: "ok",
      via: "fetch", publishedAt: inside, discoveredAt: inside,
    });
    await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
              VALUES (${st!.id}, ${articleId}, ${`source:${sid}`}, ${sid}, 'signal', ${inside})`;
  }

  // 10 hot signals, 0 selected, 0 editorial -> surfaces in collectFindings as agent-only later follow-up, never in checkAlerts.
  const findings = await collectFindings(nowMs);
  const blind = findings.find((f) => f.key === "hot.blind-spot");
  assert.ok(blind, "blind-spot hot story surfaces in collectFindings");
  assert.equal(blind.level, "later");
  assert.equal(blind.agentOnly, true);
  assert.match(blind.detail ?? "", new RegExp(`s=${st!.id}`));
  const checked = await checkAlerts(nowMs);
  assert.ok(!checked.sent.includes("hot.blind-spot") && !checked.open.includes("hot.blind-spot"));

  // Adding a second editorial source clears the <= 1 editorial source blind spot.
  for (const [idx, sid] of [ed1, ed2].entries()) {
    const { articleId } = await upsertMaterial({
      sourceId: sid, url: `https://example.com/blind-ed-${T}-${idx}`, title: `Ed ${idx}`, bodyText: "b", bodyStatus: "ok",
      via: "fetch", publishedAt: inside, discoveredAt: inside,
    });
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
              VALUES (${articleId}, 1, 'rule', 'pass', 'industry', ${`标题 ${idx}`}, ${`摘要 ${idx}`}, 60, false)`;
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${articleId}, 'report')`;
    await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${inside} WHERE id = ${articleId}`;
    await publishArticle(articleId, { now: inside, releasedAt: inside });
  }
  const afterCovered = await collectFindings(nowMs);
  assert.equal(afterCovered.some((f) => f.key === "hot.blind-spot"), false);

  // When more than 5 blind-spot stories exist, title carries the full count and detail lists the overflow story IDs.
  const extraStories: number[] = [];
  for (let s = 0; s < 6; s++) {
    const [extra] = await sql<{ id: number }[]>`
      INSERT INTO stories (public_id, title, first_report_at, latest_at)
      VALUES (${randomUUID()}, ${`Overflow Blind Spot ${s} ${T}`}, ${inside}, ${inside}) RETURNING id`;
    extraStories.push(extra!.id);
    for (let i = 0; i < 10; i++) {
      const sid = sigs[i]!;
      const { articleId } = await upsertMaterial({
        sourceId: sid, url: `https://example.com/blind-${T}-ov-${s}-${i}`, title: `Ov ${s}-${i}`, bodyText: "b", bodyStatus: "ok",
        via: "fetch", publishedAt: inside, discoveredAt: inside,
      });
      await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
                VALUES (${extra!.id}, ${articleId}, ${`source:${sid}`}, ${sid}, 'signal', ${inside})`;
    }
  }
  const overflow = (await collectFindings(nowMs)).find((f) => f.key === "hot.blind-spot");
  assert.ok(overflow);
  assert.match(overflow.title, /^6 条/);
  assert.match(overflow.detail ?? "", new RegExp(`另 1 条（s=${extraStories[5]}）`));
});
