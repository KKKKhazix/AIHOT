// 分享, for any page: the system share sheet on touch screens that have one, elsewhere the link copied.
import { copyText } from "./clipboard.ts";
import { localizePath, translator, type Locale } from "./i18n.ts";
import { siteUrl } from "./seo.ts";

/** WeChat's in-app browser cannot save downloads: there the article's Markdown is copied and the poster long-pressed instead. */
export function inWeChat(): boolean {
  return typeof navigator !== "undefined" && /MicroMessenger/i.test(navigator.userAgent);
}

/** Touch screens with a system share sheet share through it; elsewhere sharing is copying the link. */
export function sharesBySheet(): boolean {
  return typeof navigator !== "undefined" && !!navigator.share && matchMedia("(pointer: coarse)").matches;
}

/**
 * 分享: the system share sheet where there is one; otherwise, or when it fails other than by the reader cancelling,
 * the link is copied. Answers whether it was shared or copied.
 */
export async function shareOrCopy(page: { title: string; path: string }, locale: Locale, notify: (text: string, problem?: boolean) => void): Promise<boolean> {
  const t = translator(locale);
  const url = `${siteUrl()}${localizePath(page.path, locale)}`;
  if (sharesBySheet()) {
    try {
      await navigator.share({ title: page.title, url });
      return true;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return false;
    }
  }
  try {
    await copyText(`${page.title}\n${url}`);
    notify(t("链接已复制", "Link copied"));
    return true;
  } catch {
    notify(t("复制失败", "Couldn't copy"), true);
    return false;
  }
}
