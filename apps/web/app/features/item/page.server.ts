import { redirect } from "react-router";
import { WAITING_ENGLISH_SECONDS } from "@aihot/contracts/english";
import type { SiteItemDetail, StoryFollowupsResponse } from "@aihot/contracts/site";
import { apiGet, cachedPage, englishDemandHeaders, loadOr404, pagePathname } from "../../lib/api.server";
import { apiIn, localeOf, localizePath, type Locale } from "../../lib/i18n";
import { titleCacheSeconds } from "../../lib/seo";
import { attachServerBody } from "./ssr-body";

/**
 * 事件后续 in the first HTML: how search engines reach the event page. An event without any answers 404.
 * A page that leads its row lists the row's facts above, so they are left out of it, by fact.
 */
function loadFollowups(item: SiteItemDetail, locale: Locale, signal: AbortSignal): Promise<StoryFollowupsResponse | null> {
  if (!item.story) return Promise.resolve(null);
  const listed = item.developments?.length && item.group ? [item.group.factId, ...(item.group.alsoFactIds ?? [])] : [];
  const query = listed.length ? `?exclude=${listed.map(encodeURIComponent).join(",")}` : "";
  return apiGet<StoryFollowupsResponse>(apiIn(`/stories/${item.story.publicId}/followups${query}`, locale), { signal }).catch(() => null);
}

const HISTORICAL_ARTICLE_AGE_MS = 24 * 3600_000;
const HISTORICAL_ARTICLE_SHARED_SECONDS = 86_400;

/** Both article views read the same detail and follow-ups. English redirects /original to its canonical page. */
export async function loadItemPage(request: Request, id: string, edition: "default" | "original") {
  const url = new URL(request.url);
  const locale = localeOf(pagePathname(request));
  if (edition === "original" && locale === "en") {
    throw redirect(`${localizePath(`/items/${encodeURIComponent(id)}`, "en")}${url.search}`, 301);
  }
  const suffix = edition === "original" && locale === "zh" ? "/original" : "";
  const path = apiIn(`/items/${encodeURIComponent(id)}${suffix}`, locale);
  const upstream = new Headers();
  const rawItem = await loadOr404<SiteItemDetail>(path, {
    responseHeaders: upstream,
    signal: request.signal,
    headers: englishDemandHeaders(request, locale),
  });
  const { followups: inlinedFollowups, ...detail } = rawItem;
  const followups = inlinedFollowups !== undefined
    ? inlinedFollowups
    : await loadFollowups(detail, locale, request.signal);
  // Document SSR emits the active body once in the HTML DOM; keep it out of turbo-stream loaderData
  // while leaving `.data` navigation responses intact.
  let item: SiteItemDetail = detail;
  if (!url.pathname.endsWith(".data") && detail.body) {
    const activeHtml = detail.bodyLanguage === "zh"
      ? (detail.body.zh ?? detail.body.original)
      : (detail.body.original ?? detail.body.zh);
    if (activeHtml) {
      item = { ...detail, body: { ...detail.body, zh: null, original: null } };
      attachServerBody(item, activeHtml);
    }
  }
  // Historical articles (>24 h old) rarely change and are purged explicitly by ops.purge on edits/withdrawals;
  // browser reuse remains capped at BROWSER_MAX_SECONDS (5 min).
  const publishedMs = Date.parse(item.timelineAt ?? item.publishedAt ?? "");
  const sharedSeconds = Number.isFinite(publishedMs) && Date.now() - publishedMs >= HISTORICAL_ARTICLE_AGE_MS
    ? HISTORICAL_ARTICLE_SHARED_SECONDS
    : 600;
  const waitingEn = locale === "en" && item.indexable && !item.thinEnglish && item.enIndexable === false;
  const titleToCheck = item.indexable && !(locale === "en" && item.thinEnglish) ? item.title : null;
  const ttl = waitingEn ? Math.min(sharedSeconds, WAITING_ENGLISH_SECONDS) : titleCacheSeconds(sharedSeconds, locale, titleToCheck);
  return cachedPage(ttl, { item, followups }, upstream);
}
