import { pollFor } from "./poll.ts";
// The judging and writing steps (editorial/analyze.ts): the prefilter decides relevance, scoring runs
// one call first and adds a second independent call inside the critical band around the source's threshold
// (`[threshold - 12, threshold + 12]`), selected items run structure + content understanding and unselected
// items merge structure + summary when both share a model. Material with only a feed summary has its page fetched first.
import { gate, pointModels, Reply, stub, tag } from "./setup.ts";
import { analysisStep, SELECTING_SCORE, type AnalysisStep } from "./analysis-steps.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { analyzeArticle, buildMaterial, loadAnalyzeInput, normalizeAnalysis, normalizeStructure, runAnalysis, SCORE_CRITICAL_BAND, selectionThreshold, StructureSchema, type AnalyzeInputArticle, UNDERSTAND_FLOOR } from "@aihot/backend/editorial/analyze";
import { overrideFields } from "@aihot/backend/admin/content";
import { createSource, updateSource } from "@aihot/backend/admin/sources";
import { collectFindings } from "@aihot/backend/operations/alerts";
import { processArticle, queueProcessing } from "@aihot/backend/jobs/content";
import { publishArticle } from "@aihot/backend/publication/publish";
import { isPoolEligible } from "@aihot/backend/publication/rules";
import { getBoss, QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import { buildShortTweetPrompt, compactAnswerFirstSummary, enforceIdentity, MAX_BODY_HEAD_CHARS, MAX_BODY_TAIL_CHARS, parseTranslateOutput, translateInputOf } from "@aihot/backend/editorial/writing";
import { ModelOutputError } from "@aihot/backend/providers/receipts";
import { MODELS } from "@aihot/backend/providers/llm";
import { invalidateModelCache } from "@aihot/backend/editorial/models";
import { READER_WORDING } from "@aihot/industry/wording";
import { SELECTION } from "@aihot/industry/selection";
import { ITEM_TYPES } from "@aihot/industry/taxonomy";

const T = tag();
const SOURCE = `test-analyze-${T}`;
const X_SOURCE = `test-analyze-x-${T}`;
const CLASSED_SOURCE = `test-analyze-classed-${T}`;

interface Req { step: AnalysisStep; marker: string; user: string }
const requests: Req[] = [];
const MARKERS = ["OUTAGE_SHORT", "OUTAGE_ARTICLE", "OUTAGE_TITLEONLY", "CLEAR", "EARLY_HIGH", "EARLY_LOW", "NEAR_UNSEL", "LOW", "OFFTOPIC", "BARE", "VAGUE", "THIN", "SENSITIVE", "推文", "WORDY", "REFUSAL", "RENUMBER", "UNMENDED", "SLIPPED", "UNFIXED", "DOUBLED", "ECOSYS", "CLASS_RAISE_BAND", "BAD_STRUCT", "BAD_MERGED_KEY", "BAD_MERGED_EMPTY", "SPLIT_MODEL", "UNCONFIRMED_EMPTY", "UNCONFIRMED_SUMMARY"];
// The scores sit around the pack's T1 threshold and critical band, so each case means the same
// after a site recalibrates them: in-band scores take two votes, out-of-band scores early-stop after one,
// selected items run content understanding and unselected items run merged structure+summary.
const T1 = selectionThreshold({ tier: "T1" })!;
const T2 = selectionThreshold({ tier: "T2" })!;
const FLOOR = UNDERSTAND_FLOOR;
// A pack class whose floor lies between the official and the media threshold: it raises the first, not the second.
const [CLASS, CLASS_FLOOR] = Object.entries(SELECTION.classes).map(([key, c]) => [key, c.threshold] as const).find(([, t]) => t > T1 && t < T2) ?? [undefined, NaN];
const scoreAnswers: Record<string, number[]> = {
  CLEAR: [T1 + 3, T1 - 1],
  EARLY_HIGH: [Math.min(100, T1 + SCORE_CRITICAL_BAND + 5), 0],
  EARLY_LOW: [Math.max(0, T1 - SCORE_CRITICAL_BAND - 5), 100],
  NEAR_UNSEL: [T1 - 1, T1 - 2],
  LOW: [FLOOR, FLOOR - 1],
  THIN: [T1, T1],
  SENSITIVE: [T1, T1],
  推文: [FLOOR, FLOOR],
  BARE: [FLOOR - 2, FLOOR - 4],
  VAGUE: [T1, T1 + 2],
  WORDY: [T1, T1],
  REFUSAL: [T1, T1],
  RENUMBER: [T1, T1],
  UNMENDED: [T1, T1],
  SLIPPED: [T1, T1],
  UNFIXED: [T1, T1],
  DOUBLED: [Math.max(0, T1 - SCORE_CRITICAL_BAND - 5)],
  ECOSYS: [CLASS_FLOOR, CLASS_FLOOR - 1],
  CLASS_RAISE_BAND: [Math.min(100, T1 + SCORE_CRITICAL_BAND + 3), CLASS_FLOOR - 2],
  BAD_MERGED_KEY: [Math.max(0, T1 - SCORE_CRITICAL_BAND - 5)],
  BAD_MERGED_EMPTY: [Math.max(0, T1 - SCORE_CRITICAL_BAND - 5)],
  SPLIT_MODEL: [Math.max(0, T1 - SCORE_CRITICAL_BAND - 6)],
  OUTAGE_SHORT: [Math.max(0, T1 - SCORE_CRITICAL_BAND - 7)],
  OUTAGE_ARTICLE: [Math.max(0, T1 - SCORE_CRITICAL_BAND - 7)],
  OUTAGE_TITLEONLY: [Math.max(0, T1 - SCORE_CRITICAL_BAND - 7)],
  UNCONFIRMED_SUMMARY: [Math.max(0, T1 - SCORE_CRITICAL_BAND - 9)],
};

const WORDY = ["WORDY", "REFUSAL", "RENUMBER", "UNMENDED"];

let prefilterHold: { entered: ReturnType<typeof gate<void>>; release: ReturnType<typeof gate<void>> } | null = null;

// One stub stands in for DashScope (prefilter, structure), Zhipu (score, understand) and DeepSeek (summarize).
const provider = await stub(async (_hit, req) => {
  const body = JSON.parse(req.body) as { messages: Array<{ role: string; content: unknown }> };
  const last = body.messages[body.messages.length - 1]!.content;
  const user = typeof last === "string" ? last : JSON.stringify(last);
  const step = analysisStep(req.body);
  const marker = MARKERS.find((m) => user.includes(m)) ?? "";
  requests.push({ step, marker, user });
  // An outage of the writing model (the outage test's own primary); its backup at another provider answers.
  if (marker.startsWith("OUTAGE") && (body as { model?: string }).model === "test-outage-primary") return new Reply(503, { error: "temporary outage" });
  const answer = (content: unknown) => ({ id: `stub-${requests.length}`, model: "stub", choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  if (step === "prefilter" && prefilterHold) {
    const waiting = prefilterHold;
    waiting.entered.open();
    await waiting.release.promise;
  }
  if (step === "prefilter") return answer({ label: marker === "OFFTOPIC" || marker === "BARE" ? "BLOCK" : marker === "VAGUE" ? "UNKNOWN" : "PASS", reason: "测试" });
  if (step === "score") return answer({ attentionScore: scoreAnswers[marker]?.shift() ?? SELECTING_SCORE });
  // Copy with a word a site keeps from readers (added to the pack's list below), and its mended form: whole (WORDY),
  // refused by the provider, with a number changed, or with as many such words as before.
  if (step === "understand" && WORDY.includes(marker)) return answer({ itemType: ITEM_TYPES[0], authorRole: "principal", tags: [], editorialJudgment: `理由里有禁用词 ${marker}`, titleZh: `标题里有禁用词 ${marker}`, summaryZh: `${marker} 的摘要。第二句补充 3 个数字。` });
  // An amount ten times the original's, and its mended form: right (SLIPPED), or right with another number changed (UNFIXED).
  if (step === "understand" && (marker === "SLIPPED" || marker === "UNFIXED")) return answer({ itemType: ITEM_TYPES[0], authorRole: "observer", tags: [], editorialJudgment: `理由 ${marker}`, titleZh: `2000 亿美元融资受阻 ${marker}`, summaryZh: `${marker} 的目标从 300 亿美元下调。第二句说有 3 家投资方。` });
  if (step === "figures" && marker === "DOUBLED") return answer({ titleZh: `速度快 17 倍 ${marker}`, summaryZh: `${marker} 快 17 倍。第二句补充影响。`, reasonZh: null });
  if (step === "figures") return answer({ titleZh: `200 亿美元融资受阻 ${marker}`, summaryZh: `${marker} 的目标从 300 亿美元下调。第二句说有 ${marker === "UNFIXED" ? 5 : 3} 家投资方。`, reasonZh: `理由 ${marker}` });
  // A refusal in a provider's own words: each provider words its own, and the same request would meet it again.
  if (step === "wording" && marker === "REFUSAL") return new Reply(400, { error: { message: "request refused", type: "invalid_request_error" } });
  if (step === "wording") {
    const unmended = marker === "UNMENDED" ? "有禁用词" : "换了说法";
    return answer({ titleZh: `标题里${unmended} ${marker}`, summaryZh: `${marker} 的摘要。第二句补充 ${marker === "RENUMBER" ? 4 : 3} 个数字。`, reasonZh: `理由里${unmended} ${marker}` });
  }
  if (step === "understand") {
    if (marker === "SENSITIVE") return new Reply(400, { contentFilter: [{ level: 1, role: "user" }], error: { code: "1301", message: "系统检测到输入或生成内容可能包含不安全或敏感内容" } });
    return answer({ itemType: "model_release", authorRole: "principal", ...(marker === "CLEAR" ? { tags: ["模型发布", "开源", "Agent", "不存在的标签"] } : {}), editorialJudgment: `理由 ${marker}`, titleZh: `理解标题 ${marker}`, summaryZh: `理解摘要 ${marker}。第二句补充一个关键数字。` });
  }
  if (step === "structure") {
    if (marker === "BAD_STRUCT") return answer("invalid output");
    return answer({ category: "ai-models", tags: ["模型发布", "推理"], subjects: ["anthropic", "unknown-co"], scope: "single", fact: { title: `事实 ${marker}`, subject: "某公司", action: "发布", object: "模型", occurredAt: null, evidence: "a lab released a model", conditions: [] } });
  }
  if (step === "structure_summarize") {
    if (marker === "DOUBLED") {
      return answer({ category: "ai-products", tags: ["产品更新"], subjects: [], scope: "single", fact: null, titleZh: `速度快 17 17 倍 ${marker}`, summaryZh: `${marker} 快 17 倍。第二句补充影响。` });
    }
    if (marker === "BAD_MERGED_KEY") {
      return answer({
        category: "ai-models", tags: ["模型发布"], subjects: [], scope: "single", fact: null,
        title_zh: "漂移键名标题", summary_zh: "漂移键名摘要。",
      });
    }
    // What the backup wrote for a short post on the merged prompt (2026-12-10 replay): the post left in English.
    if (marker === "OUTAGE_SHORT") {
      return answer({ category: "ai-products", tags: ["产品更新"], subjects: [], scope: "single", fact: null, titleZh: "邀请观看直播", summaryZh: "the debate continues! come hang with us OUTAGE_SHORT" });
    }
    if (marker === "BAD_MERGED_EMPTY") {
      return answer({
        category: "ai-models", tags: ["模型发布"], subjects: [], scope: "single", fact: null,
        titleZh: "   ", summaryZh: null,
      });
    }
    return answer({
      category: "ai-models", tags: ["模型发布", "推理"], subjects: ["anthropic", "unknown-co"], scope: "single",
      fact: { title: `事实 ${marker}`, subject: "某公司", action: "发布", object: "模型", occurredAt: null, evidence: "a lab released a model", conditions: [] },
      titleZh: `合并摘要标题 ${marker}`,
      summaryZh: `合并摘要 ${marker}。第二句补充影响。`,
    });
  }
  if (marker === "OUTAGE_TITLEONLY") return answer(`title_zh: 只有标题 ${marker}`);
  return answer(`title_zh: 翻译标题 ${marker}\nsummary_zh: 翻译摘要 ${marker}。第二句补充影响。`);
});
pointModels(provider.url);

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES
    (${SOURCE}, 'Test analyze source', 'rss', 'T1', 'editorial', '2100-01-01'),
    (${X_SOURCE}, 'Test X account', 'x_search', 'T1', 'editorial', '2100-01-01'),
    (${CLASSED_SOURCE}, 'Test official source that gets a class', 'rss', 'T1', 'editorial', '2100-01-01')`;
  // The whole file runs within a minute, and an edition may send every step to one service.
  await sql`UPDATE budgets SET per_minute = 10000`;
});
after(async () => {
  active?.scoreAnswer.open(); active?.structureAnswer.open(); active?.writingAnswer?.open();
  for (const child of children) child.kill("SIGTERM");
  await shutdownProvider.close();
  await provider.close();
  await stopBoss();
  await closeDb();
});

// The tag keeps each material unique: identical input would reuse an earlier run's paid answers.
const LONG = "a lab released a model with a benchmark table and pricing details. ".repeat(8);
const article = async (marker: string, extra: Record<string, unknown> = {}) =>
  (await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/${marker}-${T}`, title: `${marker} model release ${T}`, bodyText: `${marker}: ${LONG} (${T})`,
    bodyStatus: "ok", via: "fetch", publishedAt: new Date("2026-09-28T01:02:03Z"), ...extra,
  } as never)).articleId;
const calls = (marker: string) => requests.filter((r) => r.marker === marker).map((r) => r.step);
const row = async (id: string) =>
  (await sql<{ selected: boolean; relevance: string; score: string | null; title_zh: string; reason_zh: string | null; category: string | null; tags: string[]; subjects: string[]; receipt_ids: string[]; output: Record<string, any> }[]>`
    SELECT selected, relevance, score, title_zh, reason_zh, category, tags, subjects, receipt_ids, output FROM analyses WHERE article_id = ${id} ORDER BY id DESC LIMIT 1`)[0]!;

test("a selected item: prefilter, two scores, the content understanding and the structure", async () => {
  assert.ok(FLOOR >= 4 && FLOOR < T1 && T1 <= 97, "the cases need the understand floor below the T1 threshold, and a few points either side");
  const id = await article("CLEAR");
  const res = await analyzeArticle(id);
  assert.deepEqual([res!.output!.selected, res!.output!.score], [true, T1 + 1], `${T1 + 3} + ${T1 - 1} >= 2 × ${T1}; the mean is shown`);
  assert.deepEqual(calls("CLEAR").sort(), ["prefilter", "score", "score", "structure", "understand"]);
  const r = await row(id);
  assert.deepEqual([r.title_zh, r.reason_zh, r.category, r.receipt_ids.length], ["理解标题 CLEAR", "理由 CLEAR", "ai-models", 5]);
  // Failure case: the writer's independent labels contradict the structural category.
  assert.deepEqual(r.tags, ["模型发布", "推理", "Anthropic"], "category and tags come from the same structural judgement, plus the verified subject tag");
  assert.deepEqual(r.subjects, ["anthropic"]);
  assert.deepEqual([r.output.writer, r.output.itemType, r.output.prefilter.label, r.output.fact.title], ["understand", "model_release", "PASS", "事实 CLEAR"]);
  assert.equal(r.output.scope, "single");
  assert.equal(r.output.fact.evidence, "a lab released a model");
  const score = requests.find((q) => q.marker === "CLEAR" && q.step === "score")!;
  assert.match(score.user, /【标题】\nCLEAR model release/, "the score reads the original title, before any writing");
});

test("a word the site keeps from readers goes back once to be changed; copy without one is not sent", async () => {
  // A word only this test bans: the pack's list is the site's own (empty in the template).
  (READER_WORDING as Array<readonly [RegExp, string]>).push([/禁用词/u, "换一个说法"]);
  try {
    const id = await article("WORDY");
    await analyzeArticle(id);
    assert.equal(calls("WORDY").filter((s) => s === "wording").length, 1);
    const r = await row(id);
    assert.deepEqual([r.title_zh, r.reason_zh], ["标题里换了说法 WORDY", "理由里换了说法 WORDY"], "the mended copy is stored");
    const sent = requests.find((q) => q.marker === "WORDY" && q.step === "wording")!;
    assert.ok(sent.user.includes("标题用了“禁用词”") && sent.user.includes("推荐理由用了“禁用词”"), "each use named");
    assert.ok(!requests.some((q) => q.step === "wording" && q.marker !== "WORDY"), "the other items' copy uses none");
  } finally {
    (READER_WORDING as Array<readonly [RegExp, string]>).pop();
  }
});

test("the first copy stands when the provider refuses the mend, the mend changes a number or leaves as many such words", async () => {
  (READER_WORDING as Array<readonly [RegExp, string]>).push([/禁用词/u, "换一个说法"]);
  try {
    for (const marker of ["REFUSAL", "RENUMBER", "UNMENDED"]) {
      const id = await article(marker);
      await analyzeArticle(id);
      const r = await row(id);
      assert.deepEqual([r.title_zh, r.reason_zh], [`标题里有禁用词 ${marker}`, `理由里有禁用词 ${marker}`], `${marker}: the first copy is stored`);
      assert.equal(calls(marker).filter((s) => s === "wording").length, 1, `${marker}: mended once`);
      const [receipt] = await sql<{ status: string }[]>`SELECT status FROM receipts WHERE purpose = 'mend_wording' AND subject LIKE ${`article:${id}@%`}`;
      assert.equal(receipt!.status, marker === "REFUSAL" ? "failed" : "completed", `${marker}: the mend's receipt`);
    }
  } finally {
    (READER_WORDING as Array<readonly [RegExp, string]>).pop();
  }
});

const FUNDING = "The company struggles to close a $20 billion round, down from an original target of $30 billion. ".repeat(8);

test("an amount that does not match the original goes back once to its writer, with the original", async () => {
  const id = await article("SLIPPED", { bodyText: `SLIPPED: ${FUNDING} (${T})` });
  await analyzeArticle(id);
  const r = await row(id);
  assert.deepEqual([r.title_zh, r.reason_zh, r.output.figureProblems], ["200 亿美元融资受阻 SLIPPED", "理由 SLIPPED", undefined], "the mended copy is stored");
  const sent = requests.find((q) => q.marker === "SLIPPED" && q.step === "figures")!;
  assert.match(sent.user, /标题里的“2000 亿”.*原文写的是“20 billion”，即 200 亿/);
  assert.ok(sent.user.includes("struggles to close a $20 billion round"), "the original goes with it");
  assert.ok(!sent.user.includes("“300 亿”"), "an amount the original has is not named");
  const receipts = await sql<{ purpose: string; model: string }[]>`SELECT purpose, model FROM receipts WHERE subject = ${`article:${id}@1`} AND purpose IN ('understand_article', 'mend_figures')`;
  assert.deepEqual([receipts.length, new Set(receipts.map((x) => x.model)).size], [2, 1], "the model that wrote it mends it");
  await analyzeArticle(id);
  assert.equal(calls("SLIPPED").filter((s) => s === "figures").length, 1, "analysing again does not pay for it again");
});

test("a mend that changes another number leaves the first copy, listed for a day until someone corrects it", async () => {
  const id = await article("UNFIXED", { bodyText: `UNFIXED: ${FUNDING} (${T})` });
  await analyzeArticle(id);
  const r = await row(id);
  assert.equal(r.title_zh, "2000 亿美元融资受阻 UNFIXED");
  assert.equal(r.output.figureProblems.length, 1);
  assert.equal(calls("UNFIXED").filter((s) => s === "figures").length, 1, "one mend, not more");
  await getBoss(); // collectFindings reads the job tables
  await publishArticle(id);
  const listed = async (now = Date.now()) => (await collectFindings(now)).find((f) => f.key === "copy.figures" && f.detail!.includes(id));
  const finding = (await listed())!;
  assert.deepEqual([finding.level, finding.agentOnly], ["later", true]);
  assert.match(finding.detail!, /标题里的“2000 亿”/);
  assert.equal(await listed(Date.now() + 25 * 3600_000), undefined, "gone with the day");
  await overrideFields(id, { fields: { category: "ai-products" }, reason: "分类不对", version: 0 }, "test");
  assert.ok(await listed(), "a correction of something else leaves it listed");
  await overrideFields(id, { fields: { title: "200 亿美元融资受阻" }, reason: "数字写错", version: 1 }, "test");
  assert.equal(await listed(), undefined, "gone once corrected");
});

test("a number written twice in a row is mended in an unselected item's title too", async () => {
  const id = await article("DOUBLED");
  await analyzeArticle(id);
  const r = await row(id);
  assert.deepEqual([r.selected, r.title_zh], [false, "速度快 17 倍 DOUBLED"]);
  assert.equal(calls("DOUBLED").filter((s) => s === "figures").length, 1, "its 17 is not held against the original, only the repetition");
});

test("structure retains head and tail grounded conditions, rejects omitted middle or invented quotes, and does not infer missing scope", async () => {
  const input = (await loadAnalyzeInput(await article("CONDITIONS", {
    bodyText: "Preview is free for Pro users until October 10.\n"
      + "x".repeat(MAX_BODY_HEAD_CHARS + 500)
      + "\nThis middle detail was omitted.\n"
      + "x".repeat(MAX_BODY_TAIL_CHARS + 500)
      + "\nOnly available in the US.",
  })))!;
  input.translationZh = "仅中文译文中出现的限制";
  const frame = { title: "预览上线", evidence: "Preview is free for Pro users until October 10.", conditions: [
    { text: "仅Pro用户，免费至10月10日", quote: "Preview is free for Pro users until October 10." },
    { text: "仅限美国", quote: "Only available in the US." },
    { text: "无限免费", quote: "Unlimited free access for everyone." },
    { text: "被省略的中段句子", quote: "This middle detail was omitted." },
  ] };
  const base = { category: "ai-models", tags: [], subjects: [], fact: frame };
  const out = normalizeStructure(StructureSchema.parse(base), input);
  const material = buildMaterial(input);
  assert.ok(material.includes("Preview is free for Pro users until October 10."), "opening head condition reaches the model");
  assert.ok(material.includes("Only available in the US."), "closing tail condition past 12K still reaches the model via head+tail truncation");
  assert.ok(material.includes("此处省略中段"), "middle omission is stated explicitly");
  assert.ok(!material.includes("This middle detail was omitted."), "omitted middle text is not sent");
  assert.equal(out.scope, "unknown", "an older result with a fact is not proof of single scope");
  assert.deepEqual(out.fact?.conditions, frame.conditions.slice(0, 2));
  assert.equal(out.fact?.evidence, frame.evidence);
  const partial = normalizeStructure(StructureSchema.parse({ ...base, fact: { ...frame, conditions: [
    { quote: "x".repeat(401) },
    { quote: "Preview is free... until October 10." },
    { quote: "Only available in the US." },
  ] } }), input);
  assert.deepEqual(partial.fact?.conditions, [{ text: "Only available in the US.", quote: "Only available in the US." }],
    "an invalid sibling cannot discard a valid original condition; spliced quotes remain rejected");
  const invented = normalizeStructure(StructureSchema.parse({ ...base, fact: { ...frame, evidence: input.source.name, conditions: [{ text: "翻译限制", quote: input.translationZh }] } }), input);
  assert.equal(invented.fact?.evidence, null, "source metadata is not original evidence");
  assert.deepEqual(invented.fact?.conditions, [], "a translation does not count as an original quote");
  assert.equal(normalizeStructure(StructureSchema.parse({ ...base, scope: "composite" }), input).fact, null, "composite output cannot also claim one fact");
  const titleOnly = normalizeStructure(StructureSchema.parse({ ...base, scope: "single" }), { ...input, bodyText: null, excerpt: null });
  assert.equal(titleOnly.scope, "unknown", "a confident model cannot supply the missing original material");
  assert.equal(titleOnly.fact, null);
});

test("unselected items skip understand_article, merge structure+summary on a shared model, and early-stop scoring outside the critical band", async () => {
  // Near-threshold unselected item (inside [T1-12, T1+12]): takes 2 score votes, skips understand_article, merges structure+summary in 1 call.
  const nearId = await article("NEAR_UNSEL");
  const near = await analyzeArticle(nearId);
  assert.deepEqual([near!.output!.selected, near!.output!.titleZh, near!.output!.reasonZh], [false, "合并摘要标题 NEAR_UNSEL", null]);
  assert.deepEqual(calls("NEAR_UNSEL").sort(), ["prefilter", "score", "score", "structure_summarize"]);
  const nearRow = await row(nearId);
  assert.equal(nearRow.receipt_ids.length, 4, "merged receipt is recorded once, not duplicated");
  assert.equal(nearRow.output.writer, "summarize");
  assert.deepEqual(nearRow.tags, ["模型发布", "推理", "Anthropic"], "merged call still produces grounded structure tags");

  // Out-of-band clearly low score: early-stops after 1 score call + 1 merged structure_summarize call (3 receipts total).
  const earlyLowId = await article("EARLY_LOW");
  const earlyLow = await analyzeArticle(earlyLowId);
  assert.deepEqual([earlyLow!.output!.selected, earlyLow!.output!.score, earlyLow!.output!.reasonZh], [false, Math.max(0, T1 - SCORE_CRITICAL_BAND - 5), null]);
  assert.deepEqual(calls("EARLY_LOW").sort(), ["prefilter", "score", "structure_summarize"]);
  assert.equal((await row(earlyLowId)).receipt_ids.length, 3);

  // Out-of-band clearly high score: early-stops after 1 score call and still runs structure + understand (4 receipts total).
  const earlyHighId = await article("EARLY_HIGH");
  const earlyHigh = await analyzeArticle(earlyHighId);
  assert.deepEqual([earlyHigh!.output!.selected, earlyHigh!.output!.score, earlyHigh!.output!.reasonZh], [true, Math.min(100, T1 + SCORE_CRITICAL_BAND + 5), "理由 EARLY_HIGH"]);
  assert.deepEqual(calls("EARLY_HIGH").sort(), ["prefilter", "score", "structure", "understand"]);
  assert.equal((await row(earlyHighId)).receipt_ids.length, 4);

  // Missing/blank titleZh/summaryZh or drifted snake_case keys must fail with ModelOutputError and reject the receipt, never commit silent unknown.
  for (const badMarker of ["BAD_MERGED_KEY", "BAD_MERGED_EMPTY"]) {
    const badId = await article(badMarker);
    await assert.rejects(analyzeArticle(badId), ModelOutputError, `${badMarker}: invalid merged copy triggers ModelOutputError`);
    assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id = ${badId}`).length, 0, `${badMarker}: no silent unknown analysis committed`);
    const [badReceipt] = await sql<{ status: string }[]>`SELECT status FROM receipts WHERE purpose = 'structure_summarize_article' AND subject = ${`article:${badId}@1`}`;
    assert.equal(badReceipt?.status, "failed", `${badMarker}: unusable merged response is rejected for retry`);
  }

  // Explicit split-model override falls back cleanly to separate structure + summarize calls.
  const prevStructModel = process.env.STRUCTURE_MODEL;
  process.env.STRUCTURE_MODEL = "qwen3.8-flash";
  try {
    const splitId = await article("SPLIT_MODEL");
    const split = await analyzeArticle(splitId);
    assert.deepEqual([split!.output!.selected, split!.output!.titleZh, split!.output!.reasonZh], [false, "翻译标题 SPLIT_MODEL", null]);
    assert.deepEqual(calls("SPLIT_MODEL").sort(), ["prefilter", "score", "structure", "summarize"]);
  } finally {
    if (prevStructModel === undefined) delete process.env.STRUCTURE_MODEL;
    else process.env.STRUCTURE_MODEL = prevStructModel;
  }
});

test("in a DeepSeek outage the backup's merged answer keeps its structure; a short post's copy comes from the short-post prompt", async () => {
  // The site's own pair (deepseek-flash, backed by glm-5.3-flash-backup) stands in as models of this test only: a site may set other ones.
  const envs = { STRUCTURE_MODEL: process.env.STRUCTURE_MODEL, SUMMARIZE_MODEL: process.env.SUMMARIZE_MODEL };
  MODELS["test-outage-primary"] = { ...MODELS["deepseek-flash"]!, key: "test-outage-primary", model: "test-outage-primary", service: "deepseek" };
  MODELS["test-outage-backup"] = { ...MODELS["glm-5.3-flash"]!, key: "test-outage-backup", model: "test-outage-backup", service: "zhipu", fallbackFor: { summarize: "test-outage-primary" } };
  process.env.STRUCTURE_MODEL = process.env.SUMMARIZE_MODEL = "test-outage-primary";
  invalidateModelCache();
  try {
    const articleId = await article("OUTAGE_ARTICLE");
    const merged = await analyzeArticle(articleId);
    assert.deepEqual([merged!.output!.selected, merged!.output!.titleZh], [false, "合并摘要标题 OUTAGE_ARTICLE"]);
    assert.deepEqual(calls("OUTAGE_ARTICLE").sort(), ["prefilter", "score", "structure_summarize", "structure_summarize"], "an article costs no extra call");

    const text = `the debate continues! come hang with us OUTAGE_SHORT #t${T}`;
    const { articleId: postId } = await upsertMaterial({
      sourceId: X_SOURCE, url: "https://x.com/test/status/19000000000031", title: text, via: "fetch", publishedAt: new Date(Date.now() - 60_000),
      xPost: { tweetId: "19000000000031", authorName: "test", handle: "test", text },
    });
    const post = await analyzeArticle(postId);
    assert.deepEqual([post!.output!.selected, post!.output!.titleZh, post!.output!.summaryZh], [false, "翻译标题 OUTAGE_SHORT", "翻译摘要 OUTAGE_SHORT。第二句补充影响。"]);
    assert.deepEqual(calls("OUTAGE_SHORT").sort(), ["prefilter", "score", "structure_summarize", "structure_summarize", "summarize"], "the rewrite goes to the backup, not the failing primary again");
    const r = await row(postId);
    assert.deepEqual([r.category, r.receipt_ids.length], ["ai-products", 4], "the backup's structure stays, with the short-post copy's receipt beside it");
    const summarize = requests.find((q) => q.marker === "OUTAGE_SHORT" && q.step === "summarize")!;
    assert.equal(summarize.user, buildShortTweetPrompt(translateInputOf((await loadAnalyzeInput(postId))!)), "the short-post prompt, not the article one");

    // A rewrite without a summary keeps the backup's complete merged copy instead of leaving the post without one.
    const titleOnly = `the debate goes on OUTAGE_TITLEONLY #t${T}`;
    const { articleId: titleOnlyId } = await upsertMaterial({
      sourceId: X_SOURCE, url: "https://x.com/test/status/19000000000032", title: titleOnly, via: "fetch", publishedAt: new Date(Date.now() - 60_000),
      xPost: { tweetId: "19000000000032", authorName: "test", handle: "test", text: titleOnly },
    });
    const kept = await analyzeArticle(titleOnlyId);
    assert.deepEqual([kept!.output!.relevance, kept!.output!.titleZh, kept!.output!.summaryZh], ["pass", "合并摘要标题 OUTAGE_TITLEONLY", "合并摘要 OUTAGE_TITLEONLY。第二句补充影响。"]);
    assert.equal((await row(titleOnlyId)).receipt_ids.length, 4, "the rewrite's receipt is still recorded");
  } finally {
    for (const [key, value] of Object.entries(envs)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    delete MODELS["test-outage-primary"];
    delete MODELS["test-outage-backup"];
    invalidateModelCache();
    await sql`DELETE FROM settings WHERE key LIKE 'model.circuit.%'`;
  }
});

test("the prefilter's BLOCK stops everything; UNKNOWN with material goes on like PASS", async () => {
  const off = await analyzeArticle(await article("OFFTOPIC"));
  assert.deepEqual([off!.output!.relevance, off!.output!.selected], ["block", false]);
  assert.deepEqual(calls("OFFTOPIC"), ["prefilter"]);
  // An UNKNOWN with material is judged and written like a PASS, up to 精选 (T1 + T1 + 2 ≥ 2 × T1).
  const vagueId = await article("VAGUE");
  const vague = await analyzeArticle(vagueId);
  assert.deepEqual([vague!.output!.relevance, vague!.output!.selected, vague!.output!.titleZh], ["pass", true, "理解标题 VAGUE"]);
  assert.equal((await row(vagueId)).output.prefilter.label, "UNKNOWN", "the prefilter's own answer stays on record");
  // Nothing but a title and no page to fetch: it waits for material without a model call.
  const bare = await analyzeArticle(await article("BARE", { bodyText: null, excerpt: null, bodyStatus: "none" }));
  assert.deepEqual([bare!.output!.relevance, bare!.output!.selected, bare!.output!.score], ["unknown", false, null]);
  assert.deepEqual(calls("BARE"), []);
});

test("an unconfirmed fetch with nothing to fall back on still waits for the page; with an excerpt it is judged on that", async () => {
  // No body and no excerpt: a judgement would run on the title alone and strand the article unjudged.
  const empty = await article("UNCONFIRMED_EMPTY", { bodyText: null, excerpt: null, bodyStatus: "unconfirmed" });
  const first = await analyzeArticle(empty);
  assert.deepEqual([first!.needsBody, first!.output], [true, null], "waits for the page again");
  assert.deepEqual(calls("UNCONFIRMED_EMPTY"), [], "no model call on an empty basis");
  // The excerpt is the floor the degradation needs: the article is judged on it.
  const judged = await article("UNCONFIRMED_SUMMARY", { bodyText: null, bodyStatus: "unconfirmed", excerpt: `UNCONFIRMED_SUMMARY: a feed summary to judge on (${T}).` });
  const second = await analyzeArticle(judged);
  assert.equal(second!.output!.relevance, "pass");
  assert.equal(second!.output!.selected, false);
  assert.deepEqual(calls("UNCONFIRMED_SUMMARY").sort(), ["prefilter", "score", "structure_summarize"]);
});

test("a feed summary alone: the article page is fetched first, then the whole article is judged", async () => {
  const id = await article("THIN", { bodyText: null, bodyStatus: "pending", excerpt: `THIN: a short feed summary (${T}).` });
  // The queue sends it to extraction although its source does not ask for full text (the sweep does
  // the same after a failed fetch, so extraction failures add up to "unconfirmed" and end).
  await queueProcessing(id);
  const [job] = await sql<{ name: string }[]>`SELECT name FROM pgboss.job WHERE data->>'articleId' = ${id}`;
  assert.equal(job?.name, QUEUES.extractBody);
  const first = await analyzeArticle(id);
  assert.deepEqual([first!.needsBody, first!.output], [true, null]);
  assert.deepEqual(calls("THIN"), [], "no model call before the page");
  assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id = ${id}`).length, 0, "nothing committed");
  // What extraction does: the body lands as a new revision.
  await sql`UPDATE articles SET body_text = ${`THIN: ${LONG} (${T}) full page`}, body_status = 'ok', revision = revision + 1 WHERE id = ${id}`;
  const second = await analyzeArticle(id);
  assert.deepEqual([second!.needsBody ?? false, second!.output!.selected], [false, true]);
});

test("a short post in Chinese is its own copy; a content-filter refusal is translated instead", async () => {
  // The tag rides as a hashtag, which the language check strips.
  const text = `推文：今天把智能体接进了工作流，效果不错。#t${T}`;
  const postIdForFixture = "19000000000008";
  const { articleId } = await upsertMaterial({
    sourceId: X_SOURCE, url: `https://x.com/test/status/${postIdForFixture}`, title: text, via: "fetch", publishedAt: new Date(Date.now() - 60_000),
    xPost: { tweetId: postIdForFixture, authorName: "测试", handle: "test", text },
  });
  const post = await analyzeArticle(articleId);
  assert.deepEqual([post!.output!.titleZh, post!.output!.summaryZh], [text, text]);
  assert.ok(!calls("推文").includes("summarize"), "no translation call");
  const sensitive = await analyzeArticle(await article("SENSITIVE"));
  assert.deepEqual([sensitive!.output!.selected, sensitive!.output!.titleZh], [true, "翻译标题 SENSITIVE"]);
  assert.deepEqual(calls("SENSITIVE").filter((s) => s === "understand" || s === "summarize"), ["understand", "summarize"]);
});

test("guards: a company the input does not name is not written in; long summaries are cut at sentences", () => {
  const input = { title: "某实验室发布新模型", text: "某实验室发布了一个新模型，参数规模和价格都有说明。", sourceKind: "rss" };
  const guarded = enforceIdentity(input, { titleZh: "OpenAI 发布新模型", summaryZh: "某实验室发布新模型。" });
  assert.deepEqual([guarded.titleZh, guarded.summaryZh, guarded.identityGuard.outcome], ["某实验室发布新模型", "某实验室发布新模型。", "fallback"]);
  // The identity lexicon: a Chinese rendering of a company the input names in English is no invention.
  const alibaba = { title: "Alibaba ships a new coding model", text: "Alibaba released a coding model with pricing details.", sourceKind: "rss" };
  assert.equal(enforceIdentity(alibaba, { titleZh: "阿里巴巴发布编程模型", summaryZh: "阿里巴巴发布了编程模型并公布价格。" }).identityGuard.outcome, "pass");
  const long = "第一句交代了谁做了什么以及关键结果，这一句本身已经足够说明核心事件的来龙去脉。".repeat(3) + "第二句补充数字。".repeat(20);
  assert.ok(compactAnswerFirstSummary(long).length <= 190);
  // A short first sentence and a long second one: the card once ended "…可连接 Google Ads 和 Meta 账号在 Google。".
  const lovable = "Lovable 推出增长工具，在原有建应用聊天窗口中提供增长计划、广告投放和 SEO 能力。用户设定目标后，Lovable 依据应用上下文生成可执行计划；可连接 Google Ads 和 Meta 账号在 Google、YouTube、Facebook、Instagram 投放广告，广告上线前需用户审批，计费直接走 Google Ads 和 Meta 账号，Lovable 不加收服务费；SEO 方面覆盖索引基础、内置 Semrush 关键词机会分析和站外社区推广建议。功能现已在 Free、Pro 和 Business 计划可用。";
  assert.equal(compactAnswerFirstSummary(lovable), "Lovable 推出增长工具，在原有建应用聊天窗口中提供增长计划、广告投放和 SEO 能力。", "whole sentences, never half of one");
  // Only a first sentence longer than the limit is cut, at a clause, never inside an enumeration.
  const runOn = "某实验室发布新模型，支持" + "甲乙丙、".repeat(39) + "甲乙丙，" + "补充说明".repeat(20) + "。";
  const head = compactAnswerFirstSummary(runOn).slice(0, -1);
  assert.ok(runOn.startsWith(head) && "，；".includes(runOn[head.length]!), head);
  assert.deepEqual(parseTranslateOutput("title_zh: 标题\nsummary_zh: 第一句。\n第二句。"), { titleZh: "标题", summaryZh: "第一句。\n第二句。", bodyZh: "" });
  assert.equal(parseTranslateOutput("title_zh: 标题\nbody_zh: 我们懂你。\n\n来源：X：PixVerse (@PixVerse)").bodyZh, "我们懂你。", "a repeated prompt line is dropped");
});

test("a source class raises its tier's threshold to the class floor and never lowers one", () => {
  assert.ok(CLASS && CLASS_FLOOR - 1 >= T1, "the cases need a pack class whose floor lies above the official threshold and below the media one");
  assert.equal(selectionThreshold({ tier: "T1", selectionClass: null }), T1);
  assert.equal(selectionThreshold({ tier: "T1", selectionClass: CLASS }), CLASS_FLOOR);
  assert.equal(selectionThreshold({ tier: "T2", selectionClass: CLASS }), T2, "a media source keeps its own, higher threshold");
  assert.equal(selectionThreshold({ tier: "EXCLUDE_MP", selectionClass: CLASS }), null, "a tier without a threshold stays out of 精选");
});

test("after the admin gives a source a class, analysing again reuses paid scores and fetches a 2nd vote only if the new threshold puts s1 in-band", async () => {
  // Scores that select from an ordinary official source and stay under the class floor.
  const id = await article("ECOSYS", { sourceId: CLASSED_SOURCE });
  const first = await analyzeArticle(id);
  assert.deepEqual([first!.output!.selected, (await row(id)).output.threshold], [true, T1]);
  const version = async () => (await sql<{ updated_at: Date }[]>`SELECT updated_at FROM sources WHERE id = ${CLASSED_SOURCE}`)[0]!.updated_at.toISOString();
  await assert.rejects(updateSource(CLASSED_SOURCE, { patch: { selection_class: "not-a-class" }, version: await version() }, "test"), "only the pack's classes");
  await updateSource(CLASSED_SOURCE, { patch: { selection_class: CLASS }, version: await version(), reason: "test" }, "test");
  const scoreCallsBefore = calls("ECOSYS").filter((s) => s === "score" || s === "prefilter").length;
  const again = await analyzeArticle(id);
  assert.equal(calls("ECOSYS").filter((s) => s === "score" || s === "prefilter").length, scoreCallsBefore, "prefilter and both score receipts are reused: the class is not part of any model input");
  assert.deepEqual([again!.output!.selected, again!.output!.score, (await row(id)).output.threshold, again!.output!.reasonZh], [false, CLASS_FLOOR - 1, CLASS_FLOOR, null]);

  // An article that early-stopped on 1 vote under T1 reuses vote-1 and adds vote-2 once raised to CLASS_FLOOR.
  const raiseSource = `test-analyze-classed-raise-${T}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES (${raiseSource}, 'Class raise early-stop test', 'rss', 'T1', 'editorial', '2100-01-01')`;
  const raiseId = await article("CLASS_RAISE_BAND", { sourceId: raiseSource });
  const r1 = await analyzeArticle(raiseId);
  assert.equal(r1!.output!.selected, true);
  assert.equal(calls("CLASS_RAISE_BAND").filter((s) => s === "score").length, 1, "outside [T1-12, T1+12]: early-stopped after 1 vote");
  const rVer = async () => (await sql<{ updated_at: Date }[]>`SELECT updated_at FROM sources WHERE id = ${raiseSource}`)[0]!.updated_at.toISOString();
  await updateSource(raiseSource, { patch: { selection_class: CLASS }, version: await rVer(), reason: "test" }, "test");
  const r2 = await analyzeArticle(raiseId);
  assert.equal(calls("CLASS_RAISE_BAND").filter((s) => s === "score").length, 2, "reused vote-1 receipt and fetched only vote-2 under the higher class threshold");
  assert.equal(r2!.output!.selected, true);

  const created = await createSource({ id: `test-classed-new-${T}`, name: "Created with a class", kind: "rss", config: { feedUrl: `https://example.com/feed-${T}.xml` }, tier: "T1", selection_class: CLASS, owner_entity_id: "qwen" }, "test");
  assert.equal(created.created && created.source.selection_class, CLASS, "a new source can start with a class");
  assert.equal(created.created && created.source.owner_entity_id, "qwen", "a new source can start with its owner entity");
  await assert.rejects(updateSource(CLASSED_SOURCE, { patch: { owner_entity_id: "   " }, version: await version() }, "test"), "blank owner entity is rejected");
});

// Failure cases: a small edit's new scores take a published selection down over a point or two; the allowance
// admits an article readers never had in 精选, or brings back one that already left.
test("a published selection leaves only at 6 points or more under the threshold; any other article needs the threshold", async () => {
  const revise = async (name: string, revision: number, scores: number[]) => {
    scoreAnswers.CLEAR = [...scores];
    const id = await article("CLEAR", { url: `https://example.com/standing-${name}-${T}`, title: `CLEAR ${name} ${T} edit ${revision}`, bodyText: `CLEAR ${name} edit ${revision}: ${LONG} (${T})` });
    await processArticle(id);
    assert.equal(scoreAnswers.CLEAR.length, 0, `${name}@${revision}: every vote that can change the outcome is asked for`);
    return id;
  };
  // Grouping settles; the publication then follows the judgement.
  const settle = async (id: string) => {
    await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = now(), selection_adds_value = true WHERE id = ${id}`;
    await publishArticle(id);
    return (await sql<{ selected: boolean; reason: string | null }[]>`SELECT selected, reason FROM publications WHERE article_id = ${id}`)[0]!;
  };

  const id = await revise("published", 1, [T1, T1]);
  assert.equal((await settle(id)).selected, true);
  await revise("published", 2, [T1 - 14, T1 + 3]);
  assert.deepEqual({ ...(await settle(id)) }, { selected: true, reason: "理由 CLEAR" }, "5.5 under stays, written as a selected article, though the first vote alone is far below");
  assert.equal((await analyzeArticle(id))!.output!.selected, true, "a repeated job reaches the same verdict");
  await revise("published", 3, [T1, T1 - 12]);
  assert.equal((await settle(id)).selected, false, "6 under leaves");
  await revise("published", 4, [T1 - 1, T1 - 1]);
  assert.equal((await settle(id)).selected, false, "once out, it needs the threshold again");

  const unpublished = await revise("unpublished", 1, [T1, T1]);
  await revise("unpublished", 2, [T1 - 1, T1 - 1]);
  assert.equal((await row(unpublished)).selected, false, "a selection readers never saw gets no allowance");
});

test("analysing the same revision again reuses every paid answer", async () => {
  scoreAnswers.CLEAR = [T1 + 2, T1];
  const id = await article("CLEAR", { url: `https://example.com/CLEAR-again-${T}`, title: `CLEAR model release again ${T}` });
  const first = await analyzeArticle(id);
  assert.equal(first!.reused, false);
  const hits = provider.hits();
  const again = await analyzeArticle(id);
  assert.equal(provider.hits(), hits, "no new requests");
  assert.deepEqual([again!.reused, again!.receiptIds], [true, first!.receiptIds]);
});

// Exercise the real queue callback and process shutdown: already sent model answers must settle
// before the DB closes, and the next process must recover using those receipts.

const SHUTDOWN_SOURCE = `test-analyze-stop-${T}`;
let active: {
  calls: AnalysisStep[];
  scoreAsked: ReturnType<typeof gate<void>>;
  structureAsked: ReturnType<typeof gate<void>>;
  scoreAnswer: ReturnType<typeof gate<void>>;
  structureAnswer: ReturnType<typeof gate<void>>;
  writingAsked?: ReturnType<typeof gate<void>>;
  writingAnswer?: ReturnType<typeof gate<void>>;
  failScore: boolean;
};
const shutdownProvider = await stub(async (_hit, request) => {
  const step = analysisStep(request.body);
  active.calls.push(step);
  const count = active.calls.filter(s => s === step).length;
  if (step === "score" && count === 1) {
    active.scoreAsked.open(); await active.scoreAnswer.promise;
    if (active.failScore) return new Reply(503, { error: "temporary score outage" });
  }
  if (step === "structure" && count === 1) { active.structureAsked.open(); await active.structureAnswer.promise; }
  if (step === "understand" && active.writingAnswer) { active.writingAsked!.open(); await active.writingAnswer.promise; }
  const content = step === "prefilter" ? { label: "PASS", reason: "AI model release" }
    : step === "score" ? { attentionScore: SELECTING_SCORE }
      : step === "structure" ? { category: "ai-models", tags: ["模型发布"], subjects: [], fact: { title: "新模型发布" } }
        : { itemType: "model_release", authorRole: "principal", tags: ["模型发布"], editorialJudgment: "模型有明确的能力提升", titleZh: `新模型发布 ${T}`, summaryZh: "模型发布并提供了评测和价格。" };
  return { id: `stub-${active.calls.length}`, choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
});
const children = new Set<ReturnType<typeof spawn>>();

function worker(queue: string) {
  const script = `
    import { getBoss, stopBoss, QUEUES } from '@aihot/backend/jobs/queue';
    import { shutdownSignal } from '@aihot/backend/lib/shutdown';
    import { registerContentJobs } from '@aihot/backend/jobs/content';
    import { closeDb } from '@aihot/backend/db';
    QUEUES.analyze = process.env.TEST_ANALYZE_QUEUE;
    let stopping = false;
    process.on('SIGTERM', async () => {
      if (stopping) return;
      stopping = true;
      shutdownSignal.abort();
      process.send({ stopping: true });
      await stopBoss();
      await closeDb();
      process.disconnect();
    });
    await registerContentJobs(await getBoss());
    process.send({ ready: true });
  `;
  const env = { ...process.env, TEST_ANALYZE_QUEUE: queue, MODEL_CALLS_ENABLED: "true", AIHOT_CREDENTIALS_DIR: "/nonexistent-test-credentials" };
  pointModels(shutdownProvider.url, undefined, env);
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  children.add(child);
  const ready = gate();
  const stopping = gate();
  let stderr = "";
  child.stderr!.on("data", chunk => { stderr += chunk.toString(); });
  child.on("message", (message: any) => { if (message.ready) ready.open(); if (message.stopping) stopping.open(); });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => { children.delete(child); code === 0 ? resolve() : reject(new Error(`analysis worker exited ${code}: ${stderr}`)); });
  });
  return { child, ready: ready.promise, stopping: stopping.promise, done };
}


before(async () => {
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES (${SHUTDOWN_SOURCE},'Analysis shutdown','rss','T1','editorial','2100-01-01')`;
});

test("SIGTERM during the final paid writing call still commits the complete analysis and publication", async () => {
  active = { calls: [], scoreAsked: gate(), structureAsked: gate(), scoreAnswer: gate(), structureAnswer: gate(), writingAsked: gate(), writingAnswer: gate(), failScore: false };
  active.scoreAnswer.open(); active.structureAnswer.open();
  const queue = `test.analyze-stop-${T}-final`;
  const boss = await getBoss();
  await boss.createQueue(queue, { policy: "short", retryLimit: 4, retryDelay: 1, expireInSeconds: 120 });
  const { articleId } = await upsertMaterial({ sourceId: SHUTDOWN_SOURCE, url: `https://example.org/analyze-stop-${T}/final`, title: `Final model release ${T}`,
    bodyText: `A lab released a new AI model with benchmarks and prices. ${T} ` + "The release explains model capabilities and evaluation results. ".repeat(10),
    bodyStatus: "ok", language: "en", via: "fetch", publishedAt: new Date(Date.now() - 60_000) });
  const jobId = await boss.send(queue, { articleId }, { singletonKey: articleId });
  const running = worker(queue);
  // Structure and writing start together and a stopping worker sends nothing new: both must have left before the signal.
  await Promise.race([Promise.all([running.ready, active.structureAsked.promise, active.writingAsked!.promise]), running.done.then(() => assert.fail("worker exited before writing"))]);
  running.child.kill("SIGTERM"); await running.stopping;
  active.writingAnswer!.open(); await running.done;
  assert.deepEqual(active.calls.slice().sort(), ["prefilter", "score", "score", "structure", "understand"]);
  assert.equal((await sql`SELECT state FROM pgboss.job WHERE id=${jobId}`)[0]!.state, "completed");
  assert.equal((await sql`SELECT processing_state FROM articles WHERE id=${articleId}`)[0]!.processing_state, "analyzed");
  const [analysis] = await sql`SELECT selected,score,receipt_ids FROM analyses WHERE article_id=${articleId}`;
  assert.equal(analysis!.selected, true); assert.equal(analysis!.score, SELECTING_SCORE); assert.equal(analysis!.receipt_ids.length, 5);
  assert.equal((await sql`SELECT 1 FROM publications WHERE article_id=${articleId}`).length, 0, "brand-new editorial report defers initial publication to grouping (single publish)");
  assert.equal((await sql`SELECT 1 FROM pgboss.job WHERE name=${QUEUES.group} AND data->>'articleId'=${articleId}`).length, 1, "grouping job is queued immediately after analysis");
  await publishArticle(articleId);
  assert.deepEqual({ ...(await sql`SELECT selected, selection_candidate FROM publications WHERE article_id=${articleId}`)[0] },
    { selected: false, selection_candidate: true }, "saved analysis nominates a candidate while news identity is pending");
  assert.equal((await sql`SELECT 1 FROM receipts WHERE subject=${`article:${articleId}@1`} AND status='completed'`).length, 5);
});

for (const failScore of [false, true]) test(`SIGTERM during ${failScore ? "failed" : "successful"} first score saves settled receipts and leaves a retryable job`, async () => {
  active = { calls: [], scoreAsked: gate(), structureAsked: gate(), scoreAnswer: gate(), structureAnswer: gate(), failScore };
  active.structureAnswer.open();
  const queue = `test.analyze-stop-${T}-${failScore}`;
  const boss = await getBoss();
  // Isolate this real pg-boss worker from articles queued by the other invariant tests. No retry delay:
  // the restarted worker's first poll takes the retry instead of waiting out a polling interval.
  await boss.createQueue(queue, { policy: "short", retryLimit: 4, retryDelay: 0, expireInSeconds: 120 });
  const { articleId } = await upsertMaterial({ sourceId: SHUTDOWN_SOURCE, url: `https://example.org/analyze-stop-${T}/${failScore}`, title: `A new model released ${T} ${failScore}`,
    bodyText: `A lab released a new AI model with benchmarks and prices. ${T} ${failScore} ` + "The release explains model capabilities and evaluation results. ".repeat(10),
    bodyStatus: "ok", language: "en", via: "fetch", publishedAt: new Date(Date.now() - 60_000) });
  await sql`UPDATE articles SET processing_attempts=2,processing_error='prior temporary failure',processing_queued_at=now() WHERE id=${articleId}`;
  const jobId = await boss.send(queue, { articleId }, { singletonKey: articleId });
  const first = worker(queue);
  await Promise.race([Promise.all([first.ready, active.scoreAsked.promise]), first.done.then(() => assert.fail("worker exited before score request"))]);
  first.child.kill("SIGTERM"); await first.stopping;
  active.scoreAnswer.open(); await first.done;
  assert.deepEqual(active.calls.filter(s => s !== "prefilter"), ["score"], "no second score, structure or writing starts during shutdown");
  const [article] = await sql`SELECT processing_state,processing_attempts,processing_error FROM articles WHERE id=${articleId}`;
  assert.deepEqual({ ...article }, { processing_state: "new", processing_attempts: 2, processing_error: "prior temporary failure" });
  assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id=${articleId}`).length, 0, "an interrupted chain commits no terminal judgement");
  assert.equal((await sql`SELECT 1 FROM publications WHERE article_id=${articleId}`).length, 0);
  const receipts = await sql`SELECT purpose,status FROM receipts WHERE subject=${`article:${articleId}@1`} ORDER BY purpose`;
  assert.deepEqual(receipts.map(r => [r.purpose, r.status]), [["prefilter_article", "received"], ["score_article", failScore ? "failed" : "received"]]);
  assert.equal((await sql`SELECT state FROM pgboss.job WHERE id=${jobId}`)[0]!.state, "retry", "pg-boss owns restart recovery");
  const restarted = worker(queue); await restarted.ready;
  await pollFor(async () => (await sql`SELECT state FROM pgboss.job WHERE id=${jobId}`)[0]?.state === "completed", "completed retry", 12_000);
  restarted.child.kill("SIGTERM"); await restarted.done;
  assert.equal(active.calls.filter(s => s === "prefilter").length, 1);
  assert.equal(active.calls.filter(s => s === "structure").length, 1);
  assert.equal(active.calls.filter(s => s === "score").length, failScore ? 3 : 2, "two ordered successful scores, only a rejected request repeats");
  assert.equal(active.calls.filter(s => s === "understand").length, 1);
  const [result] = await sql`SELECT selected,score,receipt_ids FROM analyses WHERE article_id=${articleId}`;
  assert.equal(result!.selected, true); assert.equal(result!.score, SELECTING_SCORE); assert.equal(result!.receipt_ids.length, 5);
  assert.equal((await sql`SELECT processing_attempts FROM articles WHERE id=${articleId}`)[0]!.processing_attempts, 0);
});

test("an unresolved current identity rejects without falling back to summarize or mending", async () => {
  const beforeLen = requests.length;
  const text = "BAD_STRUCT: We released Manus 2.0 on September 28. Today we explain Game Dev's editing workflow.";
  await assert.rejects(runAnalysis({ id: `identity-${tag()}`, revision: 1, title: "BAD_STRUCT Manus Game Dev", url: "https://example.org/news", author: null,
    publishedAt: new Date("2026-10-02T00:00:00Z"), bodyStatus: "ok", bodyText: text, excerpt: null, media: [], xPost: null,
    source: { name: "Fixture", kind: "rss", tier: "T1", firstParty: true } }));
  const seen = requests.slice(beforeLen).map((r) => r.step);
  assert.ok(seen.includes("structure"));
  // On the selected path structure and understand run in parallel; a structure failure still aborts
  // before mend/summarize so no broken analysis is produced.
  assert.equal(seen.filter((s) => s === "summarize" || s === "wording").length, 0);
});

const missingArticle = (changes: Partial<AnalyzeInputArticle> = {}): AnalyzeInputArticle => ({
  id: `missing-${tag()}`, revision: 1, title: "模型发布", url: "https://example.org/news", author: null,
  publishedAt: new Date("2026-10-02T00:00:00Z"), bodyStatus: "unconfirmed", bodyText: null,
  excerpt: null, media: [], xPost: null,
  source: { name: "Fixture", kind: "rss", tier: "T1", firstParty: true }, ...changes,
});
const runFresh = (input: AnalyzeInputArticle) => runAnalysis(input, { attemptTag: tag() });

test("title-only articles wait for evidence without a model call (no prefilter label could count)", async () => {
  const beforeLen = requests.length;
  const run = await runFresh(missingArticle({ bodyText: " \n", excerpt: " " }));
  const out = normalizeAnalysis(run);
  assert.deepEqual(requests.slice(beforeLen), []);
  assert.equal(out.relevance, "unknown");
  assert.equal(out.score, null);
  assert.equal(out.selected, false);
  assert.equal(out.titleZh, "");
  assert.equal(out.summaryZh, "");
  assert.equal(isPoolEligible({ participationMode: "editorial", relevance: out.relevance, title: out.titleZh, summary: out.summaryZh }), false);
});

test("real body, feed excerpt and quoted text still receive both scores and writing", async (t) => {
  for (const changes of [{ bodyText: "来源确认模型发布。" }, { excerpt: "来源确认模型发布。" },
    { xPost: { text: "支持", quoted: { text: "来源确认模型发布。" } } }]) await t.test(JSON.stringify(changes), async () => {
    const beforeLen = requests.length;
    const out = normalizeAnalysis(await runFresh(missingArticle(changes)));
    const seen = requests.slice(beforeLen).map((r) => r.step);
    assert.equal(seen.filter((step) => step === "score").length, 2);
    assert.ok(seen.includes("understand"));
    assert.equal(out.relevance, "pass");
    assert.equal(out.selected, true);
  });
});

test("an empty or link-only original post keeps scoring and verbatim publication", async (t) => {
  for (const text of ["", "https://example.org/launch"]) await t.test(text || "media-only", async () => {
    const beforeLen = requests.length;
    const run = await runFresh(missingArticle({ xPost: { text, media: [] } }));
    const out = normalizeAnalysis(run);
    const seen = requests.slice(beforeLen).map((r) => r.step);
    assert.equal(seen.filter((step) => step === "score").length, 2);
    assert.equal(seen.filter((step) => step === "understand" || step === "summarize").length, 0);
    assert.equal(run.writing?.kind, "verbatim");
    assert.equal(out.relevance, "pass");
    assert.equal(out.selected, true);
    assert.equal(isPoolEligible({ participationMode: "editorial", relevance: out.relevance, title: out.titleZh, summary: out.summaryZh, originalPost: true }), true);
  });
});

test("a later material revision can be scored after the title-only revision waits", async () => {
  const input = missingArticle();
  assert.equal(normalizeAnalysis(await runFresh(input)).relevance, "unknown");
  const beforeLen = requests.length;
  const out = normalizeAnalysis(await runFresh({ ...input, revision: 2, bodyStatus: "ok", bodyText: "来源确认模型发布。" }));
  assert.equal(requests.slice(beforeLen).filter((r) => r.step === "score").length, 2);
  assert.equal(out.relevance, "pass");
  assert.equal(out.selected, true);
});

const consistencyMaterial = (name: string) => ({ sourceId: SOURCE, url: `https://example.org/${SOURCE}/${name}`, title: `A lab releases a model ${name}`,
  bodyText: `A lab released a model ${name}. ` + "The release includes benchmark results and pricing details. ".repeat(12),
  bodyStatus: "ok" as const, via: "fetch" as const, publishedAt: new Date(Date.now() - 60_000) });

test("a late successful analysis preserves newer input awaiting processing", async () => {
  const input = consistencyMaterial("stale-success");
  const { articleId } = await upsertMaterial(input);
  const waiting = { entered: gate(), release: gate() };
  prefilterHold = waiting;
  const pending = processArticle(articleId);
  await waiting.entered.promise;
  try {
    const revised = await upsertMaterial({ ...input, title: "The lab corrects the release", bodyText: "Corrected benchmark and pricing details. ".repeat(12) });
    assert.equal(revised.revised, true);
  } finally {
    prefilterHold = null;
    waiting.release.open();
  }
  const result = await pending;
  const [current] = await sql`SELECT revision,processing_state,processing_error FROM articles WHERE id=${articleId}`;
  assert.deepEqual({ ...current }, { revision: 2, processing_state: "new", processing_error: null },
    "the recovery sweep must still see the new revision as unprocessed");
  assert.equal(result.state, "stale");
  const analyses = await sql`SELECT input_revision FROM analyses WHERE article_id=${articleId}`;
  assert.deepEqual(analyses.map(r => r.input_revision), [1], "the obsolete result is retained only against its original input");
  assert.equal((await sql`SELECT 1 FROM publications WHERE article_id=${articleId}`).length, 0);
});

test("a failed analysis commit rolls back its judgement and receipt completion; retry reuses the saved responses", async () => {
  const { articleId } = await upsertMaterial(consistencyMaterial("atomic-commit"));
  const subject = `article:${articleId}@1`;
  await sql.unsafe(`CREATE FUNCTION reject_analysis_completion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.processing_state = 'analyzed' THEN RAISE EXCEPTION 'injected analysis commit failure'; END IF; RETURN NEW; END $$`);
  await sql.unsafe("CREATE TRIGGER reject_analysis_completion BEFORE UPDATE ON articles FOR EACH ROW EXECUTE FUNCTION reject_analysis_completion()");
  try {
    assert.equal((await processArticle(articleId)).state, "retrying");
  } finally {
    await sql.unsafe("DROP TRIGGER reject_analysis_completion ON articles");
    await sql.unsafe("DROP FUNCTION reject_analysis_completion()");
  }
  assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id=${articleId}`).length, 0, "a failed commit cannot leave a usable partial judgement");
  const received = await sql`SELECT id,status FROM receipts WHERE subject=${subject} ORDER BY id`;
  assert.ok(received.length > 0, "paid responses arrived before the business failure");
  assert.ok(received.every(r => r.status === "received"), "receipt completion rolls back with the judgement");
  const [failed] = await sql`SELECT processing_state,processing_error FROM articles WHERE id=${articleId}`;
  assert.equal(failed!.processing_state, "new");
  assert.match(failed!.processing_error, /injected analysis commit failure/);
  assert.equal((await sql`SELECT 1 FROM publications WHERE article_id=${articleId}`).length, 0);
  const hits = provider.hits();
  assert.equal((await processArticle(articleId)).state, "pass");
  assert.equal(provider.hits(), hits, "retry commits the persisted responses without buying them again");
  assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id=${articleId}`).length, 1);
  const completed = await sql`SELECT id,status FROM receipts WHERE subject=${subject} ORDER BY id`;
  assert.deepEqual(completed.map(r => r.id), received.map(r => r.id));
  assert.ok(completed.every(r => r.status === "completed"));
  assert.equal((await sql`SELECT 1 FROM publications WHERE article_id=${articleId}`).length, 0, "brand-new editorial report defers initial publication to grouping (single publish)");
  assert.equal((await sql`SELECT 1 FROM pgboss.job WHERE name=${QUEUES.group} AND data->>'articleId'=${articleId}`).length, 1, "grouping job is queued immediately after analysis");
  await publishArticle(articleId);
  assert.deepEqual({ ...(await sql`SELECT selected, selection_candidate FROM publications WHERE article_id=${articleId}`)[0] },
    { selected: false, selection_candidate: true }, "saved analysis nominates a candidate while news identity is pending");
});
