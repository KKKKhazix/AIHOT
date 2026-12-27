// Public read layer, item level. Every exit (site API, v1, RSS, MCP, sitemap) reads
// items through these columns and views; which rows are public is decided by scope.ts.
import { CATEGORY_KEYS, toPublicApiCategory, type CategoryKey, type ChannelKey, type PublicApiCategoryKey } from "@aihot/contracts/taxonomy";
import { STORY_INDEX_MIN_SOURCES, type FeedItemSummary, type ItemSummary, type MediaView, type XPostView } from "@aihot/contracts/site";
import { itemUrl } from "./links.ts";
import { POLICY, SITE } from "@aihot/site";
import { sql, type Db } from "../db.ts";
import { isChineseText } from "../lib/text.ts";
import { isEmptyOrLinkOnly, quotedTweetIdSql, withXArticle } from "../content/posts.ts";
import { filterMediaItems, proxiedImage, proxiedImageSet } from "../media/imgproxy.ts";
import { IMAGE_WIDTHS } from "../media/renditions.ts";
import { sourceOwnsPost } from "../sources/account.ts";
import { displayTags, publicSourceName } from "./rules.ts";
import { foldableSelectionCondition, seatedCondition, storyReportCondition } from "./scope.ts";

export interface ItemRow {
  id: string;
  title: string;
  original_title: string | null;
  summary: string | null;
  reason: string | null;
  category: string | null;
  tags: string[];
  score: number | null;
  selected: boolean;
  channel: "news" | "x";
  url: string;
  published_at: Date | null;
  discovered_at: Date;
  timeline_at: Date;
  /** Holds its fact's selected seat (publish.ts settleSeats). */
  seat: boolean;
  visibility: string;
  body_mode: "full" | "summary";
  suppress_original?: boolean;
  stripped_images?: string[];
  indexable: boolean;
  fact_id: number | null;
  source_id: string;
  source_name: string;
  /** Participation mode of the source now (editorial, hot_signal, isolated). */
  source_mode: string;
  x_post: Record<string, any> | null;
  /** Saved long article, projected only where the publication allows full text; lists leave out its page HTML. */
  x_article: { title?: string; text?: string; html?: string | null } | null;
  /** Current source icon only when that account is this post's author. */
  author_avatar_url?: string | null;
  author: string | null;
  language: string | null;
  story_public_id: string | null;
  story_title: string | null;
  zh_text: string | null;
  /** Chinese translation of the post an X post quotes. */
  quoted_zh: string | null;
}

/** A restored selection can have a later release gate. Its first published copy keeps its date. */
export const FIRST_SELECTION_DATE = sql`CASE WHEN p.selected AND p.visible_after IS NOT NULL THEN
  least(p.visible_after, (SELECT changed_at FROM selected_ledger WHERE article_id = p.article_id AND op = 'upsert' ORDER BY seq LIMIT 1))
END`;

/** The article fields shared by the website, API, Agent tools and both RSS formats. */
export const PUBLIC_ITEM_COLUMNS = sql`p.article_id AS id, p.title, p.summary, p.url, p.category, p.published_at, s.name AS source_name`;

/** First usable picture in article order for report and hot-story covers. */
export const COVER_IMAGE_JOIN = sql`CROSS JOIN LATERAL (
  SELECT m FROM jsonb_array_elements(coalesce(a.media, '[]'::jsonb)) m
  WHERE m->>'kind' = 'image' AND coalesce((m->>'width')::numeric, 800) >= 480
    AND coalesce(m->>'url', '') ~* '^https?://'
    AND NOT (btrim(m->>'url') = ANY(p.stripped_images))
  LIMIT 1
) img`;

/** Columns every item listing selects. Internal judgement details never leave this layer. */
export const ITEM_COLUMNS = sql`
  ${PUBLIC_ITEM_COLUMNS}, p.original_title, p.reason, p.tags, p.score,
  p.selected, p.seat, p.channel, p.discovered_at, p.timeline_at, p.visibility,
  p.body_mode, p.suppress_original, p.stripped_images, p.indexable, p.fact_id, s.id AS source_id, s.participation_mode AS source_mode,
  CASE WHEN NOT p.suppress_original THEN a.x_post END AS x_post,
  CASE WHEN p.body_mode = 'full' THEN a.x_article - 'html' END AS x_article,
  a.author, a.language,
  CASE WHEN NOT p.suppress_original AND s.kind = 'x_search' AND ${sourceOwnsPost(sql`s.config`, sql`a.x_post`)} THEN s.icon_url END AS author_avatar_url,
  st.public_id::text AS story_public_id, st.title AS story_title,
  CASE WHEN p.channel = 'x' AND NOT p.suppress_original THEN tr.body_text END AS zh_text,
  CASE WHEN NOT p.suppress_original THEN qt.text_zh END AS quoted_zh`;

/** Public API listings never render article bodies, X media or story metadata. */
export type ApiItemRow = Pick<ItemRow, "id" | "title" | "original_title" | "summary" | "source_name" | "url" | "published_at" | "discovered_at" | "category" | "score" | "selected" | "reason">;
/** `selected` is the machine meaning: the report holds its fact's selected seat (scope.ts seatedCondition). */
export const API_ITEM_COLUMNS = sql`
  ${PUBLIC_ITEM_COLUMNS}, p.original_title, p.discovered_at, p.score, (p.selected AND p.seat) AS selected, p.reason`;
export interface V1ItemPayload {
  id: string;
  title: string;
  originalTitle: string | null;
  summary: string | null;
  source: { name: string };
  links: { aihot: string; original: string };
  publishedAt: string | null;
  discoveredAt: string;
  category: string | null;
  score: number | null;
  selected: boolean;
  reason: string | null;
  attribution: { name: string; url: string };
}

export function rowToV1(p: ApiItemRow): V1ItemPayload {
  const aihot = itemUrl(p.id);
  return {
    id: p.id,
    title: p.title,
    originalTitle: p.original_title,
    summary: p.summary,
    source: { name: p.source_name },
    links: { aihot, original: p.url },
    publishedAt: p.published_at ? p.published_at.toISOString() : null,
    discoveredAt: p.discovered_at.toISOString(),
    category: toPublicApiCategory(p.category),
    score: p.score === null ? null : Math.round(Number(p.score)),
    selected: p.selected,
    reason: p.selected ? p.reason : null,
    attribution: { name: SITE.name, url: aihot },
  };
}

export const API_ITEM_FROM = sql`FROM publications p JOIN sources s ON s.id = p.source_id`;

/** A translation of an older revision is left out: the original changed after it (the worker translates it again). */
export const ITEM_FROM = sql`
  FROM publications p
  JOIN sources s ON s.id = p.source_id
  JOIN articles a ON a.id = p.article_id
  LEFT JOIN stories st ON st.id = p.story_id AND st.merged_into IS NULL
  LEFT JOIN translations tr ON tr.article_id = p.article_id AND tr.lang = 'zh' AND tr.revision >= a.revision
  LEFT JOIN quote_translations qt ON p.channel = 'x' AND qt.tweet_id = ${quotedTweetIdSql()}`;

export function channelCondition(channel: ChannelKey | null | undefined) {
  if (!channel || channel === "all") return sql``;
  if (channel === "firstParty") return sql`AND p.source_id IN (SELECT id FROM sources WHERE tier = 'T1')`;
  return sql`AND p.channel = ${channel}`;
}

/** The website's filter: one of its own categories. */
export function categoryCondition(category: CategoryKey | null | undefined) {
  if (!category) return sql``;
  return sql`AND p.category = ${category}`;
}

/** The public API's, RSS's and MCP's filter: every category the site publishes as this one (PUBLIC_CATEGORIES). */
export function publicCategoryCondition(category: PublicApiCategoryKey | null | undefined) {
  if (!category) return sql``;
  return sql`AND p.category IN ${sql(CATEGORY_KEYS.filter((k) => toPublicApiCategory(k) === category))}`;
}

export function tagCondition(tag: string | null | undefined) {
  if (!tag) return sql``;
  return sql`AND p.tags @> ${[tag]}::text[]`;
}

function mediaView(m: Record<string, any>, mode: "card" | "thumb" | "full" = "thumb", responsive = false): MediaView | null {
  const detail = mode === "full" && responsive;
  const url = proxiedImage(m.url, detail ? "reading" : mode);
  if (!url) return null;
  const srcSet = responsive && !detail ? proxiedImageSet(m.poster ?? m.url, "card") : null;
  return {
    kind: m.kind === "video" ? "video" : "image",
    url,
    ...(responsive ? { fullUrl: proxiedImage(m.url, "full")! } : {}),
    ...(srcSet ? { srcSet } : {}),
    width: typeof m.width === "number" ? m.width : null,
    height: typeof m.height === "number" ? m.height : null,
    alt: m.alt ?? null,
    poster: m.poster ? proxiedImage(m.poster, mode === "card" ? "card" : "thumb") : null,
  };
}

export function xView(row: Pick<ItemRow, "x_post" | "zh_text"> & Partial<Pick<ItemRow, "quoted_zh" | "author_avatar_url" | "x_article" | "stripped_images">>, compact = false, responsive = compact): XPostView | null {
  const x = withXArticle(row.x_post, row.x_article ?? null);
  if (!x) return null;
  const quoted = x.quoted && typeof x.quoted === "object"
    ? {
      authorName: String(x.quoted.authorName ?? ""), handle: String(x.quoted.handle ?? ""), text: String(x.quoted.text ?? ""), url: String(x.quoted.url ?? ""),
      translation: !isEmptyOrLinkOnly(String(x.quoted.text ?? "")) && row.quoted_zh && row.quoted_zh.trim() !== String(x.quoted.text ?? "").trim() ? row.quoted_zh : null,
    }
    : null;
  const media = filterMediaItems((x.media ?? []) as Array<Record<string, any>>, row.stripped_images)
    .map((raw) => ({ raw, view: mediaView(raw, compact || !responsive ? "thumb" : "full", responsive) }))
    .filter((entry): entry is { raw: Record<string, any>; view: MediaView } => entry.view !== null);
  const avatarUrl = row.author_avatar_url ?? x.avatarUrl;
  const avatarSrcSet = responsive ? proxiedImageSet(avatarUrl, "avatar") : null;
  return {
    authorName: String(x.authorName ?? x.handle ?? ""),
    handle: String(x.handle ?? ""),
    avatarUrl: proxiedImage(avatarUrl, "avatar"),
    ...(avatarSrcSet ? { avatarSrcSet } : {}),
    text: String(x.text ?? ""),
    // Stored X translations cover the post alone. Never label that introduction as the whole long article.
    translation: !row.x_article?.text && !isEmptyOrLinkOnly(String(x.text ?? "")) && row.zh_text && row.zh_text.trim() !== String(x.text ?? "").trim() ? row.zh_text : null,
    quoted,
    article: !!row.x_article?.text,
    // A multi-image list grid is 112 CSS px wide; one image can be 240 px. Keep 3x pixels for both.
    // Article grid tiles are at most ~380 CSS px. Reuse the existing 720px feed thumbnail for
    // still photos, without advertising a second URL to bulk readers. Single images, animations
    // and unknown formats keep the reading rendition. Zoom always gets the full image.
    media: media.map(({ raw, view }) => {
      if (media.length === 1) return view;
      if (compact) return mediaView(raw, "card", responsive)!;
      if (!responsive || view.poster || view.kind !== "image" || !view.width || view.width <= IMAGE_WIDTHS.thumb
        || !/[.]jpe?g(?:[?#]|$)/i.test(raw.url)) return view;
      return { ...view, url: proxiedImage(raw.url, "thumb")! };
    }),
  };
}

/**
 * Whether pages show an X post's own text and media. A site that counts them as full text shows them
 * only where the source allows full text, as it does an article's body.
 */
export function showsPost(row: { channel: string; body_mode: string; suppress_original?: boolean }): boolean {
  return row.channel === "x" && !row.suppress_original && (!POLICY.xPostIsFullText || row.body_mode === "full");
}

/** A page's own text shorter than this is one standard post's worth (280 characters) or less. */
export const THIN_PAGE_CHARS = 300;

/**
 * A thin article page, over ITEM_FROM: its own text, as the page shows it (the post with its long article
 * where pages show posts, else the full text), runs under THIN_PAGE_CHARS, so the page says no more than its
 * summary (about 150 characters) already does. Google is asked not to index such a page (googlebot noindex)
 * and the sitemap leaves it out, so Google's fetches go to events, reports and full articles. Every other
 * engine indexes it as `indexable` says, and change notifications keep it. A page an editor marked for
 * indexing is never thin. Counted on the article itself, never its translation, so a translation arriving
 * later does not flip the decision.
 */
export function thinPageCondition() {
  const post = POLICY.xPostIsFullText
    ? sql`p.channel = 'x' AND p.body_mode = 'full'`
    : sql`p.channel = 'x' AND NOT p.suppress_original`;
  return sql`(p.seo_indexed_at IS NULL AND CASE
    WHEN ${post} THEN char_length(CASE WHEN a.x_post IS NULL THEN coalesce(a.body_text, '') ELSE coalesce(a.x_post->>'text', '') END)
      + CASE WHEN p.body_mode = 'full' THEN char_length(coalesce(a.x_article->>'text', '')) ELSE 0 END
    WHEN p.body_mode = 'full' AND a.body_html IS NOT NULL THEN char_length(coalesce(a.body_text, ''))
    ELSE 0 END < ${THIN_PAGE_CHARS})`;
}

/** The article's own event (`st`, over ITEM_FROM) is covered by STORY_INDEX_MIN_SOURCES distinct public sources or more. */
export function storyIndexableCondition(now: Date) {
  return sql`(st.id IS NOT NULL AND (
    SELECT count(DISTINCT p.source_id) FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
    JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = st.id AND ${storyReportCondition(now)}) >= ${STORY_INDEX_MIN_SOURCES})`;
}

/**
 * The article's own event (`st`, over ITEM_FROM) is covered by STORY_INDEX_MIN_SOURCES distinct public sources
 * or more, so the event page stands for them in search. As with a thin page, Google is asked not to index the
 * article (googlebot noindex) and the sitemap leaves it out; every other engine indexes it as `indexable`
 * says, and change notifications keep it. A page an editor marked for indexing stays. The sources are counted
 * as the event page counts them; inside the count, `p` and `s` are the event's reports, not the article.
 */
export function eventPageCondition(now: Date) {
  return sql`(p.seo_indexed_at IS NULL AND ${storyIndexableCondition(now)})`;
}

/** The shared public article; its X post is added as each answer shows it. */
export function toItemSummary(row: ItemRow): ItemSummary {
  return {
    id: row.id,
    title: row.title,
    originalTitle: row.original_title,
    summary: row.summary,
    reason: row.selected ? row.reason : null,
    source: { id: row.source_id, name: publicSourceName(row.source_name) },
    links: { original: row.url },
    publishedAt: row.published_at?.toISOString() ?? null,
    discoveredAt: row.discovered_at.toISOString(),
    timelineAt: row.timeline_at.toISOString(),
    category: (row.category as CategoryKey | null) ?? null,
    tags: displayTags(row.tags),
    score: row.score === null ? null : Math.round(Number(row.score)),
    selected: row.selected,
    channel: row.channel,
    story: row.story_public_id ? { publicId: row.story_public_id, title: row.story_title ?? "" } : null,
  };
}

/** Project the shared public article into the exact fields a site card renders. */
export function toFeedItemSummary(row: ItemRow): FeedItemSummary {
  const item = toItemSummary(row);
  const x = showsPost(row) ? xView(row, true) : null;
  return {
    id: item.id, title: item.title, summary: item.summary ?? (x?.text || null), reason: item.reason,
    source: item.source, publishedAt: item.publishedAt, timelineAt: item.timelineAt,
    category: item.category, tags: item.tags, score: item.score, selected: item.selected, channel: item.channel,
    x: x ? {
      authorName: x.authorName, handle: x.handle, avatarUrl: x.avatarUrl,
      ...(x.avatarSrcSet ? { avatarSrcSet: x.avatarSrcSet } : {}), media: x.media, article: x.article,
      quoted: x.quoted ? { authorName: x.quoted.authorName, handle: x.quoted.handle, text: x.quoted.text, translation: x.quoted.translation } : null,
    } : null,
  };
}

/**
 * Every exit uses the same language decision as writing and translation.
 */
export function isChineseBody(a: { language?: string | null; body_text?: string | null }): boolean {
  return isChineseText(a.body_text ?? "", a.language);
}

/**
 * Whether an article's shown body is written in Chinese and therefore stripped on the English
 * item page (matching detail.ts + english.ts `bodyLanguage === "zh"`).
 */
export function isChineseOriginItem(row: {
  channel: string;
  body_mode: string;
  suppress_original?: boolean;
  language?: string | null;
  body_text?: string | null;
  body_html?: string | null;
  has_body_html?: boolean;
  x_post?: Record<string, any> | null;
  x_article?: { text?: string; html?: string | null } | null;
  x_article_html?: string | null;
  has_x_article_html?: boolean;
  zh_text?: string | null;
}): boolean {
  if (showsPost(row)) {
    const hasXArticleHtml = row.has_x_article_html ?? (!!row.x_article_html || !!row.x_article?.html);
    if (hasXArticleHtml) {
      return isChineseText(row.x_article?.text ?? "", row.language);
    }
    const text = String(row.x_post?.text ?? row.body_text ?? "");
    const written = row.x_article?.text ?? text;
    const hasTranslation = !row.x_article?.text && !isEmptyOrLinkOnly(text) && !!row.zh_text && row.zh_text.trim() !== text.trim();
    return !hasTranslation && !!written.trim() && isChineseText(written, row.language);
  }
  const hasBodyHtml = row.has_body_html ?? !!row.body_html;
  if (row.body_mode === "full" && hasBodyHtml) {
    return isChineseBody(row);
  }
  return false;
}

/** The complete Chinese translation an export (Markdown, full RSS) carries; a page also shows a partial one. */
export function exportTranslation(a: { language?: string | null; body_text?: string | null; tr_html?: string | null; tr_complete?: boolean | null }): string | null {
  return !isChineseBody(a) && a.tr_html && a.tr_complete ? a.tr_html : null;
}

/**
 * For listed rows that are selected but yield their fact's seat: the report holding it, by row id.
 * (The home timeline folds these into reading groups; flat lists say which report stands for them.)
 */
export async function seatHolders(rows: ItemRow[], now: Date, db: Db = sql): Promise<Map<string, { id: string; title: string }>> {
  const yielding = rows.filter((r) => r.selected && !r.seat && r.fact_id !== null);
  if (!yielding.length) return new Map();
  const holders = await db<{ fact_id: number; id: string; title: string }[]>`
    SELECT p.fact_id, p.article_id AS id, p.title FROM publications p
    WHERE p.fact_id IN ${db([...new Set(yielding.map((r) => r.fact_id!))])} AND ${seatedCondition(now)} AND ${foldableSelectionCondition()}`;
  const byFact = new Map(holders.map((h) => [Number(h.fact_id), { id: h.id, title: h.title }]));
  return new Map(yielding.flatMap((r) => (byFact.has(Number(r.fact_id)) ? [[r.id, byFact.get(Number(r.fact_id))!] as const] : [])));
}
