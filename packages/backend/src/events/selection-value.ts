// Plane 4: decoupled selection reading-value judgement and independent-source echo handling.
// Runs ONLY for selection candidates (readerOf !== null) whose fact does not already hold an
// ordinary selected card, plus revised kept candidates and factless historical/composite
// candidates. Preserves historical/composite anti-duplication and independent-source echo retirement
// from the retired cards.ts WITHOUT ever performing cross-story mergeFactInto mutations.
import type { Int8Vector } from "@aihot/contracts/grouping";
import { sql, type Db, type Tx } from "../db.ts";
import { modelRoute } from "../editorial/models.ts";
import { chatJson } from "../providers/llm.ts";
import { republishTx } from "../publication/publish.ts";
import {
  echoesOfIndependent,
  independentOfEcho,
  independentSelectedSources,
  isIndependentSelectedSource,
} from "../publication/rules.ts";
import { foldableSelectionCondition, seatedCondition } from "../publication/scope.ts";
import { recoveryCandidates, verifyRecoveryBeforeModel, type RecoveryGraph, type RecoveryRead } from "./recovery.ts";
import type { ActiveEditorialIndex } from "./index.ts";
import { THRESHOLDS } from "./graph.ts";
import { factCards, recallCards, recallSelectedBackground, type CardRow } from "./recall.ts";
import {
  PAIR_SYSTEM,
  PairSchema,
  RELATE_PROMPT_VERSION,
  SELECTION_VALUE_PROMPT_VERSION,
  SELECTION_VALUE_SYSTEM,
  SelectionValueSchema,
  TIE_MIN_CONFIDENCE,
  pairUser,
  reportText,
  selectionValueUser,
  type ReadingContext,
  type ReportView,
  type SelectionValue,
} from "./relate.ts";

export const NO_SELECTED_COVERAGE: SelectionValue = { addsValue: true, reason: "没有已公开精选的相关报道" };
export const HISTORICAL_ARCHIVE_REASON = "历史资料按原文时间归档";

/** Generic cues that a report may be revisiting or summarizing an earlier release (triggers Stage 2 body excerpt). */
const REVISIT_CUE_RE =
  /at\s+devday|previously\s+(?:announced|introduced|launched|released)|last\s+(?:week|month)|earlier\s+this|此前(?:已|已经)?(?:发布|推出|宣布|公布)|上周|上月|回顾|再次介绍|详解|深度解析|实测|复盘/i;

export interface Reader {
  articleId: string;
  sourceId: string;
  /** Title, source, time and summary only: what the reader sees on both sides of the comparison. */
  view: ReportView;
  text: string;
  at: Date;
}

/**
 * A report as it would reach readers, or null when it will not: only a scoring-nominated editorial
 * report that no editor took out can open a selected card; all other editorial articles skip Plane 4.
 */
export async function readerOf(articleId: string, db: Db = sql): Promise<Reader | null> {
  const [row] = await db<{
    source_id: string;
    source: string;
    first_party: boolean;
    title: string;
    title_zh: string | null;
    summary_zh: string | null;
    timeline_at: Date;
    published_at: Date | null;
    publication_time: string | null;
  }[]>`
    SELECT a.source_id, s.name AS source, (s.tier = 'T1') AS first_party, a.title, an.title_zh, an.summary_zh,
           a.timeline_at, a.published_at, a.publication_time
    FROM articles a
    JOIN sources s ON s.id = a.source_id
    JOIN LATERAL (
      SELECT title_zh, summary_zh, selected FROM analyses x
      WHERE x.article_id = a.id ORDER BY input_revision DESC, id DESC LIMIT 1
    ) an ON true
    LEFT JOIN editorial_overrides o ON o.article_id = a.id
    WHERE a.id = ${articleId} AND s.participation_mode = 'editorial' AND an.selected
      AND coalesce(o.visibility, 'public') = 'public' AND coalesce(o.fields->>'selected', 'true') <> 'false'`;
  if (!row) return null;
  const title = row.title_zh || row.title;
  return {
    articleId,
    sourceId: row.source_id,
    text: reportText(title, row.summary_zh, row.title),
    at: row.timeline_at,
    view: {
      title,
      source: row.source,
      firstParty: row.first_party,
      at: row.published_at,
      publicationTime: row.publication_time,
      summary: row.summary_zh,
    },
  };
}

/** Why a report stays out of 精选: the title is what the reader has already seen. */
export const alreadyOnCard = (title: string) => `读者已在精选看过同一条新闻：${title}`;

/** Whether a fact already has an ordinary selected card (other than `excludeArticleId`) that sibling reports fold under. */
export async function factHasCard(factId: number, excludeArticleId?: string, recovery?: RecoveryRead): Promise<boolean> {
  const db = recovery?.db ?? sql;
  const [row] = await db`
    SELECT 1 FROM publications p
    WHERE p.fact_id = ${factId}
      AND (${excludeArticleId ?? null}::text IS NULL OR p.article_id <> ${excludeArticleId ?? null})
      AND ${seatedCondition(new Date())} AND ${foldableSelectionCondition()}
      ${recoveryCandidates(recovery, sql`p.article_id`, sql`p.fact_id`)}
    LIMIT 1`;
  return !!row;
}

/** A card gives way to the independent article telling its news: it stays readable in 全部动态. */
export async function retireCardTx(tx: Tx, articleId: string, title: string, recovery?: RecoveryGraph): Promise<void> {
  await tx`UPDATE articles SET selection_adds_value = false, selection_value_reason = ${alreadyOnCard(title)} WHERE id = ${articleId}`;
  await republishTx(tx, articleId, { recovery });
}

/** Single-model (with modelRoute fallback) pair comparison for independent-source / author-echo deduplication. */
async function sameEchoNews(reader: Reader, card: CardRow, recovery?: RecoveryRead): Promise<{ same: boolean; receiptId: number }> {
  const shown: ReportView = {
    title: card.title,
    source: card.source,
    firstParty: card.firstParty,
    at: card.at,
    publicationTime: card.publicationTime,
    summary: card.summary,
  };
  await verifyRecoveryBeforeModel(recovery);
  const res = await chatJson({
    ...(await modelRoute("group")),
    purpose: "independent_echo",
    subject: `article:${reader.articleId}:echo:${card.article_id}`,
    attemptTag: reader.articleId,
    recovery: recovery?.job,
    promptVersion: RELATE_PROMPT_VERSION,
    system: PAIR_SYSTEM,
    user: pairUser(shown, reader.view),
    schema: PairSchema,
    temperature: 0,
    maxTokens: 512,
  });
  return {
    same: res.data.relation === "SAME_OCCURRENCE" && res.data.confidence >= TIE_MIN_CONFIDENCE,
    receiptId: res.receiptId,
  };
}

export interface IndependentEchoResult {
  /** Author's independent article already holds a card for this news: this echo post stays out of 精选. */
  suppressedBy?: { articleId: string; title: string };
  /** Author's echo posts to retire atomically once this independent article publishes into 精选. */
  replaces?: { ids: string[]; title: string };
  receipts: number[];
}

/**
 * Handles the mutual-exclusion contract between an independent selected source (e.g. an official
 * WeChat column) and its author's echo accounts (e.g. X posts):
 * - Independent article arriving finds its author's echo cards (in its fact at ¥0, or by similarity) to retire.
 * - Echo post arriving checks if its author's article is already on a selected card (in its fact at ¥0, or by similarity).
 * Ordinary sources return immediately at ¥0.
 */
export async function checkIndependentEcho(
  reader: Reader,
  ownFactId: number | null,
  queryVec?: Int8Vector | null,
  recovery?: RecoveryRead,
): Promise<IndependentEchoResult> {
  const receipts: number[] = [];

  if (isIndependentSelectedSource(reader.sourceId)) {
    const only = echoesOfIndependent(reader.sourceId);
    if (!only.length) return { receipts };
    const echoes = ownFactId === null ? [] : await factCards(reader.articleId, ownFactId, only, recovery);
    const candidates = await recallCards(
      reader.articleId,
      reader.text,
      reader.at,
      null,
      { only },
      THRESHOLDS.independentEchoCos,
      5,
      queryVec,
      recovery,
    );
    for (const card of candidates) {
      if (echoes.some((e) => e.article_id === card.article_id)) continue;
      const judged = await sameEchoNews(reader, card, recovery);
      receipts.push(judged.receiptId);
      if (judged.same) echoes.push(card);
    }
    return {
      replaces: echoes.length ? { ids: echoes.map((e) => e.article_id), title: reader.view.title } : undefined,
      receipts,
    };
  }

  const independentSource = independentOfEcho(reader.sourceId);
  if (!independentSource) return { receipts };

  const [sameFactArticle] = ownFactId === null ? [] : await factCards(reader.articleId, ownFactId, [independentSource], recovery);
  if (sameFactArticle) {
    return { suppressedBy: { articleId: sameFactArticle.article_id, title: sameFactArticle.title }, receipts };
  }
  const candidates = await recallCards(
    reader.articleId,
    reader.text,
    reader.at,
    null,
    { only: [independentSource] },
    THRESHOLDS.independentEchoCos,
    5,
    queryVec,
    recovery,
  );
  for (const card of candidates) {
    const judged = await sameEchoNews(reader, card, recovery);
    receipts.push(judged.receiptId);
    if (judged.same) {
      return { suppressedBy: { articleId: card.article_id, title: card.title }, receipts };
    }
  }
  return { receipts };
}

export interface SelectionValueResult {
  selection: SelectionValue;
  receiptId: number | null;
  hadCollision: boolean;
}

/**
 * Decoupled Plane 4 reading-value judgement against the 60d selected pool.
 * - Ordinary reports joining a fact that already has an ordinary selected card bypass LLM (representative replacement).
 * - Zero similar selected coverage in the 60d pool returns addsValue=true at ¥0 (even during an LLM outage).
 * - When similar selected coverage exists, runs a single two-stage concise selection_value_check via modelRoute("group").
 * - Never performs cross-story mergeFactInto mutations.
 */
export async function evaluateSelectionValue(
  reader: Reader,
  ownFactId: number | null,
  queryView: ReportView,
  queryVec: Int8Vector | null,
  bodyText: string | null,
  opts: { historical?: boolean; excludeFacts?: number[]; recovery?: RecoveryRead & { index: ActiveEditorialIndex } } = {},
): Promise<SelectionValueResult> {
  const independent = isIndependentSelectedSource(reader.sourceId);

  // Ordinary reports joining a fact already shown in 精选 (by another report) stay eligible to replace its representative.
  if (!independent && ownFactId !== null && (await factHasCard(ownFactId, reader.articleId, opts.recovery))) {
    return {
      selection: { addsValue: true, reason: "同一新闻的代表报道候选" },
      receiptId: null,
      hadCollision: false,
    };
  }

  const skipSources = independent ? echoesOfIndependent(reader.sourceId) : independentSelectedSources();
  const excludeFacts = opts.excludeFacts ?? [];

  // Exclude independent sources (for ordinary reports) or own echoes (for independent sources)
  // BEFORE taking the top-3 distinct facts so skipped sources never crowd out real selected collisions.
  let refs = await recallSelectedBackground(
    reader.articleId,
    reader.text,
    THRESHOLDS.selectionMinCos,
    excludeFacts,
    3,
    queryVec,
    skipSources,
    undefined,
    opts.recovery,
  );

  // Historical items older than READING_DAYS still check selected cards around their own timeline date.
  if (refs.length === 0 && opts.historical && !opts.recovery) {
    const around = await recallCards(
      reader.articleId,
      reader.text,
      reader.at,
      ownFactId,
      { skip: skipSources },
      THRESHOLDS.selectionMinCos,
      3,
      queryVec,
    );
    if (around.length > 0) {
      const bodies = new Map(
        (await sql<{ id: string; text: string | null }[]>`
          SELECT id, left(body_text, 10000) AS text FROM articles WHERE id = ANY(${around.map((c) => c.article_id)}::text[])`
        ).map((r) => [r.id, r.text]),
      );
      refs = around.map((c) => ({
        articleId: c.article_id,
        factId: c.fact_id,
        score: c.score,
        report: {
          title: c.title,
          source: c.source,
          firstParty: c.firstParty,
          at: c.at,
          publicationTime: c.publicationTime,
          summary: c.summary,
        },
        sourceText: bodies.get(c.article_id) ?? null,
      }));
    }
  }

  if (refs.length === 0) {
    return {
      selection: opts.historical ? { addsValue: true, reason: HISTORICAL_ARCHIVE_REASON } : NO_SELECTED_COVERAGE,
      receiptId: null,
      hadCollision: false,
    };
  }

  const maxScore = Math.max(...refs.map((r) => r.score));
  const includeFocusedBody =
    maxScore >= THRESHOLDS.selectionDeepBodyCos
    || REVISIT_CUE_RE.test(`${queryView.title} ${queryView.summary ?? ""}`)
    || queryView.scope === "composite"
    || refs.some((r) => r.report.scope === "composite");

  const readingContexts: ReadingContext[] = refs.map(({ articleId, report, sourceText }) => ({
    articleId,
    report,
    sourceText,
  }));

  await verifyRecoveryBeforeModel(opts.recovery);
  const res = await chatJson({
    ...(await modelRoute("group")),
    purpose: "selection_value",
    subject: `article:${reader.articleId}`,
    attemptTag: reader.articleId,
    recovery: opts.recovery?.job,
    promptVersion: SELECTION_VALUE_PROMPT_VERSION,
    system: SELECTION_VALUE_SYSTEM,
    user: selectionValueUser(
      { ...queryView, sourceText: includeFocusedBody ? bodyText : null },
      readingContexts,
      { includeFocusedBody },
    ),
    schema: SelectionValueSchema,
    temperature: 0,
    maxTokens: 512,
  });

  const selection = opts.historical && res.data.addsValue
    ? { addsValue: true, reason: HISTORICAL_ARCHIVE_REASON }
    : res.data;

  return { selection, receiptId: res.receiptId, hadCollision: true };
}
