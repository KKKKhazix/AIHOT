// Relevance rewrites must keep every term mandatory across direct/body fields, retain the
// title and whole-company boosts, deduplicate company/text matches, and preserve filters,
// release scope, literal LIKE characters, tie ordering and empty-page totals.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { loadPool, POOL_PAGE_SIZE, searchTerms } from "@aihot/backend/publication/pool";
import { itemFeed } from "@aihot/backend/publication/feeds";
import { v1Items } from "@aihot/backend/publication/v1";
import { readingApi, READER_LANGUAGES } from "@aihot/contracts/english";
import type { PoolResponse } from "@aihot/contracts/site";
import { buildApp } from "../apps/api/src/app.ts";

const T = `relevance-${tag()}`;
const now = new Date("2026-01-01T12:00:00Z");
const id = (suffix: string) => `${T}-${suffix}`;
const query = (q: string) => ({ channel: "all" as const, category: null, tag: null, tab: "relevance" as const, q, now });
after(closeDb);
before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${T}, ${T}, 'rss', 'T1')`;
});

async function add(suffix: string, direct: string, body: string, options: {
  title?: string; age?: number; channel?: "news" | "x"; category?: "ai-models" | "paper"; tags?: string[];
  visibility?: string; eligible?: boolean; future?: boolean; noSearchRow?: boolean; score?: number;
} = {}) {
  const at = new Date(+now - (options.age ?? 60) * 1000);
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
    VALUES (${id(suffix)}, ${T}, ${id(suffix)}, ${`https://example.org/${id(suffix)}`}, ${options.title ?? "neutral"}, ${at}, ${at})`;
  await sql`INSERT INTO publications (article_id, title, source_id, channel, category, tags, url, discovered_at, timeline_at, sort_at,
    selected, eligible, visibility, visible_after, search_text, score)
    VALUES (${id(suffix)}, ${options.title ?? "neutral"}, ${T}, ${options.channel ?? "news"}, ${options.category ?? "ai-models"}, ${options.tags ?? []},
      ${`https://example.org/${id(suffix)}`}, ${at}, ${at}, ${at}, ${options.future ?? false}, ${options.eligible ?? true},
      ${options.visibility ?? "public"}, ${options.future ? new Date(+now + 60_000) : at}, ${direct}, ${options.score ?? null})`;
  if (!options.noSearchRow) await sql`INSERT INTO pool_search (article_id, direct, body) VALUES (${id(suffix)}, ${direct}, ${body})`;
}

test("one card per source, fact and headline before counting or paging, without losing filtered reports", async () => {
  const marker = id("repeat");
  const title = "Cloud adds live preview";
  const filters = { ...query(""), tag: marker };
  await add("original", "firsttext", "", { title, tags: [marker], score: 55, age: 301 });
  await add("repeat-copy", "othertext", "", { title, tags: [marker, "编码"], score: 65, age: 300 });
  await add("angle", "", "", { title: "How to use live preview", tags: [marker], age: 302 });
  await add("unrelated", "", "", { title, tags: [marker], age: 303 });
  await add("other-source", "", "", { title, tags: [marker], age: 304 });
  await add("pending", "", "", { title, tags: [marker], future: true, age: 305 });
  for (const post of ["part1", "part2"]) {
    await add(post, "", "", { title, tags: [marker], channel: "x", age: 306 });
  }
  const other = id("publisher");
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${other}, ${other}, 'rss', 'T2')`;
  await sql`UPDATE publications SET source_id = ${other} WHERE article_id = ${id("other-source")}`;
  await sql`UPDATE publications SET fact_id = 42 WHERE tags @> ${[marker]}::text[] AND article_id <> ${id("unrelated")}`;
  const page = await loadPool(filters);
  assert.deepEqual(page.items.map(i => i.id), ["original", "angle", "unrelated", "other-source", "part2", "part1"].map(id));
  assert.deepEqual([page.total, page.todayCount], [6, 6]);
  for (const opts of [{ minScore: 60 }, { fields: ["coding"] }, { q: "othertext" }]) {
    assert.deepEqual((await loadPool({ ...filters, ...opts })).items.map(i => i.id), [id("repeat-copy")]);
  }
  for (const by of ["timeline", "published"] as const) {
    const result = await v1Items({ mode: "all", window: "24h", by, category: null, q: null, cursor: null, limit: 1 }, now);
    assert.equal(result.items[0]?.id, id("original"));
    assert.ok(result.page.hasMore);
  }
  const rss = await itemFeed("all", null, { now });
  assert.ok(rss.includes(id("original")) && !rss.includes(id("repeat-copy")));
  await sql`UPDATE publications SET selected = true WHERE article_id = ${id("repeat-copy")}`;
  assert.equal((await loadPool(filters)).items[0]?.id, id("repeat-copy"), "a released selection leads");
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${id("repeat-copy")}`;
  assert.equal((await loadPool(filters)).items[0]?.id, id("original"));
});

test("short and multi-term relevance keep cross-field AND and deterministic score ties", async () => {
  await add("title", "zx qy", "zx qy", { title: "ZX QY", age: 100 });
  await add("cross-a", "zx", "qy", { age: 50 });
  await add("cross-z", "zx", "qy", { age: 50 });
  await add("body", "", "zx qy", { age: 1 });
  await add("partial", "zx", "zx", { age: 10 });
  await add("withdrawn", "zx qy", "zx qy", { visibility: "withdrawn" });
  await add("future", "zx qy", "zx qy", { future: true });
  await add("ineligible", "zx qy", "zx qy", { eligible: false });
  const multi = await loadPool(query("zx qy"));
  assert.deepEqual(multi.items.map(item => item.id), ["title", "cross-z", "cross-a", "body"].map(id));
  assert.equal(multi.total, 4);
  const single = await loadPool(query("zx"));
  assert.deepEqual(single.items.map(item => item.id), ["title", "partial", "cross-z", "cross-a", "body"].map(id));
  const beyond = await loadPool({ ...query("zx qy"), page: 2 });
  assert.deepEqual([beyond.items, beyond.total, beyond.pageCount], [[], 4, 1]);
});

test("mixed company subjects and full legal names follow topic identity in both search orders", async () => {
  await add("mixed", "", "", { title: "腾讯混元发布 Hy4.1", tags: ["entity:qwen", "entity:tencent"] });
  await add("amd", "", "", { title: "AMD 芯片", tags: ["entity:amd"] });
  for (const tab of ["time", "relevance"] as const) {
    for (const [q, expected] of [["Qwen", []], ["腾讯", [id("mixed")]], ["Advanced Micro Devices", [id("amd")]]] as const) {
      const result = await loadPool({ ...query(q), tab });
      assert.deepEqual(result.items.map(row => row.id), expected);
    }
  }
});

test("a family search includes model names but leaves out unrelated company reports", async () => {
  await add("family-member", "", "", { title: "Sonnet 新版发布", tags: ["entity:anthropic"] });
  await add("family-other", "", "", { title: "Anthropic 扩建办公室", tags: ["entity:anthropic"] });
  await add("family-no-subject", "", "", { title: "Opus 音频格式更新" });
  for (const tab of ["time", "relevance"] as const) {
    assert.deepEqual((await loadPool({ ...query("Claude"), tab })).items.map(row => row.id), [id("family-member")]);
  }
});

test("company relevance retains tag-only candidates, boosts and unique totals", async () => {
  await add("company-both", "openai", "openai", { title: "OpenAI", tags: ["entity:openai"], age: 100 });
  await add("company-tag", "", "", { tags: ["entity:openai"], noSearchRow: true, age: 1 });
  await add("company-text", "openai qy", "openai", { title: "OpenAI", age: 60 });
  await add("company-low", "openai", "", { age: 1 });
  await add("company-withdrawn", "openai", "openai", { tags: ["entity:openai"], visibility: "withdrawn" });
  const company = await loadPool(query("OpenAI"));
  assert.deepEqual(company.items.map(item => item.id), ["company-both", "company-tag", "company-text", "company-low"].map(id));
  assert.equal(company.total, 4, "the text-and-tag candidate counts once");
  const product = await loadPool(query("ChatGPT"));
  assert.equal(product.total, 0, "a product query must not expand to every company story");
  const multi = await loadPool(query("openai qy"));
  assert.deepEqual(multi.items.map(item => item.id), [id("company-text")], "only the whole company alias expands the candidates");
});

test("relevance retains combined filters and literal LIKE characters", async () => {
  await add("filtered", "uv", "uv", { channel: "x", category: "paper", tags: [T] });
  await add("wrong-channel", "uv", "uv", { category: "paper", tags: [T] });
  await add("wrong-category", "uv", "uv", { channel: "x", tags: [T] });
  await add("wrong-tag", "uv", "uv", { channel: "x", category: "paper" });
  const filtered = await loadPool({ ...query("uv"), channel: "x", category: "paper", tag: T });
  assert.deepEqual(filtered.items.map(item => item.id), [id("filtered")]);
  await add("literal", "qx%_\\z", "");
  await add("wildcard-lookalike", "qx-anything-z", "");
  assert.deepEqual((await loadPool(query("qx%_\\z"))).items.map(item => item.id), [id("literal")]);
});

test("pool fields match any chosen direction, once per report, with the displayed score and existing filters", async (t) => {
  const app = await buildApp();
  t.after(() => app.close());
  const marker = id("fields");
  const addField = (suffix: string, tags: string[], score?: number, age = 60) =>
    add(suffix, "fieldmatch", "", { tags: [marker, ...tags], score, age, category: "paper" });
  await addField("coding", ["编码"], 54.5, 1);
  await addField("video", ["视频"], 75, 2);
  await addField("both", ["编码", "视频"], 65, 86400);
  await addField("below", ["编码"], 54.4);
  await addField("search-only", ["编码"], 10);
  await addField("unscored", ["编码"]);
  await addField("repo", ["开源/仓库"], 85);
  await add("outside", "fieldmatch", "", { tags: [marker, "视频"], score: 80 });
  await add("wrong-marker", "fieldmatch", "", { tags: ["视频"], score: 80, category: "paper" });
  const base = { channel: "firstParty" as const, category: "paper" as const, tag: marker };
  const scoped = { ...base, fields: ["coding", "video"], minScore: 55 };
  const list = await loadPool({ ...scoped, now });
  assert.deepEqual(list.items.map(i => [i.id, i.score]), [[id("coding"), 55], [id("video"), 75], [id("both"), 65]]);
  assert.deepEqual([list.todayCount, list.total], [2, 3]);

  for (const locale of READER_LANGUAGES) {
    const get = async (params: string) => {
      const res = await app.inject(`${readingApi("/pool", locale)}?${new URLSearchParams(base)}${params}`);
      assert.equal(res.statusCode, 200);
      return res.json<PoolResponse>();
    };
    const original = await get("");
    assert.deepEqual(original.filters, { ...base, q: null, tab: "time" });
    assert.equal(original.total, 6);
    assert.equal((await get("&tab=time.coding")).total, 4, "no score threshold keeps unscored items");
    assert.equal((await get("&tab=time.coding.0")).total, 3, "even a minimum of zero requires a score");
    assert.equal((await get("&q=fieldmatch&tab=time.coding.0")).total, 4, "search still reaches scores below the browse floor");
    assert.equal((await get("&tab=time.55")).total, 4, "score alone includes other fields");
    assert.equal((await get("&tab=time.open-source")).items[0]?.id, id("repo"));
    const filtered = await get("&tab=time.coding.video.55");
    assert.deepEqual(filtered.filters, { ...scoped, q: null, tab: "time" });
    assert.equal(filtered.total, 3, "cached totals distinguish fields and scores");
    const [byTime, byRelevance, coding, stricter] = await Promise.all(
      ["time.coding.video.55", "relevance.coding.video.55", "time.coding.55", "time.coding.video.70"]
        .map(tab => get(`&q=fieldmatch&tab=${tab}`)),
    );
    assert.deepEqual(byTime.items.map(i => i.id), ["coding", "video", "both"].map(id));
    assert.deepEqual(byRelevance.items.map(i => i.id), ["video", "both", "coding"].map(id));
    assert.deepEqual([byTime.total, byRelevance.total, coding.total, stricter.total], [3, 3, 2, 1]);
  }
});

test("field and score checks run before the page boundary in the list and both search orders", async () => {
  const marker = id("pages");
  const tags = [marker, "编码"];
  await add("irrelevant", "pagehit", "", { tags: [marker, "视频"], score: 99, age: 1 });
  await add("too-low", "pagehit", "", { tags, score: 45, age: 2, title: "pagehit" });
  for (let i = 0; i <= POOL_PAGE_SIZE; i++) await add(`match-${i}`, "pagehit", "", { tags, score: 60, age: 10 + i });
  const filters = { channel: "all" as const, category: null, tag: marker, fields: ["coding"], minScore: 55, page: 2, now };
  for (const search of [{}, { q: "pagehit", tab: "time" }, { q: "pagehit", tab: "relevance" }] as const) {
    const result = await loadPool({ ...filters, ...search });
    assert.deepEqual(result.items.map(i => i.id), [id(`match-${POOL_PAGE_SIZE}`)]);
    assert.deepEqual([result.total, result.pageCount], [POOL_PAGE_SIZE + 1, 2]);
  }
});

test("search terms split where Han meets a Latin word, not before digits", () => {
  assert.deepEqual(searchTerms("多模态RAG"), ["多模态", "rag"]);
  assert.deepEqual(searchTerms("claude code更新 gpt-5 deepseek v4"), ["claude", "code", "更新", "gpt-5", "deepseek", "v4"]);
  assert.deepEqual(searchTerms("v4版本"), ["v4", "版本"]);
  assert.deepEqual(searchTerms("10月"), ["10月"]);
});

test("site and API search need a plain Latin term to start a word in the direct text and the body", async () => {
  await add("kv-word", "", "a kv pipeline");
  await add("kv-han", "", "多模态kv系统");
  await add("kv-inside", "", "an mkv file");
  await add("kv-direct", "a kv store", "");
  await add("kv-direct-inside", "an mkv player", "");
  const api = await v1Items({ mode: "all", window: "24h", by: "timeline", category: null, q: "kv", limit: 40, cursor: null }, now);
  assert.deepEqual(api.items.map(item => item.id).sort(), ["kv-direct", "kv-han", "kv-word"].map(id).sort());
  const relevance = await loadPool(query("KV"));
  assert.deepEqual(relevance.items.map(item => item.id).sort(), ["kv-direct", "kv-han", "kv-word"].map(id).sort());
  const time = await loadPool({ ...query("KV"), tab: "time" });
  assert.deepEqual([time.items.map(item => item.id), time.total], [[id("kv-direct")], 1]);
});

test("updated pool keywords keep only the product names that are still present as words", async () => {
  await add("product", "chatgpt openclaw", "", { title: "ChatGPT OpenClaw" });
  assert.equal((await loadPool(query("claw"))).total, 1);
  await sql`UPDATE pool_search SET direct = 'chatgpt preopenclaw 历史关键词' WHERE article_id = ${id("product")}`;
  for (const tab of ["time", "relevance"] as const) {
    const result = await loadPool({ ...query("GPT"), tab });
    assert.deepEqual([result.items.map(item => item.id), result.total], [[id("product")], 1]);
  }
  assert.equal((await loadPool(query("claw"))).total, 0);
  assert.equal((await loadPool(query("GPT 历史关键词"))).total, 1);
});

test("equal relevance ranks a seated selected item, then the higher score, then the newest", async () => {
  await add("tie-new", "wq", "", { age: 1 });
  await add("tie-score", "wq", "", { age: 30 });
  await add("tie-selected", "wq", "", { age: 50 });
  await add("tie-unseated", "wq", "", { age: 40 });
  await sql`UPDATE publications SET score = 80 WHERE article_id = ${id("tie-score")}`;
  await sql`UPDATE publications SET selected = true, score = 10 WHERE article_id = ${id("tie-selected")}`;
  await sql`UPDATE publications SET selected = true, seat = false, score = 5 WHERE article_id = ${id("tie-unseated")}`;
  const result = await loadPool(query("wq"));
  assert.deepEqual(result.items.map(item => item.id), ["tie-selected", "tie-score", "tie-unseated", "tie-new"].map(id));
  assert.equal(result.total, 4);
});
