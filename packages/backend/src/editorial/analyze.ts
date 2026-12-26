// analyzeArticle: the judging and writing steps, each with its own prompt from the industry pack
// (industry/prompts/):
// Without material (only a title) or a displayable original post, the item waits for a new material
// revision before any step.
//   1. prefilter: does the material belong to this industry at all (wide recall). Only BLOCK stops an
//      item; a BLOCK on an original post without text counts as UNKNOWN;
//   2. score: one score first, plus a second independent score when the first falls within the critical
//      band around the source's threshold (`[threshold - 12, threshold + 12]`, industry/selection.ts);
//   3. structure + writing: selected items run structure and full content understanding (`reason_zh` is
//      only shown on selected items); unselected items run a single merged structure+summary call when
//      both steps share a model, or separate structure and summary calls otherwise (a short post the
//      outage backup answered takes its copy from the short-post prompt). Copy that uses a
//      word the site keeps from readers (industry/wording.ts), or whose numbers do not match the original
//      (figures.ts), goes back once to change only those.
// Material with only a title or a feed summary has its article page fetched before it is judged.
import { describePublicationTime } from "../sources/dates.ts";
import { z } from "zod";
import { CATEGORY_KEYS } from "@aihot/contracts/taxonomy";
import { CATEGORIES } from "@aihot/industry/taxonomy";
import { SELECTION } from "@aihot/industry/selection";
import { ITEM_COPY } from "@aihot/site";
import { sql } from "../db.ts";
import { editorialPolicy } from "../modules.ts";
import { chatJson, MODELS, type ContentPart } from "../providers/llm.ts";
import { completeReceipt, failedReceiptId, failureKind, providerContentRefused } from "../providers/receipts.ts";
import { collapseWhitespace } from "../lib/text.ts";
import { modelFor, modelRoute, modelSupportsVision } from "./models.ts";
import { buildMaterial, firstImageEntry, loadAnalyzeInput, loadArticleImageParts, type AnalyzeInputArticle } from "./input.ts";
import { pageFetchable } from "../content/extract.ts";
import { recoveryGroup } from "../operations/recovery-group.ts";
import { syncArticleEventCopyTx } from "../events/copy.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import {
  buildArticlePrompt, buildLongTweetPrompt, buildShortTweetPrompt, buildWritingDirectives, finalizeCopy, isShortTweetInput, looksZh, missingEvidence,
  needsShortTweetTranslation, parseTranslateOutput, PREFILTER_SYSTEM, prefilterUser, renderContext, translateInputOf, truncateBodyHeadTail, UNDERSTAND_SYSTEM, understandUser,
  type IdentityGuard,
} from "./writing.ts";
import { CATEGORY_GUIDE, CATEGORY_TAGS, ENTITIES, ENTITY_TAGS, ITEM_TYPES, normalizeTags, TOPIC_TAGS } from "./vocabulary.ts";
import { promptText, promptVersion } from "./prompts.ts";
import { originalPostCopy } from "../content/posts.ts";
import { normalizeStrippedImages } from "../media/imgproxy.ts";
import { channelOf } from "../publication/rules.ts";
import { type ReaderCopy, wordingProblems } from "./wording.ts";
import { figureProblems, onlyMended, originalFigures } from "./figures.ts";

export { buildMaterial, loadAnalyzeInput, type AnalyzeInputArticle };

export const PROMPT_VERSIONS = {
  prefilter: promptVersion("prefilter"),
  score: promptVersion("selection-score"),
  understand: promptVersion("understand"),
  summarize: promptVersion("summarize-article", "summarize-article-empty", "summarize-short-post", "summarize-short-post-quoted", "summarize-long-post", "summarize-long-post-quoted", "identity-context"),
  structure: promptVersion("structure"),
  structureSummarize: promptVersion("structure-summarize", "identity-context"),
  wording: promptVersion("mend-wording"),
  figures: promptVersion("mend-figures"),
} as const;
/** Every step's prompt, as stored on each judgement. */
export const SELECTION_PROMPT_VERSION = [PROMPT_VERSIONS.prefilter, PROMPT_VERSIONS.score].join("+");
export const ANALYZE_PROMPT_VERSION = Object.values(PROMPT_VERSIONS).join("+");

// Scoring

/** Maximum independent score calls per article; a second vote runs only inside the critical band around threshold. */
export const SCORE_CALLS = 2;

/**
 * Half-width of the critical band around the source's selection threshold (`[threshold - 12, threshold + 12]`).
 * Outside this band a single score decides immediately instead of running a second independent vote.
 */
export const SCORE_CRITICAL_BAND = 12;

/** Whether the first score sits close enough to the source's threshold to require a second independent vote. */
export function scoreNeedsSecondVote(firstScore: number, threshold: number): boolean {
  return Math.abs(firstScore - threshold) <= SCORE_CRITICAL_BAND;
}

/**
 * The threshold on the mean score for a source (industry/selection.ts): its tier's, raised to its
 * class's floor; a class never lowers it. Selected when score1 + score2 >= 2 × threshold. Tiers
 * without a threshold are not scored for 精选.
 */
export function selectionThreshold(source: { tier: string; selectionClass?: string | null }): number | null {
  const tier = SELECTION.thresholds[source.tier];
  if (tier === undefined) return null;
  return Math.max(tier, (source.selectionClass && SELECTION.classes[source.selectionClass]?.threshold) || 0);
}

/**
 * How far below its threshold an article already in 精选 may score when it is judged again and still stay. Two
 * votes on one text differ by about 5 points, so a small gap is mostly chance; it leaves at 6 points or more.
 * The mean of two votes moves in half points: 5.5 is the largest gap under 6.
 */
export const STANDING_ALLOWANCE = 5.5;

/** Kept exported for callers reading the industry pack's missed-story score floor; writing itself uses `scoresSelect`. */
export const UNDERSTAND_FLOOR = SELECTION.understandFloor;

/** Call parameters of the score step, unless the model sets its own (the site's preset, `scoreCall`). */
const scoreCall = (model: string) => MODELS[model]?.scoreCall ?? { temperature: 0.2, maxTokens: 1024, timeoutMs: 120_000 };

/** The score prompt: the industry's taste (industry/prompts/selection-score.md). */
export const SCORE_SYSTEM = promptText("selection-score");

export const ScoreSchema = z.object({ attentionScore: z.coerce.number().int().min(0).max(100) });

const SCORE_TIME = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

/** The score input's time: Beijing time, ISO 8601 with +08:00 (the form the prompt was tuned on). */
export function scoreInputTime(at: Date): string {
  const ms = at.getTime() % 1000;
  return `${SCORE_TIME.format(at).replace(" ", "T")}${ms ? `.${String(ms).padStart(3, "0")}` : ""}+08:00`;
}

/**
 * The score input: no source facts (the prompt forbids guessing them), the publication time, the
 * original title (items are scored before any Chinese copy exists) and the whole body.
 */
export function buildScoreInput(a: AnalyzeInputArticle): string {
  let body: string;
  if (a.xPost) {
    const quoted = a.xPost.quoted?.text ? `\n\n[引用 ${a.xPost.quoted.handle ? `@${a.xPost.quoted.handle}` : "原推文"}]：${a.xPost.quoted.text}` : "";
    body = `${String(a.xPost.text ?? "").trim()}${quoted}`.trim();
  } else {
    body = (a.bodyText ?? a.excerpt ?? "").trim();
  }
  if (!body) body = a.title;
  const at = a.publishedAt;
  return [
    "请按系统规则评估以下单篇材料所代表的事件。只输出 attentionScore。",
    `【发布时间（北京时间）】\n${at ? a.publicationTime === undefined || a.publicationTime?.includes("T") ? scoreInputTime(at) : describePublicationTime(at, a.publicationTime) : "未知（收录时间不代表发布时间）"}`,
    `【标题】\n${a.title.trim()}`,
    `【完整正文】\n${truncateBodyHeadTail(body)}`,
  ].join("\n\n");
}

// Step outputs

const PrefilterSchema = z.object({
  label: z.preprocess((v) => String(v ?? "").trim().toUpperCase(), z.enum(["PASS", "BLOCK", "UNKNOWN"])),
  reason: z.string().max(200).catch(""),
});

const FactSchema = z
  .object({
    title: z.string().max(80),
    subject: z.string().max(80).nullable().optional(),
    action: z.string().max(80).nullable().optional(),
    object: z.string().max(160).nullable().optional(),
    occurredAt: z.string().nullable().optional(),
    evidence: z.string().trim().max(600).nullable().catch(null),
    conditions: z.array(z.object({
      // Older reusable receipts may also contain a paraphrase. New extraction only copies evidence.
      text: z.string().trim().min(1).max(200).optional().catch(undefined),
      quote: z.string().trim().min(1).max(400),
    }).nullable().catch(null)).catch([]),
  })
  .nullable()
  .catch(null);

export const StructureSchema = z.object({
  scope: z.enum(["single", "composite", "unknown"]).catch("unknown"),
  category: z.enum(CATEGORY_KEYS).nullable().catch(null),
  tags: z.array(z.string()).max(12).catch([]),
  subjects: z.array(z.string()).max(6).catch([]),
  fact: FactSchema,
});

const StructureSummarizeSchema = StructureSchema.extend({
  titleZh: z.string().trim().min(1).max(300),
  summaryZh: z.string().trim().min(1).max(4000),
});

const UnderstandSchema = z.object({
  itemType: z.enum(ITEM_TYPES),
  authorRole: z.enum(["principal", "observer", "relayer"]).catch("relayer"),
  // The understanding prompt asks for tags; the public ones come from the structure step.
  tags: z.array(z.string()).max(12).catch([]),
  editorialJudgment: z.string().max(400).catch(""),
  titleZh: z.string().trim().min(1).max(200),
  summaryZh: z.string().trim().min(1).max(4000),
});

const SummarizeSchema = z.object({ titleZh: z.string(), summaryZh: z.string(), bodyZh: z.string() });

const ZH_COUNT = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"];

const STRUCTURE_PROMPT_VARS = {
  categoryCount: ZH_COUNT[CATEGORIES.length] ?? String(CATEGORIES.length),
  categoryGuide: CATEGORY_GUIDE,
  categoryTags: CATEGORY_TAGS.join("、"),
  topicTags: TOPIC_TAGS.join("、"),
  entityTags: ENTITY_TAGS.join("、"),
  entities: Object.entries(ENTITIES).filter(([, e]) => !e.ownerOnly).map(([id, e]) => `${id}（${e.aliases.slice(0, 3).join("/")}）`).join("，"),
};

/** The structure step owns the public category and tags, as well as grouping evidence (filled from the pack's vocabulary). */
export const STRUCTURE_SYSTEM = promptText("structure", STRUCTURE_PROMPT_VARS);

/** Merged structure + summary prompt for unselected articles when both steps share a model. */
export const STRUCTURE_SUMMARIZE_SYSTEM = promptText("structure-summarize", STRUCTURE_PROMPT_VARS);

/** Keep only quotes present both in the original material and in the text the structure model saw. */
export function normalizeStructure(data: z.infer<typeof StructureSchema>, a: AnalyzeInputArticle) {
  const visible = collapseWhitespace(buildMaterial(a));
  const originals = (a.xPost
    ? [String(a.xPost.text ?? a.title), String(a.xPost.quoted?.text ?? "")]
    : [a.bodyText ?? a.excerpt ?? ""]).map(collapseWhitespace);
  // A title is not the unseen contents of a video/article, regardless of the model's confidence.
  const scope = originals.some(Boolean) ? data.scope : "unknown";
  const grounded = (quote: string | null | undefined) => {
    const text = collapseWhitespace(quote ?? "");
    return text && visible.includes(text) && originals.some((original) => original.includes(text)) ? text : null;
  };
  const fact = !originals.some(Boolean) || scope === "composite" || !data.fact ? null : {
    ...data.fact,
    evidence: grounded(data.fact.evidence),
    conditions: data.fact.conditions.flatMap((c) => {
      if (!c) return [];
      const quote = grounded(c.quote);
      return quote ? [{ text: c.text ?? quote, quote }] : [];
    }).slice(0, 4),
  };
  return {
    category: data.category, tags: normalizeTags(data.tags),
    subjects: [...new Set(data.subjects.map((s) => s.trim().toLowerCase()).filter((s) => s in ENTITIES && !ENTITIES[s]!.ownerOnly))],
    scope, fact,
  };
}

export interface AnalysisRun {
  /** Absent when there is nothing to judge yet: only a title, and no displayable original post. */
  prefilter: { label: "PASS" | "BLOCK" | "UNKNOWN"; reason: string; model: string; receiptId: number; reused: boolean } | null;
  /**
   * The independent score calls and the threshold they are held against (the source's, less STANDING_ALLOWANCE
   * for an article already in 精选); absent when the material is not scored. `refused`: the model's content
   * filter declined it, so it is not selected.
   */
  scores: { model: string; threshold: number; values: number[]; receiptIds: number[]; reused: boolean; refused?: boolean } | null;
  /** The reader-facing copy: `understand` (selected, near-selected), `summarize`, `verbatim` (a Chinese short post), `none`. */
  writing: {
    kind: "understand" | "summarize" | "verbatim" | "none";
    model: string | null;
    titleZh: string;
    summaryZh: string;
    reasonZh: string | null;
    itemType?: string;
    authorRole?: string;
    identityGuard?: IdentityGuard;
    understandRefused?: boolean;
    receiptIds: number[];
    reused: boolean;
  } | null;
  structure: (ReturnType<typeof normalizeStructure> & { model: string; receiptId: number; reused: boolean }) | null;
}

/** Only a title or a feed summary, and a page to fetch: the article is judged on the page. A page
 * fetch that already failed ("unconfirmed") is waited for again when there is no excerpt to degrade
 * onto — otherwise the article would be judged on nothing (extraction fails it in that case). */
export function waitsForPage(a: AnalyzeInputArticle): boolean {
  if (a.bodyStatus === "pending") return !a.bodyText && !a.xPost && pageFetchable(a.url, a.source.kind);
  return a.bodyStatus === "unconfirmed" && !a.bodyText && !a.excerpt && !a.xPost && pageFetchable(a.url, a.source.kind);
}

type StepOpts = { attemptTag?: string; scoreModel?: string; allVotes?: boolean };
type ReceiptObserver = (receiptId: number) => void;

/** A stopping worker finishes the stage it is in, never starts the next. */
const checkAnalysisRunning = () => shutdownSignal.signal.throwIfAborted();

const subjectOf = (a: AnalyzeInputArticle) => `article:${a.id}@${a.revision}`;
const tagged = (attemptTag: string | undefined, step: string) => [attemptTag, step].filter(Boolean).join(":") || undefined;

async function runPrefilter(a: AnalyzeInputArticle, opts: StepOpts): Promise<NonNullable<AnalysisRun["prefilter"]>> {
  const route = await modelRoute("prefilter");
  checkAnalysisRunning();
  const res = await chatJson({
    ...route,
    purpose: "prefilter_article",
    subject: subjectOf(a),
    promptVersion: PROMPT_VERSIONS.prefilter,
    system: PREFILTER_SYSTEM,
    user: prefilterUser(a),
    schema: PrefilterSchema,
    temperature: 0,
    maxTokens: 512,
    attemptTag: opts.attemptTag,
  });
  // A BLOCK without text to back it (an original post that is only media or a link) counts as UNKNOWN (which goes on).
  const label = res.data.label === "BLOCK" && missingEvidence(a) ? "UNKNOWN" : res.data.label;
  return { label, reason: res.data.reason, model: res.model, receiptId: res.receiptId, reused: res.reused };
}

/** The production prefilter step, exposed separately so SelectBench can preserve partial receipt evidence. */
export async function runSelectionPrefilter(
  a: AnalyzeInputArticle,
  opts: StepOpts = {},
  onReceipt?: ReceiptObserver,
): Promise<NonNullable<AnalysisRun["prefilter"]>> {
  try {
    const result = await runPrefilter(a, opts);
    onReceipt?.(result.receiptId);
    return result;
  } catch (error) {
    const receiptId = failedReceiptId(error);
    if (receiptId !== null) onReceipt?.(receiptId);
    throw error;
  }
}

async function runScores(
  a: AnalyzeInputArticle,
  threshold: number,
  opts: StepOpts,
  onReceipt?: ReceiptObserver,
): Promise<NonNullable<AnalysisRun["scores"]>> {
  const route = opts.scoreModel ? { model: opts.scoreModel } : await modelRoute("score");
  const { model } = route;
  const call = scoreCall(model);
  const input = buildScoreInput(a);
  const values: number[] = [];
  const receiptIds: number[] = [];
  let reused = true;
  // One after the other: early-stop after vote 1 outside [threshold - 12, threshold + 12]; inside the band
  // vote 2 runs next so the provider can reuse its cached prompt.
  for (let i = 0; i < SCORE_CALLS; i++) {
    checkAnalysisRunning();
    try {
      const res = await chatJson({
        ...route, purpose: "score_article", subject: subjectOf(a), promptVersion: PROMPT_VERSIONS.score, system: SCORE_SYSTEM, user: input,
        schema: ScoreSchema, temperature: call.temperature, maxTokens: call.maxTokens, timeoutMs: call.timeoutMs,
        // Each call is its own paid request; an explicit re-evaluation gets new ones.
        attemptTag: tagged(opts.attemptTag, `score-${i + 1}`),
      });
      onReceipt?.(res.receiptId);
      values.push(res.data.attentionScore);
      receiptIds.push(res.receiptId);
      reused &&= res.reused;
    } catch (error) {
      const receiptId = failedReceiptId(error);
      if (receiptId !== null) onReceipt?.(receiptId);
      // The model's content filter declines the material (Zhipu 1301): not scored, so not selected.
      if (providerContentRefused(error)) return { model, threshold, values, receiptIds, reused: false, refused: true };
      throw error;
    }
    if (i === 0 && !opts.allVotes && !scoreNeedsSecondVote(values[0]!, threshold)) break;
  }
  return { model, threshold, values, receiptIds, reused };
}

/** The production score step; its threshold stays case-specific even when an evaluator shares model output. */
export async function runSelectionScores(
  a: AnalyzeInputArticle,
  opts: StepOpts = {},
  onReceipt?: ReceiptObserver,
): Promise<AnalysisRun["scores"]> {
  const threshold = selectionThreshold(a.source);
  // The critical band moves with it: the second vote is asked where it can still change this article's outcome.
  return threshold === null ? null : runScores(a, a.standing ? threshold - STANDING_ALLOWANCE : threshold, opts, onReceipt);
}

export async function runStructure(a: AnalyzeInputArticle, opts: StepOpts = {}): Promise<NonNullable<AnalysisRun["structure"]>> {
  const route = await modelRoute("structure");
  checkAnalysisRunning();
  const res = await chatJson({
    ...route,
    purpose: "structure_article",
    subject: subjectOf(a),
    promptVersion: PROMPT_VERSIONS.structure,
    system: STRUCTURE_SYSTEM,
    user: buildMaterial(a),
    schema: StructureSchema,
    temperature: 0.2,
    maxTokens: 1200,
    attemptTag: tagged(opts.attemptTag, "structure"),
  });
  return { ...normalizeStructure(res.data, a), model: res.model, receiptId: res.receiptId, reused: res.reused };
}

/** Single-call structure extraction and Chinese summary for unselected articles when both steps share a model. */
async function runStructureAndSummarize(
  a: AnalyzeInputArticle,
  opts: StepOpts,
  route: { model: string; fallbackModel?: string },
): Promise<{ structure: NonNullable<AnalysisRun["structure"]>; writing: NonNullable<AnalysisRun["writing"]> }> {
  const t = translateInputOf(a);
  checkAnalysisRunning();
  const res = await chatJson({
    ...route,
    purpose: "structure_summarize_article",
    subject: subjectOf(a),
    promptVersion: PROMPT_VERSIONS.structureSummarize,
    system: STRUCTURE_SUMMARIZE_SYSTEM,
    user: `${buildMaterial(a)}\n${buildWritingDirectives(t)}`,
    schema: StructureSummarizeSchema,
    temperature: 0.2,
    maxTokens: 2048,
    attemptTag: tagged(opts.attemptTag, "structure-summarize"),
  });
  const d = res.data;
  const structure = { ...normalizeStructure(d, a), model: res.model, receiptId: res.receiptId, reused: res.reused };
  const copy = finalizeCopy(t, { titleZh: d.titleZh, summaryZh: d.summaryZh });
  const writing: NonNullable<AnalysisRun["writing"]> = {
    kind: "summarize", model: res.model, titleZh: copy.titleZh, summaryZh: copy.summaryZh, reasonZh: null,
    identityGuard: copy.identityGuard, receiptIds: [res.receiptId], reused: res.reused,
  };
  // The outage backup keeps its structure, but writes short posts again with the short-post prompt, itself (the
  // primary is not asked twice): on the merged prompt GLM left a short post's summary in English (2 of 11 replayed,
  // one every time), on its own prompt 11 of 11 in Chinese (2026-12-10). A rewrite without both fields keeps the first copy.
  if (res.model === route.model || !isShortTweetInput(t)) return { structure, writing };
  const rewrite = await runSummarize(a, opts, { model: res.model });
  if (rewrite.titleZh && rewrite.summaryZh) return { structure, writing: rewrite };
  return { structure, writing: { ...writing, receiptIds: [...writing.receiptIds, ...rewrite.receiptIds], reused: writing.reused && rewrite.reused } };
}

/** Content understanding grounded in the original; null on a content-filter refusal. */
export async function runUnderstand(a: AnalyzeInputArticle, opts: StepOpts = {}, preloadedImages?: Map<string, ContentPart>): Promise<AnalysisRun["writing"]> {
  const route = await modelRoute("understand");
  const text = understandUser(a);
  const call = (image: ContentPart | null) => {
    checkAnalysisRunning();
    return chatJson({
      ...route, purpose: "understand_article", subject: subjectOf(a), promptVersion: PROMPT_VERSIONS.understand, system: UNDERSTAND_SYSTEM,
      user: image ? [{ type: "text", text }, image] : text, schema: UnderstandSchema, temperature: 0.2, maxTokens: 16_384,
      timeoutMs: 180_000, attemptTag: tagged(opts.attemptTag, "understand"),
    });
  };
  // Image input is opt-in: an unspecified capability must not become a paid provider probe.
  const imageEntry = modelSupportsVision(route.model) ? await firstImageEntry(a) : null;
  if (imageEntry) preloadedImages?.set(imageEntry.url, imageEntry.part);
  const image = imageEntry?.part ?? null;
  let res: Awaited<ReturnType<typeof call>>;
  try {
    res = await call(image);
  } catch (error) {
    if (providerContentRefused(error)) return null;
    // The model refused the image (download, format): the text is written without it.
    if (!image || failureKind(error) !== "refused") throw error;
    try {
      res = await call(null);
    } catch (retryError) {
      if (providerContentRefused(retryError)) return null;
      throw retryError;
    }
  }
  const d = res.data;
  const copy = finalizeCopy(translateInputOf(a), { titleZh: d.titleZh, summaryZh: d.summaryZh });
  return {
    kind: "understand", model: res.model, titleZh: copy.titleZh, summaryZh: copy.summaryZh, reasonZh: d.editorialJudgment.trim() || null,
    itemType: d.itemType, authorRole: d.authorRole, identityGuard: copy.identityGuard, receiptIds: [res.receiptId], reused: res.reused,
  };
}

export const MEND_SYSTEM = promptText("mend-wording", { reasonLabel: ITEM_COPY.reasonLabel });
export const MEND_FIGURES_SYSTEM = promptText("mend-figures", { reasonLabel: ITEM_COPY.reasonLabel });
const MendSchema = z.object({ titleZh: z.string().trim().min(1), summaryZh: z.string().trim().min(1), reasonZh: z.string().trim().nullable().catch(null) });

type Writing = NonNullable<AnalysisRun["writing"]>;

/**
 * Sends written copy back once with its problems named; `accepts` decides whether the mended copy is used, else the
 * first copy stands.
 */
async function mendCopy(a: AnalyzeInputArticle, w: Writing, problems: string[], call: {
  model: string; purpose: string; promptVersion: string; system: string; original?: string; image?: ContentPart; timeoutMs?: number; attemptTag?: string;
}, accepts: (mended: ReaderCopy) => boolean): Promise<Writing> {
  const { original, image, ...request } = call;
  const t = translateInputOf(a);
  const text = [
    `来源：${t.sourceName ?? "（未注明）"}`, `原题：${t.title}`,
    ...(original === undefined ? [] : [`原文：\n${original}`]),
    `中文稿：\n${JSON.stringify({ titleZh: w.titleZh, summaryZh: w.summaryZh, reasonZh: w.reasonZh })}`,
    `问题：\n${problems.map((p) => `- ${p}`).join("\n")}`,
  ].join("\n\n");
  checkAnalysisRunning();
  let res;
  try {
    res = await chatJson({
      ...request, subject: subjectOf(a), user: image ? [{ type: "text", text }, image] : text,
      schema: MendSchema, temperature: 0.1, maxTokens: 2048,
    });
  } catch (error) {
    // An answer that is not the copy asked for, or a refusal the same request would meet again (each provider words
    // its own), leaves the first copy: a mend that cannot be had must not hold the item back. Its receipt stays failed
    // (seen on the runs page, and asked again the next time the item is analysed); a busy provider is tried again later.
    if (editorialPolicy().reviewAnalysis && providerContentRefused(error)) throw error;
    const kind = failureKind(error);
    if (kind === "unusable" || kind === "refused") return w;
    throw error;
  }
  const copy = finalizeCopy(t, { titleZh: res.data.titleZh, summaryZh: res.data.summaryZh });
  const mended = { titleZh: copy.titleZh, summaryZh: copy.summaryZh, reasonZh: w.reasonZh === null ? null : res.data.reasonZh || w.reasonZh };
  const paid = { receiptIds: [...w.receiptIds, res.receiptId], reused: w.reused && res.reused };
  // A guard that emptied the title or summary (a company the input does not name): the first copy stands.
  if (!mended.titleZh || !mended.summaryZh || !accepts(mended)) return { ...w, ...paid };
  return { ...w, ...mended, identityGuard: copy.identityGuard ?? w.identityGuard, ...paid };
}

/**
 * Numbers that do not match the original (figures.ts) go back once to the model that wrote them, with the original
 * and the image it saw: a number can come from the image alone. The mended copy is used only when fewer are wrong and
 * no other number changed; what is still wrong is kept on the analysis (analyzeArticle) for the daily list.
 */
async function mendFigures(a: AnalyzeInputArticle, w: Writing, selected: boolean, opts: StepOpts, image?: ContentPart): Promise<Writing> {
  const material = renderContext(a);
  const original = originalFigures(material);
  const problems = figureProblems(w, original, selected);
  if (!problems.length) return w;
  return mendCopy(a, w, problems.map((p) => p.text), {
    model: w.model!, purpose: "mend_figures", promptVersion: PROMPT_VERSIONS.figures, system: MEND_FIGURES_SYSTEM,
    original: material, image, timeoutMs: 180_000, attemptTag: tagged(opts.attemptTag, "figures"),
  }, (mended) => figureProblems(mended, original, selected).length < problems.length && onlyMended(w, mended, problems, original));
}

/**
 * Written copy that uses a word the site keeps from its readers (industry/wording.ts) goes back once, those words
 * named, to change only them: a site's writing prompts can ask the same, but a model keeps drifting back to the
 * words it uses most. The mended copy keeps the
 * identity guard and is used only when it leaves fewer such words and the same numbers.
 */
async function mendWording(a: AnalyzeInputArticle, w: Writing, opts: StepOpts): Promise<Writing> {
  const problems = wordingProblems(w);
  if (!problems.length) return w;
  const numbers = (c: ReaderCopy) => (`${c.titleZh} ${c.summaryZh} ${c.reasonZh ?? ""}`.match(/\d+(?:[.,]\d+)*/g) ?? []).sort().join(" ");
  return mendCopy(a, w, problems, {
    model: await modelFor("wording"), purpose: "mend_wording", promptVersion: PROMPT_VERSIONS.wording, system: MEND_SYSTEM, attemptTag: tagged(opts.attemptTag, "wording"),
  }, (mended) => numbers(mended) === numbers(w) && wordingProblems(mended).length < problems.length);
}

/** The checks on written copy, each with at most one more call. */
async function checkCopy(a: AnalyzeInputArticle, w: Writing, selected: boolean, opts: StepOpts, preloadedImages?: Map<string, ContentPart>): Promise<Writing> {
  // A copy missing its title or summary waits for a whole one (normalizeAnalysis): nothing to mend, and no text to
  // let a model without the material fill in.
  if ((w.kind !== "understand" && w.kind !== "summarize") || !w.titleZh || !w.summaryZh) return w;
  // The understanding step is the only one that has read an image by now.
  const image = w.kind === "understand" ? preloadedImages?.values().next().value : undefined;
  return mendWording(a, await mendFigures(a, w, selected, opts, image), opts);
}

/** The title/summary prompts (articles, long and short posts). */
async function runSummarize(a: AnalyzeInputArticle, opts: StepOpts, route?: { model: string; fallbackModel?: string }): Promise<NonNullable<AnalysisRun["writing"]>> {
  const t = translateInputOf(a);
  const isX = t.sourceKind === "x_search";
  const short = isShortTweetInput(t);
  const main = collapseWhitespace(t.mainText || t.title);
  const plain = { reasonZh: null, receiptIds: [] as number[], reused: true };
  // A short post already in Chinese is its own copy, and too little text is not written up from a title.
  if (short && !needsShortTweetTranslation(main)) return { kind: "verbatim", model: null, titleZh: main, summaryZh: main, ...plain };
  if (!short && t.text.trim().length < 20) return { kind: "none", model: null, titleZh: looksZh(t.title) ? t.title : "", summaryZh: "", ...plain };
  const summarizeRoute = route ?? await modelRoute("summarize");
  checkAnalysisRunning();
  const res = await chatJson({
    ...summarizeRoute,
    purpose: "summarize_article",
    subject: subjectOf(a),
    promptVersion: PROMPT_VERSIONS.summarize,
    system: "",
    user: short ? buildShortTweetPrompt(t) : isX ? buildLongTweetPrompt(t) : buildArticlePrompt(t),
    schema: SummarizeSchema,
    json: false,
    parse: parseTranslateOutput,
    temperature: 0.2,
    maxTokens: 2048,
    attemptTag: tagged(opts.attemptTag, "summarize"),
  });
  const p = res.data;
  const draft = short
    ? { titleZh: p.titleZh || (looksZh(main) ? main : ""), summaryZh: p.bodyZh || p.summaryZh }
    : isX
      ? { titleZh: p.titleZh, summaryZh: p.summaryZh || p.bodyZh }
      : { titleZh: p.titleZh || (looksZh(t.title) ? t.title : ""), summaryZh: p.summaryZh };
  const copy = finalizeCopy(t, draft);
  return { kind: "summarize", model: res.model, titleZh: copy.titleZh, summaryZh: copy.summaryZh, reasonZh: null, identityGuard: copy.identityGuard, receiptIds: [res.receiptId], reused: res.reused };
}

/** Only a title, and no displayable original post: nothing to judge until a material revision arrives. */
export function awaitsMaterial(a: AnalyzeInputArticle): boolean {
  return missingEvidence(a) && !originalPostCopy(a.xPost, a.url);
}

/**
 * Projects a recorded score run onto `threshold` under the production critical-band rule:
 * outside `[threshold - 12, threshold + 12]` only vote 1 decides; inside the band both votes are required.
 */
export function scoresAtThreshold(scores: AnalysisRun["scores"], threshold: number): AnalysisRun["scores"] {
  if (!scores || scores.refused || scores.values.length === 0) return scores;
  const values = scoreNeedsSecondVote(scores.values[0]!, threshold)
    ? scores.values.slice(0, SCORE_CALLS)
    : scores.values.slice(0, 1);
  return { ...scores, threshold, values };
}

/** Valid complete score list (either two votes, or one early-stopped vote outside the critical band); null when refused or incomplete. */
function completeScores(scores: AnalysisRun["scores"]): number[] | null {
  if (!scores || scores.refused) return null;
  if (scores.values.length === SCORE_CALLS) return scores.values;
  if (scores.values.length === 1 && !scoreNeedsSecondVote(scores.values[0]!, scores.threshold)) return scores.values;
  return null;
}

/** The score shown: floored mean of completed votes (single early-stopped score or mean of two votes). */
export function shownScore(scores: AnalysisRun["scores"]): number | null {
  const values = completeScores(scores);
  if (!values) return null;
  const sum = values.reduce((total, v) => total + v, 0);
  return Math.floor(sum / values.length);
}

/**
 * The selection rule on the scores: completed votes average to at least the source's threshold (or `threshold`,
 * when an evaluation sweeps it), compared by exact integer sum (`sum >= threshold * votes`).
 * The item must also pass relevance (normalizeAnalysis).
 */
export function scoresSelect(scores: AnalysisRun["scores"], threshold = scores?.threshold ?? null): boolean {
  const values = completeScores(scores);
  if (!values || threshold === null) return false;
  const sum = values.reduce((total, v) => total + v, 0);
  return sum >= threshold * values.length;
}

/** Whether `runSummarize` can finish without a model call (original post, Chinese short post, or tiny body). */
function summarizeSkipsModel(a: AnalyzeInputArticle, original: ReturnType<typeof originalPostCopy>): boolean {
  if (original) return true;
  const t = translateInputOf(a);
  const short = isShortTweetInput(t);
  const main = collapseWhitespace(t.mainText || t.title);
  return (short && !needsShortTweetTranslation(main)) || (!short && t.text.trim().length < 20);
}

/** Runs the steps on the material as it is (or reuses their receipts) without writing business results. */
export async function runAnalysis(a: AnalyzeInputArticle, opts: StepOpts = {}, preloadedImages?: Map<string, ContentPart>): Promise<AnalysisRun> {
  checkAnalysisRunning();
  // Missing article text waits for a later revision, before any paid step; displayable original posts keep their judgement.
  if (awaitsMaterial(a)) return { prefilter: null, scores: null, writing: null, structure: null };
  const prefilter = await runSelectionPrefilter(a, opts);
  if (prefilter.label === "BLOCK") return { prefilter, scores: null, writing: null, structure: null };
  const original = originalPostCopy(a.xPost, a.url);
  const failClosedRefusal = Boolean(editorialPolicy().reviewAnalysis);

  const [structureRoute, summarizeRoute] = await Promise.all([modelRoute("structure"), modelRoute("summarize")]);
  const canMergeUnselected = !summarizeSkipsModel(a, original) && structureRoute.model === summarizeRoute.model;

  if (canMergeUnselected) {
    // Score first so unselected articles merge structure + summary into one high-cache model call,
    // while refused scores skip structure altogether and selected articles run structure and understand in parallel.
    const scores = await runSelectionScores(a, opts);
    if (failClosedRefusal && scores?.refused) {
      return { prefilter, scores, writing: null, structure: null };
    }
    if (scoresSelect(scores)) {
      // Writing checks the material itself and is never handed the structure's extracted conclusions.
      const [structureRes, understoodRes] = await Promise.allSettled([
        runStructure(a, opts),
        runUnderstand(a, opts, preloadedImages),
      ]);
      if (failClosedRefusal) {
        if (structureRes.status === "rejected" && providerContentRefused(structureRes.reason)) throw structureRes.reason;
        if (understoodRes.status === "rejected" && providerContentRefused(understoodRes.reason)) throw understoodRes.reason;
        if (understoodRes.status === "fulfilled" && understoodRes.value === null) {
          return {
            prefilter,
            scores,
            writing: { kind: "none", model: null, titleZh: "", summaryZh: "", reasonZh: null, understandRefused: true, receiptIds: [], reused: false },
            structure: structureRes.status === "fulfilled" ? structureRes.value : null,
          };
        }
      }
      if (structureRes.status === "rejected") throw structureRes.reason;
      if (understoodRes.status === "rejected") throw understoodRes.reason;
      const structure = structureRes.value;
      const understood = understoodRes.value;
      const baseWriting = await checkCopy(a, understood ?? await runSummarize(a, opts), true, opts, preloadedImages);
      const writing = understood === null ? { ...baseWriting, understandRefused: true } : baseWriting;
      return { prefilter, scores, writing, structure };
    }
    const mergedRoute = { model: summarizeRoute.model, fallbackModel: summarizeRoute.fallbackModel ?? structureRoute.fallbackModel };
    const combined = await runStructureAndSummarize(a, opts, mergedRoute);
    const writing = await checkCopy(a, combined.writing, false, opts);
    return { prefilter, scores, writing, structure: combined.structure };
  }

  // Original posts, verbatim Chinese short posts, tiny bodies, or split-model admin overrides:
  // structure runs beside scoring because unselected items will not merge structure and summary.
  const [structure, scoring] = await Promise.allSettled([runStructure(a, opts), runSelectionScores(a, opts)]);
  if (scoring.status === "rejected") {
    if (failClosedRefusal && structure.status === "rejected" && providerContentRefused(structure.reason)) throw structure.reason;
    throw scoring.reason;
  }
  const scores = scoring.value;
  if (failClosedRefusal && scores?.refused) {
    return { prefilter, scores, writing: null, structure: structure.status === "fulfilled" ? structure.value : null };
  }
  if (structure.status === "rejected") throw structure.reason;
  // Only selected articles run full content understanding (`reason_zh` is never displayed on unselected items).
  const understood = !original && scoresSelect(scores) ? await runUnderstand(a, opts, preloadedImages) : undefined;
  if (failClosedRefusal && understood === null) {
    return {
      prefilter,
      scores,
      writing: { kind: "none", model: null, titleZh: "", summaryZh: "", reasonZh: null, understandRefused: true, receiptIds: [], reused: false },
      structure: structure.value,
    };
  }
  const baseWriting: NonNullable<AnalysisRun["writing"]> = original
    ? { kind: "verbatim", model: null, titleZh: original.title, summaryZh: original.summary ?? "", reasonZh: null, receiptIds: [], reused: true }
    : await checkCopy(a, understood ?? await runSummarize(a, opts), scoresSelect(scores), opts, preloadedImages);
  const writing = understood === null ? { ...baseWriting, understandRefused: true } : baseWriting;
  return { prefilter, scores, writing, structure: structure.value };
}

/** One judgement from the steps: the selection rule, the reader-facing copy and the structure. */
export function normalizeAnalysis(run: AnalysisRun) {
  const label = run.prefilter?.label;
  const titleZh = collapseWhitespace(run.writing?.titleZh ?? "");
  const summaryZh = (run.writing?.summaryZh ?? "").trim();
  // Original posts can consist entirely of media. Model-written copy still needs a title and summary.
  const relevance = label === "BLOCK" ? "block" : !run.writing || !titleZh || (!summaryZh && run.writing.kind !== "verbatim") ? "unknown" : "pass";
  const values = run.scores && !run.scores.refused ? run.scores.values : null;
  const score = shownScore(run.scores);
  const threshold = run.scores?.threshold ?? null;
  const selected = relevance === "pass" && scoresSelect(run.scores);
  const subjects = run.structure?.subjects ?? [];
  const tags = [...(run.structure?.tags ?? [])];
  for (const s of subjects) {
    const display = ENTITIES[s]?.displayTag;
    if (display && !tags.includes(display)) tags.push(display);
  }
  return {
    relevance,
    selected,
    score,
    scores: values,
    scoreModel: run.scores?.model ?? null,
    scoreRefused: run.scores?.refused ?? false,
    understandRefused: run.writing?.understandRefused ?? false,
    threshold,
    category: run.structure?.category ?? null,
    tags,
    subjects,
    titleZh,
    summaryZh,
    reasonZh: run.writing?.reasonZh ?? null,
    scope: run.structure?.scope ?? "unknown",
    fact: run.structure?.fact ?? null,
    suppressOriginal: false,
    summaryOnly: false,
    strippedImages: [] as string[],
    withdrawn: false,
  };
}

export interface AnalyzeResult {
  analysisId: number | null;
  stale: boolean;
  /** The article page is to be fetched first; nothing was committed. */
  needsBody?: boolean;
  output: ReturnType<typeof normalizeAnalysis> | null;
  receiptIds: number[];
  reused: boolean;
}

/**
 * Analyses the current revision and commits the judgement. A result computed for an older revision
 * is kept for traceability but never overwrites a newer input (stale = true).
 */
export async function analyzeArticle(articleId: string, opts: StepOpts = {}): Promise<AnalyzeResult | null> {
  const input = await loadAnalyzeInput(articleId);
  if (!input) return null;
  // Its page first; extraction queues the analysis again (normally the queue already routed it there).
  if (waitsForPage(input)) return { analysisId: null, stale: false, needsBody: true, output: null, receiptIds: [], reused: true };
  const reviewer = editorialPolicy().reviewAnalysis;
  const preloadedImages = new Map<string, ContentPart>();
  let stepRefused = false;
  let run: AnalysisRun;
  try {
    run = await runAnalysis(input, opts, preloadedImages);
  } catch (error) {
    if (!reviewer || !providerContentRefused(error)) throw error;
    stepRefused = true;
    run = { prefilter: null, scores: null, writing: null, structure: null };
  }
  const out = normalizeAnalysis(run);
  const contentRefused = stepRefused || out.scoreRefused || out.understandRefused;
  let reviewMeta: Record<string, unknown> | undefined;
  let reviewReceipts: number[] = [];
  let reviewReused = true;
  if (reviewer) {
    const imageUrls = input.imageUrls ?? [];
    const reviewed = await reviewer({
      articleId,
      revision: input.revision,
      attemptTag: opts.attemptTag,
      channel: channelOf(input.source.kind, !!input.xPost),
      siteFulltext: input.source.siteFulltext,
      browseFloor: SELECTION.browseFloor,
      title: input.title,
      url: input.url,
      excerpt: input.excerpt ?? "",
      bodyText: input.fullBodyText ?? input.bodyText ?? "",
      xPostText: input.rawXPostText ?? String(input.xPost?.text ?? ""),
      xQuotedText: input.rawXQuotedText ?? String(input.xPost?.quoted?.text ?? ""),
      xArticleText: input.xArticleText ?? "",
      imageCount: imageUrls.length,
      loadImages: (loadOpts) => loadArticleImageParts(imageUrls, { ...loadOpts, preloaded: preloadedImages }),
      relevance: out.relevance as "pass" | "block" | "unknown",
      selected: out.selected,
      score: out.score,
      titleZh: out.titleZh || null,
      summaryZh: out.summaryZh || null,
      reasonZh: out.reasonZh,
      fact: out.fact,
      contentRefused,
    });
    if (reviewed) {
      if (reviewed.relevance !== undefined) out.relevance = reviewed.relevance;
      if (reviewed.selected !== undefined) out.selected = reviewed.selected;
      if (reviewed.score !== undefined) out.score = reviewed.score;
      if (reviewed.titleZh !== undefined) out.titleZh = collapseWhitespace(reviewed.titleZh ?? "");
      if (reviewed.summaryZh !== undefined) out.summaryZh = (reviewed.summaryZh ?? "").trim();
      if (reviewed.reasonZh !== undefined) out.reasonZh = reviewed.reasonZh;
      if (reviewed.fact !== undefined) out.fact = reviewed.fact;
      if (reviewed.suppressOriginal !== undefined) out.suppressOriginal = reviewed.suppressOriginal;
      if (reviewed.summaryOnly !== undefined) out.summaryOnly = reviewed.summaryOnly;
      if (reviewed.strippedImages !== undefined) out.strippedImages = normalizeStrippedImages(reviewed.strippedImages);
      if (reviewed.withdrawn !== undefined) out.withdrawn = reviewed.withdrawn;
      reviewMeta = reviewed.review;
      reviewReceipts = reviewed.receiptIds ?? [];
      reviewReused = reviewed.reused ?? (reviewReceipts.length === 0);
    }
  }
  const receiptIds = [...new Set([
    ...(run.prefilter ? [run.prefilter.receiptId] : []), ...(run.scores?.receiptIds ?? []), ...(run.writing?.receiptIds ?? []),
    ...(run.structure ? [run.structure.receiptId] : []), ...reviewReceipts,
  ])];
  const w = run.writing;
  // Read from the copy as it will be published: after the one mend, and after the review's own changes.
  const wrongFigures = w?.kind === "understand" || w?.kind === "summarize" ? figureProblems(out, originalFigures(renderContext(input)), out.selected) : [];
  const detail = {
    prefilter: run.prefilter && { label: run.prefilter.label, reason: run.prefilter.reason },
    scores: out.scores, scoreModel: out.scoreModel, threshold: out.threshold, ...(out.scoreRefused ? { scoreRefused: true } : {}),
    ...(out.understandRefused ? { understandRefused: true } : {}),
    ...(stepRefused ? { stepRefused: true } : {}),
    ...(w ? { writer: w.kind, writerModel: w.model, itemType: w.itemType ?? null, authorRole: w.authorRole ?? null } : {}),
    ...(w?.identityGuard?.outcome === "fallback" ? { identityGuard: w.identityGuard } : {}),
    ...(wrongFigures.length ? { figureProblems: wrongFigures.map((p) => p.text) } : {}),
    scope: out.scope, fact: out.fact,
    ...(out.suppressOriginal ? { suppressOriginal: true } : {}),
    ...(out.summaryOnly ? { summaryOnly: true } : {}),
    ...(out.strippedImages.length ? { strippedImages: out.strippedImages } : {}),
    ...(out.withdrawn ? { withdrawn: true } : {}),
    ...(reviewMeta ? { review: reviewMeta } : {}),
  };
  const committed = await sql.begin(async (tx) => {
    const [current] = await tx<{ revision: number }[]>`SELECT revision FROM articles WHERE id = ${articleId} FOR UPDATE`;
    const stale = !current || current.revision !== input.revision;
    const [row] = await tx<{ id: number }[]>`
      INSERT INTO analyses (article_id, input_revision, origin, model, prompt_version, receipt_ids, relevance, category, tags,
        subjects, title_zh, summary_zh, reason_zh, score, selected, output)
      VALUES (${articleId}, ${input.revision}, 'model', ${w?.model ?? run.prefilter?.model ?? null}, ${ANALYZE_PROMPT_VERSION}, ${receiptIds},
        ${out.relevance}, ${out.category}, ${out.tags}, ${out.subjects}, ${out.titleZh}, ${out.summaryZh}, ${out.reasonZh},
        ${out.score}, ${out.selected}, ${tx.json(detail as never)})
      RETURNING id`;
    for (const id of receiptIds) await completeReceipt(tx, id);
    if (!stale) {
      await tx`UPDATE articles SET processing_state = ${out.relevance === "block" ? "blocked" : "analyzed"}, processing_error = NULL WHERE id = ${articleId}`;
      if (!recoveryGroup) await syncArticleEventCopyTx(tx, articleId);
    }
    return { analysisId: row!.id, stale };
  });
  const reused = (run.prefilter?.reused ?? true) && (run.scores?.reused ?? true) && (w?.reused ?? true) && (run.structure?.reused ?? true) && reviewReused;
  return { analysisId: committed.analysisId, stale: committed.stale, output: out, receiptIds, reused };
}
