import assert from "node:assert/strict";
import { test } from "node:test";
import { ENTITIES, entityIdentity, entitySubjects } from "@aihot/backend/editorial/vocabulary";
import { TOPICS, matchTopicSlugs, searchTags } from "@aihot/backend/publication/topics";
import { projectTopicTags, type TopicEvidence } from "@aihot/backend/publication/topic-subjects";

const project = (overrides: Partial<TopicEvidence>) => projectTopicTags({
  tags: [], owner: null, factSubject: null, title: null, originalTitle: null, ...overrides,
});

test("every configured company has a path from fact subject to its own page, independent of the prompt", () => {
  for (const { entityId, slug } of TOPICS) {
    if (!entityId) continue;
    const subject = ENTITIES[entityId]!.name;
    assert.equal(entityIdentity(subject), entityId);
    const tags = project({ owner: entityId, factSubject: subject });
    // The Alibaba entity covers more products than the reader's Qwen topic.
    assert.deepEqual(matchTopicSlugs({ title: "新进展", originalTitle: null, tags }), slug === "qwen" ? [] : [slug]);
    assert.ok(matchTopicSlugs({ title: subject + " 新进展", originalTitle: null, tags }).includes(slug));
    assert.strictEqual(project({ owner: entityId, factSubject: subject, tags }), tags);
  }
});
test("use actors, respect editorial overrides and do not infer from a comparison, source or roundup", () => {
  assert.deepEqual(project({ title: "小红书 Dots 提出 SimpleHC", factSubject: "小红书 Dots 团队" }), ["entity:xiaohongshu"]);
  assert.deepEqual(project({ title: "小红书用户发帖", factSubject: "小红书用户" }), []);
  assert.deepEqual(project({ title: "字节 Seed 发布新模型", factSubject: "豆包/火山引擎" }), ["entity:bytedance"]);
  assert.deepEqual(project({ title: "腾讯与字节跳动合作", factSubject: "腾讯、字节跳动" }), ["entity:tencent", "entity:bytedance"]);
  assert.deepEqual(project({ factSubject: "World Labs", title: "Skyfall AI 推出 AI CEO Steve" }), []);
  assert.deepEqual(project({ factSubject: "Runware", owner: "kling", title: "Kling 4.0 上线 Runware API" }), []);
  assert.deepEqual(project({ factSubject: "可灵AI", composite: true }), []);
  assert.deepEqual(project({ factSubject: "可灵AI", manualTags: ["entity:xai"], tags: ["entity:xai"] }), ["entity:xai"]);
  assert.deepEqual(project({ title: "字节跳动发布新模型" }), ["entity:bytedance"]);
  assert.deepEqual(project({ title: "Seedance 2.5 API 上线 Draft 模式", owner: "bytedance" }), ["entity:bytedance"]);
  assert.deepEqual(project({ originalTitle: "Mistral AI releases a new model" }), ["entity:mistral"]);
  for (const title of ["Kling 4.0 上线 Runware API", "Inkling 发布", "Metadata launches", "CohereAItools 发布", "字节和腾讯对比", "用可灵做短片", "某平台接入豆包"]) {
    assert.deepEqual(project({ title }), []);
  }
});

test("a foreign fact cannot inherit a product tag without evidence in the source or headline", () => {
  const row = { title: "Linear 完成 9900 万美元老股回购", tags: ["行业动态", "entity:cursor"], factSubject: "Linear" };
  assert.deepEqual(project(row), ["行业动态"]);
  assert.deepEqual(project({ ...row, manualTags: row.tags }), row.tags);
  assert.deepEqual(project({ ...row, title: "Linear 集成 Cursor" }), row.tags);
  const title = "Grok Build 网页端提速";
  const tags = project({ ...row, title, factSubject: "SpaceXSI" });
  assert.deepEqual(tags, [...row.tags, "entity:xai"]);
  assert.deepEqual(matchTopicSlugs({ title, originalTitle: null, tags }), ["xai", "cursor", "industry"]);
  assert.deepEqual(project({ ...row, title: "Composer 2.5 发布", factSubject: "Composer", owner: "cursor" }), row.tags);
});

test("short or local names count on the publisher's own release page only", () => {
  for (const [owner, title] of [
    ["figure-ai", "Figure 推出 The Loop：面向机器人集群的真实世界强化学习设施"],
    ["apple", "Apple 智能首批功能随 iOS 27.3 等更新面向中国用户推出"],
  ] as const) {
    const row = { owner, title, firstParty: true };
    const tag = "entity:" + owner;
    const tags = project(row);
    assert.ok(tags.includes(tag));
    assert.ok(matchTopicSlugs({ title, originalTitle: null, tags }).includes(owner));
    assert.ok(!project({ ...row, firstParty: false }).includes(tag));
    assert.ok(!project({ ...row, factSubject: "Linear" }).includes(tag));
    assert.ok(!project({ ...row, owner: null }).includes(tag));
  }
  assert.deepEqual(project({ owner: "figure-ai", firstParty: true, title: "Figure 3 中的曲线" }), []);
  const apple = project({ owner: "apple", firstParty: true, title: "Apple 智能面向中国用户推出", tags: ["entity:qwen"] });
  assert.ok(apple.includes("entity:apple") && apple.includes("entity:qwen"));
});

test("a local name still needs a verified launch to add a second company beside a partner", () => {
  const title = "Figure 推出 The Loop";
  const evidence = { owner: "figure-ai", firstParty: true, factSubject: "Figure", title, tags: ["entity:openai"] };
  const tags = project(evidence);
  assert.deepEqual(tags, ["entity:openai", "entity:figure-ai"]);
  const row = { title, tags, originalTitle: "Figure introduces The Loop" };
  assert.deepEqual(matchTopicSlugs(row), ["figure-ai"]);
  assert.deepEqual(searchTags(row), ["entity:figure-ai"]);
  assert.deepEqual(project({ ...evidence, firstParty: false }), evidence.tags);
  assert.deepEqual(project({ ...evidence, factSubject: "Another team" }), evidence.tags);
  assert.deepEqual(project({ ...evidence, title: "Figure 2 展示测评数据" }), evidence.tags);
});

test("joint subjects survive projection without pre-existing tags", () => {
  assert.deepEqual(project({ title: "腾讯与字节跳动联合发布新模型", factSubject: "腾讯与字节跳动" }), ["entity:tencent", "entity:bytedance"]);
  assert.deepEqual(entitySubjects("OpenAI, Anthropic, and Google"), ["openai", "anthropic", "google"]);
  assert.deepEqual(entitySubjects("OpenAI, Unknown team, and Google"), ["openai", null, "google"]);
});
