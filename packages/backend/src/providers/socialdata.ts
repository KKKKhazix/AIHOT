// SocialData (X search). Paid per request: every call goes through receipts and the budget.
import { rejectConnectFailure } from "./llm.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { sql, type Db } from "../db.ts";
import { credential } from "../config.ts";
import { jitteredDelay, KeyedCircuit } from "../lib/circuit.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import { assertAccepted, paidRequest, ProviderRejectedError, receiptState, type CallOutcome, type ReceiptRequest, type ReceiptResult } from "./receipts.ts";

export interface SdUser {
  id_str?: string;
  name: string;
  screen_name: string;
  profile_image_url_https?: string;
}

export interface SdMedia {
  type: "photo" | "video" | "animated_gif";
  media_url_https: string;
  original_info?: { width?: number; height?: number };
}

export interface SdTweet {
  id_str: string;
  tweet_created_at: string;
  full_text?: string;
  text?: string;
  lang?: string;
  user: SdUser;
  in_reply_to_status_id_str?: string | null;
  in_reply_to_screen_name?: string | null;
  quoted_status?: SdTweet | null;
  retweeted_status?: SdTweet | null;
  is_quote_status?: boolean;
  entities?: { urls?: Array<{ url: string; expanded_url: string }>; media?: SdMedia[] };
  extended_entities?: { media?: SdMedia[] };
  favorite_count?: number;
  retweet_count?: number;
  reply_count?: number;
  quote_count?: number;
  views_count?: number;
}

export interface SearchResult {
  tweets: SdTweet[];
  nextCursor: string | null;
  receiptId: number;
  reused: boolean;
}

/**
 * SocialData bills US$0.20 per 1,000 objects returned by a successful response. Recorded per call as an
 * estimate.
 */
function objectsCost(objects: number) {
  return { amount: objects * 0.0002, currency: "USD", basis: "estimated" as const };
}

/** The API root; tests point it at a local stub. */
function apiBase(): string {
  return (credential("collectors", "SOCIALDATA_BASE_URL") ?? "https://api.socialdata.tools").replace(/\/$/, "");
}

/**
 * SocialData answered with a server error: it could not get the data from X this time. Its docs: try again
 * later, a retry typically succeeds, and failed requests are not billed. Production 2026-11-21..26: its
 * search answered 500 to one request in five (nine in ten in the worst hours) while its post and article
 * lookups, and every website, kept working. It is not the account's own failure (sources/collect.ts).
 */
export function socialdataServerError(error: unknown): boolean {
  return error instanceof ProviderRejectedError && (error.status ?? 0) >= 500 && error.message.startsWith("socialdata ");
}

/**
 * Waits before each new try of a post or article lookup after a server error. Its errors stay with one post
 * or article for hours, so more tries would not help. Tests shorten it.
 */
export const serverErrorRetryDelaysMs = [15_000, 30_000];
/**
 * The same for a search, asked up to seven times about ten seconds apart: in the outages of 2026-11 and
 * 2026-12 each try worked or failed on its own, the third as often as the first, and one sent within two
 * seconds a little less often. More tries would exceed the service's daily budget when an outage lasts days.
 */
export const searchRetryDelaysMs = Array<number>(6).fill(10_000);

/**
 * A search that has failed this often in a row, with nothing answered in between, is out rather than
 * unreliable (2026-12-19: nine hours without one answer). Until it answers again each call waits for the
 * minute to pass and asks once, so an outage does not use up the budget lookups share.
 */
const searchCircuit = new KeyedCircuit({ mode: "consecutive", threshold: 50, cooldownMs: 60_000 });

interface ReadOptions<T> {
  timeoutMs: number;
  maxBytes: number;
  missing?: Record<string, unknown>;
  settle: (json: T) => CallOutcome;
  /** Checked in the receipt transaction before each paid attempt, including after a 5xx wait. */
  beforeRequest?: (tx: Db) => Promise<void>;
  /** No new try starts after this time (ms); one already sent always finishes, or its outcome would be unknown. */
  deadline?: number;
}

/**
 * One paid GET behind a receipt; `settle` turns the parsed answer into what the receipt keeps. A lookup
 * passes the usage of its 404 as `missing`: the post or article does not exist, an answer that costs
 * nothing. Any other status outside 2xx means SocialData did not take the request (assertAccepted); a
 * server error is asked again after each of its delays above, each try its own attempt on the same receipt and
 * budget, until `deadline`. A timeout is never asked again here: SocialData may have answered, and billed, it.
 */
async function get<T>(path: string, request: Omit<ReceiptRequest, "service">,
  read: ReadOptions<T>): Promise<ReceiptResult> {
  const fullRequest: ReceiptRequest = { service: "socialdata", ...request };
  const search = path.startsWith("/twitter/search");
  const delays = search ? searchRetryDelaysMs : serverErrorRetryDelaysMs;
  const circuit = search ? searchCircuit : null;
  for (let tries = 0; ; tries++) {
    // Checked before every try: another caller may have found the search out meanwhile. A saved answer needs no wait.
    if (circuit?.isOpen("search")) {
      const saved = await receiptState(fullRequest);
      if (saved !== "received" && saved !== "completed") await circuit.waitCooldown("search", shutdownSignal.signal);
    }
    try {
      const result = await getOnce(path, fullRequest, read);
      if (!result.reused) circuit?.recordSuccess("search");
      return result;
    } catch (error) {
      if (!socialdataServerError(error)) {
        // A refusal is an answer too; a timeout or a failed connection is none.
        if (error instanceof ProviderRejectedError && error.status !== null) circuit?.recordSuccess("search");
        throw error;
      }
      const delay = circuit?.recordFailure("search").open ? undefined : delays[tries];
      if (delay === undefined || Date.now() + delay > (read.deadline ?? Infinity)) throw error;
      await sleep(jitteredDelay(delay), undefined, { signal: shutdownSignal.signal });
    }
  }
}

async function getOnce<T>(path: string, request: ReceiptRequest,
  read: ReadOptions<T>): Promise<ReceiptResult> {
  const key = credential("collectors", "SOCIALDATA_API_KEY");
  if (!key) throw new Error("SOCIALDATA_API_KEY is not configured");
  const { beforeRequest } = read;
  return paidRequest(request, async () => {
    const res = await guardedFetch(`${apiBase()}${path}`, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      timeoutMs: read.timeoutMs,
      maxBytes: read.maxBytes,
      // Direct search worked while the proxy returned timeouts and upstream errors; the proxy
      // remains useful when the direct connection itself times out before a request is sent.
      route: "direct-first",
      afterQueue: beforeRequest && (async () => {
        try { await beforeRequest(sql); }
        catch (error) {
          if (error instanceof ProviderRejectedError) throw error;
          throw new ProviderRejectedError(`Unsent lookup: ${String(error)}`, null, true);
        }
      }),
      beforeSendError: rejectConnectFailure,
    });
    if (res.status === 404 && read.missing) return { response: null, usage: read.missing, cost: objectsCost(0) };
    const text = res.text();
    assertAccepted("socialdata", res.status, text);
    return read.settle(JSON.parse(text) as T);
  }, beforeRequest);
}

/** Lookups of one post or article. */
const LOOKUP = { timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024 };

/**
 * Searches recent tweets. `window` makes the receipt identity time-bucketed so a retry in the same
 * bucket reuses the stored response instead of paying again.
 */
export async function searchTweets(query: string, opts: { purpose: string; subject: string; window: string; type?: "Latest" | "Top"; cursor?: string | null; deadline?: number }): Promise<SearchResult> {
  const type = opts.type ?? "Latest";
  const sp = new URLSearchParams({ query, type });
  if (opts.cursor) sp.set("cursor", opts.cursor);
  const receipt = await get<{ tweets?: SdTweet[] }>(`/twitter/search?${sp}`,
    { purpose: opts.purpose, subject: opts.subject, identity: { query, type, cursor: opts.cursor ?? null, window: opts.window }, requestSummary: { query, type } },
    {
      // Deeper pages of a search over two dozen accounts can take well over 20 seconds.
      timeoutMs: 60_000,
      maxBytes: 12 * 1024 * 1024,
      deadline: opts.deadline,
      settle: (json) => {
        const tweets = json.tweets?.length ?? 0;
        return { response: json, usage: { tweets }, cost: objectsCost(tweets) };
      },
    });
  const json = receipt.response as { tweets?: SdTweet[]; next_cursor?: string | null };
  return { tweets: json.tweets ?? [], nextCursor: json.next_cursor ?? null, receiptId: receipt.receiptId, reused: receipt.reused };
}

/** The provider escapes these three plain-text characters. One pass preserves literal entity text. */
function decodeTweetEntities(text: string): string {
  const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">" };
  return text.replace(/&(?:amp|lt|gt);/g, entity => entities[entity]!);
}

export function tweetText(t: SdTweet): string {
  // Decode before inserting expanded URLs: literal code and destination URLs keep their own bytes.
  let text = decodeTweetEntities(t.full_text ?? t.text ?? "");
  // Expand t.co links and drop trailing media links.
  for (const u of t.entities?.urls ?? []) text = text.replaceAll(u.url, u.expanded_url);
  const mediaCount = (t.extended_entities?.media ?? t.entities?.media)?.length ?? 0;
  for (let i = 0; i < mediaCount; i++) text = text.replace(/\s*https:\/\/t\.co\/\w+\s*$/, "");
  return text.trim();
}

export function tweetMedia(t: SdTweet) {
  return (t.extended_entities?.media ?? t.entities?.media ?? []).map((m) => ({
    kind: m.type === "photo" ? ("image" as const) : ("video" as const),
    url: m.media_url_https,
    width: m.original_info?.width ?? null,
    height: m.original_info?.height ?? null,
    poster: m.type === "photo" ? null : m.media_url_https,
  }));
}

/** A picture or a video's preview in an X Article. */
export interface SdArticleImage {
  original_img_url?: string;
  original_img_width?: number;
  original_img_height?: number;
}

/**
 * An X Article: its title, cover and body as DraftJS blocks (header-two, blockquote, list items, atomic
 * media…). Style and entity ranges count characters (code points), not UTF-16 units. Entities: MEDIA
 * (pictures by media id), LINK, TWEET (an embedded post), DIVIDER and MARKDOWN (tables and code).
 */
export interface SdArticle {
  title?: string;
  cover_url?: string;
  media_entities?: Array<{ media_id?: string; media_info?: SdArticleImage & {
    __typename?: string;
    preview_image?: SdArticleImage;
    variants?: Array<{ url?: string; content_type?: string; bit_rate?: number }>;
  } }>;
  content_state?: {
    blocks?: Array<{
      type?: string;
      text?: string;
      inlineStyleRanges?: Array<{ style?: string; offset: number; length: number }>;
      entityRanges?: Array<{ key: number | string; offset: number; length: number }>;
    }>;
    entityMap?: Array<{ key: string; value: { type?: string; data?: unknown } }> | Record<string, { type?: string; data?: unknown }>;
  };
}

/**
 * The long-form article a post published, looked up by the id of that post (the number in an
 * `x.com/i/article/<id>` link is not it). Null when the post published none. Paid per article.
 */
export async function getArticle(tweetId: string, opts: { purpose: string; subject: string }): Promise<SdArticle | null> {
  const receipt = await get<{ article?: SdArticle; status?: string }>(`/twitter/article/${encodeURIComponent(tweetId)}`,
    { purpose: opts.purpose, subject: opts.subject, identity: { article: tweetId }, requestSummary: { article: tweetId } },
    {
      ...LOOKUP,
      missing: { articles: 0 },
      settle: (json) => {
        // A post without an article answers with the post alone, or with {status: "error"}.
        const article = json.status === "error" ? null : (json.article ?? null);
        return { response: article, usage: { articles: article ? 1 : 0 }, cost: objectsCost(1) };
      },
    });
  return (receipt.response as SdArticle | null) ?? null;
}

/** SocialData refused a post because its account is private: no post of it can show who the account is now. */
export function privateAccountRefusal(error: unknown): boolean {
  return error instanceof ProviderRejectedError && error.status === 403
    && error.message.includes("Forbidden: Requested resource cannot be viewed due to user's privacy settings");
}

/**
 * One tweet by id (context for replies and quotes, or who wrote it now). Paid; the receipt makes retries
 * free. A `window` asks again in each window instead of reusing the first answer.
 */
export async function getTweet(id: string, opts: { purpose: string; subject: string; window?: string; beforeRequest?: (tx: Db) => Promise<void> }): Promise<SdTweet | null> {
  const receipt = await get<SdTweet>(`/twitter/tweets/${encodeURIComponent(id)}`,
    { purpose: opts.purpose, subject: opts.subject, identity: opts.window ? { tweet: id, window: opts.window } : { tweet: id }, requestSummary: { tweet: id } },
    { ...LOOKUP, beforeRequest: opts.beforeRequest, missing: { tweets: 0 }, settle: (json) => ({ response: json, usage: { tweets: 1 }, cost: objectsCost(1) }) });
  return (receipt.response as SdTweet | null) ?? null;
}

type CheckedUser = Pick<SdUser, "screen_name" | "id_str"> & { checkedAt: number };

/**
 * One X account by immutable numeric user id (resolves current screen_name after handle renames).
 * Paid; the receipt makes retries in the same window free.
 */
export async function getUser(userId: string, opts: { purpose: string; subject: string; window: string }): Promise<CheckedUser | null> {
  const receipt = await get<SdUser>(`/twitter/user/${encodeURIComponent(userId)}`,
    { purpose: opts.purpose, subject: opts.subject, identity: { user: userId, window: opts.window }, requestSummary: { user: userId } },
    { ...LOOKUP, missing: { users: 0 }, settle: (json) => ({ response: { id_str: json?.id_str, screen_name: json?.screen_name, checkedAt: Date.now() }, usage: { users: 1 }, cost: objectsCost(1) }) });
  return (receipt.response as CheckedUser | null) ?? null;
}
