// X accounts via SocialData search, newest first. Verified publishers include their own thread
// continuations; other replies stay excluded. Plain accounts share length-bounded search shards.
import { marked } from "marked";
import { searchTweets, tweetMedia, tweetText, type SdArticle, type SdArticleImage, type SdTweet } from "../providers/socialdata.ts";
import { shownAddress } from "@aihot/contracts/addresses";
import { escHtml, sanitizeBody } from "../content/sanitize.ts";
import { X_ARTICLE_LINK } from "../content/posts.ts";
import { ProviderRejectedError } from "../providers/receipts.ts";
import type { XPostData } from "../content/materials.ts";
import { sha256 } from "../lib/ids.ts";
import { isXVideoUrl } from "../lib/video-url.ts";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";
import { xHandle } from "./account.ts";
import { wantsUnfilteredX } from "./uses.ts";

function avatar(url: string | undefined): string | null {
  // Larger avatar than the default 48px thumbnail.
  return url ? url.replace("_normal.", "_bigger.") : null;
}

export function toXPost(t: SdTweet): XPostData {
  const q = t.quoted_status ?? null;
  return {
    tweetId: t.id_str,
    ...(t.user.id_str ? { authorUserId: t.user.id_str } : {}),
    authorName: t.user.name,
    handle: t.user.screen_name,
    avatarUrl: avatar(t.user.profile_image_url_https),
    text: tweetText(t),
    lang: t.lang ?? null,
    replyTo: t.in_reply_to_status_id_str ?? null,
    media: tweetMedia(t),
    quoted: q
      ? {
        ...(q.id_str ? { tweetId: q.id_str } : {}),
        ...(q.user.id_str ? { authorUserId: q.user.id_str } : {}),
        authorName: q.user.name, handle: q.user.screen_name, text: tweetText(q), url: `https://x.com/${q.user.screen_name}/status/${q.id_str}`, media: tweetMedia(q),
      }
      : null,
  };
}


/** The post links an X Article (long-form text posted on X): its body is fetched before judging. */
export function linksXArticle(text: string | null | undefined): boolean {
  return new RegExp(X_ARTICLE_LINK.source, "i").test(text ?? "");
}

/** Nothing but the article's link: without the article there is nothing to judge (under 30 characters left). */
export function onlyXArticleLink(text: string | null | undefined): boolean {
  return linksXArticle(text) && (text ?? "").replace(X_ARTICLE_LINK, "").trim().length < 30;
}

/**
 * An X Article as plain text with Markdown-like headings, quotes and list marks, for judging and writing
 * (media blocks are left out), and as the page shows it (`html`, xArticleHtml).
 */
export function xArticleText(article: SdArticle, postUrl: string): { title: string; text: string; html: string | null } | null {
  const lines: string[] = [];
  for (const b of article.content_state?.blocks ?? []) {
    const text = (b.text ?? "").trim();
    if (!text || b.type === "atomic") continue;
    const mark = { "header-one": "# ", "header-two": "## ", "header-three": "### ", blockquote: "> ", "unordered-list-item": "- ", "ordered-list-item": "1. " }[b.type ?? ""] ?? "";
    lines.push(mark + text);
  }
  const text = lines.join("\n\n").trim();
  return text ? { title: (article.title ?? "").trim(), text, html: xArticleHtml(article, postUrl) } : null;
}

type ArticleBlock = NonNullable<NonNullable<SdArticle["content_state"]>["blocks"]>[number];
type ArticleEntity = { type?: string; data?: any };

const STYLE_TAGS: Record<string, string> = { Bold: "strong", Italic: "em", Strikethrough: "del" };
const HEADING_TAGS: Record<string, string> = { "header-one": "h2", "header-two": "h3", "header-three": "h4" };

/** A block's words with its bold, italic and struck-through ranges and its links (ranges count characters). */
function articleInline(block: ArticleBlock, entities: Map<string, ArticleEntity>): string {
  const chars = Array.from(block.text ?? "");
  const marks = chars.map(() => ({ tags: [] as string[], href: null as string | null }));
  for (const r of block.inlineStyleRanges ?? []) {
    const tag = STYLE_TAGS[r.style ?? ""];
    for (let i = Math.max(0, r.offset); tag && i < Math.min(chars.length, r.offset + r.length); i++) if (!marks[i]!.tags.includes(tag)) marks[i]!.tags.push(tag);
  }
  for (const r of block.entityRanges ?? []) {
    const entity = entities.get(String(r.key));
    const url = entity?.type === "LINK" ? entity.data?.url : null;
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) continue;
    for (let i = Math.max(0, r.offset); i < Math.min(chars.length, r.offset + r.length); i++) marks[i]!.href = url;
  }
  const styled = (from: number, to: number) => {
    let out = "";
    for (let i = from; i < to;) {
      const key = [...marks[i]!.tags].sort().join();
      let j = i + 1;
      while (j < to && [...marks[j]!.tags].sort().join() === key) j++;
      let text = escHtml(chars.slice(i, j).join("")).replace(/\n/g, "<br>");
      for (const tag of ["del", "em", "strong"]) if (marks[i]!.tags.includes(tag)) text = `<${tag}>${text}</${tag}>`;
      out += text;
      i = j;
    }
    return out;
  };
  let html = "";
  for (let i = 0; i < chars.length;) {
    let j = i + 1;
    while (j < chars.length && marks[j]!.href === marks[i]!.href) j++;
    html += marks[i]!.href ? `<a href="${escHtml(marks[i]!.href!)}">${styled(i, j)}</a>` : styled(i, j);
    i = j;
  }
  return html;
}

/**
 * An X Article as its page shows it, from the blocks X sent: the cover, headings, paragraphs with their
 * emphasis and links, lists, quotes, pictures, dividers, tables and code (MARKDOWN blocks), and embedded
 * posts as links. Inline videos keep a playable X rendition when supplied, with the original post as a fallback.
 */
export function xArticleHtml(article: SdArticle, postUrl: string): string | null {
  const blocks = article.content_state?.blocks ?? [];
  const map = article.content_state?.entityMap ?? [];
  const entities = new Map<string, ArticleEntity>(Array.isArray(map) ? map.map((e) => [String(e.key), e.value]) : Object.entries(map));
  const media = new Map((article.media_entities ?? []).map((m) => [String(m.media_id), m.media_info]));
  const size = (image: SdArticleImage | undefined) => image?.original_img_width && image.original_img_height
    ? ` width="${image.original_img_width}" height="${image.original_img_height}"` : "";
  const picture = (image: SdArticleImage | undefined) => image?.original_img_url
    ? `<img src="${escHtml(image.original_img_url)}"${size(image)} alt="">` : "";
  const original = escHtml(postUrl);
  const parts: string[] = [];
  if (article.cover_url) parts.push(`<figure>${picture({ original_img_url: article.cover_url })}</figure>`);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const type = block.type ?? "unstyled";
    if (type === "unordered-list-item" || type === "ordered-list-item") {
      const items: string[] = [];
      for (; i < blocks.length && blocks[i]!.type === type; i++) if ((blocks[i]!.text ?? "").trim()) items.push(`<li>${articleInline(blocks[i]!, entities)}</li>`);
      i--;
      const tag = type === "ordered-list-item" ? "ol" : "ul";
      if (items.length) parts.push(`<${tag}>${items.join("")}</${tag}>`);
    } else if (type === "atomic") {
      for (const range of block.entityRanges ?? []) {
        const entity = entities.get(String(range.key));
        if (entity?.type === "MEDIA") {
          for (const item of entity.data?.mediaItems ?? []) {
            const info = media.get(String(item?.mediaId));
            if (info?.original_img_url) {
              parts.push(`<figure>${picture(info)}</figure>`);
            } else if (info?.preview_image || info?.variants?.length) {
              // The 832 kb/s rendition of the reported demos was 724px wide, close to the reading column.
              const mp4 = (info.variants ?? []).filter((v) => v.content_type === "video/mp4" && typeof v.url === "string" && isXVideoUrl(v.url))
                .sort((a, b) => (a.bit_rate ?? 0) - (b.bit_rate ?? 0));
              const src = (mp4.findLast((v) => (v.bit_rate ?? 0) <= 832_000) ?? mp4[0])?.url;
              const preview = info.preview_image;
              const poster = preview?.original_img_url ? ` poster="${escHtml(preview.original_img_url)}"` : "";
              const label = "在 X 查看原视频";
              parts.push(src
                ? `<figure><video src="${escHtml(src)}"${poster}${size(preview)}></video><a href="${original}">${label}</a></figure>`
                : `<figure><a href="${original}">${picture(preview)}${label}</a></figure>`);
            }
          }
        } else if (entity?.type === "DIVIDER") {
          parts.push("<hr>");
        } else if (entity?.type === "TWEET" && /^\d+$/.test(String(entity.data?.tweetId ?? ""))) {
          const url = `https://x.com/i/status/${entity.data.tweetId}`;
          parts.push(`<p><a href="${url}">${escHtml(shownAddress(url))}</a></p>`);
        } else if (entity?.type === "MARKDOWN" && typeof entity.data?.markdown === "string") {
          parts.push(marked.parse(entity.data.markdown, { async: false, gfm: true }));
        }
      }
    } else if ((block.text ?? "").trim()) {
      const words = articleInline(block, entities);
      const heading = HEADING_TAGS[type];
      parts.push(heading ? `<${heading}>${words}</${heading}>` : type === "blockquote" ? `<blockquote><p>${words}</p></blockquote>` : `<p>${words}</p>`);
    }
  }
  return sanitizeBody(parts.join("")) || null;
}

export function tweetToCandidate(t: SdTweet): Candidate {
  const post = toXPost(t);
  const firstLine = post.text.split("\n").find((l) => l.trim()) ?? post.text;
  return {
    url: `https://x.com/${t.user.screen_name}/status/${t.id_str}`,
    identityKey: `x:${t.id_str}`,
    title: firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine,
    author: t.user.screen_name,
    language: t.lang ?? null,
    publishedAt: new Date(t.tweet_created_at),
    bodyText: [post.text, post.quoted ? `\n\n【引用 @${post.quoted.handle}】${post.quoted.text}` : ""].join("").trim(),
    // A linked X Article is the post's real body: extraction fetches it (jobs/content.ts route).
    bodyStatus: linksXArticle(post.text) ? "pending" : "ok",
    xPost: post,
    media: post.media ?? [],
    raw: { favorite: t.favorite_count ?? null, retweet: t.retweet_count ?? null, views: t.views_count ?? null },
  };
}

const RECEIPT_WINDOW_MS = 1_800_000;

/** Half-hour receipt bucket start (ms): retries in the same bucket share one receipt identity and delayed ceiling. */
export function receiptWindowStart(now = Date.now()): number {
  return Math.floor(now / RECEIPT_WINDOW_MS) * RECEIPT_WINDOW_MS;
}

/** Half-hour receipt window: a retried fetch in the same window reuses the paid response. */
function windowKey(now = Date.now()): string {
  return new Date(receiptWindowStart(now)).toISOString();
}

/** Pages of new posts read per run after a watermark; a longer search continues in later runs. */
const MAX_PAGES = 10;
/** Pages per run spent on older stretches left over from earlier runs. */
const MAX_BACKLOG_PAGES = 10;
/** Stretches kept per source; beyond this the oldest is given up and reported. */
const MAX_BACKLOG = 5;
/**
 * How long a stretch left over stays worth reading. A run reads ten of its pages, so a search still not
 * caught up after days is stuck (or its accounts moved between shards); what is left in it is older than
 * the site's archive window anyway, and every further page buys posts that are already stored.
 */
const MAX_BACKLOG_AGE_MS = 3 * 86_400_000;
/**
 * How long a run keeps starting requests. During an outage every page can need all its tries, and the run
 * must end before its job expires (ten minutes for one account's own search, jobs/queue.ts), or the same
 * search would be started again beside it. This leaves room for a wait while the search is out, one last slow
 * request (a minute each) and the writes.
 */
const MAX_READ_MS = 7 * 60_000;
/** Twitter/X Snowflake epoch (2010-11-04T01:42:54.657Z). */
export const X_SNOWFLAKE_EPOCH_MS = 1288834974657;
const X_SNOWFLAKE_EPOCH = BigInt(X_SNOWFLAKE_EPOCH_MS);

/** The smallest X Snowflake id created at or after `ms`. */
export const xIdAt = (ms: number): bigint => BigInt(Math.max(0, ms - X_SNOWFLAKE_EPOCH_MS)) << 22n;

/** The millisecond timestamp encoded in an X Snowflake id. */
export const xIdTimestampMs = (id: string): number => Number((BigInt(id) >> 22n) + X_SNOWFLAKE_EPOCH);

/** The oldest instant a post id can name (the id scheme starts 2010-11-04); an invented id names none. */
const ID_TIME_FLOOR_MS = Date.parse("2011-01-01T00:00:00Z");

/** Where a newest-first search stopped at the page limit: the same query continues from `next`. */
export interface XBacklog {
  query: string;
  next: string;
  /** When it was first left over; missing from cursors kept before this was recorded. */
  at?: string;
}

/** When a stretch was left over: its recorded creation, else the instant its since_id names. */
function stretchSince(stretch: XBacklog): number | null {
  const recorded = Date.parse(stretch.at ?? "");
  if (Number.isFinite(recorded)) return recorded;
  const sinceId = /since_id:(\d+)/.exec(stretch.query)?.[1];
  if (!sinceId) return null;
  const instant = xIdTimestampMs(sinceId);
  return instant >= ID_TIME_FLOOR_MS ? instant : null;
}

export interface XRead {
  tweets: SdTweet[];
  /** Paid search pages whose business effects must be committed before their receipts complete. */
  receiptIds: number[];
  lastId: string | null;
  /** Stretches still to read, oldest first (kept in the source cursor). */
  backlog: XBacklog[];
  pages: number;
  /** The new-post search stopped at the page or time limit, or on a failed page; the rest joined the backlog. */
  truncated: boolean;
  backlogPages: number;
  /** Stretches given up (too many, too old, or the provider refused to continue one): posts in them may be missing. */
  dropped: number;
  /** When the newest page was answered: posts that reached the search during the later pages are not among those read. */
  readAt: number;
  /** The failure that ended the read early, what was read before it being kept. */
  stoppedBy: unknown;
}

export interface XFetch extends Omit<XRead, "tweets"> {
  candidates: Candidate[];
}

/**
 * New posts since the watermark. The search is bounded by since_id, so every further page holds older
 * posts that are still new to us. A search longer than one run's pages (a long outage) moves the
 * watermark to the newest post and keeps its position; later runs read on from there until it reaches
 * the old watermark, so nothing in between is skipped. Without a watermark (a source's very first
 * fetch) one page is read: its import is bounded anyway.
 */
export async function readXSearch(base: string, opts: { lastId: string | null; maxId?: string | null; backlog: XBacklog[]; subject: string; type?: "Latest" | "Top" }): Promise<XRead> {
  const { lastId, maxId = null } = opts;
  // One stretch per query, and none left over for days. A shard's stretches travel with its accounts, so
  // regrouping can leave copies of the same query at different positions in several shards, each of them
  // buying the same pages again; a stretch the page limit never catches up with only buys archived posts.
  let dropped = 0;
  const stretches = new Set<string>();
  const now = Date.now();
  const backlog = opts.backlog
    .filter((b) => {
      if (stretches.has(b.query)) return false;
      stretches.add(b.query);
      const since = stretchSince(b);
      if (since !== null && now - since > MAX_BACKLOG_AGE_MS) {
        dropped += 1;
        return false;
      }
      return true;
    })
    .map((b) => ({ ...b }));
  const window = windowKey();
  const deadline = now + MAX_READ_MS;
  const search = (query: string, cursor: string | null) =>
    searchTweets(query, { purpose: "source_fetch", subject: opts.subject, window, type: opts.type ?? "Latest", cursor, deadline });
  const all: SdTweet[] = [];
  const receiptIds = new Set<number>();
  const query = [base, lastId ? `since_id:${lastId}` : null, maxId ? `max_id:${maxId}` : null].filter(Boolean).join(" ");
  const emptyWindow = Boolean(lastId && maxId && BigInt(lastId) >= BigInt(maxId));
  let cursor: string | null = null;
  let pages = 0;
  let truncated = false;
  let readAt = now;
  let stoppedBy: unknown = null;
  for (; !emptyWindow;) {
    let res: Awaited<ReturnType<typeof search>>;
    try {
      res = await search(query, cursor);
    } catch (error) {
      // A later page failing keeps the pages already read; the search goes on from there next run.
      if (!cursor) throw error;
      truncated = true;
      stoppedBy = error;
      backlog.push({ query, next: cursor, at: new Date().toISOString() });
      break;
    }
    // An answer saved by an earlier try can be as old as its receipt window.
    if (!pages) readAt = res.reused ? receiptWindowStart(now) : Date.now();
    pages += 1;
    receiptIds.add(res.receiptId);
    all.push(...res.tweets);
    if (!lastId || !res.nextCursor || res.tweets.length === 0) break;
    if (pages >= MAX_PAGES || Date.now() >= deadline) {
      truncated = true;
      backlog.push({ query, next: res.nextCursor, at: new Date().toISOString() });
      break;
    }
    cursor = res.nextCursor;
  }

  // Older stretches, oldest first; none once a page above has failed, which already took all its tries. Budget,
  // account or passing trouble leaves them for the next run; a position the provider refuses as a bad request (an
  // expired cursor) is given up.
  while (backlog.length > MAX_BACKLOG) {
    backlog.shift();
    dropped += 1;
  }
  let backlogPages = 0;
  while (!stoppedBy && backlog.length > 0 && backlogPages < MAX_BACKLOG_PAGES && Date.now() < deadline) {
    const stretch = backlog[0]!;
    let res: Awaited<ReturnType<typeof search>>;
    try {
      res = await search(stretch.query, stretch.next);
    } catch (error) {
      if (error instanceof ProviderRejectedError && (error.status === 400 || error.status === 422)) {
        backlog.shift();
        dropped += 1;
        continue;
      }
      stoppedBy = error;
      break;
    }
    backlogPages += 1;
    receiptIds.add(res.receiptId);
    all.push(...res.tweets);
    if (!res.nextCursor || res.tweets.length === 0) backlog.shift();
    else stretch.next = res.nextCursor;
  }

  const seen = new Set<string>();
  const tweets = all.filter((t) => !t.retweeted_status && !seen.has(t.id_str) && !!seen.add(t.id_str));
  const newestId = tweets.reduce<string | null>((m, t) => (m === null || BigInt(t.id_str) > BigInt(m) ? t.id_str : m), lastId);
  return { tweets, receiptIds: [...receiptIds], lastId: newestId, backlog, pages, truncated, backlogPages, dropped, readAt, stoppedBy };
}

/**
 * One account's own search (its first fetch, a query of its own, or a manual run from the admin), from
 * its watermark or from an earlier post (`since`).
 */
export async function fetchXSearch(source: SourceRow, since?: string): Promise<XFetch> {
  const handle = selfThreadHandle(source);
  const base = handle ? shardQuery([handle], true) : String(source.config.query ?? "");
  if (!base) throw new FetchError("query missing");
  const { tweets, ...read } = await readXSearch(base, {
    lastId: since ?? source.cursor?.lastTweetId ?? null,
    backlog: Array.isArray(source.cursor?.xBacklog) ? source.cursor.xBacklog : [],
    subject: `source:${source.id}`,
    type: source.config.searchType ?? "Latest",
  });
  return { candidates: tweets.map(tweetToCandidate), ...read };
}

// Shards: plain account queries read together. One search per account overran the SocialData budget on
// production's first day (2026-09-28).

/** A query that can share a search: exactly "from:handle -filter:replies", newest first. */
const SHARDABLE = /^from:[A-Za-z0-9_]{1,15} -filter:replies$/i;
/** The same test in SQL, for the schedulers. */
export const SHARDABLE_SQL = "^from:[A-Za-z0-9_]{1,15} -filter:replies$";
/** SocialData refuses queries over 512 characters; since_id takes ~30 and max_id another ~28. */
const SHARD_QUERY_MAX = 470;
const DELAYED_SHARD_QUERY_MAX = 442;
const SHARD_MAX_ACCOUNTS = 24;
/**
 * Minimum likes and maturity delay for engagement-filtered hot-signal X shards. Waiting an hour lets
 * posts settle past X's search index lag (eliminating ten-minute overlap duplicates) and accumulate
 * likes before server-side filtering drops low-engagement noise.
 */
export const HOT_SIGNAL_MIN_FAVES = 5;
export const HOT_SIGNAL_DELAY_MS = 60 * 60_000;
const OFFICIAL_TIERS = new Set(["T1", "T1_5"]);

/**
 * Hot-signal X source eligible for delayed, engagement-filtered shards (`min_faves:5`, 60m delay):
 * stays filtered even when modules also read it, unless it is an official account (`T1`/`T1_5`) or
 * one of its uses explicitly asks for unfiltered real-time X reads (`unfilteredX`).
 */
export function signalFilteredX(s: Pick<SourceRow, "participation_mode"> & { tier?: string | null; uses?: readonly string[] }): boolean {
  if (s.participation_mode !== "hot_signal") return false;
  if (s.tier && OFFICIAL_TIERS.has(s.tier)) return false;
  return !wantsUnfilteredX(s.uses ?? []);
}

/** The account a source reads, when it can share a search: a plain query and a watermark already set. */
export function shardHandle(s: Pick<SourceRow, "kind" | "config" | "cursor">): string | null {
  if (s.kind !== "x_search" || (s.config.searchType ?? "Latest") !== "Latest" || !s.cursor?.lastTweetId) return null;
  return SHARDABLE.test(String(s.config.query ?? "")) ? xHandle(s.config) : null;
}

/** Verified publisher identity permits its own announcement thread, not conversations with others. */
export function selfThreadHandle(s: Pick<SourceRow, "config">): string | null {
  if (s.config.publisherRole !== "organization" && s.config.publisherRole !== "person") return null;
  return SHARDABLE.test(String(s.config.query ?? "")) ? xHandle(s.config) : null;
}

/**
 * One search for accounts that share the same reply and engagement policy. Keeping both reply
 * filters in one parenthesized group avoids nested OR clauses with different filter operators (from
 * 2026-12-05 X's search stopped returning original posts for `((from:...) -filter:replies OR (from:...) filter:self_threads)`
 * and answered HTTP 200 with only self-thread replies), and writes each handle once.
 */
export function shardQuery(handles: string[], includeSelfThreads = false, minFaves = 0): string {
  const authors = handles.length === 1 ? `from:${handles[0]}` : `(${handles.map((h) => `from:${h}`).join(" OR ")})`;
  const replyFilter = includeSelfThreads ? "(-filter:replies OR filter:self_threads)" : "-filter:replies";
  return minFaves > 0 ? `${authors} ${replyFilter} min_faves:${minFaves}` : `${authors} ${replyFilter}`;
}

export interface XShard {
  key: string;
  mode: string;
  sourceIds: string[];
}

/**
 * Accounts that can share a search, per participation mode, reply policy (plain posts vs. verified
 * publishers with self-threads), and engagement filter (filtered hot-signal vs. full-fidelity), in a
 * stable order (by source id) and packed into queries under the length limit. Separating these
 * policies avoids nested OR filter clauses, keeps official (`T1`/`T1_5`) and unfiltered-use accounts
 * out of engagement filtering, and leaves room for `max_id` on delayed hot-signal shards.
 */
export function planXShards(sources: Array<Pick<SourceRow, "id" | "kind" | "config" | "cursor" | "participation_mode"> & { tier?: string | null; uses?: readonly string[]; interval_minutes?: number | null }>): XShard[] {
  const byGroup = new Map<string, { mode: string; selfThread: boolean; minFaves: number; list: Array<{ id: string; handle: string }> }>();
  for (const s of sources) {
    const handle = shardHandle(s);
    if (!handle) continue;
    const selfThread = !!selfThreadHandle(s);
    const minFaves = signalFilteredX(s) ? HOT_SIGNAL_MIN_FAVES : 0;
    // Partition 30-day dormant daily accounts (>= 1440m) out of active shards so active accounts never wake them early,
    // except while an account still carries an unread xBacklog from its prior active shard (drain first, then isolate).
    const hasBacklog = Array.isArray(s.cursor?.xBacklog) && s.cursor.xBacklog.length > 0;
    const dormant = !hasBacklog && (s.interval_minutes ?? 0) >= 1440;
    const groupKey = `${s.participation_mode}:${selfThread ? "1" : "0"}:${minFaves}:${dormant ? "1" : "0"}`;
    const group = byGroup.get(groupKey) ?? { mode: s.participation_mode, selfThread, minFaves, list: [] };
    group.list.push({ id: s.id, handle });
    byGroup.set(groupKey, group);
  }
  const shards: XShard[] = [];
  for (const [, { mode, selfThread, minFaves, list }] of [...byGroup].sort(([a], [b]) => a.localeCompare(b))) {
    list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const maxQuery = minFaves > 0 ? DELAYED_SHARD_QUERY_MAX : SHARD_QUERY_MAX;
    let current: typeof list = [];
    const close = () => {
      if (current.length) shards.push({ mode, sourceIds: current.map((c) => c.id), key: `${mode}:${sha256(current.map((c) => c.id).join(",")).slice(0, 12)}` });
      current = [];
    };
    for (const s of list) {
      if (current.length >= SHARD_MAX_ACCOUNTS || shardQuery([...current, s].map((c) => c.handle), selfThread, minFaves).length > maxQuery) close();
      current.push(s);
    }
    close();
  }
  return shards;
}
