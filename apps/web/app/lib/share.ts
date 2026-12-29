import { localizePath, type Locale } from "./i18n.ts";
import { siteUrl } from "./seo.ts";

export function inWeChat(): boolean {
  return typeof navigator !== "undefined" && /MicroMessenger/i.test(navigator.userAgent);
}

export function sharesBySheet(): boolean {
  return typeof navigator !== "undefined" && !!navigator.share && matchMedia("(pointer: coarse)").matches;
}

/** Only the public path chosen by the page. Never append location.search, account state or a referral. */
export function shareUrl(path: string, locale: Locale): string {
  return siteUrl() + localizePath(path, locale);
}
