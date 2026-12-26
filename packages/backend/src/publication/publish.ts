// Publishing: derive the public projection of one article from its material, the latest judgement,
// manual overrides and grouping, then record selected-set changes in the sync ledger.
// Rebuilding only re-reads stored results; it never calls a model.
import { addDays, beijingDate } from "@aihot/contracts/time";
import { one, sql, type Db, type Tx } from "../db.ts";
import { notifyPublicCache } from "../lib/cache-notify.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { collapseWhitespace, isChineseText } from "../lib/text.ts";
import type { XPostData } from "../content/materials.ts";
import { originalPostCopy } from "../content/posts.ts";
import { API_ITEM_COLUMNS, API_ITEM_FROM, rowToV1, type ApiItemRow, type V1ItemPayload } from "./items.ts";
import { pickRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeIdentity } from "./representative.ts";
import { enqueue, QUEUES } from "../jobs/queue.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import { emit } from "../modules.ts";
import { type ArticleMediaFields, extractArticleRawMediaUrls, mediaShownBy, recordShownMedia, recoveryMediaUnchanged, stopShowingMedia } from "../media/revocations.ts";
import { isStrippedImage, normalizeStrippedImages } from "../media/imgproxy.ts";
import { hasPicture } from "../content/cover.ts";
import {
  bodyModeOf, channelOf, displayTags, isAwaitingReview, isIndexable, isOriginalSuppressed, isPoolEligible, isSelectable, isIndependentSelectedSource, mayRedistribute, publicSourceName, type SourceFacts,
} from "./rules.ts";
import { showsPost } from "./items.ts";
import { foldableSelectionCondition, latestCompositeCondition, ownFactEvidenceCondition } from "./scope.ts";
import { cleanRecoveryProjection, lockRecoveryGraph, type RecoveryGraph } from "../events/recovery.ts";
import { recoveryGroup, RecoveryGroupRejected } from "../operations/recovery-group.ts";
import { matchTopicSlugs } from "./topics.ts";

interface ArticleRow {
  id: string;
  revision: number;
  source_id: string;
  url: string;
  title: string;
  language: string | null;
  published_at: Date | null;
  discovered_at: Date;
  timeline_at: Date;
  backfill: boolean;
  body_status: string;
  body_text: string | null;
  x_post: XPostData | null;
  x_article: { text?: string } | null;
  grouped_at: Date | null;
  grouping_status: "pending" | "complete" | "failed";
  selection_adds_value: boolean | null;
}

interface AnalysisRow {
  id: number;
  input_revision: number;
  relevance: string | null;
  category: string | null;
  tags: string[];
  subjects: string[];
  title_zh: string | null;
  summary_zh: string | null;
  reason_zh: string | null;
  score: number | null;
  selected: boolean | null;
  created_at: Date;
  output: { suppressOriginal?: boolean; summaryOnly?: boolean; strippedImages?: string[]; withdrawn?: boolean } | null;
}

interface OverrideRow {
  fields: Record<string, unknown>;
  visibility: string | null;
}

interface PublicationRow {
  article_id: string;
  source_id: string;
  first_party: boolean;
  revision: number;
  visibility: string;
  eligible: boolean;
  selected: boolean;
  selection_candidate: boolean;
  title: string;
  original_title: string | null;
  summary: string | null;
  reason: string | null;
  category: string | null;
  tags: string[];
  score: number | null;
  body_mode: string;
  suppress_original: boolean;
  stripped_images: string[];
  syndicate: boolean;
  url: string;
  channel: string;
  published_at: Date | null;
  discovered_at: Date;
  timeline_at: Date;
  sort_at: Date;
  backfill: boolean;
  story_id: number | null;
  fact_id: number | null;
  selected_ready_at: Date | null;
  visible_after: Date | null;
  indexable: boolean;
  seo_indexed_at: Date | null;
  seo_excluded_at: Date | null;
}

export interface PublishOptions {
  now?: Date;
  recovery?: RecoveryGraph;
  /** Historical import: the item was already public, so it is released at its discovery time. */
  releasedAt?: Date | null;
}

export interface PublishResult {
  articleId: string;
  changed: boolean;
  /** First prepared content or selection only adds to its detail; corrections also change what lists show. */
  changeKind: "detail" | "content";
  selected: boolean;
  visibility: string;
  /** Real release timestamp written to `publications.visible_after` (null when unselected). */
  visibleAfter: Date | null;
  /** Final public copy written to `publications` (including any editorial override). */
  publicTitle: string;
  publicSummary: string | null;
  ledger: "upsert" | "remove" | null;
  /** Something that was public is now shown less (withdrawn, out of the pool or selection, full text revoked). */
  reduced: boolean;
}

function pickString(override: unknown, fallback: string | null): string | null {
  return typeof override === "string" && override.trim() !== "" ? override.trim() : fallback;
}

/** The publication facts that decide which of an article's own media its public pages show. */
export interface ShownMediaState {
  participation_mode: string;
  visibility: string;
  suppress_original: boolean;
  body_mode: string;
  channel: string;
  stripped_images: string[] | null;
}

/** Only an editorial article whose original is public shows media: its full text, or the post pages show. */
function showsMedia(s: ShownMediaState): boolean {
  return s.participation_mode === "editorial" && s.visibility === "public" && !s.suppress_original && (s.body_mode === "full" || showsPost(s));
}

/**
 * The upstream media URLs an article's public pages show (detail, cards, feeds): never a stripped unverified
 * image, a cover the body's own picture replaces (withCover), or a translation of an older revision.
 */
export function shownMediaUrls(s: ShownMediaState, media: ArticleMediaFields & { translations: Array<string | null> }): string[] {
  if (!showsMedia(s)) return [];
  const urls = s.body_mode === "full"
    ? extractArticleRawMediaUrls(hasPicture(media.body_html) ? { ...media, cover: null } : media, media.translations)
    : extractArticleRawMediaUrls({ x_post: media.x_post });
  return urls.filter((u) => !isStrippedImage(u, s.stripped_images));
}

/**
 * Re-records what an article's public pages show after its media changed outside a publication (a new
 * presentation, cover, verified body or translation). Call it after the transaction's last content write.
 */
export async function refreshShownMedia(db: Db, articleId: string): Promise<void> {
  // The publication row lock orders this against a concurrent publish of the same article.
  const [state] = await db<ShownMediaState[]>`
    SELECT s.participation_mode, p.visibility, p.suppress_original, p.body_mode, p.channel, p.stripped_images
    FROM publications p JOIN sources s ON s.id = p.source_id WHERE p.article_id = ${articleId} FOR UPDATE OF p`;
  if (!state) return;
  const shown = showsMedia(state) ? shownMediaUrls(state, await articleMedia(db, articleId)) : [];
  if (recoveryGroup) {
    if (!(await recoveryMediaUnchanged(db, articleId, shown, false))) throw new RecoveryGroupRejected("media display or revocation conflict");
    return;
  }
  await recordShownMedia(db, articleId, shown);
}

async function articleMedia(tx: Db, articleId: string): Promise<ArticleMediaFields & { translations: Array<string | null> }> {
  const [row] = await tx<(ArticleMediaFields & { translations: Array<string | null> | null })[]>`
    SELECT body_html, cover, media, x_post, x_article->>'html' AS x_article_html,
      (SELECT array_agg(t.body_html) FROM translations t
       WHERE t.article_id = a.id AND t.lang = 'zh' AND t.revision >= a.revision AND t.body_html IS NOT NULL) AS translations
    FROM articles a WHERE a.id = ${articleId}`;
  return { ...row, translations: row?.translations ?? [] };
}

function round1(n: number | null): number | null {
  return n === null || n === undefined ? null : Math.round(Number(n) * 10) / 10;
}

/** Allocates the next ledger sequence under a transaction lock so sequence order equals commit order. */
async function appendLedger(tx: Tx, articleId: string, op: "upsert" | "remove", payload: V1ItemPayload | null, now: Date): Promise<number> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('selected_ledger'))`;
  const { next } = one(await tx<{ next: number }[]>`SELECT coalesce(max(seq), 0) + 1 AS next FROM selected_ledger`);
  await tx`INSERT INTO selected_ledger (seq, article_id, op, changed_at, payload)
           VALUES (${next}, ${articleId}, ${op}, ${now}, ${payload ? tx.json(payload as never) : null})`;
  return next;
}

/**
 * Seats are per fact, never per story: a launch, a later evaluation and a fix are separate news, each with
 * its own card in its own place; the story page tells how they connect.
 * Ordinary reports share one selected seat per fact: among the fact's selected public reports,
 * the representative (first-party, full text, higher score, earliest) takes it, and a
 * change of representative removes the old one and adds the new one.
 * The website folds the same reports into reading groups instead. An article outside any fact keeps
 * its own seat, as does each selected article from an independent source. Returns the ledger change
 * of `self` when this settling made one. Fact membership is unaffected.
 */
async function settleSeats(tx: Tx, factId: number | null, self: string | null, now: Date, recovery?: RecoveryGraph): Promise<"upsert" | "remove" | null> {
  if (factId === null) {
    if (self) await tx`UPDATE publications SET seat = true, updated_at = now() WHERE article_id = ${self} AND NOT seat`;
    return null;
  }
  const members = await tx<Array<Pick<PublicationRow, "article_id" | "score" | "source_id"> & RepresentativeIdentity & { body_mode: "full" | "summary"; timeline_at: Date; seat: boolean; holds: boolean }>>`
    SELECT p.article_id, p.source_id, p.body_mode, p.score, p.timeline_at, p.seat, ${REPRESENTATIVE_COLUMNS},
      (p.selected AND p.visibility = 'public' AND ${ownFactEvidenceCondition()}) AS holds
    FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id WHERE p.fact_id = ${factId}`;
  if (recovery && members.some((member) => !recovery.articleIds.includes(member.article_id))) {
    throw new RecoveryGroupRejected("unowned seat");
  }
  const candidates = members.filter((m) => m.holds && !isIndependentSelectedSource(m.source_id)).map((m) => ({ ...m, score: m.score === null ? null : Number(m.score) }));
  const rep = candidates.length ? pickRepresentative(candidates) : null;
  let own: "upsert" | "remove" | null = null;
  for (const m of members) {
    const seat = !m.holds || isIndependentSelectedSource(m.source_id) || m.article_id === rep?.article_id;
    if (seat === m.seat) continue;
    await tx`UPDATE publications SET seat = ${seat}, updated_at = now() WHERE article_id = ${m.article_id}`;
    const change = await syncLedger(tx, m.article_id, now, recovery);
    if (m.article_id === self) own = change;
  }
  return own;
}

/** Brings one article's place in the selected sync ledger in line with its publication. */
async function syncLedger(tx: Tx, articleId: string, now: Date, recovery?: RecoveryGraph): Promise<"upsert" | "remove" | null> {
  const [p] = await tx<(ApiItemRow & { visibility: string; suppress_original: boolean })[]>`
    SELECT ${API_ITEM_COLUMNS}, p.visibility, p.suppress_original ${API_ITEM_FROM} WHERE p.article_id = ${articleId}`;
  if (!p) return null;
  const [state] = await tx<{ in_set: boolean; payload_hash: string | null }[]>`SELECT in_set, payload_hash FROM selected_state WHERE article_id = ${articleId}`;
  if (p.selected && p.visibility === "public") {
    const payload = rowToV1(p);
    const payloadHash = sha256(stableJson(payload));
    if (state?.in_set && state.payload_hash === payloadHash) return null;
    const seq = await appendLedger(tx, articleId, "upsert", payload, now);
    if (p.suppress_original && !recovery) {
      await tx`UPDATE selected_ledger SET payload = ${tx.json(payload as never)} WHERE article_id = ${articleId} AND op = 'upsert' AND seq < ${seq}`;
    }
    await tx`INSERT INTO selected_state (article_id, in_set, payload_hash, last_seq) VALUES (${articleId}, true, ${payloadHash}, ${seq})
             ON CONFLICT (article_id) DO UPDATE SET in_set = true, payload_hash = EXCLUDED.payload_hash, last_seq = EXCLUDED.last_seq`;
    return "upsert";
  }
  if (!state?.in_set) return null;
  const seq = await appendLedger(tx, articleId, "remove", null, now);
  await tx`UPDATE selected_state SET in_set = false, payload_hash = NULL, last_seq = ${seq} WHERE article_id = ${articleId}`;
  return "remove";
}

export async function publishArticle(articleId: string, options: PublishOptions = {}): Promise<PublishResult | null> {
  return sql.begin((tx) => republishTx(tx, articleId, options));
}

/** publishArticle inside the caller's transaction: the write behind it and every exit commit together. */
export async function republishTx(tx: Tx, articleId: string, options: PublishOptions = {}): Promise<PublishResult | null> {
  const published = await writePublication(tx, articleId, options);
  if (!published) return null;
  const { result, existed, previousStoryId, previousTopicSlugs, sourceMode, entersPublicLists, previousEligible, previousVisibility } = published;
  // Body and translation writes announce their own changes; an unchanged projection needs no purge.
  if (existed && result.changed) {
    // Non-editorial rows already off every public surface (e.g. legacy hot_signal rows) must not
    // broadcast articleChanged or queue CDN purges unless they just left a public surface.
    const affectsPublic = sourceMode === "editorial"
      || result.reduced
      || result.ledger !== null
      || previousEligible
      || previousVisibility !== result.visibility;
    if (affectsPublic && recoveryGroup) await notifyPublicCache(`content-wide:${articleId}`, tx);
    if (affectsPublic && !recoveryGroup) {
      await emit("articleChanged", {
        id: articleId, reason: "republication", kind: result.changeKind, reduced: result.reduced,
        previousStoryIds: previousStoryId === null ? [] : [previousStoryId],
        previousTopicSlugs,
      }, tx);
    }
  } else if (!existed && result.changed && entersPublicLists) {
    await notifyPublicCache("lists", tx);
  }
  return result;
}

export async function publishArticleTx(tx: Tx, articleId: string, options: PublishOptions = {}): Promise<PublishResult | null> {
  return (await writePublication(tx, articleId, options))?.result ?? null;
}

async function writePublication(tx: Tx, articleId: string, options: PublishOptions): Promise<{
  result: PublishResult;
  existed: boolean;
  previousStoryId: number | null;
  previousTopicSlugs: string[];
  sourceMode: string;
  entersPublicLists: boolean;
  previousEligible: boolean;
  previousVisibility: string | null;
} | null> {
  const scope = options.recovery;
  if (recoveryGroup) {
    if (options.releasedAt || options.now) throw new RecoveryGroupRejected("publication timestamp override");
    if (!scope) {
      await lockRecoveryGraph(tx);
      if (!(await cleanRecoveryProjection(tx, articleId))) throw new RecoveryGroupRejected("unowned initial projection");
    } else if (!scope.articleIds.includes(articleId)) {
      throw new RecoveryGroupRejected("unowned publication");
    }
  }
  const [article] = await tx<ArticleRow[]>`
    SELECT id, revision, source_id, url, title, language, published_at, discovered_at, timeline_at, backfill, body_status,
           body_text, x_post, x_article, grouped_at, grouping_status, selection_adds_value
    FROM articles WHERE id = ${articleId} FOR UPDATE`;
  if (!article) return null;
  // Explicit imports carry an already-public editorial decision, not a new pending judgement.
  if (options.releasedAt && article.grouping_status === "pending") {
    await tx`UPDATE articles SET grouping_status = 'complete', grouped_at = coalesce(grouped_at, ${options.releasedAt}) WHERE id = ${articleId}`;
    article.grouping_status = "complete";
  }
  const [source] = await tx<SourceFacts[]>`
    SELECT id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext FROM sources WHERE id = ${article.source_id}`;
  if (!source) return null;
  const [previous] = await tx<PublicationRow[]>`SELECT * FROM publications WHERE article_id = ${articleId}`;
  // Non-editorial material (hot_signal / isolated) is never inserted into publications; only an
  // existing row (e.g. an editorial source downgraded away from editorial) is updated so stale
  // visibility, eligibility, and media retract cleanly.
  if (source.participation_mode !== "editorial" && !previous) return null;
  const [analysis] = await tx<AnalysisRow[]>`
    SELECT id, input_revision, relevance, category, tags, subjects, title_zh, summary_zh, reason_zh, score, selected, created_at, output
    FROM analyses WHERE article_id = ${articleId} ORDER BY input_revision DESC, id DESC LIMIT 1`;
  const [override] = await tx<OverrideRow[]>`SELECT fields, visibility FROM editorial_overrides WHERE article_id = ${articleId}`;
  const [membership] = await tx<{ fact_id: number; story_id: number | null }[]>`
    SELECT fa.fact_id, f.story_id FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id
    LEFT JOIN stories s ON s.id = f.story_id
    WHERE fa.article_id = ${articleId} AND NOT ${latestCompositeCondition(sql`${articleId}`)} AND fa.role IN ('primary', 'report') AND (s.id IS NULL OR s.merged_into IS NULL)
    ORDER BY (fa.role = 'primary') DESC, fa.created_at LIMIT 1`;
  if (scope && (!previous || !membership || !scope.factIds.includes(membership.fact_id)
    || membership.story_id === null || !scope.storyIds.includes(membership.story_id)
    || (previous.fact_id !== null && previous.fact_id !== membership.fact_id)
    || (previous.story_id !== null && previous.story_id !== membership.story_id))) {
    throw new RecoveryGroupRejected("unowned publication membership");
  }
  // The seats of this article's facts (before and after) are settled in this transaction: take the
  // facts' locks first, in a fixed order, so two reports of one fact never settle it at once.
  const seatFacts = [...new Set([previous?.fact_id, membership?.fact_id].filter((x): x is number => typeof x === "number"))].sort((a, b) => a - b);
  for (const fact of seatFacts) await tx`SELECT pg_advisory_xact_lock(hashtext(${`seat:${fact}`}))`;
  // Reports wait for in-flight publication transactions before taking their candidate snapshot.
  // Stamp releases after all lock waits, which can cross an edition's cutoff.
  await tx`SELECT pg_advisory_xact_lock_shared(hashtext('report_candidates'))`;
  const now = options.now ?? new Date();

  const f = override?.fields ?? {};
  const hasXPost = !!article.x_post;
  const channel = channelOf(source.kind, hasXPost);
  // While an editorial policy reviews material, an unanalysed revision withholds its new raw text and media
  // until that revision's own analysis commits; any vetted copy from the prior revision remains available.
  const awaitingReview = isAwaitingReview({ participationMode: source.participation_mode, revision: article.revision, analysisRevision: analysis?.input_revision });
  const suppressOriginal = isOriginalSuppressed({ awaitingReview, channel, override, analysis });
  // When compliance only vetted the summary surface (e.g. summary-only source or low-score item),
  // keep body_mode='summary' even if source licence, score, or suppressOriginal=false overrides exist,
  // until a fresh analysis runs full body and vision compliance.
  const summaryOnlyByAnalysis = !awaitingReview && analysis?.output?.summaryOnly === true;
  const withdrawnByAnalysis = analysis?.output?.withdrawn === true;
  const isChineseTitle = isChineseText(article.title, article.language);
  // An X post carries its Chinese in the summary and translation; without a Chinese title its own
  // text is the title, where an article would still be a half-finished card.
  const zhTitle = analysis?.title_zh?.trim() ? analysis.title_zh : null;
  const original = suppressOriginal ? null : originalPostCopy(article.x_post, article.url, article.x_article);
  const title = pickString(f.title, original?.title ?? zhTitle ?? (!suppressOriginal && (isChineseTitle || article.x_post) ? collapseWhitespace(article.title) : null));
  const summary = pickString(f.summary, original ? original.summary : analysis?.summary_zh ?? null);
  const category = pickString(f.category, analysis?.category ?? null);
  const entityTags = (analysis?.subjects ?? []).map((s) => `entity:${s}`);
  const tags = Array.isArray(f.tags)
    ? [...new Set([...(f.tags as string[]), ...((f.tags as string[]).some((t) => t.startsWith("entity:")) ? [] : entityTags)])]
    : [...new Set([...(analysis?.tags ?? []), ...entityTags])];
  const score = f.score === null || typeof f.score === "number" ? f.score : analysis?.score ?? null;
  const relevance = typeof f.relevance === "string" ? (f.relevance as string) : analysis?.relevance ?? null;
  const judgedSelected = typeof f.selected === "boolean" ? (f.selected as boolean) : analysis?.selected ?? null;
  // Material from an isolated source reaches no public surface at all: not even a detail page.
  const visibility = source.participation_mode === "isolated"
    ? "withdrawn"
    : (override?.visibility ?? (withdrawnByAnalysis || (suppressOriginal && !title) ? "withdrawn" : "public"));

  // An undated archive has a readable detail page, but its discovery is not a news timestamp.
  // Explicit imports can retain an editorial decision already published elsewhere.
  const eligible = isPoolEligible({ participationMode: source.participation_mode, relevance, title, summary, originalPost: !!original })
    && (!article.backfill || article.published_at !== null || !!options.releasedAt);
  const selectionCandidate = isSelectable(eligible, judgedSelected, source.tier);
  // Scoring nominates a report; a completed identity/value decision admits it to selection.
  // Nothing releases a candidate without one: a timeout, a missing or invalid answer is no evidence the
  // report is new, so it waits (readable in the pool) rather than risk a repeat in the selection and its push.
  // A historical import already has its public decision. Preserve that confirmed state on rebuild.
  const selected = selectionCandidate && article.grouping_status === "complete"
    && (f.selected === true || article.selection_adds_value !== false);
  const reason = selected ? pickString(f.reason, original ? null : analysis?.reason_zh ?? null) : null;
  const hasBody = !!article.body_text || !!article.x_post?.text || !!article.x_post?.media?.length || !!article.x_post?.quoted?.text;
  const bodyMode = suppressOriginal || summaryOnlyByAnalysis ? "summary" : bodyModeOf(source, article.body_status, hasBody);
  const syndicate = suppressOriginal || summaryOnlyByAnalysis ? false : mayRedistribute(source, bodyMode);
  // Unverified images stay stripped even when an older suppressOriginal=false override exists on the article.
  const strippedImages = suppressOriginal || summaryOnlyByAnalysis
    ? []
    : normalizeStrippedImages(analysis?.output?.strippedImages);
  const originalTitle = suppressOriginal || (isChineseTitle && title === collapseWhitespace(article.title)) ? null : collapseWhitespace(article.title);

  // Waiting candidates are readable in the pool, with no selected seat, sync entry or push.
  // Completion stamps the actual release after lock waits, including across report cutoffs.
  // A selected report revised and re-grouped keeps the release time readers first saw it, unless a
  // daily covering that earlier release already published without it (in which case stamping `now`
  // lets the next issue carry it instead of losing it between both issues).
  const selectedReadyAt = previous?.selected_ready_at
    ?? (selectionCandidate ? options.releasedAt ?? (analysis?.selected ? analysis.created_at : now) : null);
  let visibleAfter: Date | null = null;
  if (selected) {
    if (previous?.selected && previous.visible_after) visibleAfter = previous.visible_after;
    else if (options.releasedAt) visibleAfter = options.releasedAt;
    else {
      const [prior] = await tx<{ changed_at: Date }[]>`
        SELECT changed_at FROM selected_ledger WHERE article_id = ${articleId} AND op = 'upsert' ORDER BY seq ASC LIMIT 1`;
      if (prior) {
        const effective = prior.changed_at > article.timeline_at ? prior.changed_at : article.timeline_at;
        const day = beijingDate(effective);
        const [missed] = await tx`
          SELECT 1 FROM reports
          WHERE kind = 'daily' AND key IN (${day}, ${addDays(day, 1)})
            AND window_start <= ${effective} AND window_end > ${effective}
            AND NOT (content @> ${tx.json({ sections: [{ items: [{ itemId: articleId }] }] })}
                  OR content @> ${tx.json({ sections: [{ items: [{ related: [{ itemId: articleId }] }] }] })}
                  OR content @> ${tx.json({ flashes: [{ itemId: articleId }] })})
          LIMIT 1`;
        visibleAfter = missed ? now : prior.changed_at;
      } else {
        visibleAfter = now;
      }
    }
  }

  const indexable = isIndexable({
    visibility, sourceMode: source.participation_mode, hasSummary: !!summary, selected, seoIndexedAt: previous?.seo_indexed_at ?? null, seoExcludedAt: previous?.seo_excluded_at ?? null,
  });
  const searchText = collapseWhitespace(
    [title, originalTitle, summary, publicSourceName(source.name), ...displayTags(tags), ...(analysis?.subjects ?? [])].filter(Boolean).join(" "),
  ).toLowerCase();

  // Ordinary selected reports share their reading group's first arrival; independent articles keep
  // their own arrival and never date the ordinary group.
  let sortAt: Date = article.timeline_at;
  if (selected && membership?.fact_id && !isIndependentSelectedSource(source.id)) {
    const [anchor] = await tx<{ t: Date | null }[]>`
      SELECT min(p.timeline_at) AS t FROM publications p
      WHERE p.fact_id = ${membership.fact_id} AND p.eligible AND p.visibility = 'public' AND p.article_id <> ${articleId}
        AND ${foldableSelectionCondition()}`;
    if (anchor?.t && anchor.t < sortAt) sortAt = anchor.t;
  }

  const next = {
    source_id: source.id, first_party: source.tier === "T1",
    visibility, eligible, selected, selection_candidate: selectionCandidate, title: title ?? (suppressOriginal ? "" : collapseWhitespace(article.title)), original_title: originalTitle, summary, reason,
    category, tags, score: round1(score), body_mode: bodyMode, suppress_original: suppressOriginal, stripped_images: strippedImages, story_id: membership?.story_id ?? null, fact_id: membership?.fact_id ?? null,
    indexable, url: article.url, channel, syndicate, published_at: article.published_at, discovered_at: article.discovered_at,
    timeline_at: article.timeline_at, backfill: article.backfill, sort_at: sortAt, visible_after: visibleAfter,
  };
  const before = previous ? {
    ...previous,
    tags: [...previous.tags].sort(),
    stripped_images: [...(previous.stripped_images ?? [])].sort(),
    score: previous.score === null ? null : Number(previous.score),
  } : null;
  const after = { ...next, tags: [...next.tags].sort(), stripped_images: [...next.stripped_images].sort() };
  const changedFields = (Object.keys(after) as Array<keyof typeof after>).filter((key) => !before || stableJson(after[key]) !== stableJson(before[key]));
  const changed = changedFields.length > 0;
  const admissionFields = new Set<keyof typeof after>(["selected", "reason", "indexable", "story_id", "fact_id", "sort_at", "visible_after"]);
  const admission = previous && !previous.selected && selected
    && (previous.story_id === null || previous.story_id === next.story_id)
    && (previous.fact_id === null || previous.fact_id === next.fact_id)
    && changedFields.every((key) => admissionFields.has(key));
  const firstAnalysisFields = new Set<keyof typeof after>([...admissionFields, "eligible", "selection_candidate", "title", "original_title", "summary", "category", "tags", "score", "stripped_images"]);
  const firstAnalysis = previous && !previous.eligible && !previous.summary && previous.visibility === "public" && visibility === "public" && eligible
    && (previous.story_id === null || previous.story_id === next.story_id)
    && (previous.fact_id === null || previous.fact_id === next.fact_id)
    && changedFields.every((key) => firstAnalysisFields.has(key));
  // A first event link is new metadata, like the first judgement or selection: a detail change.
  // Established identities and corrected text change what lists show.
  const firstIdentity = previous && !previous.selected && previous.fact_id === null && previous.story_id === null
    && previous.visibility === "public" && visibility === "public" && eligible && next.story_id !== null
    && changedFields.every((key) => admissionFields.has(key));
  const initial = (admission || firstAnalysis || firstIdentity) && !(await tx`SELECT 1 FROM selected_state WHERE article_id = ${articleId}`).length;
  const changeKind = initial ? "detail" : "content";
  const revision = previous ? previous.revision + (changed ? 1 : 0) : 1;

  await tx`
    INSERT INTO publications (article_id, analysis_id, revision, visibility, eligible, selected, selection_candidate, title, original_title, summary,
      reason, category, tags, score, source_id, channel, first_party, url, published_at, discovered_at, timeline_at, backfill,
      selected_ready_at, visible_after, body_mode, suppress_original, stripped_images, syndicate, indexable, story_id, fact_id, search_text, sort_at, updated_at)
    VALUES (${articleId}, ${analysis?.id ?? null}, ${revision}, ${visibility}, ${eligible}, ${selected}, ${selectionCandidate}, ${next.title},
      ${originalTitle}, ${summary}, ${reason}, ${category}, ${tags}, ${next.score}, ${source.id}, ${channel}, ${source.tier === "T1"},
      ${article.url}, ${article.published_at}, ${article.discovered_at}, ${article.timeline_at}, ${article.backfill},
      ${selectedReadyAt}, ${visibleAfter}, ${bodyMode}, ${suppressOriginal}, ${strippedImages}, ${syndicate}, ${indexable}, ${next.story_id}, ${next.fact_id}, ${searchText}, ${sortAt}, now())
    ON CONFLICT (article_id) DO UPDATE SET
      analysis_id = EXCLUDED.analysis_id, revision = EXCLUDED.revision, visibility = EXCLUDED.visibility,
      eligible = EXCLUDED.eligible, selected = EXCLUDED.selected, selection_candidate = EXCLUDED.selection_candidate, title = EXCLUDED.title, original_title = EXCLUDED.original_title,
      summary = EXCLUDED.summary, reason = EXCLUDED.reason, category = EXCLUDED.category, tags = EXCLUDED.tags,
      score = EXCLUDED.score, source_id = EXCLUDED.source_id, channel = EXCLUDED.channel, first_party = EXCLUDED.first_party,
      url = EXCLUDED.url, published_at = EXCLUDED.published_at, discovered_at = EXCLUDED.discovered_at,
      timeline_at = EXCLUDED.timeline_at, backfill = EXCLUDED.backfill, selected_ready_at = EXCLUDED.selected_ready_at,
      visible_after = EXCLUDED.visible_after, body_mode = EXCLUDED.body_mode, suppress_original = EXCLUDED.suppress_original, stripped_images = EXCLUDED.stripped_images, syndicate = EXCLUDED.syndicate,
      indexable = EXCLUDED.indexable, story_id = EXCLUDED.story_id, fact_id = EXCLUDED.fact_id,
      search_text = EXCLUDED.search_text, sort_at = EXCLUDED.sort_at, updated_at = now()
    WHERE (publications.analysis_id, publications.revision, publications.visibility, publications.eligible,
        publications.selected, publications.selection_candidate, publications.title, publications.original_title, publications.summary,
        publications.reason, publications.category, publications.tags, publications.score,
        publications.source_id, publications.channel, publications.first_party, publications.url,
        publications.published_at, publications.discovered_at, publications.timeline_at, publications.backfill,
        publications.selected_ready_at, publications.visible_after, publications.body_mode, publications.suppress_original, publications.stripped_images, publications.syndicate,
        publications.indexable, publications.story_id, publications.fact_id, publications.search_text,
        publications.sort_at)
      IS DISTINCT FROM (EXCLUDED.analysis_id, EXCLUDED.revision, EXCLUDED.visibility, EXCLUDED.eligible,
        EXCLUDED.selected, EXCLUDED.selection_candidate, EXCLUDED.title, EXCLUDED.original_title, EXCLUDED.summary,
        EXCLUDED.reason, EXCLUDED.category, EXCLUDED.tags, EXCLUDED.score,
        EXCLUDED.source_id, EXCLUDED.channel, EXCLUDED.first_party, EXCLUDED.url,
        EXCLUDED.published_at, EXCLUDED.discovered_at, EXCLUDED.timeline_at, EXCLUDED.backfill,
        EXCLUDED.selected_ready_at, EXCLUDED.visible_after, EXCLUDED.body_mode, EXCLUDED.suppress_original, EXCLUDED.stripped_images, EXCLUDED.syndicate,
        EXCLUDED.indexable, EXCLUDED.story_id, EXCLUDED.fact_id, EXCLUDED.search_text,
        EXCLUDED.sort_at)`;

  // The pool search row follows eligibility; its body part only covers full text the site may show.
  if (eligible) {
    const body = bodyMode === "full" ? (article.body_text ?? "").slice(0, 12000).toLowerCase() : "";
    const poolChanged = await tx`INSERT INTO pool_search (article_id, direct, body) VALUES (${articleId}, ${searchText}, ${body})
             ON CONFLICT (article_id) DO UPDATE SET direct = EXCLUDED.direct, body = EXCLUDED.body
             WHERE pool_search.direct IS DISTINCT FROM EXCLUDED.direct OR pool_search.body IS DISTINCT FROM EXCLUDED.body`;
    if (poolChanged.count > 0 && !changed) {
      await tx`UPDATE publications SET updated_at = now() WHERE article_id = ${articleId}`;
    }
  } else {
    const poolDeleted = await tx`DELETE FROM pool_search WHERE article_id = ${articleId}`;
    if (poolDeleted.count > 0 && !changed) {
      await tx`UPDATE publications SET updated_at = now() WHERE article_id = ${articleId}`;
    }
  }

  // Content-group push: once, for an item that arrives live and becomes selected (never for imports,
  // backfill or stale-on-discovery material).
  if (!recoveryGroup && selected && !previous?.selected && !options.releasedAt && !article.backfill && visibility === "public") {
    await enqueue(QUEUES.notifySelected, { articleId }, { singletonKey: `selected:${articleId}`, startAfter: new Date(now.getTime() + 5_000) }, tx);
    // Prepare its images alongside the newly confirmed selection.
    if (!suppressOriginal) await enqueue(QUEUES.prepareMedia, { articleId }, { singletonKey: `media:${articleId}` }, tx);
  }

  // Seats of the fact this article reports (and of the one it left), then its place in the sync ledger.
  let ledger = await settleSeats(tx, membership?.fact_id ?? null, articleId, now, scope);
  if (previous?.fact_id && previous.fact_id !== membership?.fact_id) await settleSeats(tx, previous.fact_id, null, now);
  ledger = (await syncLedger(tx, articleId, now, scope)) ?? ledger;

  // Origin-side media revocation follows what public pages show: a 30-day signed /api/img-proxy URL stops
  // answering at origin once no public article shows its image, and answers again when one does.
  const shownState = { participation_mode: source.participation_mode, visibility, suppress_original: suppressOriginal, body_mode: bodyMode, channel, stripped_images: strippedImages };
  const shown = showsMedia(shownState) ? shownMediaUrls(shownState, await articleMedia(tx, articleId)) : [];
  if (recoveryGroup && !(await recoveryMediaUnchanged(tx, articleId, shown, !previous))) {
    throw new RecoveryGroupRejected("media display or revocation conflict");
  }
  if (!scope) await recordShownMedia(tx, articleId, shown, now.getTime());

  // Selective stripping (an unverified image) purges this article's pages and feeds at once.
  const prevStrippedSet = new Set(previous?.stripped_images ?? []);
  const hiddenBefore = !!previous && (previous.visibility !== "public" || previous.suppress_original);
  const showsPostBefore = !!previous && !hiddenBefore && showsPost({ channel: previous.channel, body_mode: previous.body_mode, suppress_original: previous.suppress_original });
  const newlyStripped = !!previous && !hiddenBefore && (previous.body_mode === "full" || showsPostBefore)
    ? strippedImages.filter((u) => /^https?:\/\//i.test(u) && !prevStrippedSet.has(u))
    : [];
  const wasPublic = !!previous && previous.visibility !== "withdrawn" && previous.eligible;
  const reduced =
    wasPublic &&
    (visibility === "withdrawn" || !eligible ||
      (previous!.visibility === "public" && visibility !== "public") ||
      (previous!.selected && !selected) ||
      (previous!.body_mode === "full" && bodyMode !== "full") ||
      (!previous!.suppress_original && suppressOriginal) ||
      newlyStripped.length > 0);
  const previousTopicSlugs = previous?.tags?.length
    ? matchTopicSlugs({ title: previous.title ?? "", originalTitle: previous.original_title, tags: previous.tags })
    : [];
  return {
    result: { articleId, changed, changeKind, selected, visibility, visibleAfter, publicTitle: next.title, publicSummary: summary, ledger, reduced },
    existed: !!previous,
    previousStoryId: previous?.story_id ?? null,
    previousTopicSlugs,
    sourceMode: source.participation_mode,
    entersPublicLists: source.participation_mode === "editorial" && visibility === "public" && eligible,
    previousEligible: previous?.eligible ?? false,
    previousVisibility: previous?.visibility ?? null,
  };
}

/**
 * An editor's search-index decision: marking indexes the page; unmarking excludes it, so a
 * selected page is not indexed again automatically. The decision and projection commit with the audit.
 */
export async function setSeoDecision(tx: Tx, articleId: string, indexed: boolean): Promise<PublishResult | null> {
  await tx`UPDATE publications SET seo_indexed_at = CASE WHEN ${indexed} THEN coalesce(seo_indexed_at, now()) ELSE NULL END,
              seo_excluded_at = CASE WHEN ${indexed} THEN NULL ELSE now() END, updated_at = now() WHERE article_id = ${articleId}`;
  return publishArticleTx(tx, articleId);
}

/**
 * Re-derives every published article of one source (after its participation, licences, tier or name
 * changed) without calling models. Runs in the worker; progress goes to the callback.
 */
export async function republishSource(sourceId: string, onProgress?: (done: number, total: number) => Promise<void>): Promise<{ total: number; changed: number; reduced: number }> {
  const { total } = one(await sql<{ total: number }[]>`SELECT count(*)::int AS total FROM publications WHERE source_id = ${sourceId}`);
  let after = "";
  let done = 0;
  let changed = 0;
  let reduced = 0;
  for (;;) {
    const batch = await sql<{ article_id: string; body_mode: string }[]>`
      SELECT article_id, body_mode FROM publications WHERE source_id = ${sourceId} AND article_id > ${after} ORDER BY article_id LIMIT 500`;
    if (batch.length === 0) break;
    const batchNow = new Date();
    const [source] = await sql<Pick<SourceFacts, "participation_mode" | "kind" | "site_fulltext">[]>`
      SELECT participation_mode, kind, site_fulltext FROM sources WHERE id = ${sourceId}`;
    // Pre-revoke, in one transaction and notification, what this batch's articles stop showing (and no
    // other article shows) before their own commits, so media processes never serve it in between.
    if (source && (source.participation_mode !== "editorial" || !source.site_fulltext)) {
      const nonEditorial = source.participation_mode !== "editorial";
      const targetIds = nonEditorial
        ? batch.map((b) => b.article_id)
        : batch.filter((b) => b.body_mode === "full").map((b) => b.article_id);
      let stopping = await mediaShownBy(targetIds);
      // Without full-text rights an X item still shows its post where pages show posts.
      if (!nonEditorial && stopping.length > 0 && showsPost({ channel: "x", body_mode: "summary", suppress_original: false })) {
        const posts = await sql<{ x_post: ArticleMediaFields["x_post"] }[]>`
          SELECT x_post FROM articles WHERE id = ANY(${targetIds}::text[]) AND x_post IS NOT NULL`;
        const kept = new Set(posts.flatMap((p) => extractArticleRawMediaUrls({ x_post: p.x_post })));
        stopping = stopping.filter((u) => !kept.has(u));
      }
      if (stopping.length > 0) await sql.begin((tx) => stopShowingMedia(tx, targetIds, stopping, batchNow.getTime()));
    }
    for (const { article_id } of batch) {
      // Stopping mid-way is safe: the job is retried after the restart and re-derives from the start.
      if (shutdownSignal.signal.aborted) throw new Error("worker is stopping; republish resumes after restart");
      // The source job refreshes all its exits once when the batch is complete.
      const published = await sql.begin(tx => writePublication(tx, article_id, { now: batchNow }));
      if (published?.result.changed) changed += 1;
      if (published?.result.reduced) reduced += 1;
    }
    done += batch.length;
    after = batch[batch.length - 1]!.article_id;
    await onProgress?.(done, total);
  }
  return { total, changed, reduced };
}
