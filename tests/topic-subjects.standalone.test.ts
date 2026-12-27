import assert from "node:assert/strict";
import { test } from "node:test";
import { ENTITIES, entityIdentity } from "@aihot/backend/editorial/vocabulary";
import { TOPICS, matchTopicSlugs } from "@aihot/backend/publication/topics";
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
