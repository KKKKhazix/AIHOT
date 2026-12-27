import { fact, mediaSource, report } from "./topic-fixtures.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle } from "@aihot/backend/publication/publish";
import { repairTopicTags } from "@aihot/backend/publication/repair-topic-tags";
import { loadTopicPage } from "@aihot/backend/publication/topics";

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES
    (${mediaSource}, 'Media', 'rss', 'T2', 'editorial', '2100-01-01')`;
});
after(async () => { await stopBoss(); await closeDb(); });

test("publication, repair and correction agree without moving releases, changing selections or creating deliveries", async () => {
  const factId = await fact(null, "视频模型");
  await sql`UPDATE facts SET subject='可灵AI' WHERE id=${factId}`;
  const at = new Date(Date.now() - 3600_000);
  const id = await report({ title: "腾讯与可灵视频模型有了新版本", fact: factId, at });
  const read = () => sql`SELECT tags, selected, seat, visible_after, score, timeline_at, fact_id,
    (SELECT count(*) FROM selected_ledger) AS n FROM publications WHERE article_id = ${id}`;
  const [first] = await read();
  assert.ok(first!.tags.includes("entity:kling"));
  await sql`UPDATE publications SET tags = array_remove(tags, 'entity:kling') WHERE article_id=${id}`;
  assert.equal((await repairTopicTags()).proposed, 1);
  assert.equal((await repairTopicTags({ ids: [], apply: true })).scanned, 0);
  assert.equal((await repairTopicTags({ ids: [id] })).proposed, 1);
  assert.ok(!(await read())[0]!.tags.includes("entity:kling"));
  assert.equal((await repairTopicTags({ ids: [id], apply: true })).written, 1);
  assert.deepEqual((await read())[0], first);
  assert.equal((await repairTopicTags({ apply: true })).proposed, 0);
  assert.equal((await loadTopicPage("kling", 1, new Date()))?.topic.poolTotal, 1);
  await sql`UPDATE facts SET subject='腾讯混元' WHERE id=${factId}`;
  await publishArticle(id);
  const [last] = await read();
  assert.ok(last!.tags.includes("entity:tencent"));
  assert.ok(!last!.tags.includes("entity:kling"));
});

test("repair also removes a hidden false search hit, while preserving text and the original analysis", async () => {
  const at = new Date(Date.now() - 3600_000);
  const factId = await fact(null, "模型发布");
  const id = await report({ title: "腾讯混元推出新模型", fact: factId, subjects: ["qwen"], at });
  // Recreate the old stored projection. A new publication now rejects this tag even before the correction.
  await sql`UPDATE publications SET search_text=search_text || ' qwen' WHERE article_id=${id}`;
  await sql`UPDATE pool_search SET direct=direct || ' qwen' WHERE article_id=${id}`;
  await sql`UPDATE facts SET subject='腾讯混元' WHERE id=${factId}`;
  const [before] = await sql`SELECT direct FROM pool_search WHERE article_id = ${id}`;
  assert.ok(before!.direct.includes("qwen"));
  await repairTopicTags({ apply: true });
  const [row] = await sql`SELECT p.search_text, ps.direct, a.subjects FROM publications p
    JOIN pool_search ps ON ps.article_id=p.article_id JOIN analyses a ON a.id=p.analysis_id WHERE p.article_id=${id}`;
  assert.deepEqual(row!.subjects, ["qwen"]);
  assert.equal(row!.search_text, row!.direct);
  assert.ok(row!.direct.includes("腾讯混元"));
  assert.ok(!row!.direct.includes("qwen"));
});

test("repair removes historical subject terms even when both entity tags already exist", async () => {
  const at = new Date(Date.now() - 3600_000);
  const id = await report({ title: "智谱发布 GLM-5.4", subjects: ["zhipu", "qwen"], at });
  const read = async () => (await sql`SELECT p.revision, p.tags, p.search_text, ps.direct, ps.body, a.subjects
    FROM publications p JOIN pool_search ps ON ps.article_id=p.article_id
    JOIN analyses a ON a.id=p.analysis_id WHERE p.article_id=${id}`)[0]!;
  const canonical = await read();
  assert.ok(canonical.tags.includes("entity:qwen") && !canonical.search_text.includes("qwen"));
  // Before subject filtering the analysis appended both ids, including the hidden secondary subject.
  const legacy = canonical.search_text + " qwen";
  await sql`UPDATE publications SET search_text=${legacy} WHERE article_id=${id}`;
  await sql`UPDATE pool_search SET direct=${legacy} WHERE article_id=${id}`;
  assert.equal((await repairTopicTags()).proposed, 1);
  assert.equal((await repairTopicTags({ ids: [], apply: true })).scanned, 0);
  assert.equal((await repairTopicTags({ ids: [id] })).proposed, 1);
  assert.equal((await read()).direct, legacy);
  assert.equal((await repairTopicTags({ apply: true })).written, 1);
  assert.deepEqual(await read(), canonical);
  // Only the pool copy remains stale. A custom direct projection, however, must survive.
  await sql`UPDATE pool_search SET direct=${legacy} WHERE article_id=${id}`;
  assert.equal((await repairTopicTags({ apply: true })).written, 1);
  assert.deepEqual(await read(), canonical);
  await sql`UPDATE publications SET search_text=${legacy} WHERE article_id=${id}`;
  await sql`UPDATE pool_search SET direct='separate keyword' WHERE article_id=${id}`;
  await repairTopicTags({ apply: true });
  assert.deepEqual(await read(), { ...canonical, direct: "separate keyword" });
  assert.equal((await repairTopicTags()).proposed, 0);
  await sql`UPDATE publications SET search_text=${legacy} WHERE article_id=${id}`;
  await sql`INSERT INTO editorial_overrides (article_id, fields) VALUES
    (${id}, ${sql.json({ tags: ["entity:zhipu", "entity:qwen"] })})`;
  assert.equal((await repairTopicTags({ apply: true })).proposed, 0);
  assert.equal((await read()).search_text, legacy);
});

test("a sibling product in the same company cannot supply a hidden Qwen keyword", async () => {
  const at = new Date(Date.now() - 3600_000);
  const id = await report({ title: "HappyWan 展示瓢虫变车轮视频", subjects: ["qwen"], at });
  const read = async () => (await sql`SELECT p.tags, p.search_text, ps.direct FROM publications p
    JOIN pool_search ps ON ps.article_id=p.article_id WHERE p.article_id=${id}`)[0]!;
  const clean = await read();
  assert.ok(clean.tags.includes("entity:qwen") && !clean.search_text.includes("qwen"));
  await sql`UPDATE publications SET search_text=search_text || ' qwen' WHERE article_id=${id}`;
  await sql`UPDATE pool_search SET direct=direct || ' qwen' WHERE article_id=${id}`;
  assert.equal((await repairTopicTags({ apply: true })).written, 1);
  assert.deepEqual(await read(), clean);
  assert.equal((await repairTopicTags()).proposed, 0);
});

test("repair recognizes both prior subject projections, including a partially filtered publication", async () => {
  const id = await report({ title: "阿里云发布新服务", subjects: ["qwen", "zhipu"], at: new Date(Date.now() - 3600_000) });
  const read = async () => (await sql`SELECT p.search_text, ps.direct FROM publications p
    JOIN pool_search ps ON ps.article_id=p.article_id WHERE p.article_id=${id}`)[0]!;
  const current = await read();
  assert.doesNotMatch(current.search_text, /qwen|zhipu/);
  await sql`UPDATE publications SET search_text=search_text || ' qwen' WHERE article_id=${id}`;
  await sql`UPDATE pool_search SET direct=direct || ' qwen zhipu' WHERE article_id=${id}`;
  assert.equal((await repairTopicTags({ apply: true })).written, 1);
  assert.deepEqual(await read(), current);
  assert.equal((await repairTopicTags()).proposed, 0);
});

test("targeting a newly connected newsroom preserves other tags and leaves a second repair for later", async () => {
  const source = mediaSource + "-apple-cn";
  await sql`INSERT INTO sources (id,name,kind,tier,owner_entity_id,participation_mode,next_fetch_at)
    VALUES (${source},'Apple 中国','rss','T1','apple','editorial','2100-01-01')`;
  const publish = () => report({ source, title: "Apple 智能首批功能随 iOS 27.3 等更新面向中国用户推出",
    subjects: ["qwen"], at: new Date(Date.now() - 3600_000), selected: false });
  const id = await publish();
  const other = await publish();
  const tags = async (article: string) => (await sql`SELECT tags FROM publications WHERE article_id=${article}`)[0]!.tags;
  const expected = await tags(id);
  assert.ok(expected.includes("entity:apple") && expected.includes("entity:qwen"));
  await sql`UPDATE publications SET tags=array_remove(tags,'entity:apple') WHERE article_id IN (${id},${other})`;
  assert.deepEqual(await repairTopicTags({ ids: [id], apply: true }), { scanned: 1, written: 1, proposed: 1, conflicts: 0 });
  assert.deepEqual(await tags(id), expected);
  assert.ok(!(await tags(other)).includes("entity:apple"));
  assert.equal((await repairTopicTags({ ids: [id] })).proposed, 0);
  assert.equal((await repairTopicTags({ ids: [other], apply: true })).written, 1);
});
