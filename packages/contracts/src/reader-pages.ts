import { MODULES } from "@aihot/site/modules";
import { ENGLISH } from "./english.ts";
import { inLanguage, localeOf, type Locale } from "./i18n.ts";

/**
 * Matches a route pattern (e.g. `/items/:id/original`, `/topics/:slug/page/:page`) against a pathname,
 * equivalent to React Router's `matchPath({ path: pattern, end: true }, pathname)` without pulling
 * `react-router` into the pure contracts package.
 */
export function matchRoutePattern(pattern: string, pathname: string): boolean {
  const split = (p: string) => p.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const pat = split(pattern);
  const segs = split(pathname);
  // Reject double slashes inside dynamic paths (e.g. `/items//original`) while still normalizing trailing `/`.
  if (pathname.replace(/\/+$/, "").includes("//")) return false;
  let i = 0;
  for (; i < pat.length; i++) {
    const p = pat[i]!;
    if (p === "*") return true;
    const optional = p.endsWith("?");
    const core = optional ? p.slice(0, -1) : p;
    if (i >= segs.length) return optional && i === pat.length - 1;
    const s = segs[i]!;
    if (core.startsWith(":")) {
      if (!s) return false;
      continue;
    }
    if (core.toLowerCase() !== s.toLowerCase()) return false;
  }
  return i === segs.length;
}

interface ReaderPage {
  path: string;
  file: string;
  id?: string;
  chineseOnly?: true;
}

/** Both editions render the same route module. Legal texts are published in Chinese only. */
export const READER_PAGES: readonly ReaderPage[] = [
  { path: "", file: "routes/home.tsx" },
  { path: "all", file: "routes/all.tsx" },
  { path: "all/search-busy", file: "routes/search-busy.tsx", id: "all-search-busy" },
  { path: "search-busy", file: "routes/search-busy.tsx", id: "search-busy" },
  { path: "items/:id", file: "routes/item.tsx" },
  { path: "items/:id/original", file: "routes/item.tsx", id: "item-original" },
  { path: "hot", file: "routes/hot.tsx" },
  { path: "stories", file: "routes/stories.tsx", id: "stories" },
  { path: "stories/page/:page", file: "routes/stories.tsx", id: "stories-page" },
  { path: "story/:publicId", file: "routes/story.tsx" },
  { path: "daily", file: "routes/report-latest.tsx", id: "daily-latest" },
  { path: "daily/archive", file: "routes/daily-archive.tsx" },
  { path: "daily/:key", file: "routes/report-detail.tsx", id: "daily-detail" },
  { path: "weekly", file: "routes/report-latest.tsx", id: "weekly-latest" },
  { path: "weekly/:key", file: "routes/report-detail.tsx", id: "weekly-detail" },
  { path: "monthly", file: "routes/report-latest.tsx", id: "monthly-latest" },
  { path: "monthly/:key", file: "routes/report-detail.tsx", id: "monthly-detail" },
  { path: "topics", file: "routes/topics.tsx" },
  { path: "topics/:slug", file: "routes/topic.tsx", id: "topic" },
  { path: "topics/:slug/page/:page", file: "routes/topic.tsx", id: "topic-page" },
  { path: "about", file: "routes/about.tsx" },
  { path: "terms", file: "routes/terms.tsx", chineseOnly: true },
  { path: "privacy", file: "routes/privacy.tsx", chineseOnly: true },
  { path: "changelog", file: "routes/changelog.tsx" },
  { path: "feedback", file: "routes/feedback.tsx" },
  { path: "more", file: "routes/more.tsx" },
  { path: "starred", file: "routes/starred.tsx" },
  { path: "agent", file: "routes/agent.tsx" },
];

let registered: readonly string[] | null = null;

/** Every public page registered on this site (the engine's and the installed modules' non-gray, non-admin pages). */
export function registeredPages(): readonly string[] {
  registered ??= [
    ...READER_PAGES.map((p) => `/${p.path}`),
    ...MODULES.flatMap((m) => (m.pages ?? []).flatMap((p) => ("layout" in p ? p.pages : [p]))
      .filter((p) => !p.gray && !p.admin)
      .map((p) => `/${p.path}`)),
  ];
  return registered;
}

/** Whether a pathname matches a top-level module feature page (used by feedback classification). */
export function isModulePagePath(pathname: string): boolean {
  return MODULES.some((m) => m.pages?.some((p) => "path" in p && `/${p.path}` === pathname));
}

/** Whether a public page path (without /en, query or hash) is registered on this site. */
export function hasRegisteredPage(pathname: string): boolean {
  return registeredPages().some((pattern) => matchRoutePattern(pattern, pathname));
}

let english: readonly string[] | null = null;

/**
 * Every page with an English edition: the engine's and the modules' pages that say `en`. Read when first asked,
 * not on import, so a module's code may import this file (site-modules.ts).
 */
export function englishPages(): readonly string[] {
  if (!ENGLISH) return [];
  english ??= [
    ...READER_PAGES.filter((p) => !p.chineseOnly).map((p) => `/${p.path}`),
    ...MODULES.flatMap((m) => (m.pages ?? []).flatMap((p) => ("layout" in p ? p.pages : [p]))
      .filter((p) => (m.en || p.en) && !p.gray && !p.admin)
      .map((p) => `/${p.path}`)),
  ];
  return english;
}

/** Whether a Chinese page's path (without /en, query or hash) has an English edition. */
export function hasEnglish(pathname: string): boolean {
  return englishPages().some((pattern) => matchRoutePattern(pattern, pathname));
}

/**
 * Where a site link goes in this language: on an English page, a page that has an English edition is linked at
 * /en<path>; everything else (the Chinese pages, the api, feeds, files) as written.
 */
export function localizePath(to: string, locale: Locale): string {
  if (locale !== "en" || !to.startsWith("/") || to.startsWith("//") || localeOf(to) === "en") return to;
  const at = to.search(/[?#]/);
  const pathname = at < 0 ? to : to.slice(0, at);
  if (!hasEnglish(pathname)) return to;
  return inLanguage(pathname, locale) + (at < 0 ? "" : to.slice(at));
}
