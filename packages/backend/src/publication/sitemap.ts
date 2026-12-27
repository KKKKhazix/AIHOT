// Sitemap from the same public metadata as pages: /sitemap.xml is an index of one file per section, so
// Search Console reports indexing section by section, plus a news section of the last 48 hours (and
// en-news.xml on sites with an English edition). Items are sharded by Beijing month (items-YYYY-MM.xml /
// en-items-YYYY-MM.xml) with 24-hour caching for closed historical months. On a site with an English
// edition, every page that has one is listed again at /en<path>, in sections of their own (en-…), only
// once its full atomic copy is ready in English (matching publication/english.ts) and, for items, only
// when the page is not a Chinese-origin body-stripped stub. Process and HTTP caches share one five-minute
// deadline; a saved copy may bridge a restart only for the remainder of that original lifetime.
import type { StoredReport } from "../reports/content.ts";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { STORY_INDEX_MIN_SOURCES } from "@aihot/contracts/site";
import { REPORT_NAMES, REPORT_NAMES_EN, reportDateLabelEn, type ReportKind } from "@aihot/contracts/reports";
import { ENGLISH, needsEnglish } from "@aihot/contracts/english";
import { hasEnglish } from "@aihot/contracts/reader-pages";
import { inLanguage, localeOf, pagePath } from "@aihot/contracts/i18n";
import { addDays, BEIJING_TIMEZONE, beijingMidnight, isValidDate, monthRange } from "@aihot/contracts/time";
import { ABOUT, ACCESS, AGENT, POLICY, SITE, withSubject } from "@aihot/site";
import { config, REPO_ROOT } from "../config.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";
import { loadChangelog } from "../site/meta.ts";
import { latestHotRanking } from "./hot.ts";
import { eventPageCondition, FIRST_SELECTION_DATE, isChineseOriginItem, ITEM_FROM, thinPageCondition } from "./items.ts";
import { sql } from "../db.ts";
import { shared } from "../lib/cache.ts";
import { escapeXml } from "../lib/text.ts";
import { siteUrl } from "./links.ts";
import { publicSourceNameSql } from "./rules.ts";
import { evidenceCondition, listedCondition, selectedCondition, storyReportCondition } from "./scope.ts";
import { areTextsReady, copyKey, englishOf, itemAtomicTexts, storyAtomicTexts, usableCopy } from "./english.ts";
import { FIRST_ISSUE_DATE, reportFrontTexts } from "./reports.ts";
import { storyOriginSummaries, storyTexts } from "./story-text.ts";
import { topicPageCounts } from "./topics.ts";
import { serverModules, type SitemapEntry } from "../modules.ts";

const MAX_URLS = 45_000;
/** Google News Sitemap limit per file. */
const MAX_NEWS_URLS = 1000;
const TTL_MS = 5 * 60 * 1000;
/** Closed historical monthly item shards stay cached in memory for 24 hours unless their month's data changes. */
const CLOSED_MONTH_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_FILE = path.join(config.dataDir, "sitemap-last.json");
const INDEX = "sitemap.xml";
/** The news section's window: what appeared or changed this long ago or since. */
const NEWS_WINDOW_MS = 48 * 60 * 60 * 1000;
const NEWS = "news.xml";
const EN_NEWS = "en-news.xml";
/** ISO 639 code for <news:language> (Google News specifies lowercase zh-cn / zh-tw for Chinese). */
const NEWS_LANGUAGE = SITE.locale.toLowerCase().startsWith("zh-")
  ? SITE.locale.toLowerCase()
  : SITE.locale.split("-")[0]!.toLowerCase();

/** The index under `sitemap.xml`, each section under `<section>.xml`. */
interface SitemapDocument { files: Record<string, string>; expiresAt: number }

let lastGood: SitemapDocument | null = null;

interface ClosedMonthShard {
  versionKey: string;
  expiresAt: number;
  zhXml: string;
  enXml: string | null;
  zhLastmod: Date | null;
  enLastmod: Date | null;
  /** Hashes of untranslated texts in this closed month; if any lands in english_copy, rebuild immediately. */
  missingEnHashes: string[];
}

const closedMonthCache = new Map<string, ClosedMonthShard>();
// Closed historical months validate their own (count, max_updated_at) signature on every sitemap build,
// so routine current-day `article:<id>` updates keep closed months cached; only global invalidations clear all.
registerLocalCacheInvalidator((scope) => {
  if (matchesCacheScope(scope, [], false)) closedMonthCache.clear();
});

/**
 * `newsAt`: the page's own date, which puts it in the news section while recent (and dates it there only).
 * `englishTitle`: an article's, event's or report's English headline for en-news.xml and English identity.
 */
type Entry = SitemapEntry & { section?: string; newsAt?: Date | null; newsTitle?: string | null; englishTitle?: string | null; enLastmod?: Date | null };

interface ItemDiscoveryRow {
  id: string;
  title: string;
  summary: string | null;
  reason: string | null;
  channel: "news" | "x";
  body_mode: "full" | "summary";
  suppress_original: boolean;
  language: string | null;
  body_text: string | null;
  has_body_html: boolean;
  x_post: Record<string, any> | null;
  x_article: { text?: string; html?: string | null } | null;
  has_x_article_html: boolean;
  zh_text: string | null;
  released: Date | null;
  lastmod: Date | null;
  revision?: string;
}

/** The English addresses of the pages that have one: the same page and identity, in sections of their own. */
function inEnglish(entries: Entry[], revisions: boolean): Entry[] {
  if (!ENGLISH) return [];
  return entries.filter((e) => e.english !== false && hasEnglish(e.loc)).map((e) => ({
    loc: inLanguage(e.loc, "en"),
    revision: !revisions || e.revision === undefined ? undefined : sha256(stableJson([e.revision, e.englishTitle ?? null])),
    lastmod: e.enLastmod !== undefined ? e.enLastmod : e.lastmod,
    newsAt: e.newsAt,
    newsTitle: e.englishTitle ?? undefined,
    ...(e.section ? { section: `en-${e.section}` } : {}),
  }));
}

function maxDate(dates: Iterable<Date | null | undefined>): Date | null {
  let max: Date | null = null;
  for (const d of dates) if (d && (!max || d > max)) max = d;
  return max;
}

function monthBounds(month: string): { start: Date; endExcl: Date } {
  const r = monthRange(month)!;
  return { start: beijingMidnight(r.start), endExcl: beijingMidnight(addDays(r.end, 1)) };
}

function latestChangelogDate(): Date | null {
  const first = loadChangelog().releases[0]?.date;
  return first && isValidDate(first) ? beijingMidnight(first) : null;
}

/** Turns raw item rows into Chinese discovery entries annotated with atomic English readiness. */
async function itemRowsToEntries(
  rows: ItemDiscoveryRow[],
  forSitemap: boolean,
  missingEnHashes?: Set<string>,
): Promise<Entry[]> {
  let enMap = new Map<string, string>();
  const chineseOrigin = new Map<string, boolean>();
  if (ENGLISH) {
    const needed = new Set<string>();
    for (const it of rows) {
      const zh = isChineseOriginItem(it);
      chineseOrigin.set(it.id, zh);
      if (zh) continue;
      for (const text of itemAtomicTexts(it)) if (needsEnglish(text)) needed.add(text);
    }
    if (needed.size) {
      enMap = await englishOf(needed);
      if (missingEnHashes) {
        for (const text of needed) if (!enMap.has(text)) missingEnHashes.add(copyKey(text));
      }
    }
  }
  return rows.map((it) => {
    const enReady = ENGLISH !== null && !chineseOrigin.get(it.id) && areTextsReady(itemAtomicTexts(it), enMap);
    const enTitle = enReady ? (enMap.get(it.title) ?? (!needsEnglish(it.title) ? it.title : null)) : null;
    return {
      loc: `/items/${it.id}`,
      lastmod: forSitemap ? it.lastmod : undefined,
      newsAt: it.released,
      newsTitle: forSitemap ? it.title : undefined,
      revision: it.revision,
      english: enReady,
      englishTitle: enTitle,
    };
  });
}

/**
 * Shared non-item discovery inventory (pages, reports, topics, stories and server modules).
 * Collection hubs receive real content-derived `<lastmod>` when building XML sitemaps (`forSitemap = true`),
 * while change notifications (`forSitemap = false`) track content revisions without clock drift.
 */
async function loadCoreEntries(at: Date, forSitemap: boolean): Promise<Entry[]> {
  const entries: Entry[] = [];
  const revisionColumn = (value: ReturnType<typeof sql>) => forSitemap ? sql`` : sql`, ${value} AS revision`;
  const [activity] = forSitemap
    ? await sql<{ selected_at: Date | null; listed_at: Date | null; selected?: string | null; listed?: string | null }[]>`
        SELECT max(greatest(p.updated_at, coalesce(p.visible_after, p.timeline_at))) FILTER (WHERE ${selectedCondition(at)} OR p.selected_ready_at IS NOT NULL OR p.visibility <> 'public') AS selected_at,
               max(greatest(p.updated_at, p.timeline_at)) AS listed_at
        FROM publications p WHERE p.timeline_at <= ${at}`
    : await sql<{ selected: string | null; listed: string | null; selected_at?: Date | null; listed_at?: Date | null }[]>`
        SELECT md5(string_agg(p.article_id || ':' || p.revision::text, ',' ORDER BY p.timeline_at DESC, p.article_id)
                 FILTER (WHERE ${selectedCondition(at)})) AS selected,
               md5(string_agg(p.article_id || ':' || p.revision::text, ',' ORDER BY p.timeline_at DESC, p.article_id)
                 FILTER (WHERE ${listedCondition(at)})) AS listed
        FROM publications p WHERE ${listedCondition(at)}`;

  const needReportContent = ENGLISH !== null;
  const reports = forSitemap
    ? await sql<{ kind: ReportKind; key: string; t: Date; changed: Date; content?: StoredReport; revision?: string }[]>`
        SELECT r.kind, r.key,
          ${FIRST_ISSUE_DATE} AS t,
          greatest(r.updated_at, r.generated_at, citations.max_updated_at) AS changed
          ${needReportContent ? sql`, r.content` : sql``}
        FROM reports r LEFT JOIN LATERAL (
          SELECT max(p.updated_at) AS max_updated_at
          FROM publications p WHERE p.article_id IN (
            SELECT value #>> '{}' FROM jsonb_path_query(r.content, '$.**.itemId') AS cited(value))
        ) citations ON true ORDER BY r.kind, r.key DESC`
    : await sql<{ kind: ReportKind; key: string; t: Date; changed: Date; content?: StoredReport; revision?: string }[]>`
        SELECT r.kind, r.key,
          greatest(r.updated_at, r.generated_at) AS t,
          greatest(r.updated_at, r.generated_at) AS changed,
          md5(concat_ws('|', r.revision::text, r.updated_at::text, citations.revision)) AS revision
          ${needReportContent ? sql`, r.content` : sql``}
        FROM reports r LEFT JOIN LATERAL (
          SELECT md5(string_agg(p.article_id || ':' || p.revision::text || ':' || (${listedCondition(at)})::text,
              ',' ORDER BY p.article_id)) AS revision
          FROM publications p WHERE p.article_id IN (
            SELECT value #>> '{}' FROM jsonb_path_query(r.content, '$.**.itemId') AS cited(value))
        ) citations ON true ORDER BY r.kind, r.key DESC`;

  const reportRevision = (kind: string) => forSitemap ? undefined : sha256(stableJson(reports.filter((r) => r.kind === kind).map((r) => [r.kind, r.key, r.revision])));
  const reportLastmod = (kind: ReportKind) => forSitemap ? maxDate(reports.filter((r) => r.kind === kind).map((r) => r.changed)) : undefined;
  const [topics, hotRanking] = await Promise.all([
    topicPageCounts(at, !forSitemap),
    latestHotRanking(),
  ]);
  const indexableTopics = topics.filter((t) => t.indexable);
  const hotLastmod = forSitemap && hotRanking?.computedAt ? new Date(hotRanking.computedAt) : undefined;
  const changelogLastmod = forSitemap ? latestChangelogDate() : undefined;

  // The terms and the privacy notice are in Chinese only; omit file-mtime <lastmod> because deploy packaging resets mtimes.
  entries.push(
    { loc: "/", lastmod: forSitemap ? activity?.selected_at ?? null : undefined, revision: activity?.selected ?? "" },
    { loc: "/all", lastmod: forSitemap ? activity?.listed_at ?? null : undefined, revision: activity?.listed ?? "" },
    { loc: "/daily", lastmod: reportLastmod("daily"), revision: reportRevision("daily") },
    { loc: "/hot", lastmod: hotLastmod, revision: forSitemap ? undefined : sha256(stableJson(hotRanking?.entries ?? [])) },
    { loc: "/daily/archive", lastmod: reportLastmod("daily"), revision: reportRevision("daily") },
    { loc: "/weekly", lastmod: reportLastmod("weekly"), revision: reportRevision("weekly") },
    { loc: "/monthly", lastmod: reportLastmod("monthly"), revision: reportRevision("monthly") },
    { loc: "/topics", revision: forSitemap ? undefined : sha256(stableJson(topics)) },
    { loc: "/agent", revision: forSitemap ? undefined : sha256(stableJson([SITE, ACCESS, AGENT])) },
    { loc: "/about", revision: forSitemap ? undefined : sha256(stableJson(ABOUT)) },
    { loc: "/terms", revision: forSitemap ? undefined : sha256(stableJson([POLICY.terms, await readFile(path.join(REPO_ROOT, "site/pages/terms.md"), "utf8")])) },
    { loc: "/privacy", revision: forSitemap ? undefined : sha256(stableJson([POLICY.privacy, await readFile(path.join(REPO_ROOT, "site/pages/privacy.md"), "utf8")])) },
    { loc: "/changelog", lastmod: changelogLastmod, revision: forSitemap ? undefined : sha256(stableJson(loadChangelog())) },
  );

  // Resolve visible report front texts for news.xml (recent reports) and atomic English readiness (all reports when EN enabled).
  const since = at.getTime() - NEWS_WINDOW_MS;
  const reportContentRows = needReportContent
    ? reports.map((r) => ({ kind: r.kind, key: r.key, content: r.content ?? {} }))
    : forSitemap
      ? await (async () => {
          const recentKeys = reports.filter((r) => r.t.getTime() >= since);
          if (!recentKeys.length) return [];
          return sql<{ kind: ReportKind; key: string; content: StoredReport }[]>`
            SELECT r.kind, r.key, r.content FROM reports r
            JOIN jsonb_to_recordset(${sql.json(recentKeys.map((r) => ({ kind: r.kind, key: r.key })))}) AS wanted(kind text, key text)
              ON wanted.kind = r.kind AND wanted.key = r.key`;
        })()
      : [];
  const reportFronts = reportContentRows.length ? await reportFrontTexts(reportContentRows) : new Map();
  let reportEnMap = new Map<string, string>();
  if (ENGLISH && reportFronts.size) {
    const needed = new Set<string>();
    for (const front of reportFronts.values()) {
      for (const text of front.atomicTexts) if (needsEnglish(text)) needed.add(text);
      if (front.leadTitle && needsEnglish(front.leadTitle)) needed.add(front.leadTitle);
    }
    if (needed.size) reportEnMap = await englishOf(needed);
  }
  for (const r of reports) {
    const key = `${r.kind}/${r.key}`;
    const front = reportFronts.get(key);
    // The news title identifies the edition and its visible lead. The date has its own XML element.
    const zhLabel = withSubject(REPORT_NAMES[r.kind]);
    const zhNewsTitle = front ? (front.leadTitle ? `${zhLabel}：${front.leadTitle}` : zhLabel) : undefined;
    const enReady = ENGLISH !== null && (!front || areTextsReady(front.atomicTexts, reportEnMap));
    let enNewsTitle: string | null = null;
    if (enReady && ENGLISH) {
      // Keep the edition date in the existing English notification fingerprint.
      const enLabel = `${SITE.subject} ${REPORT_NAMES_EN[r.kind]}${forSitemap ? "" : ` | ${reportDateLabelEn(r.kind, r.key)}`}`;
      const leadEn = front?.leadTitle
        ? (reportEnMap.get(front.leadTitle) ?? (!needsEnglish(front.leadTitle) ? front.leadTitle : null))
        : null;
      enNewsTitle = leadEn && !needsEnglish(leadEn) ? `${enLabel}: ${leadEn}` : enLabel;
    }
    entries.push({
      loc: `/${r.kind}/${r.key}`,
      lastmod: r.changed,
      newsAt: r.t,
      newsTitle: forSitemap ? zhNewsTitle : undefined,
      revision: r.revision,
      english: enReady,
      englishTitle: enNewsTitle,
    });
  }

  for (const t of indexableTopics) {
    // A topic's archive pages (/page/2+) are noindex, follow and reached from the topic page: neither the
    // sitemap nor change notifications list them.
    entries.push({ loc: `/topics/${t.slug}`, revision: t.revision });
  }

  // A story needs listed evidence of its own and at least STORY_INDEX_MIN_SOURCES distinct public sources:
  // single-source clusters are noindex everywhere, so neither the sitemap nor notifications list them. Its
  // identity follows current readable reports as well as the digest, so a correction or regrouping is visible
  // even when latest_at does not advance.
  const stories = await sql<{ id: number; public_id: string; title: string; revision?: string }[]>`
    SELECT st.id, st.public_id::text, st.title
      ${revisionColumn(sql`md5(concat_ws('|', st.title, st.summary, st.digest, st.digest_updated_at::text, st.version::text, members.revision))`)}
    FROM stories st JOIN LATERAL (
      SELECT count(DISTINCT p.source_id) AS sources
        ${revisionColumn(sql`md5(string_agg(concat_ws(':', p.article_id, p.revision::text, fa.role, f.updated_at::text, p.source_id, ${publicSourceNameSql(sql`s.name`)}),
          ',' ORDER BY p.article_id, f.id))`)}
      FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      JOIN sources s ON s.id = p.source_id
      WHERE f.story_id = st.id AND ${storyReportCondition(at)}
    ) members ON true
    WHERE st.merged_into IS NULL AND EXISTS (
      SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${listedCondition(at)})
      AND members.sources >= ${STORY_INDEX_MIN_SOURCES}
    ORDER BY st.latest_at DESC NULLS LAST, st.id DESC`;

  const storyIds = stories.map((s) => Number(s.id));
  const texts = (forSitemap || ENGLISH) && storyIds.length ? await storyTexts(storyIds, at) : null;
  const originSummaries = ENGLISH && texts
    ? await storyOriginSummaries(storyIds.filter((id) => {
        const t = texts.get(id);
        return !t?.digest && !t?.summary;
      }), at)
    : new Map<number, string>();
  let storyEnMap = new Map<string, string>();
  if (ENGLISH && stories.length) {
    const needed = new Set<string>();
    for (const s of stories) {
      const id = Number(s.id);
      const t = texts?.get(id);
      const excerptText = originSummaries.get(id) ?? null;
      for (const copy of storyAtomicTexts({ title: s.title, digest: t?.digest ?? null, summary: t?.summary ?? null, excerpt: excerptText ? { text: excerptText } : null })) {
        if (needsEnglish(copy)) needed.add(copy);
      }
    }
    if (needed.size) storyEnMap = await englishOf(needed);
  }
  const zhStoryLastmods: Array<Date | null> = [];
  const enStoryLastmods: Array<Date | null> = [];
  for (const s of stories) {
    const id = Number(s.id);
    const text = texts?.get(id);
    const lastmod = forSitemap ? maxDate([text?.latest?.at, text?.digestUpdatedAt]) : null;
    const excerptText = originSummaries.get(id) ?? null;
    const enReady = ENGLISH !== null && areTextsReady(
      storyAtomicTexts({ title: s.title, digest: text?.digest ?? null, summary: text?.summary ?? null, excerpt: excerptText ? { text: excerptText } : null }),
      storyEnMap,
    );
    const enTitle = enReady ? (storyEnMap.get(s.title) ?? (!needsEnglish(s.title) ? s.title : null)) : null;
    if (forSitemap) {
      zhStoryLastmods.push(lastmod);
      if (enReady) enStoryLastmods.push(lastmod);
    }
    entries.push({
      loc: `/story/${s.public_id}`,
      lastmod,
      newsAt: forSitemap ? text?.digestPublishedAt : null,
      newsTitle: forSitemap ? s.title : undefined,
      revision: s.revision,
      english: enReady,
      englishTitle: enTitle,
    });
  }
  entries.push({
    loc: "/stories",
    lastmod: forSitemap ? maxDate(zhStoryLastmods) : undefined,
    enLastmod: forSitemap ? maxDate(enStoryLastmods) : undefined,
    revision: forSitemap ? undefined : sha256(stableJson(stories.map((s) => [s.public_id, s.revision]))),
  });

  for (const m of serverModules()) {
    if (m.sitemap?.entries) entries.push(...(await m.sitemap.entries(!forSitemap)).map((e) => ({ ...e, section: m.name })));
  }

  return entries;
}

/** Queries sitemap- or discovery-eligible items, optionally bounded to a Beijing calendar month or URL cap. */
async function queryItems(
  at: Date,
  opts: { forSitemap: boolean; month?: { start: Date; endExcl: Date }; newsSince?: Date; limit?: number },
): Promise<ItemDiscoveryRow[]> {
  const revisionColumn = opts.forSitemap
    ? sql``
    : sql`, md5(concat_ws('|', p.revision::text, a.content_hash, a.cover::text, tr.title, tr.body_html, tr.body_text, tr.complete::text, qt.text_zh,
        p.source_id, ${publicSourceNameSql(sql`s.name`)}, s.icon_url, st.public_id::text, st.title)) AS revision`;
  return sql<ItemDiscoveryRow[]>`
    SELECT p.article_id AS id, p.title, p.summary,
      CASE WHEN p.selected AND p.seat THEN p.reason END AS reason,
      p.channel, p.body_mode, p.suppress_original,
      a.language, a.body_text, (a.body_html IS NOT NULL) AS has_body_html,
      CASE WHEN NOT p.suppress_original THEN a.x_post END AS x_post,
      CASE WHEN p.body_mode = 'full' THEN a.x_article - 'html' END AS x_article,
      (p.body_mode = 'full' AND a.x_article->>'html' IS NOT NULL) AS has_x_article_html,
      CASE WHEN p.channel = 'x' AND NOT p.suppress_original THEN tr.body_text END AS zh_text,
      ${opts.forSitemap && !opts.month ? FIRST_SELECTION_DATE : sql`CASE WHEN p.selected THEN p.visible_after END`} AS released,
      greatest(p.updated_at, coalesce(CASE WHEN p.selected THEN p.visible_after END, p.timeline_at)) AS lastmod
      ${revisionColumn}
    ${ITEM_FROM}
    WHERE ${storyReportCondition(at)} AND p.indexable
      ${opts.forSitemap ? sql`AND NOT ${thinPageCondition()} AND NOT ${eventPageCondition(at)}` : sql``}
      ${opts.month ? sql`AND p.timeline_at >= ${opts.month.start} AND p.timeline_at < ${opts.month.endExcl}` : sql``}
      ${opts.newsSince ? sql`AND p.selected AND p.visible_after BETWEEN ${opts.newsSince} AND ${at} AND ${FIRST_SELECTION_DATE} >= ${opts.newsSince}` : sql``}
    ORDER BY ${opts.newsSince ? sql`p.visible_after DESC, p.article_id DESC` : sql`p.timeline_at DESC, p.article_id DESC`}
    ${opts.limit !== undefined ? sql`LIMIT ${Math.max(0, opts.limit)}` : sql``}`;
}

/**
 * One inventory for XML discovery and change notifications. A sitemap bounds what it advertises;
 * notifications read the complete inventory, so leaving the sitemap is never a withdrawal.
 */
export async function loadDiscoveryEntries(at = new Date(), limits?: { urls: number }): Promise<Entry[]> {
  const forSitemap = !!limits;
  const core = await loadCoreEntries(at, forSitemap);
  const itemRows = await queryItems(at, { forSitemap, limit: limits ? Math.max(0, limits.urls - core.length) : undefined });
  const items = await itemRowsToEntries(itemRows, forSitemap);
  const chinese = limits ? [...core, ...items].slice(0, limits.urls) : [...core, ...items];
  return [...chinese, ...inEnglish(chinese, !limits)];
}

function sectionOf(e: Entry): string {
  if (e.section) return e.section;
  const english = localeOf(e.loc) === "en";
  const loc = english ? pagePath(e.loc) : e.loc;
  const section = loc.startsWith("/story/") ? "stories" : loc.startsWith("/items/") ? "items" : /^\/topics(\/|$)/.test(loc) ? "topics"
    : /^\/(daily|weekly|monthly)(\/|$)/.test(loc) ? "reports" : "pages";
  return english ? `en-${section}` : section;
}

const URLSET_OPEN = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
const URLSET_CLOSE = `\n</urlset>\n`;

function urlset(entries: Entry[]): string {
  const body = entries
    .map((e) => {
      const parts = [`<loc>${escapeXml(siteUrl(e.loc))}</loc>`];
      if (e.lastmod) parts.push(`<lastmod>${e.lastmod.toISOString()}</lastmod>`);
      return `<url>\n${parts.join("\n")}\n</url>`;
    })
    .join("\n");
  return `${URLSET_OPEN}${body}${URLSET_CLOSE}`;
}

function newsUrlset(entries: Array<Entry & { lastmod: Date; newsAt: Date }>, language = NEWS_LANGUAGE): string {
  const pubName = escapeXml(SITE.name);
  const pubLang = escapeXml(language);
  const body = entries
    .map((e) => {
      const iso = e.lastmod.toISOString();
      const title = e.newsTitle?.trim();
      const parts = [
        `<loc>${escapeXml(siteUrl(e.loc))}</loc>`,
        `<lastmod>${iso}</lastmod>`,
      ];
      if (title) {
        parts.push(
          `<news:news>`,
          `<news:publication>`,
          `<news:name>${pubName}</news:name>`,
          `<news:language>${pubLang}</news:language>`,
          `</news:publication>`,
          `<news:publication_date>${e.newsAt.toISOString()}</news:publication_date>`,
          `<news:title>${escapeXml(title)}</news:title>`,
          `</news:news>`,
        );
      }
      return `<url>\n${parts.join("\n")}\n</url>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n${body}\n</urlset>\n`;
}

function mergeUrlsets(xmls: string[]): string {
  const blocks: string[] = [];
  for (const xml of xmls) {
    const start = xml.indexOf("<url>");
    const end = xml.lastIndexOf("</url>");
    if (start >= 0 && end >= start) blocks.push(xml.slice(start, end + "</url>".length));
  }
  return `${URLSET_OPEN}${blocks.join("\n")}${URLSET_CLOSE}`;
}

/**
 * Exposes backward-compatible `/sitemaps/items.xml` (and `/sitemaps/en-items.xml`) as non-enumerable
 * merged views of the monthly shards, keeping `sitemap.xml` and disk snapshots free of duplication.
 */
function attachCompatShards(files: Record<string, string>): Record<string, string> {
  const monthShards = (prefix: string) => Object.keys(files)
    .filter((name) => new RegExp(`^${prefix}-\\d{4}-\\d{2}\\.xml$`).test(name))
    .sort()
    .reverse()
    .map((name) => files[name]!);
  if (!Object.prototype.hasOwnProperty.call(files, "items.xml")) {
    let cached: string | undefined;
    Object.defineProperty(files, "items.xml", {
      enumerable: false,
      configurable: true,
      get: () => (cached ??= mergeUrlsets(monthShards("items"))),
    });
  }
  if (ENGLISH && !Object.prototype.hasOwnProperty.call(files, "en-items.xml")) {
    let cached: string | undefined;
    Object.defineProperty(files, "en-items.xml", {
      enumerable: false,
      configurable: true,
      get: () => (cached ??= mergeUrlsets(monthShards("en-items"))),
    });
  }
  return files;
}

async function buildItemMonthShards(at: Date): Promise<{
  files: Record<string, string>;
  lastmods: Map<string, Date>;
}> {
  const months = await sql<{ month: string; n: number; max_mod: Date | null }[]>`
    SELECT to_char(p.timeline_at AT TIME ZONE ${BEIJING_TIMEZONE}, 'YYYY-MM') AS month,
      count(*)::int AS n,
      max(greatest(p.updated_at, coalesce(CASE WHEN p.selected THEN p.visible_after END, p.timeline_at))) AS max_mod
    ${ITEM_FROM}
    WHERE ${storyReportCondition(at)} AND p.indexable AND NOT ${thinPageCondition()} AND NOT ${eventPageCondition(at)}
    GROUP BY 1
    ORDER BY 1 DESC`;
  const files: Record<string, string> = {};
  const lastmods = new Map<string, Date>();
  const since = at.getTime() - NEWS_WINDOW_MS;
  const activeMonths = new Set(months.map((m) => m.month));
  for (const key of closedMonthCache.keys()) if (!activeMonths.has(key)) closedMonthCache.delete(key);

  for (const { month, n, max_mod } of months) {
    if (!monthRange(month)) continue;
    const bounds = monthBounds(month);
    const closed = bounds.endExcl.getTime() <= since;
    const versionKey = `${month}:${n}:${max_mod?.getTime() ?? 0}:${ENGLISH ? 1 : 0}`;
    if (closed) {
      const hit = closedMonthCache.get(month);
      if (hit && hit.versionKey === versionKey && hit.expiresAt > at.getTime()) {
        const enArrived = ENGLISH !== null && hit.missingEnHashes.length > 0
          && (await sql`SELECT 1 FROM english_copy c WHERE c.zh_hash = ANY(${hit.missingEnHashes}::text[]) AND c.en IS NOT NULL AND ${usableCopy} LIMIT 1`).length > 0;
        if (!enArrived) {
          files[`items-${month}.xml`] = hit.zhXml;
          if (hit.zhLastmod) lastmods.set(`items-${month}.xml`, hit.zhLastmod);
          if (ENGLISH && hit.enXml) {
            files[`en-items-${month}.xml`] = hit.enXml;
            if (hit.enLastmod) lastmods.set(`en-items-${month}.xml`, hit.enLastmod);
          }
          continue;
        }
      }
    }
    const rows = await queryItems(at, { forSitemap: true, month: bounds, limit: MAX_URLS });
    const missingEnHashes = closed && ENGLISH ? new Set<string>() : undefined;
    const zhEntries = await itemRowsToEntries(rows, true, missingEnHashes);
    const enEntries = inEnglish(zhEntries, false);
    const zhXml = urlset(zhEntries);
    const enXml = ENGLISH && enEntries.length ? urlset(enEntries) : null;
    const zhLastmod = maxDate(zhEntries.map((e) => e.lastmod));
    const enLastmod = maxDate(enEntries.map((e) => e.lastmod));
    files[`items-${month}.xml`] = zhXml;
    if (zhLastmod) lastmods.set(`items-${month}.xml`, zhLastmod);
    if (ENGLISH && enXml) {
      files[`en-items-${month}.xml`] = enXml;
      if (enLastmod) lastmods.set(`en-items-${month}.xml`, enLastmod);
    }
    if (closed) {
      closedMonthCache.set(month, {
        versionKey,
        expiresAt: at.getTime() + CLOSED_MONTH_TTL_MS,
        zhXml,
        enXml,
        zhLastmod,
        enLastmod,
        missingEnHashes: [...(missingEnHashes ?? [])],
      });
    }
  }
  return { files, lastmods };
}

async function build(at: Date): Promise<Record<string, string>> {
  const since = at.getTime() - NEWS_WINDOW_MS;
  // Query recently released selected items directly by `visible_after` so items whose `timeline_at`
  // sits in a closed historical month still appear in news.xml and en-news.xml once selected.
  const [coreZh, itemShards, recentNewsRows] = await Promise.all([
    loadCoreEntries(at, true),
    buildItemMonthShards(at),
    // Only cap after eligibility and translation checks, separately for each language.
    queryItems(at, { forSitemap: true, newsSince: new Date(since) }),
  ]);
  const recentNewsZh = await itemRowsToEntries(recentNewsRows, true);
  const recentNewsEn = inEnglish(recentNewsZh, false);
  const coreEn = inEnglish(coreZh, false);
  const coreAll = [...coreZh, ...coreEn];

  // Editing an issue, a digest or a citation can advance lastmod, never the original news window.
  function recentNews(entries: Entry[], english = false) {
    return entries.flatMap((e) => e.newsAt && e.newsAt.getTime() >= since && e.newsAt <= at
      && e.newsTitle?.trim() && (!english || !needsEnglish(e.newsTitle))
      ? [{ ...e, newsAt: e.newsAt, lastmod: e.lastmod ?? e.newsAt }]
      : [])
      .sort((a, b) => b.newsAt.getTime() - a.newsAt.getTime())
      .slice(0, MAX_NEWS_URLS);
  }

  const zhNews = recentNews([...coreZh, ...recentNewsZh]);
  const files: Record<string, string> = { [NEWS]: newsUrlset(zhNews, NEWS_LANGUAGE) };
  const sectionLastmod = new Map<string, Date>();
  const zhNewsLatest = maxDate(zhNews.map((e) => e.lastmod));
  if (zhNewsLatest) sectionLastmod.set(NEWS, zhNewsLatest);

  if (ENGLISH) {
    const enNews = recentNews([...coreEn, ...recentNewsEn], true);
    files[EN_NEWS] = newsUrlset(enNews, "en");
    const enNewsLatest = maxDate(enNews.map((e) => e.lastmod));
    if (enNewsLatest) sectionLastmod.set(EN_NEWS, enNewsLatest);
  }

  for (const [section, list] of Map.groupBy(coreAll, sectionOf)) {
    const file = `${section}.xml`;
    files[file] = urlset(list);
    const max = maxDate(list.map((e) => e.lastmod));
    if (max) sectionLastmod.set(file, max);
  }

  for (const [file, xml] of Object.entries(itemShards.files)) {
    files[file] = xml;
    const max = itemShards.lastmods.get(file);
    if (max) sectionLastmod.set(file, max);
  }

  const body = Object.keys(files).map((file) => {
    const parts = [`<loc>${escapeXml(siteUrl(`/sitemaps/${file}`))}</loc>`];
    const last = sectionLastmod.get(file);
    if (last) parts.push(`<lastmod>${last.toISOString()}</lastmod>`);
    return `<sitemap>\n${parts.join("\n")}\n</sitemap>`;
  }).join("\n");
  files[INDEX] = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</sitemapindex>\n`;
  return attachCompatShards(files);
}

const rebuilding = shared<void, SitemapDocument>(() => "sitemap", refreshSitemap);
/** Refresh proactively in the background before the 5-minute deadline so callers rarely block on rebuilds. */
const PREFRESH_WINDOW_MS = 60 * 1000;

export function loadSitemap(): Promise<SitemapDocument> {
  const now = Date.now();
  if (lastGood && lastGood.expiresAt > now) {
    if (lastGood.expiresAt - now <= PREFRESH_WINDOW_MS) void rebuilding().catch(() => {});
    return Promise.resolve(lastGood);
  }
  return rebuilding();
}

async function refreshSitemap(): Promise<SitemapDocument> {
  try {
    const at = Date.now();
    const files = await build(new Date(at));
    lastGood = { files, expiresAt: at + TTL_MS };
    await mkdir(path.dirname(CACHE_FILE), { recursive: true });
    // The file's timestamp preserves the same deadline when another process loads it after restart.
    await writeFile(CACHE_FILE, JSON.stringify(files)).then(() => utimes(CACHE_FILE, new Date(at), new Date(at))).catch(() => {});
    return lastGood;
  } catch (error) {
    if (lastGood && lastGood.expiresAt > Date.now()) return lastGood;
    const saved = await Promise.all([readFile(CACHE_FILE, "utf8"), stat(CACHE_FILE)]).catch(() => null);
    if (saved && saved[1].mtimeMs + TTL_MS > Date.now()) {
      return (lastGood = { files: attachCompatShards(JSON.parse(saved[0]) as Record<string, string>), expiresAt: saved[1].mtimeMs + TTL_MS });
    }
    throw error;
  }
}
