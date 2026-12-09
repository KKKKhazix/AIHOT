// Plane 4 reading-value & independent-source echo invariants (events/selection-value.ts):
// a duplicate joining an already-selected fact stays eligible as representative without extra LLM calls;
// a low-increment follow-up stays in /all without a selected seat and cannot be revived by copies;
// a selected composite supplies 60d reading background without becoming a fact; unseen/withdrawn/old
// reports never count as prior coverage; historical & composite candidates face Plane 4 anti-duplication
// without ever performing cross-story mergeFactInto; independent sources keep their own card and retire
// their author's echo posts atomically; semantically stable kept revisions skip re-billing while
// substantive revisions re-evaluate value atomically.
import { embeddingsStub, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { groupArticle } from "@aihot/backend/events/group";
import { activeEditorialIndex } from "@aihot/backend/events/index";
import { candidateViews } from "@aihot/backend/events/recall";
import { SelectionValueSchema } from "@aihot/backend/events/relate";
import { publishArticle } from "@aihot/backend/publication/publish";
import { loadTimeline } from "@aihot/backend/publication/timeline";
import { setVisibility } from "@aihot/backend/admin/content";
import { installModules } from "@aihot/backend/modules";
import { stopBoss } from "@aihot/backend/jobs/queue";

const sourceId = `news-value-${tag()}`;
const ownArticles = `${sourceId}-own-articles`, ownPosts = `${sourceId}-own-posts`;

let pairAnswer: string | null = null;
let pairFails = false;
let valueFails = false;
let pairCalls = 0;
let valueCalls = 0;
let relation = "SAME_STORY";
let sameOccurrenceTitle: string | null = null;
let selection: unknown = { addsValue: true, reason: "明确的新结果" };
const users: string[] = [];

const provider = await stub((_hit, req) => {
  const body = JSON.parse(req.body);
  const user = String(body.messages.at(-1).content);
  users.push(user);
  if (user.includes("报道 A")) {
    pairCalls += 1;
    if (pairFails) return { choices: [{ message: { content: "不是 JSON" } }] };
    return {
      choices: [{
        message: {
          content: JSON.stringify({ a: "a", b: "b", relation: pairAnswer ?? relation, confidence: 1, difference: "" }),
        },
      }],
    };
  }
  if (user.includes("已公开精选参考 R")) {
    valueCalls += 1;
    if (valueFails) return { choices: [{ message: { content: "不是 JSON" } }] };
    return { choices: [{ message: { content: JSON.stringify(selection) } }] };
  }
  const ids = [...user.matchAll(/【候选 (C\d+)】/g)].map((m) => m[1]!);
  const matching = new Set(
    [...user.matchAll(/【候选 (C\d+)】[^\n]*?事实：(.*)）/g)]
      .filter((m) => sameOccurrenceTitle && m[2]?.includes(sameOccurrenceTitle))
      .map((m) => m[1]!),
  );
  const decisions = ids.map((id) => ({
    id,
    relation: sameOccurrenceTitle ? (matching.has(id) ? "SAME_OCCURRENCE" : "UNRELATED") : relation,
    confidence: 1,
  }));
  return { choices: [{ message: { content: JSON.stringify({ decisions }) } }] };
});

process.env.DEEPSEEK_BASE_URL = `${provider.url}/v1`;
process.env.DEEPSEEK_API_KEY = "test-key";
const embeddings = await embeddingsStub();

before(async () => {
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES
    (${sourceId},'News value','rss','T1','editorial','2100-01-01'),
    (${ownArticles},'Owner articles','mp_account','T1_5','editorial','2100-01-01'),
    (${ownPosts},'Owner posts','x_search','T1_5','editorial','2100-01-01')`;
  installModules([{ name: "test-owner", independentSelectedSources: [ownArticles], independentSelectedEchoes: { [ownPosts]: ownArticles } }]);
});
after(async () => { installModules([]); await provider.close(); await embeddings.close(); await stopBoss(); await closeDb(); });

let familyIndex = 0;
const family = () => Array.from({ length: 24 }, (_, i) => String.fromCharCode(0x3400 + familyIndex * 30 + i)).join("") + (++familyIndex, "");
/** Ages a previously published root/card back `hours` (non-backfill) so fresh follow-up queries at `now` hit GRAY_FACT instead of auto-merging or becoming historical. */
async function ageCard(articleId: string, hours = 80) {
  await sql`UPDATE articles SET published_at = now() - make_interval(hours => ${hours}),
    discovered_at = now() - make_interval(hours => ${hours}),
    timeline_at = now() - make_interval(hours => ${hours}), backfill = false WHERE id = ${articleId}`;
  await sql`UPDATE publications SET published_at = now() - make_interval(hours => ${hours}),
    discovered_at = now() - make_interval(hours => ${hours}),
    timeline_at = now() - make_interval(hours => ${hours}),
    visible_after = now() - make_interval(hours => ${hours}), backfill = false WHERE article_id = ${articleId}`;
  activeEditorialIndex.clear();
}
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

async function report(text: string, scope = "single", selected = true, from = sourceId, publishedAt = new Date(), action = "发布") {
  const { articleId } = await upsertMaterial({
    sourceId: from, url: `https://example.org/value/${randomUUID()}`, title: text,
    bodyText: text, bodyStatus: "ok", via: "fetch", publishedAt,
  });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
    VALUES(${articleId},1,'rule','pass',${text},${text},'ai-products',80,${selected},
      ${sql.json({ scope, fact: scope === "composite" ? null : { title: text, subject: text, action, object: text } })})`;
  await publishArticle(articleId);
  return articleId;
}

const releasedMinuteAgo = (id: string) => sql`UPDATE publications SET visible_after = visible_after - interval '1 minute' WHERE article_id = ${id}`;

async function root(text: string, selected = true) {
  const id = await report(text, "single", selected);
  const before = provider.hits();
  const result = await groupArticle(id);
  assert.equal(provider.hits(), before, "no candidates need no extra judgement call");
  await releasedMinuteAgo(id);
  return { id, result };
}

async function card(text: string, scope = "single", from = sourceId) {
  const id = await report(text, scope, true, from);
  const result = await groupArticle(id);
  await releasedMinuteAgo(id);
  return { id, ...result };
}

async function state(id: string) {
  return (await sql`SELECT a.selection_adds_value,a.selection_value_reason,a.grouping_status,p.selected,p.eligible,p.fact_id
    FROM articles a JOIN publications p ON p.article_id=a.id WHERE a.id=${id}`)[0]!;
}

async function cards(ids: string[]) {
  const { cards } = await loadTimeline({ channel: "all", category: null, tag: null, limit: 40, now: new Date(Date.now() + 1000) } as never);
  return cards.flatMap((c) => [c.item.id, ...(c.developments ?? []).map((d) => d.id)]).filter((id) => ids.includes(id)).length;
}

function resetStubs() {
  relation = "SAME_STORY";
  sameOccurrenceTitle = null;
  selection = { addsValue: true, reason: "明确的新结果" };
  pairAnswer = "SAME_OCCURRENCE";
  pairFails = false;
  valueFails = false;
  pairCalls = 0;
  valueCalls = 0;
}

test("SelectionValueSchema requires boolean addsValue and non-empty reason, never silent approval", () => {
  assert.equal(SelectionValueSchema.safeParse({}).success, false);
  assert.equal(SelectionValueSchema.safeParse({ addsValue: "true", reason: "ok" }).success, false);
  assert.equal(SelectionValueSchema.safeParse({ addsValue: false }).success, false);
  assert.equal(SelectionValueSchema.safeParse({ addsValue: true, reason: "   " }).success, false);
  assert.equal(SelectionValueSchema.safeParse({ addsValue: true, reason: "不同发生" }).success, true);
});

test("same-fact reports remain eligible to replace the representative at ¥0 despite no new information", async () => {
  resetStubs();
  const text = family();
  const first = await root(text);
  selection = { addsValue: false, reason: "相同发布" };
  const id = await report(text);
  const beforeValueCalls = valueCalls;
  assert.equal((await groupArticle(id)).factId, first.result.factId);
  assert.equal(valueCalls, beforeValueCalls, "joining an already-selected fact skips selection_value LLM");
  const row = await state(id);
  assert.equal(row.selection_adds_value, true);
  assert.equal(row.selected, true);
});

for (const sameUrl of [false, true]) test(`a ${sameUrl ? "same-url" : "same-fact"} copy cannot revive a low-increment fact without new value`, async () => {
  resetStubs();
  const text = family();
  const shown = await root(text);
  await ageCard(shown.id, 80);
  relation = "SAME_STORY";
  selection = { addsValue: false, reason: "旧能力已被首发报道覆盖" };
  const rejected = await report(text + "再次讲解", "single", true, sourceId, new Date(), "介绍");
  const previous = await groupArticle(rejected);
  assert.equal((await state(rejected)).selected, false);

  const id = await report(text + "再次讲解", "single", true, sourceId, new Date(), "介绍");
  if (sameUrl) await sql`UPDATE articles SET url=(SELECT url FROM articles WHERE id=${rejected}) WHERE id=${id}`;
  relation = "SAME_OCCURRENCE";
  sameOccurrenceTitle = text + "再次讲解";
  const calls = valueCalls;
  try {
    const result = await groupArticle(id);
    assert.deepEqual([result.verdict, result.factId], [sameUrl ? "same-url" : "same-fact", previous.factId]);
    assert.deepEqual([(await state(id)).selection_adds_value, (await state(id)).selected], [false, false]);
    assert.ok(valueCalls > calls, "an unseen target fact still compares with previously selected coverage");
  } finally { sameOccurrenceTitle = null; }
});

for (const alreadySelected of [false, true]) test(`a same-url report can ${alreadySelected ? "replace a selected representative without a call" : "be the first selected report of an unseen fact"}`, async () => {
  resetStubs();
  const text = family();
  const first = await root(text, alreadySelected);
  const id = await report(text);
  await sql`UPDATE articles SET url=(SELECT url FROM articles WHERE id=${first.id}) WHERE id=${id}`;
  selection = { addsValue: true, reason: "此前未精选这条新闻，当前报道有阅读价值" };
  const calls = provider.hits();
  const result = await groupArticle(id);
  assert.deepEqual([result.verdict, result.factId], ["same-url", first.result.factId]);
  assert.equal((await state(id)).selected, true);
  assert.equal(provider.hits(), calls, "neither case has a colliding different selected card to pay for");
});

test("a low-increment follow-up stays a distinct fact in all content without a selected slot", async () => {
  resetStubs();
  const text = family();
  const first = await root(text);
  await ageCard(first.id, 80);
  relation = "SAME_STORY";
  selection = { addsValue: false, reason: "仅重复此前披露的能力" };
  const id = await report(text + "再介绍", "single", true, sourceId, new Date(), "介绍");
  const result = await groupArticle(id);
  assert.equal(result.storyId, first.result.storyId);
  assert.notEqual(result.factId, first.result.factId);
  const row = await state(id);
  assert.deepEqual([row.selection_adds_value, row.selected, row.eligible], [false, false, true]);
  assert.equal((await groupArticle(id)).verdict, "kept");
  assert.equal((await state(id)).selection_adds_value, false, "a no-op retry preserves its value decision");
});

test("a material revision rechecks value cleanly while keeping its confirmed fact", async () => {
  resetStubs();
  const text = family();
  const shown = await root(text);
  await ageCard(shown.id, 80);
  relation = "SAME_STORY";
  selection = { addsValue: false, reason: "重复介绍" };
  const id = await report(text + "讲解", "single", true, sourceId, new Date(), "介绍");
  const original = await groupArticle(id);
  const [article] = await sql`SELECT url,published_at FROM articles WHERE id=${id}`;

  for (const [revision, addsValue, action] of [[2, false, "分析"], [3, true, "实测"]] as const) {
    const revised = text + (addsValue ? "独立测得新的评测结果与延迟基准" : "调整措辞后的深度讲解与对比分析");
    await upsertMaterial({
      sourceId, url: article!.url, title: revised, bodyText: revised,
      bodyStatus: "ok", via: "fetch", publishedAt: article!.published_at,
    });
    await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
      VALUES(${id},${revision},'rule','pass',${revised},${revised},'ai-products',80,true,
        ${sql.json({ scope: "single", fact: { title: revised, subject: text, action, object: text } })})`;
    assert.equal((await state(id)).grouping_status, "pending");

    selection = { addsValue, reason: addsValue ? "补充了新测量结果" : "仅措辞变化" };
    relation = "UNRELATED"; // The new value judgement cannot move its established identity.
    const beforeValue = valueCalls;
    const result = await groupArticle(id);
    assert.equal(valueCalls, beforeValue + 1, "substantive revision runs one decoupled selection_value call");
    assert.deepEqual([result.verdict, result.factId, result.storyId], ["kept", original.factId, original.storyId]);
    assert.deepEqual([(await state(id)).selection_adds_value, (await state(id)).selected], [addsValue, addsValue]);

    const calls = provider.hits();
    await groupArticle(id);
    assert.equal(provider.hits(), calls, "a completed revision keeps its value without another call");
  }
});

test("an older confirmed membership with no value field keeps its existing eligibility", async () => {
  resetStubs();
  const text = family();
  const first = await root(text);
  await sql`UPDATE articles SET selection_adds_value=NULL,selection_value_reason=NULL WHERE id=${first.id}`;
  const calls = provider.hits();
  assert.equal((await groupArticle(first.id)).verdict, "kept");
  assert.equal(provider.hits(), calls);
  assert.equal((await state(first.id)).selected, true);
});

test("an independent evaluation remains selected as a new fact and passes focused source evidence to selection_value", async () => {
  resetStubs();
  const text = family();
  const first = await root(text);
  await ageCard(first.id, 80);
  relation = "SAME_STORY";
  selection = { addsValue: true, reason: "独立评测首次给出结果" };
  const id = await report(text + "新评测实测", "single", true, sourceId, new Date(), "实测");
  const sourceEvidence = `${text} 的原文实测：Sticky Sessions 保留会话状态，Endpoint Candidates 分阶段验证新端点。`;
  await sql`UPDATE articles SET body_text=${sourceEvidence} WHERE id=${id}`;
  const result = await groupArticle(id);
  assert.notEqual(result.factId, first.result.factId);
  assert.equal((await state(id)).selected, true);
  assert.ok(users.some((user) => user.includes("已公开精选参考 R") && user.includes(sourceEvidence)), "saved source evidence must reach selection_value");
});

test("a roundup can lose its selected slot while retaining only mention links", async () => {
  resetStubs();
  const text = family();
  const first = await root(text);
  relation = "ROUNDUP";
  selection = { addsValue: false, reason: "总览没有超出已选报道的信息" };
  const id = await report(text + "总览", "composite");
  assert.equal((await groupArticle(id)).verdict, "roundup");
  assert.deepEqual((await sql`SELECT role FROM fact_articles WHERE article_id=${id} AND fact_id=${first.result.factId!}`).map((r) => r.role), ["mention"]);
  const row = await state(id);
  assert.deepEqual([row.selection_adds_value, row.selected, row.eligible, row.fact_id], [false, false, true, null]);
});

for (const addsValue of [false, true]) test(`a selected composite supplies reading coverage for a ${addsValue ? "new result" : "retelling"} without becoming a fact`, async () => {
  resetStubs();
  const text = family();
  const background = await report(text + "综合首发", "composite");
  await groupArticle(background);
  await releasedMinuteAgo(background);
  assert.deepEqual([(await state(background)).selected, (await state(background)).fact_id], [true, null]);
  const fullSummary = text + "。" + "已公开能力说明，".repeat(30) + "末项功能支持输出透明图层";
  await sql`UPDATE publications SET summary=${fullSummary} WHERE article_id=${background}`;
  await sql`UPDATE articles SET body_text=${text + "首发原文。" + "原文已披露的其他能力。".repeat(40) + "原文核心功能：可调参数、自动资源和多人联机"} WHERE id=${background}`;
  relation = "SAME_OCCURRENCE";
  selection = { addsValue, reason: addsValue ? "给出原首发没有的新结果" : "重述综合首发已经披露的能力" };
  const id = await report(text + (addsValue ? "独立新评测" : "单项再次讲解"));
  const calls = provider.hits();
  const result = await groupArticle(id);
  assert.equal((await state(id)).selected, addsValue);
  assert.equal(provider.hits(), calls + 1, "reading coverage is judged in one decoupled selection_value call");
  assert.ok(users.at(-1)!.includes(text + "综合首发"));
  assert.ok(users.at(-1)!.includes("末项功能支持输出透明图层"), "public composite summary remains readable");
  assert.ok(users.at(-1)!.includes("原文核心功能：可调参数、自动资源和多人联机"), "focused original evidence reaches selection_value");
  assert.doesNotMatch(users.at(-1)!, /【候选 C\d+】/);
  assert.equal(result.verdict, "new-story", "the new report owns its identity independently of the reading context");
  assert.equal((await state(background)).fact_id, null);
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id=${background}`).length, 0);
});

test("reading-only context excludes unselected, nonpublic and old reports", async () => {
  resetStubs();
  for (const unavailable of ["unselected", "withdrawn", "old"] as const) {
    const text = family();
    const background = await report(text + "综合首发", "composite");
    await groupArticle(background);
    if (unavailable === "unselected") await sql`UPDATE publications SET selected=false WHERE article_id=${background}`;
    if (unavailable === "withdrawn") await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${background}`;
    if (unavailable === "old") await sql`UPDATE publications SET discovered_at=now()-interval '61 days', timeline_at=now()-interval '61 days' WHERE article_id=${background}`;
    selection = { addsValue: false, reason: "不能把不可见资料算作读者已看过" };
    const id = await report(text + "报道");
    const calls = provider.hits();
    await groupArticle(id);
    assert.equal(provider.hits(), calls, unavailable);
    assert.equal((await state(id)).selected, true, unavailable);
  }
});

test("unselected candidates are not prior selected coverage", async () => {
  resetStubs();
  const text = family();
  const first = await root(text, false);
  await ageCard(first.id, 80);
  relation = "SAME_STORY";
  selection = { addsValue: false, reason: "模型误以为候选已精选" };
  const id = await report(text + "新消息", "single", true, sourceId, new Date(), "介绍");
  const beforeValue = valueCalls;
  await groupArticle(id);
  assert.equal(valueCalls, beforeValue, "no selected coverage exists so selection_value is skipped at ¥0");
  assert.equal((await state(id)).selection_adds_value, true);
  assert.equal((await state(id)).selected, true);
});

test("value context uses the actually selected report without replacing the identity representative", async () => {
  resetStubs();
  const text = family();
  const first = await root(text, false);
  const id = await report(text + "公开精选内容");
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "same fact" };
  await groupArticle(id);
  await releasedMinuteAgo(id);
  const [candidate] = await candidateViews([{ factId: first.result.factId!, storyId: first.result.storyId!, factTitle: text, score: 1 }]);
  assert.equal(candidate!.report.title, text);
  assert.equal(candidate!.selected, true);
  assert.equal(candidate!.selectedReport?.title, text + "公开精选内容");
});

test("a missing value answer remains failed and cannot settle a fact", async () => {
  resetStubs();
  const text = family();
  const shown = await root(text);
  await ageCard(shown.id, 80);
  relation = "SAME_STORY";
  selection = {};
  const id = await report(text + "缺少答案", "single", true, sourceId, new Date(), "介绍");
  await assert.rejects(groupArticle(id), /unusable output/);
  assert.equal((await state(id)).grouping_status, "failed");
  assert.equal((await state(id)).fact_id, null);
});

test("a duplicate development rejected by Plane 4 stays out of 精选 without cross-story mergeFactInto; a real development keeps its own card", async () => {
  resetStubs();
  const text = family();
  const shown = await root(text);
  await ageCard(shown.id, 80);
  selection = { addsValue: false, reason: "读者已在精选看过同一条新闻" };
  const dup = await report(text + "媒体转述", "single", true, sourceId, new Date(), "介绍");
  const dupRes = await groupArticle(dup);
  assert.equal(dupRes.verdict, "new-fact-in-story", "Plane 4 never mutates identities via cross-story mergeFactInto");
  assert.equal((await state(dup)).selected, false);
  assert.equal(await cards([shown.id, dup]), 1);

  selection = { addsValue: true, reason: "独立重要新进展" };
  const dev = await report(text + "重磅后续进展", "single", true, sourceId, new Date(), "评测");
  const devRes = await groupArticle(dev);
  assert.equal(devRes.verdict, "new-fact-in-story");
  assert.equal((await state(dev)).selected, true);
  assert.equal(await cards([shown.id, dev]), 2);
});

test("history telling the news of a card stays out of selection and stays readable; with its own news it keeps its card", async () => {
  resetStubs();
  const text = family();
  const shown = await root(text);
  selection = { addsValue: false, reason: "同一发布已被精选覆盖" };
  const late = await report(text + "晚到", "single", true, sourceId, daysAgo(3));
  assert.equal((await groupArticle(late)).verdict, "historical");
  const row = await state(late);
  assert.deepEqual([row.selected, row.eligible, row.selection_adds_value, row.fact_id], [false, true, false, null]);
  assert.equal(await cards([shown.id, late]), 1);

  selection = { addsValue: true, reason: "另有新信息" };
  const own = await report(text + "另有其事", "single", true, sourceId, daysAgo(3));
  assert.equal((await groupArticle(own)).verdict, "historical");
  assert.deepEqual([(await state(own)).selected, (await state(own)).selection_value_reason], [true, "历史资料按原文时间归档"]);
});

test("a composite whose news is on a card stays out; one with news of its own keeps its card", async () => {
  resetStubs();
  const text = family();
  await root(text);
  selection = { addsValue: false, reason: "已覆盖" };
  const copy = await report(text + "综合稿", "composite");
  assert.equal((await groupArticle(copy)).verdict, "roundup");
  assert.deepEqual([(await state(copy)).selected, (await state(copy)).selection_adds_value, (await state(copy)).fact_id], [false, false, null]);

  selection = { addsValue: true, reason: "新增多条独家进展" };
  const digest = await report(text + "另一篇综合稿", "composite");
  assert.equal((await groupArticle(digest)).verdict, "roundup");
  assert.equal((await state(digest)).selected, true);
});

test("a failed value comparison lets no duplicate out: the report waits, and the retry settles it", async () => {
  resetStubs();
  const text = family();
  const shown = await root(text);
  await ageCard(shown.id, 80);
  valueFails = true;
  const later = await report(text + "待定", "single", true, sourceId, new Date(), "介绍");
  await assert.rejects(groupArticle(later));
  assert.equal((await state(later)).selected, false);
  assert.notEqual((await state(later)).grouping_status, "complete");
  valueFails = false;
  selection = { addsValue: false, reason: "重复内容" };
  await groupArticle(later);
  assert.equal((await state(later)).grouping_status, "complete");
  assert.equal((await state(later)).selected, false);
});

test("a report an editor took out skips Plane 4 value comparison at ¥0", async () => {
  resetStubs();
  const text = family();
  const shown = await root(text);
  await ageCard(shown.id, 80);
  const hidden = await report(text + "已撤下", "single", true, sourceId, new Date(), "介绍");
  await setVisibility(hidden, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  valueCalls = 0;
  await groupArticle(hidden);
  assert.equal(valueCalls, 0);
});

test("an independent source keeps its card and is no comparison target for ordinary reports", async () => {
  resetStubs();
  const text = family();
  const article = await card(text, "single", ownArticles);
  await ageCard(article.id, 80);
  valueCalls = 0;
  pairCalls = 0;
  const official = await report(text + "官方", "single", true, sourceId, new Date(), "介绍");
  await groupArticle(official);
  assert.equal(valueCalls, 0, "ordinary reports skip independent-source cards in selection_value");
  assert.equal(pairCalls, 0);
  assert.deepEqual([(await state(official)).selected, (await state(article.id)).selected], [true, true]);

  const another = family();
  const shown = await root(another);
  pairCalls = 0;
  const own = await report(another + "公众号", "single", true, ownArticles);
  await groupArticle(own);
  assert.equal(pairCalls, 0, "only the author's own posts are compared via independent_echo");
  assert.deepEqual([(await state(own)).selected, (await state(shown.id)).selected], [true, true]);
});

test("the owner's post on the same news gives way to their article, whichever came first and whatever fact they share", async () => {
  resetStubs();
  const shared = family();
  const article = await card(shared, "single", ownArticles);
  const sameFact = await report(shared + "帖子", "single", true, ownPosts);
  assert.equal((await groupArticle(sameFact)).factId, article.factId, "fixture: the post joins the article's fact");
  assert.deepEqual([(await state(sameFact)).selected, (await state(article.id)).selected], [false, true]);

  resetStubs();
  const apart = family();
  const articleApart = await card(apart, "single", ownArticles);
  await ageCard(articleApart.id, 80);
  const post = await report(apart + "帖子", "single", true, ownPosts, new Date(), "介绍");
  await groupArticle(post);
  assert.deepEqual([(await state(post)).selected, (await state(articleApart.id)).selected], [false, true]);

  for (const [scope, publishedAt] of [["single", new Date()], ["composite", new Date()], ["single", daysAgo(3)]] as const) {
    resetStubs();
    const text = family();
    pairAnswer = "UNRELATED";
    const earlier = await card(text, "single", ownPosts);
    assert.equal((await state(earlier.id)).selected, true);
    pairAnswer = "SAME_OCCURRENCE";
    const later = await report(text + "文章", scope, true, ownArticles, publishedAt);
    const result = await groupArticle(later);
    assert.deepEqual([(await state(earlier.id)).selected, (await state(later)).selected, result.retired], [false, true, [earlier.id]], `${scope} ${publishedAt}`);
    assert.ok(String((await state(earlier.id)).selection_value_reason).includes(text));
  }
});

test("the owner's post and article grouped into one fact keep one card even when echo pair misses", async () => {
  resetStubs();
  const text = family();
  const article = await card(text, "single", ownArticles);
  pairAnswer = "SAME_STORY";
  const post = await report(text + "帖子", "single", true, ownPosts);
  assert.equal((await groupArticle(post)).factId, article.factId, "fixture: the post joins the article's fact");
  assert.deepEqual([(await state(post)).selected, (await state(article.id)).selected], [false, true]);
  assert.equal(await cards([post, article.id]), 1);

  resetStubs();
  const first = family();
  pairAnswer = "UNRELATED";
  const earlier = await report(first, "single", true, ownPosts);
  const founded = await groupArticle(earlier);
  await releasedMinuteAgo(earlier);
  pairAnswer = "SAME_STORY";
  const later = await report(first + "文章", "single", true, ownArticles);
  const result = await groupArticle(later);
  assert.equal(result.factId, founded.factId, "fixture: the article joins the post's fact");
  assert.deepEqual([result.retired, (await state(earlier)).selected, (await state(later)).selected], [[earlier], false, true]);
});

test("the owner's post gives way even when ordinary reports already hold the fact's card", async () => {
  resetStubs();
  const text = family();
  const article = await card(text, "single", ownArticles);
  const ordinary = await report(text + "普通报道");
  assert.equal((await groupArticle(ordinary)).factId, article.factId, "fixture: article and report share the fact");
  await releasedMinuteAgo(ordinary);
  const post = await report(text + "帖子", "single", true, ownPosts);
  pairCalls = 0;
  await groupArticle(post);
  assert.equal(pairCalls, 0, "sharing the article's fact settles it at ¥0");
  assert.deepEqual([(await state(post)).selected, (await state(ordinary)).selected, (await state(article.id)).selected], [false, true, true]);
});

test("a failed echo comparison holds the owner's article back: the post stays alone, and the retry replaces it", async () => {
  resetStubs();
  const text = family();
  pairAnswer = "UNRELATED";
  const post = await card(text, "single", ownPosts);
  await ageCard(post.id, 80);
  pairAnswer = "SAME_OCCURRENCE";
  pairFails = true;
  const article = await report(text + "文章", "single", true, ownArticles, new Date(), "介绍");
  await assert.rejects(groupArticle(article));
  assert.deepEqual([(await state(article)).selected, (await state(post.id)).selected], [false, true]);
  assert.notEqual((await state(article)).grouping_status, "complete");
  pairFails = false;
  const retried = await groupArticle(article);
  assert.deepEqual([retried.retired, (await state(article)).selected, (await state(post.id)).selected], [[post.id], true, false]);
});

test("a revision that lets the owner's article into selection replaces their post, even when the fact already shows it", async () => {
  resetStubs();
  const text = family();
  const article = await report(text, "single", false, ownArticles);
  const founded = await groupArticle(article);
  pairAnswer = "UNRELATED";
  const post = await report(text + "帖子", "single", true, ownPosts);
  assert.equal((await groupArticle(post)).factId, founded.factId, "fixture: the post is the fact's card while the article is not selected");
  await releasedMinuteAgo(post);
  assert.deepEqual([(await state(article)).selected, (await state(post)).selected], [false, true]);

  pairAnswer = "SAME_OCCURRENCE";
  const [row] = await sql<{ url: string }[]>`SELECT url FROM articles WHERE id = ${article}`;
  const revised = text + "文章补全";
  await upsertMaterial({ sourceId: ownArticles, url: row!.url, title: revised, bodyText: revised, bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 60_000) });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
    VALUES(${article},2,'rule','pass',${revised},${revised},'ai-products',80,true,${sql.json({ scope: "single", fact: { title: revised, subject: text, action: "发布", object: text } })})`;
  const result = await groupArticle(article);
  assert.deepEqual([result.verdict, result.retired], ["kept", [post]]);
  assert.deepEqual([(await state(article)).selected, (await state(post)).selected], [true, false]);
});

test("the owner's post stays when the article will not be shown", async () => {
  resetStubs();
  const text = family();
  pairAnswer = "UNRELATED";
  const post = await card(text, "single", ownPosts);
  await ageCard(post.id, 80);
  pairAnswer = "SAME_OCCURRENCE";
  const article = await report(text + "文章", "single", true, ownArticles, new Date(), "介绍");
  await setVisibility(article, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  await groupArticle(article);
  assert.equal((await state(post.id)).selected, true);

  // An article rejected by selection_value never pays for echo scans.
  const lowText = family();
  const shownLow = await root(lowText);
  await ageCard(shownLow.id, 80);
  pairAnswer = "UNRELATED";
  const post2 = await card(lowText, "single", ownPosts);
  await ageCard(post2.id, 80);
  pairAnswer = "SAME_OCCURRENCE";
  selection = { addsValue: false, reason: "没有新内容" };
  pairCalls = 0;
  const low = await report(lowText + "价值低的文章", "single", true, ownArticles, new Date(), "介绍");
  await groupArticle(low);
  assert.equal(pairCalls, 0, "a rejected article does not pay for echo comparisons");
  assert.deepEqual([(await state(low)).selected, (await state(post2.id)).selected], [false, true]);
});

test("a revision of an owner's post that stayed out does not bring its card back", async () => {
  resetStubs();
  const text = family();
  const article = await card(text, "single", ownArticles);
  const post = await report(text + "帖子", "single", true, ownPosts);
  await groupArticle(post);
  assert.equal((await state(post)).selected, false);
  const [row] = await sql<{ url: string }[]>`SELECT url FROM articles WHERE id = ${post}`;
  const revised = text + "帖子改了措辞";
  await upsertMaterial({ sourceId: ownPosts, url: row!.url, title: revised, bodyText: revised, bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 60_000) });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
    VALUES(${post},2,'rule','pass',${revised},${revised},'ai-products',80,true,${sql.json({ scope: "single", fact: { title: revised, subject: text, action: "发布", object: text } })})`;
  assert.equal((await groupArticle(post)).verdict, "kept");
  assert.deepEqual([(await state(post)).selected, (await state(article.id)).selected], [false, true]);
  activeEditorialIndex.clear();
});

test("skipSources exclusion runs before top-3 recall so 3 independent cards cannot hide a 4th ordinary selected collision", async () => {
  resetStubs();
  const text = family();
  // Seed 3 distinct independent-source selected cards with high similarity, plus 1 ordinary selected card slightly lower.
  pairAnswer = "UNRELATED";
  relation = "UNRELATED";
  for (let i = 1; i <= 3; i++) {
    const ind = await card(`${text} 专栏深度稿${i}`, "single", ownArticles);
    await ageCard(ind.id, 80);
  }
  const ordinary = await card(`${text} 另一角度普通简讯补充说明`, "single", sourceId);
  await ageCard(ordinary.id, 80);

  // Now a new ordinary candidate arrives: independent sources must be filtered in SQL BEFORE top-3 so `ordinary` is still compared!
  selection = { addsValue: false, reason: "已被既有普通精选报道覆盖" };
  valueCalls = 0;
  const candidate = await report(`${text} 重复普通报道`, "single", true, sourceId, new Date(), "介绍");
  await groupArticle(candidate);
  assert.ok(valueCalls >= 1, "ordinary selected card ranked behind 3 independent cards must still trigger selection_value_check");
  assert.equal((await state(candidate)).selected, false, "must not falsely release as zero-collision duplicate card");
  activeEditorialIndex.clear();
});
