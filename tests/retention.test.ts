// Exercise the scheduled entry point on its own database, including exact cutoffs and a multi-batch backlog.
import "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { dailyRetention, pruneDerivedCache } from "@aihot/backend/operations/retention";

after(closeDb);
const now = new Date("2035-05-01T12:00:00Z");
const ago = (days: number) => new Date(+now - days * 86_400_000);

test("housekeeping expires sessions and operational history without losing running work or a quiet source's last run", async () => {
  const [admin] = await sql`INSERT INTO admin_users (email) VALUES ('ops@example.org') RETURNING id`;
  await sql`INSERT INTO admin_sessions (id_hash, user_id, csrf_token, expires_at) VALUES
    ('expired', ${admin.id}, 'x', ${now}), ('live', ${admin.id}, 'y', ${ago(-1)})`;
  await sql`INSERT INTO job_runs (job, status, started_at) VALUES
    ('a','ok',${ago(31)}), ('b','skipped',${ago(31)}), ('c','failed',${ago(91)}),
    ('d','running',${ago(100)}), ('e','failed',${ago(90)}), ('f','ok',${ago(30)})`;
  await sql`INSERT INTO sources (id,name,kind) VALUES ('quiet','Quiet','rss'), ('active','Active','rss')`;
  await sql`INSERT INTO fetch_runs (source_id,status,started_at,detail) VALUES
    ('quiet','running',${ago(120)},'{"n":1}'), ('quiet','ok',${ago(95)},'{"n":2}'), ('quiet','failed',${ago(95)},'{"n":3}'),
    ('active','ok',${ago(91)},'{"n":4}'), ('active','ok',${ago(90)},'{"n":5}'), ('active','ok',${now},'{"n":6}')`;
  await sql`INSERT INTO ingest_events (client,kind,status,created_at)
    SELECT 'old','batch','ok',${ago(91)} FROM generate_series(1,5001)`;
  await sql`INSERT INTO ingest_events (client,kind,status,created_at) VALUES ('keep','batch','ok',${ago(90)})`;
  const [story] = await sql`INSERT INTO stories (public_id,title) VALUES (gen_random_uuid(),'heat') RETURNING id`;
  await sql`INSERT INTO story_heat_hourly (story_id,hour,heat,participants) VALUES
    (${story.id},${ago(31)},2,2), (${story.id},${ago(30)},1,1)`;
  await sql`INSERT INTO receipts (logical_key,service,purpose,status,response,received_at) VALUES
    ('cold','jina','source_listing','received','{"body":"cold"}',${ago(31)}),
    ('warm','jina','source_listing','received','{"body":"warm"}',${ago(30)})`;
  await sql`INSERT INTO notify_targets (key,purpose,kind) VALUES ('archive','content','log')`;
  await sql`INSERT INTO deliveries (target_key,subject_kind,subject_id,dedupe_key,status,payload,updated_at) VALUES
    ('archive','item','one','cold','skipped','{"body":"cold"}',${ago(61)}),
    ('archive','item','two','warm','skipped','{"body":"warm"}',${ago(60)})`;

  const first = await dailyRetention(now);
  assert.equal(first.deletedAdminSessions, 1);
  assert.equal(first.deletedJobRuns, 3);
  assert.equal(first.deletedFetchRuns, 2);
  assert.equal(first.deletedIngestEvents, 5001);
  assert.equal(first.deletedStoryHeat, 1);
  assert.equal(first.prunedReceiptPayloads, 1);
  assert.equal(first.compactedDeliveryPayloads, 1);
  assert.deepEqual((await sql`SELECT id_hash FROM admin_sessions`).map(r => r.id_hash), ["live"]);
  assert.deepEqual((await sql`SELECT job FROM job_runs ORDER BY job`).map(r => r.job), ["d","e","f"]);
  assert.deepEqual((await sql`SELECT detail FROM fetch_runs ORDER BY id`).map(r => r.detail.n), [1,3,5,6]);
  assert.deepEqual((await sql`SELECT client FROM ingest_events`).map(r => r.client), ["keep"]);
  assert.deepEqual((await sql`SELECT hour FROM story_heat_hourly`).map(r => r.hour), [ago(30)]);
  assert.deepEqual((await sql`SELECT response FROM receipts ORDER BY logical_key`).map(r => r.response),
    [{ _archived: true }, { body: "warm" }]);
  assert.deepEqual((await sql`SELECT payload FROM deliveries ORDER BY dedupe_key`).map(r => r.payload),
    [{ _archived: true }, { body: "warm" }]);
  const again = await dailyRetention(now);
  for (const key of ["deletedAdminSessions", "deletedJobRuns", "deletedFetchRuns", "deletedIngestEvents", "deletedStoryHeat",
    "deletedGroupingDecisions", "prunedReceiptPayloads", "compactedDeliveryPayloads"] as const) assert.equal(again[key], 0, key);
});

test("pruneDerivedCache removes expired files and evicts oldest cache groups above the disk byte cap", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aihot-cache-cap-"));
  try {
    const t = Date.parse("2035-05-01T12:00:00Z");
    const put = async (rel: string, bytes: number, ageHours: number) => {
      const file = path.join(root, rel);
      await writeFile(file, Buffer.alloc(bytes, 1));
      const mtime = new Date(t - ageHours * 3600_000);
      await utimes(file, mtime, mtime);
    };
    // Expired entry (> 7d) with sidecar
    await put("old", 100, 200);
    await put("old.type", 10, 200);
    // Live entries within 7d; total 620 bytes > 350 cap -> oldest live group ("mid" + sidecar) evicts first.
    await put("mid", 300, 48);
    await put("mid.type", 10, 48);
    await put("fresh", 300, 2);
    await put("fresh.type", 10, 2);

    const removed = await pruneDerivedCache([root], { maxAgeMs: 7 * 86_400_000, maxBytes: 350, now: t });
    assert.equal(removed, 4, "expired group and oldest over-cap group both remove with sidecars");
    assert.deepEqual((await readdir(root)).sort(), ["fresh", "fresh.type"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
