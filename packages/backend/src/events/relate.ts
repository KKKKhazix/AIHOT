// Event relation prompts, compact Tier-1 schemas, candidate descriptions, and pure decision helpers.
// Strictly zero paid-provider imports so public read modules (events/related.ts -> publication/stories.ts)
// can import TIE_MIN_CONFIDENCE / TIE_RELATIONS without violating architecture.test.ts:565.
import { z } from "zod";
import { describePublicationTime } from "../sources/dates.ts";
import { promptText, promptVersion } from "../editorial/prompts.ts";
import { safeSliceCodePoints } from "./signature.ts";

export const RELATE_PROMPT_VERSION = promptVersion("group-pair", "group-signal");
export const GRAY_PROMPT_VERSION = promptVersion("group-gray");
export const SIGNAL_BATCH_PROMPT_VERSION = promptVersion("group-signal");
export const SELECTION_VALUE_PROMPT_VERSION = promptVersion("selection-value");

/** Upper bound for stored source evidence when deep body comparison is requested. */
export const GROUP_BODY_CHARS = 10_000;
/** Focused body excerpt cap for second-stage selection_value_check when revisit cues trigger. */
export const SELECTION_FOCUSED_BODY_CHARS = 3_500;

export const RELATIONS = ["SAME_OCCURRENCE", "SAME_STORY", "UNRELATED", "ROUNDUP"] as const;
export type Relation = (typeof RELATIONS)[number];

export interface ReportView {
  title: string;
  source: string;
  firstParty: boolean;
  at: Date | null;
  publicationTime?: string | null;
  summary: string | null;
  /** Optional body excerpt for focused selection_value_check; identity candidates stay concise. */
  sourceText?: string | null;
  scope?: "single" | "composite" | "unknown";
  frame?: { subject?: string | null; action?: string | null; object?: string | null; occurredAt?: string | null } | null;
  conditions?: string | null;
}

/** A previously selected report with optional focused source excerpt for selection_value_check. */
export interface ReadingContext {
  articleId?: string;
  report: ReportView;
  sourceText: string | null;
}

export interface CandidateView {
  factId: number;
  storyId: number;
  factTitle: string;
  /** Reports already attached to the fact. */
  members: number;
  /** Whether this fact anchors its story (Core Launch Anchor). */
  storyRoot: boolean;
  /** Alias preserved for legacy callers; mirrors Core Launch Anchor semantics. */
  storyMain: boolean;
  /** Recall similarity with the query (256d INT8 cosine or bilingual sparse fallback). */
  score: number;
  report: ReportView;
  /** Only a report already visible in 精选 counts as coverage the reader has seen. */
  selected?: boolean;
  selectedReport?: ReportView | null;
}

export interface SelectionValue {
  addsValue: boolean;
  reason: string;
}

export interface Verdict {
  relation: Relation;
  confidence: number;
  note: string;
}

export const PAIR_SYSTEM = promptText("group-pair");
export const GRAY_SYSTEM = promptText("group-gray");
export const SIGNAL_BATCH_SYSTEM = promptText("group-signal");
export const SELECTION_VALUE_SYSTEM = promptText("selection-value");

const RelationSchema = z.enum(RELATIONS);

export const PairSchema = z.object({
  a: z.string().max(400).catch(""),
  b: z.string().max(400).catch(""),
  relation: RelationSchema,
  difference: z.string().max(400).catch(""),
  confidence: z.number().min(0).max(1),
});

/** Compact editorial gray-zone identity schema (~45 output tokens, zero verbose notes). */
export const GraySchema = z.object({
  decisions: z.array(z.object({
    id: z.string().regex(/^C[1-9]\d*$/),
    relation: RelationSchema,
    confidence: z.number().min(0).max(1),
  })),
});

/** Compact 10-post micro-batch hot_signal schema (~180 output tokens per 10 posts). */
export const SignalBatchSchema = z.object({
  items: z.array(z.object({
    post: z.string().regex(/^P[1-9]\d*$/),
    target: z.string().regex(/^C[1-9]\d*$/).nullable().catch(null),
    relation: RelationSchema,
    confidence: z.number().min(0).max(1),
  })),
});

/** Decoupled Plane 4 selection_value_check schema. */
export const SelectionValueSchema = z.object({
  addsValue: z.boolean(),
  reason: z.string().trim().min(1).max(400),
});

export function describeReport(r: ReportView, label: string, extra = "", summaryLimit = 300, bodyLimit = GROUP_BODY_CHARS): string {
  const f = r.frame;
  return [
    `【${label}】${extra}`,
    `标题：${safeSliceCodePoints(r.title, 240)}`,
    `来源：${r.source}${r.firstParty ? "（当事方/官方）" : ""}｜发布时间：${describePublicationTime(r.at, r.publicationTime)}`,
    `摘要：${safeSliceCodePoints(r.summary ?? "", summaryLimit) || "（无）"}`,
    r.conditions ? `适用条件：${safeSliceCodePoints(r.conditions, 240)}` : null,
    r.scope && r.scope !== "unknown" ? `资料范围：${r.scope === "composite" ? "多个独立发生的综合稿" : "单一具体发生或议题"}` : null,
    f && (f.subject || f.action || f.object)
      ? `事实要素：主体=${f.subject || "?"}；动作=${f.action || "?"}；对象=${f.object || "?"}；日期=${f.occurredAt || "未知"}`
      : null,
    r.sourceText ? `【原文证据】\n${safeSliceCodePoints(r.sourceText, bodyLimit)}\n【原文证据结束】` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

export const candidateKey = (index: number) => `C${index + 1}`;
export const postKey = (index: number) => `P${index + 1}`;

export function pairUser(a: ReportView, b: ReportView): string {
  return `${describeReport(a, "报道 A")}\n\n${describeReport(b, "报道 B")}\n\n这两篇报道是什么关系？`;
}

/** Compact prompt builder for editorial gray-zone identity (<=3 candidates, concise summaries, zero body). */
export function grayJudgeUser(query: ReportView, cands: readonly CandidateView[], mode: "fact" | "story" = "fact"): string {
  const list = cands.map((c, i) =>
    describeReport(
      { ...c.report, sourceText: null },
      `候选 ${candidateKey(i)}`,
      `（${mode === "story" ? "事件核心锚点" : `已有 ${c.members} 篇报道`}；事实：${safeSliceCodePoints(c.factTitle, 120)}）`,
      220,
    )).join("\n\n");
  const qDesc = describeReport({ ...query, sourceText: null }, "新报道", "", 260);
  return `${list}\n\n${qDesc}\n\n判断新报道与每个候选的关系（四选一），按紧凑 JSON 输出。`;
}

export interface SignalBatchPostInput {
  articleId: string;
  title: string;
  bodyHead?: string | null;
  source: string;
  at: Date | null;
  publicationTime?: string | null;
  candidateFactIds: readonly number[];
}

export interface SignalBatchCandidateInput {
  factId: number;
  storyId: number;
  factTitle: string;
  summary?: string | null;
  source: string;
  firstParty: boolean;
  hasLaunch: boolean;
  at: Date | null;
  publicationTime?: string | null;
}

/**
 * Compact 10-post micro-batch prompt builder for hot_signal gray-zone.
 * Deduplicates candidate Story Cores into a shared numbered table C1..CK so prompt tokens stay ~1,100 fresh.
 */
export function signalBatchUser(
  posts: readonly SignalBatchPostInput[],
  candidates: readonly SignalBatchCandidateInput[],
): { user: string; keyToCandidate: Map<string, SignalBatchCandidateInput> } {
  const keyToCandidate = new Map<string, SignalBatchCandidateInput>();
  const factToKey = new Map<number, string>();
  const candLines = candidates.map((c, i) => {
    const key = candidateKey(i);
    keyToCandidate.set(key, c);
    factToKey.set(c.factId, key);
    const kind = c.hasLaunch ? "官宣/发布" : "进展/上架";
    return `${key} [${kind}] ${safeSliceCodePoints(c.factTitle, 120)}｜${c.source}${c.firstParty ? "(官方)" : ""}｜${describePublicationTime(c.at, c.publicationTime)}${c.summary ? `｜${safeSliceCodePoints(c.summary, 110)}` : ""}`;
  });
  const postLines = posts.map((p, i) => {
    const refs = p.candidateFactIds.map((fid) => factToKey.get(fid)).filter((k): k is string => !!k);
    const body = p.bodyHead ? `｜${safeSliceCodePoints(p.bodyHead, 160)}` : "";
    return `${postKey(i)} [候选:${refs.join(",") || "无"}] ${p.source}｜${describePublicationTime(p.at, p.publicationTime)}｜${safeSliceCodePoints(p.title, 180)}${body}`;
  });
  const user = `【候选事件表】\n${candLines.join("\n")}\n\n【待判断讨论帖】\n${postLines.join("\n")}\n\n请逐条判断每条讨论帖对应的候选事件编号与关系。`;
  return { user, keyToCandidate };
}

/**
 * Two-stage prompt builder for decoupled Plane 4 selection_value_check.
 * Stage 1 sends title + fact + conditions + full summary (~1,500 tok); Stage 2 attaches focused body
 * excerpts (<= 3,500 chars) only when revisit cues or high similarity trigger.
 */
export function selectionValueUser(
  query: ReportView,
  references: readonly ReadingContext[],
  opts: { includeFocusedBody: boolean },
): string {
  const bodyLimit = opts.includeFocusedBody ? SELECTION_FOCUSED_BODY_CHARS : 0;
  const refText = references.map(({ report, sourceText }, i) =>
    describeReport(
      { ...report, sourceText: opts.includeFocusedBody ? sourceText : null },
      `已公开精选参考 R${i + 1}`,
      "（读者已看过的内容）",
      1200,
      bodyLimit,
    )).join("\n\n");
  const qText = describeReport(
    { ...query, sourceText: opts.includeFocusedBody ? query.sourceText : null },
    "待评估新报道",
    "",
    1200,
    bodyLimit,
  );
  return `${refText}\n\n${qText}\n\n对比上述已公开精选参考，这篇待评估新报道是否提供值得单独推送给读者的具体新增信息？`;
}

/** An identity answer must address every supplied candidate exactly once. */
export function completeDecisions(decisions: Array<{ id: string }>, count: number): boolean {
  const ids = new Set(decisions.map((d) => d.id));
  return decisions.length === count && ids.size === count && Array.from({ length: count }, (_, i) => candidateKey(i)).every((id) => ids.has(id));
}

/** Verdicts by fact id; missing answers are failures, never assertions of unrelatedness. */
export function verdictsByFact(decisions: Array<{ id: string; relation: Relation; confidence: number; note?: string }>, cands: CandidateView[]): Map<number, Verdict> {
  if (!completeDecisions(decisions, cands.length)) throw new Error("Identity answer must cover every candidate exactly once");
  const out = new Map<number, Verdict>();
  for (const d of decisions) {
    const n = Number(String(d.id).trim().replace(/^C/i, ""));
    const c = Number.isInteger(n) ? cands[n - 1] : undefined;
    if (c && !out.has(c.factId)) out.set(c.factId, { relation: d.relation, confidence: d.confidence, note: d.note ?? "" });
  }
  return out;
}

/** Candidates the model calls the same occurrence, most confident first (recall similarity breaks ties). */
export function sameOccurrence(cands: CandidateView[], verdicts: Map<number, Verdict>): CandidateView[] {
  return cands
    .filter((c) => verdicts.get(c.factId)?.relation === "SAME_OCCURRENCE")
    .sort((a, b) => (verdicts.get(b.factId)!.confidence - verdicts.get(a.factId)!.confidence) || (b.score - a.score));
}

export const developmentAnchor = (c: CandidateView) => c.storyRoot || c.storyMain;

/** Strict confidence-gated development attachment (>= 0.82, eliminating legacy zero-confidence snowballs). */
export function storyForDevelopment(cands: CandidateView[], verdicts: Map<number, Verdict>, minConfidence = 0.82): CandidateView | null {
  return cands
    .filter((c) => developmentAnchor(c) && verdicts.get(c.factId)?.relation === "SAME_STORY" && (verdicts.get(c.factId)?.confidence ?? 0) >= minConfidence)
    .sort((a, b) => b.score - a.score)[0] ?? null;
}

export function signalTarget(cands: CandidateView[], verdicts: Map<number, Verdict>, minReactionConfidence = 0.82): CandidateView | null {
  return (
    sameOccurrence(cands, verdicts).filter((c) => (verdicts.get(c.factId)?.confidence ?? 0) >= 0.78)[0] ??
    cands
      .filter((c) => verdicts.get(c.factId)?.relation === "SAME_STORY" && verdicts.get(c.factId)!.confidence >= minReactionConfidence)
      .sort((a, b) => b.score - a.score)[0] ??
    null
  );
}

/** How sure a relation must be before a report counts as evidence that two stories are one. */
export const TIE_MIN_CONFIDENCE = 0.8;

/** The relations that tie a report to a candidate: the same occurrence, or a direct development of it. */
export const TIE_RELATIONS: Relation[] = ["SAME_OCCURRENCE", "SAME_STORY"];

export function firmlyTied(relation: string | undefined, confidence: number | undefined, minConfidence = TIE_MIN_CONFIDENCE): boolean {
  return TIE_RELATIONS.includes(relation as Relation) && (confidence ?? 0) >= minConfidence;
}

export const STORY_REVIEW_MIN_CONFIDENCE = 0.75;

/**
 * Bilingual embedding text for editorial reports (preserves original English title alongside Chinese
 * title/summary so EN hot_signal posts align directly without cross-lingual loss). Codepoint-safe!
 */
export function reportText(title: string, summary: string | null | undefined, originalTitle?: string | null): string {
  const prefix = originalTitle && originalTitle.trim() && originalTitle.trim() !== title.trim()
    ? `${safeSliceCodePoints(originalTitle.trim(), 180)} | `
    : "";
  return `${prefix}${safeSliceCodePoints(title, 220)}。${safeSliceCodePoints(summary ?? "", 260)}`;
}

/** Codepoint-safe text for discussion posts (fixes 130x UTF-16 lone surrogate HTTP 400). */
export const signalText = (a: { title: string; body_text: string | null }) =>
  reportText(a.title, a.body_text ? safeSliceCodePoints(a.body_text, 300) : null);

/** Lexical stand-in for cosine when embeddings are off: shared character bigrams. */
export function lexicalSimilarity(a: string, b: string): number {
  const grams = (s: string) => {
    const chars = [...s.replace(/\s+/g, "")];
    return new Set(chars.map((_c, i) => chars.slice(i, i + 2).join("")).filter((g) => g.length === 2));
  };
  const g = grams(a), h = grams(b);
  if (!g.size || !h.size) return 0;
  let inter = 0;
  for (const x of g) if (h.has(x)) inter++;
  return inter / Math.min(g.size, h.size);
}
