/// <reference lib="dom" />
// Failure modes recorded before the metadata change:
// - filtered/search feeds compete with their parent or canonicalize to different content;
// - tracking and obsolete positioning parameters leak into canonical, or ordinary archives become noindex;
// - a report's title omits its visible lead, or metadata promotes a withdrawn citation;
// - an article invents a modification date from its source's publication date or omits its image;
// - a story has no machine-readable subject, or claims its first report is its own publication date;
// - the founder is tied to only one public profile, so search engines and AI answers cannot connect the
//   others to the site (2026-10-17);
// - an article whose own text is a summary's worth is kept from every engine instead of only from Google,
//   or its original-language page says otherwise;
// - an article names its author and publisher by an id defined only on the home page, so its own page names
//   neither, or has no publication date when its source gave none; indexable pages keep search results and
//   Discover from showing their picture large (2026-11-08);
// - the latest daily's search snippet repeats its lead article's, so two pages read alike; its heading never
//   says what readers search it by; or /daily/ stands as a page of its own (2026-11-08);
// - 全部动态's later pages and an event page of a single report compete in search with the pages that stand
//   for them, the first page and that report's own page, while their links stop being followed (2026-11-09);
// - a daily whose lead was withdrawn is headed in search by a report its highlights were only filled with (2026-11-09).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import * as cheerio from "cheerio";
import { reportDateLabel, type ReportCitation, type ReportDetail, type ReportKind } from "@aihot/contracts/reports";
import type { FeedItemSummary, SiteItemDetail, StoryDetail, TopicPage } from "@aihot/contracts/site";
import { ENGLISH } from "@aihot/contracts/english";
import { englishPages, registeredPages } from "@aihot/contracts/reader-pages";
import { parsePoolTab } from "@aihot/contracts/pool-filters";
import { ABOUT, SEO_TITLES, SITE, withSubject } from "@aihot/site";
import { articleLd, readFilters, reportHubLd, reportLd, storyArticleLd } from "../apps/web/app/lib/seo.ts";
import { dateLine } from "../apps/web/app/features/report/format.ts";
import { startWebServer, type WebServer } from "../apps/web/tests/web-server.ts";

const at = "2026-10-04T08:00:00.000Z";
const item: FeedItemSummary = { id: "metadata-fixture", title: "可核实的测试报道", summary: "报道摘要", reason: null, source: { name: "Fixture" }, publishedAt: at, timelineAt: at, category: "ai-models", tags: [], score: 80, selected: true, channel: "news", x: null };
const detail: SiteItemDetail = { ...item, publishedDay: null, x: null, originalTitle: null, links: { original: "https://example.org/report" }, discoveredAt: at, story: null, readingMode: "full", author: null, body: { zh: "<p>可核实的测试正文。</p>", original: null, zhKind: "original", complete: true }, outline: [], relatedStories: [], topics: [], tagTopics: {}, daily: null, indexable: true, googleNoindex: false, markdownAvailable: true, group: null, hasTranslation: false, bodyLanguage: "zh", mentions: [] };
/** Article pages by id: the fixture, one kept from Google only, one kept from every engine. */
const details: Record<string, SiteItemDetail> = {
  [item.id]: detail,
  "metadata-english": { ...detail, id: "metadata-english", title: "Translated headline" },
  "metadata-short": { ...detail, id: "metadata-short", googleNoindex: true },
  "metadata-hidden": { ...detail, id: "metadata-hidden", selected: false, indexable: false },
  "metadata-later-release": { ...detail, id: "metadata-later-release", releasedAt: "2026-10-04T09:15:00.000Z" },
  "metadata-undated": { ...detail, id: "metadata-undated", publishedAt: null, discoveredAt: "2026-10-04T07:30:00.000Z" },
  "metadata-date-only": { ...detail, id: "metadata-date-only", publishedDay: "2026-10-04", publishedAt: "2026-10-03T23:00:00.000Z" },
  "metadata-xpost": {
    ...detail,
    id: "metadata-xpost",
    channel: "x",
    x: { authorName: "Fixture Author", handle: "fixture", avatarUrl: null, quoted: null, media: [], article: false },
  },
};
const citation = (available: boolean): ReportCitation => ({ itemId: available ? item.id : "withdrawn", title: available ? item.title : "已撤下的旧头条", summary: item.summary, sourceName: item.source.name, sourceUrl: detail.links.original, sourceIconUrl: null, firstParty: true, publishedAt: at, available });
/** A daily whose one entry was withdrawn: its highlights are only the reports a thin issue is filled with. */
const leadless = (): ReportDetail => ({ ...report("daily"), key: "2026-10-05", lead: null, leadItemId: null,
  sections: [{ label: "模型", summary: null, items: [citation(false)] }], highlights: [{ ...citation(true), itemId: "metadata-pick", title: "同一时段值得一看的报道" }] });
const report = (kind: ReportKind): ReportDetail => ({ kind, key: kind === "daily" ? "2026-10-04" : kind === "weekly" ? "2026-W40" : "2026-10", issueNumber: 1, title: `${SITE.name} 测试刊物`, generatedAt: at, lead: { title: "本期已验证的重要变化", leadParagraph: "本期的导读与依据。" }, leadItemId: item.id, overview: null, highlights: [citation(true)], sections: [], flashes: [], cover: null, metrics: {}, readingMinutes: 1, prev: null, next: null, mentions: [] });
const story: StoryDetail = { publicId: "metadata-story", title: "测试事件的最新进展", status: "settled", reportCount: 1, sourceCount: 1, firstReportAt: at, latestAt: at, digest: "当前可核实的事件综述。", digestUpdatedAt: "2026-10-04T09:00:00.000Z", summary: null, excerpt: null, latest: null, latestReport: null, whyHot: { participants48h: 0, newParticipants6h: 0, recentReports24h: 0, observationComplete: true, rank: null }, developments: [], officialReports: [], timeline: [{ id: item.id, title: item.title, summary: item.summary, source: { name: item.source.name, firstParty: true }, publishedAt: at, selected: true }], heat: [], related: [], topics: [], mentions: [] };
/** Multiple reports from the same source still stay noindex. */
const sameSourceStory: StoryDetail = { ...story, publicId: "metadata-story-same-source", reportCount: 3, sourceCount: 1 };
/** The same event once a second distinct source joined it. */
const severalReports: StoryDetail = { ...story, publicId: "metadata-story-several", digestPublishedAt: at, reportCount: 2, sourceCount: 2 };
const topicPage = (pageNum: number): TopicPage => ({
  topic: { slug: "openai", name: "OpenAI", group: "company", groupName: "公司", definition: "OpenAI 最新动态。", brand: null, total: 45, poolTotal: 60, recent: 5, latest: { title: item.title, at }, indexable: true },
  modules: {},
  items: [item],
  tagTopics: {},
  page: pageNum,
  pageCount: 3,
  pageSize: 20,
});
let web: WebServer;
const api = createServer((req, res) => {
  const url = new URL(req.url!, "http://local");
  // English pages ask the English answers: the fixtures stand for them too.
  const path = url.pathname.replace(/^\/api\/site\/en\//, "/api/site/");
  res.setHeader("Content-Type", "application/json");
  const send = (value: unknown) => res.end(JSON.stringify(value));
  if (path === "/api/health") return send({ ok: true });
  if (path === "/api/site/reports/daily") return send({ kind: "daily", items: [{ key: report("daily").key, issueNumber: 1, title: item.title, count: 1 }] });
  if (path === "/api/site/hot") return send({ computedAt: at, windowHours: 48, entries: [] });
  if (path === "/api/site/timeline") return send({ filters: readFilters(url.searchParams), cards: [{ key: item.id, anchorAt: at, item, group: null }], nextCursor: null, hot: null, dayCounts: { "2026-10-04": 1 } });
  if (path === "/api/site/pool") return send({ filters: { ...readFilters(url.searchParams), q: url.searchParams.get("q"), ...parsePoolTab(url.searchParams.get("tab")) }, items: [item], page: Number(url.searchParams.get("page") ?? 1), pageCount: 3, total: 100, todayCount: 1, freshness: at });
  if (path === "/api/site/topics/openai") return send(topicPage(Number(url.searchParams.get("page") ?? 1)));
  const article = /^\/api\/site\/items\/([^/]+?)(?:\/original)?$/.exec(path)?.[1];
  if (article && details[article]) return send(details[article]);
  if (path.startsWith("/api/site/stories/heat-")) {
    const kind = path.slice("/api/site/stories/heat-".length);
    const ranked = kind === "ranked" || kind === "new";
    const last = { hour: "2026-10-04T02:35:00Z", heat: 206.4, participants: 27, sampled: true };
    const peak = { hour: "2026-10-04T02:20:00Z", heat: 207.9, participants: 27 };
    const histories: Record<string, StoryDetail["heat"]> = {
      ranked: [
        { hour: "2026-10-03T02:20:00Z", heat: 100, participants: 12 },
        { hour: "2026-10-04T02:00:00Z", heat: 180.1, participants: 24 },
        peak, last,
      ],
      unranked: [
        { hour: "2026-10-03T03:00:00Z", heat: 100, participants: 12, sampled: true },
        { ...peak, sampled: true },
        { hour: "2026-10-04T02:25:00Z", heat: 207, participants: 27, sampled: true },
        { hour: "2026-10-04T03:00:00Z", heat: 186, participants: 23, sampled: true },
        { hour: "2026-10-04T03:05:00Z", heat: 185.1, participants: 23, sampled: true },
      ],
      new: [last],
      empty: [],
    };
    return send({
      ...story, publicId: path.split("/").at(-1), status: "active",
      whyHot: ranked ? { ...story.whyHot, rank: 1, rankingHeat: { heat: last.heat, computedAt: last.hour } } : story.whyHot,
      heatHistory: histories[kind],
    });
  }
  if (path === `/api/site/stories/${story.publicId}`) return send(story);
  if (path === `/api/site/stories/${sameSourceStory.publicId}`) return send(sameSourceStory);
  if (path === `/api/site/stories/${severalReports.publicId}`) return send(severalReports);
  const match = /^\/api\/site\/reports\/(daily|weekly|monthly)\/(.+)$/.exec(path);
  if (match) {
    const r = report(match[1] as ReportKind);
    const index = [{ key: r.key, issueNumber: 1, title: r.title, count: 1 }];
    if (match[2] === "latest-page") return send({ report: r, index });
    if (match[2]?.startsWith("navigation/")) return send({ items: index });
    if (match[2] === r.key) return send(r);
    if (match[1] === "daily" && match[2] === leadless().key) return send(leadless());
  }
  res.statusCode = 404;
  send({ code: "not_found" });
});
before(async () => { web = await startWebServer(api); });
after(async () => { await web?.stop(); });

async function page(path: string) {
  const response = await fetch(`${web.origin}${path}`);
  assert.equal(response.status, 200, web.logs());
  return cheerio.load(await response.text());
}
/** The site as every article page names it, author and publisher alike. */
const organization = () => ({ "@type": "Organization", "@id": `${web.origin}/#organization`, name: SITE.organization.name, url: web.origin, logo: { "@type": "ImageObject", url: `${web.origin}/icon.png` } });
function structured($: cheerio.CheerioAPI): Array<Record<string, unknown>> {
  return $("script[type='application/ld+json']").toArray().flatMap((node) => JSON.parse($(node).text()));
}

test("story heat preserves published peaks, the last reading after leaving the list and sparse histories", async () => {
  for (const prefix of ENGLISH ? ["", "/en"] : [""]) {
    for (const kind of ["ranked", "new", "unranked", "empty"]) {
      const $ = await page(`${prefix}/story/heat-${kind}`);
      const panel = $("#event-heat");
      const stats = panel.find("dd");
      assert.equal(panel.length, 1);
      assert.equal(panel.find('[role="img"]').length, kind === "ranked" || kind === "unranked" ? 1 : 0);
      if (kind === "empty") {
        assert.equal(stats.length, 0);
        continue;
      }
      assert.match(stats.eq(0).text(), kind === "unranked" ? /185.*11:05/ : /206.*10:35/);
      assert.match(stats.eq(1).text(), kind === "new" ? /206.*10:35/ : /208.*10:20/);
      if (kind === "ranked") assert.match(stats.eq(2).text(), /\+106%/);
      if (kind === "unranked") assert.equal(stats.eq(2).text(), "–", "yesterday's matching sample was missing");
      if (kind !== "new") {
        const line = panel.find('[role="img"] path[stroke]').attr("d")!;
        assert.equal(line.match(/M/g)?.length, kind === "unranked" ? 2 : 1, "keep the old cadence until the first sample, then break at missing samples");
        assert.match(panel.text(), prefix ? /5 minutes.*7 days/ : /5 分钟.*7 天/);
      }
    }
  }
});

test("feed navigation in both languages shares the same functional links across referral addresses", async () => {
  for (const locale of ENGLISH ? ["", "/en"] : [""]) {
    for (const [route, query] of [["/", "tag=Agent"], ["/all", "q=model&tab=relevance&tag=Agent&page=2"]] as const) {
      const path = (route === "/" ? locale || "/" : locale + route) + "?" + query;
      const links = async (address: string) => {
        const $ = await page(address);
        return $("main a[href]").toArray().map(el => $(el).attr("href"));
      };
      const expected = await links(path);
      assert(expected.some(href => href?.includes("category=")), path);
      if (route === "/all") assert(expected.some(href => href?.includes("page=3") && href.includes("q=model")), path);
      assert.deepEqual(await links(path + "&utm_source=newsletter&from=reader"), expected, path);
    }
  }
});

test("filtered feeds keep their exact content address but leave indexing to the public landing pages", async () => {
  for (const base of ["/", "/all"]) for (const query of ["channel=news", "category=ai-models", "tag=Agent", "channel=x&category=paper&tag=Agent"]) {
    const $ = await page(`${base}?${query}&utm_source=fixture&anchorAt=old&deep=1`);
    assert.equal($("meta[name=robots]").attr("content"), "noindex, follow", `${base}?${query}`);
    assert.equal($("link[rel=canonical]").attr("href"), `${web.origin}${base}?${query}`);
    assert.ok($("main").text().includes(item.title));
  }
  const $ = await page("/all?q=Claude&tab=relevance&page=2&anchorAt=old");
  assert.equal($("meta[name=robots]").attr("content"), "noindex, follow");
  assert.equal($("link[rel=canonical]").attr("href"), `${web.origin}/all?q=Claude&tab=relevance&page=2`);
});

test("shared pool views keep their normalized filters in navigation without exposing duplicate indexes", async () => {
  for (const prefix of ENGLISH ? ["", "/en"] : [""]) {
    const $ = await page(`${prefix}/all?tab=time.video.coding.coding.55&utm_source=fixture`);
    const view = "tab=time.coding.video.55";
    assert.equal($("meta[name=robots]").attr("content"), "noindex, follow");
    assert.equal($("link[rel=canonical]").attr("href"), `${web.origin}${prefix}/all?${view}`);
    const hrefs = $("main a[href]").toArray().map(a => $(a).attr("href"));
    assert(hrefs.includes(`${prefix}/all?${view}&page=2`));
    assert(hrefs.includes(`${prefix}/all?tab=time.coding.video`));
    assert(hrefs.includes(`${prefix}/all?tab=time.55`));
    assert(hrefs.some(href => href?.includes("category=") && href.includes(view)));
  }
});

test("ordinary feed pages remain indexable and normalize ignored parameters", async () => {
  for (const [requested, canonical] of [["/?channel=invalid&category=invalid&tag=%20&utm_source=fixture", "/"], ["/all?channel=all&tab=relevance&anchorAt=old&utm_source=fixture", "/all"]]) {
    const $ = await page(requested!);
    assert.equal($("meta[name=robots]").attr("content"), "max-image-preview:large");
    assert.equal($("link[rel=canonical]").attr("href"), `${web.origin}${canonical}`);
  }
});

test("全部动态's later pages leave search to its first page and keep their links followed", async () => {
  const $ = await page("/all?channel=all&tab=relevance&anchorAt=old&page=2&utm_source=fixture");
  assert.equal($("meta[name=robots]").attr("content"), "noindex, follow");
  assert.equal($("link[rel=canonical]").attr("href"), `${web.origin}/all?page=2`);
  assert.match($("title").text(), new RegExp(`^${SEO_TITLES.all} · 第 2 页`), "the title still names what the list is");
  assert.ok($("main").text().includes(item.title), "the page itself is unchanged");
});

test("topic archive pages leave search to the topic's first page while keeping their links followed", async () => {
  const first = await page("/topics/openai");
  assert.equal(first("meta[name=robots]").attr("content"), "max-image-preview:large");
  assert.equal(first("link[rel=canonical]").attr("href"), `${web.origin}/topics/openai`);
  const second = await page("/topics/openai/page/2");
  assert.equal(second("meta[name=robots]").attr("content"), "noindex, follow");
  assert.equal(second("link[rel=canonical]").attr("href"), `${web.origin}/topics/openai/page/2`);
  assert.ok(second("main").text().includes(item.title), "the archive page still renders its reports");
});

test("an event page stands in search once covered by at least two distinct sources", async () => {
  const single = await page(`/story/${story.publicId}`);
  assert.equal(single("meta[name=robots]").attr("content"), "noindex, follow", "one report: its own article page stands for it");
  const sameSource = await page(`/story/${sameSourceStory.publicId}`);
  assert.equal(sameSource("meta[name=robots]").attr("content"), "noindex, follow", "multiple reports from one source: stay on their articles");
  assert.equal(structured(sameSource).find((entry) => entry["@type"] === "NewsArticle"), undefined);
  const several = await page(`/story/${severalReports.publicId}`);
  assert.equal(several("meta[name=robots]").attr("content"), "max-image-preview:large");
  assert.equal(several("meta[name=googlebot]").length, 0);
});

// Chinese readers search issues by the date as they write it ("10月4日 AI 新闻"), not by the key.
for (const [kind, label, date] of [["daily", "日报", "10月4日"], ["weekly", "周报", "9月28日—10月4日"], ["monthly", "月报", "2026年10月"]] as const) {
  test(`${kind} issue metadata describes its visible lead and the permanent entry names the latest issue's date`, async () => {
    const r = report(kind);
    const $ = await page(`/${kind}/${r.key}`);
    const title = `${withSubject(label)}｜${date}：${r.lead!.title}`;
    // A daily is described by its own headlines; its lead's paragraph is that article's own description.
    const description = kind === "daily" ? `${date} ${withSubject("新闻")}：${r.lead!.title}；${item.title}。` : `${date} ${withSubject("资讯")}：${r.lead!.leadParagraph}`;
    assert.equal($("meta[name=description]").attr("content"), description);
    assert.equal($("title").text(), `${title} · ${SITE.name}`);
    assert.equal($("meta[property='og:title']").attr("content"), title);
    assert.ok($("main").text().includes(r.lead!.title));
    const article = structured($).find((entry) => entry["@type"] === "NewsArticle")!;
    assert.equal(article.headline, title);
    assert.equal(article.image, `${web.origin}/og/reports/${kind}/${r.key}.png`);
    assert.equal("dateModified" in article, false);
    const latest = await page(`/${kind}`);
    assert.equal(latest("title").text(), `${SEO_TITLES.latestReport(kind, date)} · ${SITE.name}`);
    assert.ok(latest("title").text().includes(date));
    const hubDescription = latest("meta[name=description]").attr("content");
    assert.ok(hubDescription?.includes(description) && hubDescription.includes("出刊"));
    assert.equal($("h1#report-start .sr-only").text(), title);
    // The heading says what the page is searched by, as its title does, with the issue's full date.
    assert.equal(latest("h1#report-start .sr-only").text(), SEO_TITLES.latestReport(kind, dateLine(kind, r.key)));
  });
}

test("archive links and structured data point to the reader's own language", async () => {
  for (const prefix of ENGLISH ? ["", "/en"] : [""]) {
    const archive = await page(`${prefix}/daily/archive`);
    const path = `${prefix}/daily/${report("daily").key}`;
    assert.ok(archive(`main a[href="${path}"]`).length);
    const list = structured(archive).find((entry) => entry["@type"] === "ItemList")!;
    assert.equal((list.itemListElement as Array<{ url: string }>)[0]?.url, `${web.origin}${path}`);
    const event = await page(`${prefix}/story/${severalReports.publicId}`);
    assert.equal(event(`nav a[href="${prefix}/stories"]`).length, 1);
    const crumbs = structured(event).find((entry) => entry["@type"] === "BreadcrumbList")!;
    assert.ok((crumbs.itemListElement as Array<{ item: string }>).some((crumb) => crumb.item === `${web.origin}${prefix}/stories`));
  }
});

test("a daily without a lead is not headed by a report its highlights were only filled with", async () => {
  const $ = await page(`/daily/${leadless().key}`);
  const title = `${withSubject("日报")}｜10月5日`;
  assert.equal($("title").text(), `${title} · ${SITE.name}`);
  assert.equal(structured($).find((entry) => entry["@type"] === "NewsArticle")!.headline, title);
});

test("the latest issue is one page however its address is written", async () => {
  for (const path of ["/daily/", "/weekly/"]) {
    const $ = await page(path);
    assert.equal($("link[rel=canonical]").attr("href"), `${web.origin}${path.slice(0, -1)}`, path);
  }
});

test("an issue's date reads as Chinese readers write it, across months and years", () => {
  assert.equal(reportDateLabel("daily", "2026-10-17"), "10月17日");
  assert.equal(reportDateLabel("weekly", "2026-W42"), "10月12日—18日");
  assert.equal(reportDateLabel("weekly", "2026-W53"), "12月28日—1月3日");
  assert.equal(reportDateLabel("monthly", "2026-01"), "2026年1月");
});

test("a revised issue keeps the same publication date on both the archive and the latest page", () => {
  const revised = { ...report("weekly"), firstPublishedAt: at, generatedAt: "2026-10-04T12:00:00.000Z", modifiedAt: "2026-10-04T12:15:00.000Z" };
  const article = reportLd(revised, `/weekly/${revised.key}`, "导读", "zh");
  const hub = reportHubLd(revised, "/weekly", "周报", "导读", "zh");
  assert.equal(article.datePublished, at);
  assert.equal(article.dateModified, revised.modifiedAt);
  assert.equal(hub.mainEntity.datePublished, at);
  assert.equal(hub.dateModified, revised.modifiedAt);
});

test("a report without an edited lead uses only a still-public visible highlight", () => {
  // An issue's highlights are among its entries; the ones a thin daily is filled with never head it (above).
  const r = { ...report("weekly"), lead: null, highlights: [citation(false), citation(true)], sections: [{ label: "模型", summary: null, items: [citation(false), citation(true)] }] };
  assert.match(reportLd(r, "/weekly/2026-W40", "导读", "zh").headline, new RegExp(item.title));
  assert.doesNotMatch(reportLd(r, "/weekly/2026-W40", "导读", "zh").headline, /已撤下/);
});

test("the homepage ties the founder to every public profile the site lists", async () => {
  const founder = SITE.organization.founder;
  const organization = structured(await page("/")).find((entry) => entry["@type"] === "Organization")!;
  if (!founder) return assert.equal("founder" in organization, false);
  assert.deepEqual((organization.founder as Record<string, unknown>).sameAs, founder.sameAs);
});

test("About links the same publisher and founder across languages and keeps coverage separate from identity", async () => {
  const { references }: typeof ABOUT & { references?: { alsoFounded?: { url: string }; coverage: readonly { url: string }[]; data: readonly { path: string }[] } } = ABOUT;
  for (const prefix of ENGLISH ? ["", "/en"] : [""]) {
    const $ = await page(prefix + "/about");
    const nodes = structured($);
    const about = nodes.find(n => n["@type"] === "AboutPage")!;
    const org = nodes.find(n => n["@type"] === "Organization")!;
    assert.equal(about.url, web.origin + prefix + "/about");
    assert.deepEqual(about.mainEntity, { "@id": org["@id"] });
    const hrefs = $("#references a").toArray().map(a => $(a).attr("href")!);
    const urls = references?.coverage.map(c => c.url) ?? [];
    assert.deepEqual(about.citation ?? [], urls);
    assert.deepEqual(hrefs.filter(h => h.startsWith("https:")), urls);
    const local = hrefs.filter(h => h.startsWith("/"));
    const registered = prefix ? englishPages() : registeredPages();
    assert.deepEqual(local, references?.data.filter(d => registered.includes(d.path)).map(d => prefix + d.path) ?? []);
    assert.deepEqual(about.relatedLink ?? [], local.map(h => web.origin + h));
    const founder = org.founder as { sameAs?: string[]; affiliation?: { url: string; founder: unknown }; "@id"?: string } | undefined;
    for (const url of urls) {
      assert.ok(!(org.sameAs as string[] | undefined)?.includes(url));
      assert.ok(!founder?.sameAs?.includes(url));
    }
    if (references?.alsoFounded && ABOUT.maker && SITE.organization.founder) {
      assert.equal(founder?.["@id"], web.origin + "/about#maker");
      assert.equal(founder?.affiliation?.url, references.alsoFounded.url);
      assert.deepEqual(founder?.affiliation?.founder, { "@id": founder?.["@id"] });
    }
  }
});

test("article metadata names its publisher, has a representative image and a date, and does not invent an update timestamp", async () => {
  const $ = await page(`/items/${item.id}`);
  const article = structured($).find((entry) => entry["@type"] === "NewsArticle")!;
  assert.equal(article.image, `${web.origin}/og/items/${item.id}.png`);
  assert.equal(article.datePublished, at);
  assert.equal("dateModified" in article, false);
  assert.equal(article.isBasedOn, detail.links.original);
  assert.deepEqual(article.author, organization());
  assert.deepEqual(article.publisher, organization());
  // Without the source's own date the page carries the time it was published here, as the page shows.
  const undated = structured(await page("/items/metadata-undated")).find((entry) => entry["@type"] === "NewsArticle")!;
  assert.equal(undated.datePublished, "2026-10-04T07:30:00.000Z");
  const released = structured(await page("/items/metadata-later-release")).find((entry) => entry["@type"] === "NewsArticle")!;
  assert.equal(released.datePublished, "2026-10-04T09:15:00.000Z");
  const modified = "2026-10-04T10:00:00.000Z";
  assert.equal(articleLd({ locale: "zh", path: "/items/test", headline: "更正", modifiedAt: modified }).dateModified, modified);
});

test("an article uses the original calendar date in the byline, sidebar and structured metadata", async () => {
  const path = "/items/metadata-date-only";
  for (const prefix of ENGLISH ? ["", "/en"] : [""]) {
    for (const suffix of ["", "/original"]) {
      const $ = await page(prefix + path + suffix);
      const dates = $("time").toArray().map((element) => [$(element).attr("datetime"), $(element).text().trim()]);
      assert.deepEqual(dates, [["2026-10-04", "2026-10-04"], ["2026-10-04", "2026-10-04"]]);
      const article = structured($).find((entry) => entry["@type"] === "NewsArticle")!;
      assert.equal(article.datePublished, "2026-10-04");
    }
  }
});

test("an article whose own text is a summary's worth asks only Google not to index it", async () => {
  for (const path of ["/items/metadata-short", "/items/metadata-short/original"]) {
    const $ = await page(path);
    assert.equal($("meta[name=googlebot]").attr("content"), "noindex", path);
    assert.equal($("meta[name=robots]").attr("content"), "max-image-preview:large", `${path}: other engines keep indexing it`);
    assert.equal($("link[rel=canonical]").attr("href"), `${web.origin}/items/metadata-short`);
  }
  const ordinary = await page(`/items/${item.id}`);
  assert.equal(ordinary("meta[name=googlebot]").length, 0);
  assert.equal(ordinary("meta[name=robots]").attr("content"), "max-image-preview:large");
  const hidden = await page("/items/metadata-hidden");
  assert.equal(hidden("meta[name=robots]").attr("content"), "noindex, follow");
  assert.equal(hidden("meta[name=googlebot]").length, 0, "robots already covers Google");
});

test("HTML and navigation keep a temporary English-title noindex for at most a minute", { skip: ENGLISH === null }, async () => {
  const cases = [
    [`/en/items/${item.id}`, true, true],
    [`/en/items/${item.id}/original`, true, true],
    [`/en/story/${severalReports.publicId}`, true, true],
    ...(["daily", "weekly", "monthly"] as const).map((kind) => [`/en/${kind}/${report(kind).key}`, true, true] as const),
    [`/en/daily/${leadless().key}`, false, false], // The issue date stands on its own.
    [`/en/story/${sameSourceStory.publicId}`, false, true],
    ["/en/items/metadata-hidden", false, true],
    ["/en/items/metadata-english", false, false],
    [`/items/${item.id}`, false, false],
  ] as const;
  for (const [path, waiting, noindex] of cases) {
    for (const suffix of ["", ".data"]) {
      const response = await fetch(web.origin + path + suffix);
      assert.equal(response.status, 200, path);
      const seconds = Number(response.headers.get("Cache-Control")?.match(/s-maxage=(\d+)/)?.[1]);
      assert.ok(seconds > 0 && (waiting ? seconds <= 60 : seconds > 60), `${path}${suffix}: ${seconds}`);
      if (!suffix) {
        const $ = cheerio.load(await response.text());
        assert.equal($("meta[name=robots]").attr("content")?.includes("noindex"), noindex, path);
      } else await response.arrayBuffer();
    }
  }
});

test("English pages share the English cards; Chinese pages keep theirs", { skip: ENGLISH === null }, async () => {
  const image = ($: cheerio.CheerioAPI) => $('meta[property="og:image"]').attr("content");
  const english = await page(`/en/items/${item.id}`);
  assert.equal(image(english), `${web.origin}/og/en/items/${item.id}.png`);
  assert.equal(structured(english).find((entry) => entry["@type"] === "NewsArticle")!.image, `${web.origin}/og/en/items/${item.id}.png`);
  assert.equal(image(await page("/en")), `${web.origin}/og/en/site.png`);
  const story_ = await page(`/en/story/${story.publicId}`);
  assert.equal(structured(story_).find((entry) => entry["@type"] === "CollectionPage")!.image, `${web.origin}/og/en/stories/${story.publicId}.png`);
  assert.equal(image(await page(`/items/${item.id}`)), `${web.origin}/og/items/${item.id}.png`);
});

test("story metadata describes the visible collection, current summary and report list", async () => {
  const $ = await page(`/story/${story.publicId}`);
  const collection = structured($).find((entry) => entry["@type"] === "CollectionPage")!;
  assert.ok(collection);
  assert.equal(collection.name, story.title);
  assert.equal(collection.description, story.digest);
  assert.equal(collection.image, `${web.origin}/og/stories/${story.publicId}.png`);
  assert.equal(collection.dateModified, story.digestUpdatedAt);
  assert.equal("datePublished" in collection, false);
  assert.deepEqual(collection.publisher, organization());
  const list = collection.mainEntity as { itemListElement: Array<{ name: string }> };
  assert.deepEqual(list.itemListElement.map((entry) => entry.name), [item.title]);
  assert.ok($("main").text().includes(story.digest!));
  assert.equal(structured($).find((entry) => entry["@type"] === "NewsArticle"), undefined, "a single-report noindex story does not emit a NewsArticle");

  const several = await page(`/story/${severalReports.publicId}`);
  const article = structured(several).find((entry) => entry["@type"] === "NewsArticle")!;
  assert.ok(article, "an indexable story with a digest emits a NewsArticle dated by its digest");
  assert.equal(article.headline, severalReports.title);
  assert.equal(article.datePublished, severalReports.digestPublishedAt);
  assert.equal(article.dateModified, severalReports.digestUpdatedAt);
  const summary = storyArticleLd({ ...severalReports, digest: null, digestPublishedAt: null, digestUpdatedAt: null, summary: "报道摘要" }, "zh");
  assert.ok(summary && !("datePublished" in summary), "coverage dates must not stand in for the site's publication date");
  assert.equal(article.image, `${web.origin}/og/stories/${severalReports.publicId}.png`);
});

test("entry pages keep one accessible heading each and distinct metadata across agent tabs", async () => {
  for (const path of ["/", "/all", "/hot", `/items/${item.id}`, "/items/metadata-xpost"]) {
    const $ = await page(path);
    assert.equal($("h1").length, 1, `${path}: exactly one h1`);
    assert.ok($("h1").text().trim().length > 0, `${path}: non-empty h1`);
    assert.equal($("h1").closest(".hidden").length, 0, `${path}: h1 must not sit inside display:none on mobile`);
  }
  const article = structured(await page(`/items/${item.id}`)).find((entry) => entry["@type"] === "NewsArticle")!;
  assert.ok(Array.isArray(article.articleSection) && article.articleSection.length > 0, "article carries section metadata");

  const [agentDefault, agentRss, agentApi] = await Promise.all([page("/agent"), page("/agent?tab=rss"), page("/agent?tab=api")]);
  const titles = [agentDefault("title").text(), agentRss("title").text(), agentApi("title").text()];
  assert.equal(new Set(titles).size, 3, `each agent tab keeps a distinct title: ${titles.join(" | ")}`);
  const descriptions = [agentDefault("meta[name=description]").attr("content"), agentRss("meta[name=description]").attr("content"), agentApi("meta[name=description]").attr("content")];
  assert.equal(new Set(descriptions).size, 3, "each agent tab keeps a distinct description");
  assert.ok(structured(agentRss).some((entry) => entry["@type"] === "BreadcrumbList"));
});

test("every emitted JSON-LD script is a top-level object with a string @context (never an array)", async () => {
  for (const path of ["/", "/hot", "/daily", `/items/${item.id}`, `/story/${severalReports.publicId}`]) {
    const $ = await page(path);
    const scripts = $("script[type='application/ld+json']").toArray();
    assert.ok(scripts.length > 0, `${path}: has JSON-LD`);
    for (const node of scripts) {
      const parsed = JSON.parse($(node).text()) as Record<string, unknown>;
      assert.equal(Array.isArray(parsed), false, `${path}: top-level JSON-LD must be an object, not an array`);
      assert.equal(typeof parsed["@context"], "string", `${path}: top-level JSON-LD must carry string @context`);
      assert.equal((parsed["@context"] as string).toLowerCase(), "https://schema.org");
    }
  }
});
