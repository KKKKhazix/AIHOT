// Exercise the scheduled entry point on its own database, including exact cutoffs and a multi-batch backlog.
import "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { dailyRetention, pruneDerivedCache } from "@aihot/backend/operations/retention";

after(closeDb);
const now = new Date("2035-05-01T12:00:00Z");
const ago = (days: number) => new Date(+now - days * 86_400_000);

test("housekeeping expires operational history, 3d collection receipts, and >30d hot_signal payloads without losing running work or dedup keys", async () => {
  await sql`INSERT INTO job_runs (job, status, started_at) VALUES
    ('a','ok',${ago(31)}), ('b','skipped',${ago(31)}), ('c','failed',${ago(91)}),
    ('d','running',${ago(100)}), ('e','failed',${ago(90)}), ('f','ok',${ago(30)})`;
  await sql`INSERT INTO sources (id,name,kind,participation_mode) VALUES
    ('quiet','Quiet','rss','editorial'), ('active','Active','rss','editorial'), ('signal','Signal','x_search','hot_signal')`;
  await sql`INSERT INTO fetch_runs (source_id,status,started_at,detail) VALUES
    ('quiet','running',${ago(120)},'{"n":1}'), ('quiet','ok',${ago(95)},'{"n":2}'), ('quiet','failed',${ago(95)},'{"n":3}'),
    ('quiet','skipped',${ago(40)},'{"n":7}'), ('quiet','skipped',${ago(10)},'{"n":8}'),
    ('active','ok',${ago(31)},'{"n":4}'), ('active','ok',${ago(30)},'{"n":5}'), ('active','ok',${now},'{"n":6}')`;
  await sql`INSERT INTO ingest_events (client,kind,status,created_at)
    SELECT 'old','batch','ok',${ago(91)} FROM generate_series(1,5001)`;
  await sql`INSERT INTO ingest_events (client,kind,status,created_at) VALUES ('keep','batch','ok',${ago(90)})`;
  const [story] = await sql`INSERT INTO stories (public_id,title) VALUES (gen_random_uuid(),'heat') RETURNING id`;
  await sql`INSERT INTO story_heat_hourly (story_id,hour,heat,participants) VALUES
    (${story.id},${ago(31)},2,2), (${story.id},${ago(30)},1,1)`;
  await sql`INSERT INTO story_heat_samples (story_id,sampled_at,heat,participants) VALUES
    (${story.id},${ago(7)},2,2), (${story.id},${ago(6)},1,1)`;
  await sql`INSERT INTO receipts (logical_key,service,purpose,status,response,received_at) VALUES
    ('cold','jina','source_listing','received','{"body":"cold"}',${ago(4)}),
    ('warm','jina','source_listing','received','{"body":"warm"}',${ago(3)})`;
  await sql`INSERT INTO notify_targets (key,purpose,kind) VALUES ('archive','content','log')`;
  await sql`INSERT INTO deliveries (target_key,subject_kind,subject_id,dedupe_key,status,payload,updated_at) VALUES
    ('archive','item','one','cold','skipped','{"body":"cold"}',${ago(61)}),
    ('archive','item','two','warm','skipped','{"body":"warm"}',${ago(60)})`;

  // Expired hot_signal payloads (>30d) compact while keeping row identity, dedup/capture markers, story_signals,
  // downgraded-editorial articles (with a passing analysis), recent signals, and editorial rows intact.
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, body_text, body_html, x_post, raw, content_hash) VALUES
    ('sig-old-x', 'signal', 'x:999001', 'https://x.com/s/status/999001', 'Old signal tweet', ${ago(31)}, ${ago(31)}, 'tweet body', '<p>tweet</p>', '{"tweetId":"999001","text":"hi"}', '{"views":120,"legacy":{"a":1}}', 'hash-x'),
    ('sig-old-detail', 'signal', 'url:https://example.org/d1', 'https://example.org/d1', 'Old signal web', ${ago(31)}, ${ago(31)}, 'web body', '<p>web</p>', NULL, '{"collectionDetail":{"rules":"r1"},"externalId":42,"mpBrowser":{"originalUrl":"https://mp.weixin.qq.com/s/orig","ghid":"gh_1"},"legacy":{"b":2}}', 'hash-d1'),
    ('sig-demoted-ed', 'signal', 'x:999003', 'https://x.com/s/status/999003', 'Demoted editorial post', ${ago(35)}, ${ago(35)}, 'editorial body', '<p>editorial</p>', '{"tweetId":"999003","text":"keep"}', '{"views":50}', 'hash-demoted'),
    ('sig-warm', 'signal', 'x:999002', 'https://x.com/s/status/999002', 'Warm signal tweet', ${ago(30)}, ${ago(30)}, 'warm body', '<p>warm</p>', '{"tweetId":"999002","text":"warm"}', '{"views":10}', 'hash-warm'),
    ('ed-old', 'active', 'url:https://example.org/ed1', 'https://example.org/ed1', 'Old editorial', ${ago(40)}, ${ago(40)}, 'ed body', '<p>ed</p>', NULL, '{"guid":"g1"}', 'hash-ed')`;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, title_zh, summary_zh, score, selected)
    VALUES ('sig-demoted-ed', 1, 'model', 'pass', '已降级编辑稿', '摘要', 82, true)`;
  await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at) VALUES (${story.id}, 'sig-old-x', 'signal', 'signal', 'signal', ${ago(31)})`;

  const first = await dailyRetention(now);
  assert.equal(first.deletedJobRuns, 3);
  assert.equal(first.deletedFetchRuns, 3);
  assert.equal(first.deletedIngestEvents, 5001);
  assert.equal(first.deletedStoryHeat, 1);
  assert.equal(first.deletedHeatSamples, 1);
  assert.equal(first.prunedReceiptPayloads, 1);
  assert.equal(first.prunedHotSignalPayloads, 2);
  assert.equal(first.compactedDeliveryPayloads, 1);
  assert.deepEqual((await sql`SELECT job FROM job_runs ORDER BY job`).map(r => r.job), ["d","e","f"]);
  // Quiet source keeps running (1), its last real ok/failed outcome (3) even when followed by skipped (8), while older skipped (7) is pruned.
  assert.deepEqual((await sql`SELECT detail FROM fetch_runs ORDER BY id`).map(r => r.detail.n), [1,3,8,5,6]);
  assert.deepEqual((await sql`SELECT client FROM ingest_events`).map(r => r.client), ["keep"]);
  assert.deepEqual((await sql`SELECT hour FROM story_heat_hourly`).map(r => r.hour), [ago(30)]);
  assert.deepEqual((await sql`SELECT sampled_at FROM story_heat_samples`).map(r => r.sampled_at), [ago(6)]);
  assert.deepEqual((await sql`SELECT response FROM receipts ORDER BY logical_key`).map(r => r.response),
    [{ _archived: true }, { body: "warm" }]);
  assert.deepEqual((await sql`SELECT payload FROM deliveries ORDER BY dedupe_key`).map(r => r.payload),
    [{ _archived: true }, { body: "warm" }]);

  const articles = new Map((await sql<{ id: string; title: string; url: string; identity_key: string; body_text: string | null; body_html: string | null; x_post: unknown; raw: unknown }[]>`
    SELECT id, title, url, identity_key, body_text, body_html, x_post, raw FROM articles WHERE id IN ('sig-old-x','sig-old-detail','sig-demoted-ed','sig-warm','ed-old')`).map(r => [r.id, r]));
  assert.deepEqual(articles.get("sig-old-x"), {
    id: "sig-old-x", title: "Old signal tweet", url: "https://x.com/s/status/999001", identity_key: "x:999001",
    body_text: null, body_html: null, x_post: null, raw: null,
  });
  assert.deepEqual(articles.get("sig-old-detail"), {
    id: "sig-old-detail", title: "Old signal web", url: "https://example.org/d1", identity_key: "url:https://example.org/d1",
    body_text: null, body_html: null, x_post: null,
    raw: { collectionDetail: { rules: "r1" }, externalId: 42, mpBrowser: { originalUrl: "https://mp.weixin.qq.com/s/orig", ghid: "gh_1" } },
  });
  assert.equal(articles.get("sig-demoted-ed")!.body_text, "editorial body", "downgraded editorial article keeps body for restoration");
  assert.deepEqual(articles.get("sig-demoted-ed")!.x_post, { tweetId: "999003", text: "keep" });
  assert.equal(articles.get("sig-warm")!.body_text, "warm body");
  assert.equal(articles.get("ed-old")!.body_text, "ed body");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = 'sig-old-x'`).length, 1, "story_signals survives payload compaction");

  // Re-listing a compacted >30d hot_signal article with the same headline keeps payloads empty and revision unchanged,
  // while a genuine headline change bumps revision so any prior compliance/editorial analysis is never silently reused.
  const sameRelisted = await upsertMaterial({
    sourceId: "signal",
    url: "https://example.org/d1",
    title: "Old signal web",
    bodyText: "web body",
    bodyHtml: "<p>web</p>",
    via: "fetch",
    discoveredAt: now,
  });
  assert.equal(sameRelisted.created, false);
  assert.equal(sameRelisted.revised, false);
  assert.equal(sameRelisted.processingNeeded, false);
  const [stillEmpty] = await sql<{ revision: number; title: string; body_text: string | null; body_html: string | null }[]>`
    SELECT revision, title, body_text, body_html FROM articles WHERE id = 'sig-old-detail'`;
  assert.deepEqual({ ...stillEmpty }, { revision: 1, title: "Old signal web", body_text: null, body_html: null });

  const correctedDate = ago(31);
  const changedTitle = await upsertMaterial({
    sourceId: "signal",
    url: "https://example.org/d1",
    title: "Corrected signal headline",
    publishedAt: correctedDate,
    publicationTime: correctedDate.toISOString(),
    via: "fetch",
    discoveredAt: now,
  });
  assert.equal(changedTitle.revised, true);
  const [revisedRow] = await sql<{ revision: number; title: string; published_at: Date | null }[]>`
    SELECT revision, title, published_at FROM articles WHERE id = 'sig-old-detail'`;
  assert.deepEqual({ ...revisedRow }, { revision: 2, title: "Corrected signal headline", published_at: correctedDate });

  const again = await dailyRetention(now);
  for (const key of ["deletedJobRuns", "deletedFetchRuns", "deletedIngestEvents", "deletedStoryHeat",
    "deletedGroupingDecisions", "prunedReceiptPayloads", "prunedHotSignalPayloads", "compactedDeliveryPayloads"] as const) assert.equal(again[key], 0, key);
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
    await mkdir(path.join(root, "nested"));
    await put("nested/at-limit", 5, 168);
    await put("nested/refreshed", 5, 200);
    await put("nested/refreshed.etag", 5, 1);
    await put("nested/refreshed.prepared", 5, 200);
    await put("nested/expired", 5, 169);
    // Expired entry (> 7d) with sidecar
    await put("old", 100, 200);
    await put("old.type", 10, 200);
    // The boundary and recently refreshed group survive an exact 640-byte budget.
    await put("mid", 300, 48);
    await put("mid.type", 10, 48);
    await put("fresh", 300, 2);
    await put("fresh.type", 10, 2);

    const prune = (maxBytes: number) => pruneDerivedCache([path.join(root, "missing"), root], {
      maxAgeMs: 7 * 86_400_000, maxBytes, now: t,
    });
    assert.equal(await prune(640), 3);
    const nested = () => readdir(path.join(root, "nested")).then((entries) => entries.sort());
    assert.deepEqual(await nested(), ["at-limit", "refreshed", "refreshed.etag", "refreshed.prepared"]);
    assert.equal(await prune(350), 3, "oldest live entries evict in order across subdirectories");
    assert.deepEqual((await readdir(root)).sort(), ["fresh", "fresh.type", "nested"]);
    assert.deepEqual(await nested(), ["refreshed", "refreshed.etag", "refreshed.prepared"]);
    assert.equal(await prune(350), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
