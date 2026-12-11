// Mechanical SEO & rendering gates (engine-pure standalone checks, shared with the open-source edition):
// - Gate 1: SSR hreflang bidirectional reciprocity & atomic EN indexability;
// - Gate 4: JSON-LD, H1 hygiene & non-duplicate metadata across sibling routes;
// - Gate 5: SSR HTML weight (no double-serialized article body) & SSR upstream query budget;
// - Gate 6: Bot parity (anti-cloaking), 410 withdrawn caching, .data X-Robots-Tag, and ETag signature stability;
// - Gate 7: SSR link-graph reachability (/en Depth 1, utility nofollow, canonical trailing-slash/case 301s).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import * as cheerio from "cheerio";
import { ENGLISH } from "@aihot/contracts/english";
import { resolveRedirect } from "@aihot/contracts/http-policy";
import type { ReportCitation, ReportDetail, ReportKind } from "@aihot/contracts/reports";
import type { SiteItemDetail, StoryDetail, StoryFollowupsResponse, TopicPage } from "@aihot/contracts/site";
import { setCacheNotifyConnectedForTest } from "@aihot/backend/lib/cache-notify";
import { createRevocationCache } from "@aihot/backend/media/revocations";
import { SITE } from "@aihot/site";
import { fakeApi, feedItem, FIXTURE_AT, itemDetail, startWebServer, type WebServer } from "../apps/web/tests/web-server.ts";

const SENTINEL = "UNIQUE-SINGLE-SERIALIZATION-BODY-SENTINEL";
const HEAVY_BODY = `<p>${SENTINEL}</p>` + "<p>Structured editorial reporting paragraph for weight checks.</p>".repeat(320);

const citation = (id: string, title: string): ReportCitation => ({
  itemId: id,
  title,
  summary: "Verified report summary.",
  sourceName: "Fixture Source",
  sourceUrl: `https://example.org/${id}`,
  sourceIconUrl: null,
  firstParty: true,
  publishedAt: FIXTURE_AT,
  available: true,
});

const followupsFixture: StoryFollowupsResponse = {
  items: [{
    factId: "fact-followup-1",
    representative: {
      id: "followup-item-1",
      title: "Follow-up article title",
      source: { name: "Fixture Source" },
      timelineAt: FIXTURE_AT,
    },
  }],
  more: false,
};

let proxySigEpoch = 1;

function imgProxyBody(): string {
  const exp = 1800000000 + proxySigEpoch * 86400;
  const sig = `deadbeef${proxySigEpoch}`.padEnd(32, "0");
  return `<p>Body with image <img src="/api/img-proxy?u=https%3A%2F%2Fexample.org%2Fpic.png&amp;mode=full&amp;exp=${exp}&amp;sig=${sig}" alt="chart" /></p>`;
}

function makeItem(id: string, locale: "zh" | "en"): SiteItemDetail | null {
  if (id === "en-ready") {
    return itemDetail({
      id,
      title: locale === "en" ? "OpenAI releases new reasoning model" : "模型发布最新进展",
      summary: locale === "en" ? "Full English summary ready for indexing." : "完整中文摘要。",
      enIndexable: true,
      thinEnglish: false,
      bodyLanguage: locale === "en" ? "original" : "zh",
      body: { zh: locale === "en" ? null : imgProxyBody(), original: locale === "en" ? imgProxyBody() : null, zhKind: locale === "en" ? null : "translation", complete: true },
      hasTranslation: locale === "zh",
      followups: null,
    });
  }
  if (id === "en-untranslated") {
    // ASCII title (would bypass title-only checks) while summary/atomic copy is not ready yet.
    return itemDetail({
      id,
      title: "GPT-Next Launch",
      summary: "尚未翻译的中文摘要。",
      enIndexable: false,
      thinEnglish: false,
      bodyLanguage: locale === "en" ? "original" : "zh",
      body: { zh: locale === "en" ? null : "<p>中文正文</p>", original: locale === "en" ? "<p>English body</p>" : null, zhKind: locale === "en" ? null : "translation", complete: true },
      followups: null,
    });
  }
  if (id === "en-thin") {
    return itemDetail({
      id,
      title: locale === "en" ? "Chinese origin translated title" : "中文原稿报道",
      summary: locale === "en" ? "Translated summary only, body stripped." : "中文原稿摘要。",
      enIndexable: false,
      thinEnglish: locale === "en",
      body: locale === "en" ? null : { zh: "<p>中文原稿正文内容。</p>", original: null, zhKind: "original", complete: true },
      bodyLanguage: locale === "en" ? "original" : "zh",
      followups: null,
    });
  }
  if (id === "google-noindex") {
    return itemDetail({
      id,
      title: locale === "en" ? "Short flash report" : "短快讯报道",
      summary: locale === "en" ? "Brief translated summary." : "简短摘要。",
      googleNoindex: true,
      enIndexable: true,
      thinEnglish: false,
      followups: null,
    });
  }
  if (id === "unlisted") {
    return itemDetail({
      id,
      title: locale === "en" ? "Unlisted item" : "未入选报道",
      selected: false,
      indexable: false,
      enIndexable: false,
      followups: null,
    });
  }
  if (id === "heavy-body") {
    return itemDetail({
      id,
      title: "重正文单次序列化验证",
      summary: "重正文摘要。",
      body: { zh: HEAVY_BODY, original: null, zhKind: "original", complete: true },
      bodyLanguage: "zh",
      enIndexable: false,
      followups: null,
    });
  }
  if (id === "with-followups") {
    return itemDetail({
      id,
      title: "带内联后续进展的报道",
      summary: "事件摘要。",
      story: { publicId: "story-ready", title: "测试事件", indexable: true },
      followups: followupsFixture,
      enIndexable: true,
    });
  }
  return null;
}

function makeStory(publicId: string, locale: "zh" | "en"): StoryDetail | null {
  const base: StoryDetail = {
    publicId,
    title: locale === "en" ? "Major Model Release Event" : "大模型发布事件",
    status: "settled",
    reportCount: 3,
    sourceCount: 2,
    firstReportAt: FIXTURE_AT,
    latestAt: FIXTURE_AT,
    digest: locale === "en" ? "Verified event digest in English." : "可核实的事件综述。",
    digestUpdatedAt: "2026-10-04T09:00:00.000Z",
    summary: null,
    excerpt: null,
    latest: null,
    latestReport: null,
    whyHot: { participants48h: 2, newParticipants6h: 1, recentReports24h: 2, observationComplete: true, rank: 1 },
    developments: [],
    officialReports: [],
    timeline: [{ id: "en-ready", title: locale === "en" ? "Report 1" : "报道一", summary: "Summary", source: { name: "Fixture Source", firstParty: true }, publishedAt: FIXTURE_AT, selected: true }],
    heat: [],
    related: [],
    topics: [],
    mentions: [],
    enIndexable: true,
  };
  if (publicId === "story-ready") return base;
  if (publicId === "story-en-wait") {
    return { ...base, title: "ASCII Story Title", digest: "尚未翻译的事件综述。", enIndexable: false };
  }
  if (publicId === "story-single") {
    return { ...base, reportCount: 1, sourceCount: 1, enIndexable: false };
  }
  if (publicId === "story-summary-only") {
    return { ...base, digest: null, digestUpdatedAt: null, summary: locale === "en" ? "Substantial summary without digest." : "没有综述时的完整事件摘要。", enIndexable: true };
  }
  return null;
}

function makeReport(kind: ReportKind, key: string, locale: "zh" | "en"): ReportDetail {
  const enReady = key !== "2026-10-03";
  return {
    kind,
    key,
    issueNumber: 12,
    title: locale === "en" ? `${SITE.name} Daily Issue` : `${SITE.name} 日报`,
    generatedAt: FIXTURE_AT,
    lead: {
      title: locale === "en" && enReady ? "Lead AI story headline" : "本期头条进展",
      leadParagraph: locale === "en" && enReady ? "English lead paragraph." : "本期导读段落。",
    },
    leadItemId: "en-ready",
    overview: null,
    highlights: [citation("en-ready", locale === "en" ? "Highlighted English story" : "亮点报道")],
    sections: [],
    flashes: [],
    cover: null,
    metrics: {},
    readingMinutes: 2,
    prev: null,
    next: null,
    mentions: [],
    enIndexable: enReady,
  };
}

const hits: string[] = [];
let web: WebServer;

const api = fakeApi((url, res) => {
  hits.push(`${url.pathname}${url.search}`);
  const locale: "zh" | "en" = url.pathname.startsWith("/api/site/en/") ? "en" : "zh";
  const path = url.pathname.replace(/^\/api\/site\/en\//, "/api/site/");
  if (path === "/api/site/timeline") {
    const it = feedItem({ id: "en-ready", title: locale === "en" ? "OpenAI releases new reasoning model" : "模型发布最新进展" });
    return { filters: { channel: "all", category: null, tag: null }, cards: [{ key: it.id, anchorAt: FIXTURE_AT, item: it, group: null }], nextCursor: null, hot: null, dayCounts: { "2026-10-04": 1 } };
  }
  if (path === "/api/site/hot") return { computedAt: FIXTURE_AT, windowHours: 48, entries: [] };
  if (path === "/api/site/topics/openai") {
    const page = Number(url.searchParams.get("page") ?? 1);
    const topic: TopicPage = {
      topic: { slug: "openai", name: "OpenAI", group: "company", groupName: "公司", definition: "OpenAI latest releases and research.", brand: null, total: 25, poolTotal: 30, recent: 3, latest: { title: "OpenAI launches o4 reasoning", at: FIXTURE_AT }, indexable: true },
      modules: {},
      items: [feedItem({ id: "en-ready", title: locale === "en" ? "OpenAI launches o4 reasoning" : "OpenAI 发布新推理模型" })],
      tagTopics: {},
      page,
      pageCount: 2,
      pageSize: 20,
    };
    return topic;
  }
  const itemMatch = /^\/api\/site\/items\/([^/]+)$/.exec(path);
  if (itemMatch) {
    const id = itemMatch[1]!;
    if (id === "withdrawn-item") {
      res.statusCode = 410;
      res.setHeader("Content-Type", "application/problem+json");
      res.setHeader("Cache-Control", "public, max-age=60, s-maxage=3600");
      return { type: "/problems/withdrawn", title: "Gone", status: 410, code: "withdrawn", detail: "item withdrawn", error: "gone" };
    }
    const found = makeItem(id, locale);
    if (found) {
      if (id === "en-untranslated") {
        res.setHeader("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
        res.setHeader("Cache-Control", "public, max-age=60, s-maxage=60, must-revalidate");
      }
      return found;
    }
  }
  const storyMatch = /^\/api\/site\/stories\/([^/]+)$/.exec(path);
  if (storyMatch) {
    const found = makeStory(storyMatch[1]!, locale);
    if (found) return found;
  }
  const reportMatch = /^\/api\/site\/reports\/(daily|weekly|monthly)\/(.+)$/.exec(path);
  if (reportMatch) {
    const kind = reportMatch[1] as ReportKind;
    const rest = reportMatch[2]!;
    if (rest === "latest-page") {
      const report = makeReport(kind, "2026-10-04", locale);
      return { report, index: [{ key: report.key, issueNumber: 12, title: report.title, count: 1 }] };
    }
    if (rest.startsWith("navigation/")) {
      return { items: [{ key: "2026-10-04", issueNumber: 12, title: "Issue", count: 1 }, { key: "2026-10-03", issueNumber: 11, title: "Issue", count: 1 }] };
    }
    if (rest === "2026-10-04" || rest === "2026-10-03") return makeReport(kind, rest, locale);
  }
  return undefined;
});

before(async () => { web = await startWebServer(api); });
after(async () => { await web?.stop(); });

function hreflangs($: cheerio.CheerioAPI): Record<string, string> {
  const out: Record<string, string> = {};
  $('link[rel="alternate"][hreflang]').each((_, el) => {
    const lang = $(el).attr("hreflang");
    const href = $(el).attr("href");
    if (lang && href) out[lang] = href;
  });
  return out;
}

function isNoindex($: cheerio.CheerioAPI): boolean {
  const robots = ($('meta[name="robots"]').attr("content") ?? "").toLowerCase();
  const googlebot = ($('meta[name="googlebot"]').attr("content") ?? "").toLowerCase();
  return robots.includes("noindex") || googlebot.includes("noindex");
}

function structured($: cheerio.CheerioAPI): Array<Record<string, unknown>> {
  return $('script[type="application/ld+json"]').toArray().flatMap((node) => JSON.parse($(node).text()));
}

// Gate 1: SSR hreflang bidirectional reciprocity & atomic EN indexability.
test("Gate 1: ZH<->EN hreflang is strictly reciprocal and never points to noindex, googleNoindex, untranslated, or thin EN", { skip: !ENGLISH }, async () => {
  const pairs: Array<{ zh: string; en: string; expectHreflang: boolean; expectEnNoindex: boolean }> = [
    { zh: "/", en: "/en", expectHreflang: true, expectEnNoindex: false },
    { zh: "/items/en-ready", en: "/en/items/en-ready", expectHreflang: true, expectEnNoindex: false },
    { zh: "/items/en-untranslated", en: "/en/items/en-untranslated", expectHreflang: false, expectEnNoindex: true },
    { zh: "/items/en-thin", en: "/en/items/en-thin", expectHreflang: false, expectEnNoindex: true },
    { zh: "/items/google-noindex", en: "/en/items/google-noindex", expectHreflang: false, expectEnNoindex: true },
    { zh: "/items/unlisted", en: "/en/items/unlisted", expectHreflang: false, expectEnNoindex: true },
    { zh: "/story/story-ready", en: "/en/story/story-ready", expectHreflang: true, expectEnNoindex: false },
    { zh: "/story/story-en-wait", en: "/en/story/story-en-wait", expectHreflang: false, expectEnNoindex: true },
    { zh: "/story/story-single", en: "/en/story/story-single", expectHreflang: false, expectEnNoindex: true },
    { zh: "/daily/2026-10-04", en: "/en/daily/2026-10-04", expectHreflang: true, expectEnNoindex: false },
    { zh: "/daily/2026-10-03", en: "/en/daily/2026-10-03", expectHreflang: false, expectEnNoindex: true },
  ];
  for (const pair of pairs) {
    const [zhRes, enRes] = await Promise.all([fetch(`${web.origin}${pair.zh}`), fetch(`${web.origin}${pair.en}`)]);
    assert.equal(zhRes.status, 200, pair.zh);
    assert.equal(enRes.status, 200, pair.en);
    const [$zh, $en] = [cheerio.load(await zhRes.text()), cheerio.load(await enRes.text())];
    const zhAlts = hreflangs($zh);
    const enAlts = hreflangs($en);
    assert.equal(isNoindex($en), pair.expectEnNoindex, `${pair.en} noindex state`);
    if (pair.expectHreflang) {
      assert.equal(isNoindex($zh), false, `${pair.zh} must be indexable when emitting hreflang`);
      assert.equal(isNoindex($en), false, `${pair.en} must be indexable when targeted by hreflang`);
      const expected = { [SITE.locale]: `${web.origin}${pair.zh}`, en: `${web.origin}${pair.en}`, "x-default": `${web.origin}${pair.zh}` };
      assert.deepEqual(zhAlts, expected, `${pair.zh} hreflang set`);
      assert.deepEqual(enAlts, expected, `${pair.en} reciprocal hreflang set`);
    } else {
      assert.deepEqual(zhAlts, {}, `${pair.zh} must suppress hreflang`);
      assert.deepEqual(enAlts, {}, `${pair.en} must suppress hreflang`);
    }
    // Temporary translation waits on EN must not lock noindex in long shared caches.
    if (pair.en === "/en/items/en-untranslated" || pair.en === "/en/story/story-en-wait" || pair.en === "/en/daily/2026-10-03") {
      const sMaxAge = Number(enRes.headers.get("cache-control")?.match(/s-maxage=(\d+)/)?.[1] ?? Infinity);
      assert.ok(sMaxAge <= 60, `${pair.en} waiting EN page should cap s-maxage <= 60 (got ${sMaxAge})`);
    }
  }
});

// Gate 4: JSON-LD, H1 hygiene & non-duplicate sibling metadata.
test("Gate 4: JSON-LD, H1 hygiene and metadata uniqueness hold across home, daily, story and EN topic pages", async () => {
  const [latestRes, datedRes, summaryStoryRes, homeRes] = await Promise.all([
    fetch(`${web.origin}/daily`),
    fetch(`${web.origin}/daily/2026-10-04`),
    fetch(`${web.origin}/story/story-summary-only`),
    fetch(`${web.origin}/`),
  ]);
  const [$latest, $dated, $story, $home] = await Promise.all([latestRes, datedRes, summaryStoryRes, homeRes].map(async (r) => cheerio.load(await r.text())));

  // /daily is a CollectionPage pointing to /daily/:date; only /daily/:date emits NewsArticle.
  const latestLd = structured($latest);
  const datedLd = structured($dated);
  assert.equal(latestLd.find((n) => n["@type"] === "NewsArticle"), undefined, "/daily hub must not duplicate dated NewsArticle");
  const hub = latestLd.find((n) => n["@type"] === "CollectionPage") as Record<string, any> | undefined;
  assert.ok(hub, "/daily hub must emit CollectionPage JSON-LD");
  assert.equal(hub.mainEntity?.url, `${web.origin}/daily/2026-10-04`, "/daily CollectionPage points to dated canonical");
  assert.ok(datedLd.some((n) => n["@type"] === "NewsArticle"), "/daily/:date must emit NewsArticle");

  // Story emits NewsArticle when summary exists even without a digest.
  assert.ok(structured($story).some((n) => n["@type"] === "NewsArticle"), "indexable story with summary must emit NewsArticle");

  // Homepage keeps its original H1 and clean h1 -> h2 -> h3 hierarchy.
  assert.equal($home("h1").text().trim(), "精选", "homepage h1 keeps original copy");
  assert.ok($home("main h2").length >= 1, "homepage timeline must render h2 day headings");
  assert.ok($home("main h3").length >= 1, "homepage cards must render h3 headings under h2");

  if (ENGLISH) {
    const [enDailyRes, enTopicRes, enHomeRes] = await Promise.all([
      fetch(`${web.origin}/en/daily`),
      fetch(`${web.origin}/en/topics/openai`),
      fetch(`${web.origin}/en`),
    ]);
    const [$enDaily, $enTopic, $enHome] = await Promise.all([enDailyRes, enTopicRes, enHomeRes].map(async (r) => cheerio.load(await r.text())));
    const enDailyH1 = $enDaily("h1").text().replace(/\s+/g, " ").trim();
    assert.equal($enDaily("h1 svg").length, 0, "/en/daily h1 must not embed SVG nameplate text");
    assert.ok(!/AI DAILY|\)[A-Za-z]/.test(enDailyH1), `/en/daily h1 must not concatenate SVG nameplate text (got "${enDailyH1}")`);
    assert.equal(structured($enDaily).find((n) => n["@type"] === "NewsArticle"), undefined, "/en/daily must not duplicate dated NewsArticle");
    assert.equal($enHome("h1").text().trim(), "Top Picks", "EN homepage h1 keeps original copy");
    const enTopicDesc = $enTopic('meta[name="description"]').attr("content") ?? "";
    assert.ok(enTopicDesc.includes("OpenAI launches o4 reasoning"), `EN topic meta description must include translated headline (got "${enTopicDesc}")`);
  }
  // Topic page 1 holds edge cache for 1 hour (avoiding 5-minute origin churn on high-frequency crawlers)
  // while keeping browser max-age within the 5-minute withdrawal window; page 2+ holds 5 minutes.
  const [topicP1Res, topicP2Res] = await Promise.all([
    fetch(`${web.origin}/topics/openai`),
    fetch(`${web.origin}/topics/openai/page/2`),
  ]);
  assert.equal(topicP1Res.status, 200);
  assert.equal(topicP2Res.status, 200);
  const p1Cc = topicP1Res.headers.get("cache-control") ?? "";
  const p2Cc = topicP2Res.headers.get("cache-control") ?? "";
  const p1Edge = Number(p1Cc.match(/s-maxage=(\d+)/)?.[1] ?? 0);
  const p1BrowserMatch = p1Cc.match(/(?:^|,)\s*max-age=(\d+)/);
  const p1Browser = Number(p1BrowserMatch?.[1] ?? 0);
  const p2Edge = Number(p2Cc.match(/s-maxage=(\d+)/)?.[1] ?? 0);
  const p2BrowserMatch = p2Cc.match(/(?:^|,)\s*max-age=(\d+)/);
  const p2Browser = Number(p2BrowserMatch?.[1] ?? 0);
  assert.ok(p1Edge >= 3500 && p1Edge <= 3600, `topic page 1 s-maxage should be ~3600s (got ${p1Cc})`);
  assert.ok(p1BrowserMatch && p1Browser >= 1 && p1Browser <= 300, `topic page 1 must explicitly cap browser max-age <=300s (got ${p1Cc})`);
  assert.ok(p2Edge >= 250 && p2Edge <= 300, `topic page 2 s-maxage should be ~300s (got ${p2Cc})`);
  assert.ok(p2BrowserMatch && p2Browser >= 1 && p2Browser <= 300, `topic page 2 must explicitly cap browser max-age <=300s (got ${p2Cc})`);
});

// Gate 5: HTML weight (no double-serialized article body) & SSR upstream query budget.
test("Gate 5: article body is never double-serialized in SSR HTML, followups are inlined, and /agent skips /api/health", async () => {
  hits.length = 0;
  const heavyRes = await fetch(`${web.origin}/items/heavy-body`);
  assert.equal(heavyRes.status, 200);
  const heavyHtml = await heavyRes.text();
  const occurrences = heavyHtml.split(SENTINEL).length - 1;
  assert.equal(occurrences, 1, `expected body sentinel exactly once in SSR HTML, found ${occurrences}`);
  assert.ok(Buffer.byteLength(heavyHtml, "utf8") < Buffer.byteLength(HEAVY_BODY, "utf8") + 100_000, "article SSR HTML must not double body weight");

  hits.length = 0;
  const followRes = await fetch(`${web.origin}/items/with-followups`);
  assert.equal(followRes.status, 200);
  const followHtml = await followRes.text();
  assert.ok(followHtml.includes("Follow-up article title"), "inlined followups render in SSR HTML");
  assert.equal(hits.filter((h) => h.includes("/followups")).length, 0, "inlined followups must eliminate the 2nd /followups HTTP request");

  hits.length = 0;
  const agentRes = await fetch(`${web.origin}/agent`);
  assert.equal(agentRes.status, 200);
  await agentRes.text();
  assert.equal(hits.filter((h) => h === "/api/health").length, 0, "/agent SSR must not call /api/health");
});

// Gate 6: Bot parity, 410 withdrawn edge caching, .data X-Robots-Tag, and ETag exp/sig stability.
test("Gate 6: crawlers see identical SSR main content, withdrawn items cache 410, .data is noindex, and ETags survive img-proxy rotation", async () => {
  const chromeUa = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const botUas = [
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
    "Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0",
  ];
  for (const route of ["/", "/items/en-ready", "/daily/2026-10-04", "/story/story-ready"]) {
    const baseRes = await fetch(`${web.origin}${route}`, { headers: { "user-agent": chromeUa } });
    assert.equal(baseRes.status, 200, route);
    const $base = cheerio.load(await baseRes.text());
    const expectedH1 = $base("h1").text().replace(/\s+/g, " ").trim();
    const expectedMain = $base("main").text().replace(/\s+/g, " ").trim();
    for (const ua of botUas) {
      const botRes = await fetch(`${web.origin}${route}`, { headers: { "user-agent": ua } });
      assert.equal(botRes.status, 200, `${route} for ${ua}`);
      const $bot = cheerio.load(await botRes.text());
      assert.equal($bot("h1").text().replace(/\s+/g, " ").trim(), expectedH1, `${route} H1 parity for ${ua}`);
      assert.equal($bot("main").text().replace(/\s+/g, " ").trim(), expectedMain, `${route} main content parity for ${ua}`);
    }
  }

  // Confirmed withdrawn item -> 410 with bounded shared cache; missing item -> 404 private, no-store.
  const goneRes = await fetch(`${web.origin}/items/withdrawn-item`);
  assert.equal(goneRes.status, 410);
  const goneCc = goneRes.headers.get("cache-control") ?? "";
  assert.ok(goneCc.includes("public") && goneCc.includes("s-maxage=3600"), `410 should edge-cache 1h (got ${goneCc})`);
  await goneRes.text();

  const missingRes = await fetch(`${web.origin}/items/does-not-exist-404`);
  assert.equal(missingRes.status, 404);
  assert.match(missingRes.headers.get("cache-control") ?? "", /private.*no-store|no-store.*private/);
  await missingRes.text();

  // React Router .data endpoints carry X-Robots-Tag: noindex.
  const dataRes = await fetch(`${web.origin}/about.data`);
  assert.equal(dataRes.status, 200);
  assert.equal(dataRes.headers.get("x-robots-tag"), "noindex");
  await dataRes.text();

  // /en/items/:id/original 301s to /en/items/:id; ZH /original link carries rel=nofollow.
  if (ENGLISH) {
    const origRedirect = await fetch(`${web.origin}/en/items/en-ready/original`, { redirect: "manual" });
    assert.equal(origRedirect.status, 301);
    assert.equal(origRedirect.headers.get("location"), "/en/items/en-ready");
  }
  const zhItem = cheerio.load(await (await fetch(`${web.origin}/items/en-ready`)).text());
  const origTab = zhItem('a[href="/items/en-ready/original"]');
  if (origTab.length > 0) assert.match(origTab.attr("rel") ?? "", /\bnofollow\b/);

  // SsrCache ETag stays stable within the same 30-day signature window (304), and MUST change when
  // exp/sig rotates so conditional fetches never keep HTML holding expired image links.
  proxySigEpoch = 1;
  const first = await fetch(`${web.origin}/items/en-ready`);
  const etag1 = first.headers.get("etag");
  assert.ok(etag1, "SSR item page must emit an ETag");
  await first.text();
  const sameWindow = await fetch(`${web.origin}/items/en-ready`, { headers: { "if-none-match": etag1 } });
  assert.equal(sameWindow.status, 304, "ETag must reuse 304 within the same signature window");
  proxySigEpoch = 2;
  const rotated = await fetch(`${web.origin}/items/en-ready`, { headers: { "if-none-match": etag1 } });
  assert.equal(rotated.status, 200, "ETag must bust 304 when img-proxy exp/sig rotates to prevent expired links");
  assert.notEqual(rotated.headers.get("etag"), etag1);
  await rotated.text();
});

// Gate 7: utility links are nofollow, sidebar stays clean, and trailing-slash/case routes 301 cleanly.
test("Gate 7: utility links are nofollow, sidebar omits unsolicited language footer link, and trailing-slash/case routes 301 cleanly", async () => {
  const $zhHome = cheerio.load(await (await fetch(`${web.origin}/`)).text());
  if (ENGLISH) {
    assert.equal($zhHome('aside a[href="/en"]').length, 0, "sidebar footer must not inject visible English link");
  }
  for (const utility of ["/starred", "/feedback"]) {
    const links = $zhHome(`aside a[href="${utility}"]`);
    assert.ok(links.length >= 1, `sidebar should link to ${utility}`);
    links.each((_, el) => {
      assert.match($zhHome(el).attr("rel") ?? "", /\bnofollow\b/, `sidebar ${utility} must carry rel="nofollow"`);
    });
  }

  for (const [from, to] of [
    ["/hot/", "/hot"],
    ["/HOT", "/hot"],
    ["/DAILY", "/daily"],
    ["/daily/2026-10-04/", "/daily/2026-10-04"],
    ["/topics/OpenAI/", "/topics/openai"],
    ...(ENGLISH ? [["/en/", "/en"], ["/EN/HOT/", "/en/hot"]] as const : []),
  ] as const) {
    const d = resolveRedirect(from, "");
    assert.equal(d?.status, 301, `${from} status`);
    assert.equal(d?.location, to, `${from} location`);
    assert.equal(d?.headers["Cache-Control"], "private, no-store", `${from} preserves query strings so it must never enter shared caches`);
    const withQuery = resolveRedirect(from, "?utm=1");
    assert.equal(withQuery?.status, 301, `${from}?utm=1 status`);
    assert.equal(withQuery?.location, `${to}?utm=1`, `${from}?utm=1 location`);
    assert.equal(withQuery?.headers["Cache-Control"], "private, no-store", `${from}?utm=1 must not enter shared caches`);
  }
  if (ENGLISH) {
    for (const [from, to, search] of [
      ["/en/items/en-ready/original", "/en/items/en-ready", ""],
      ["/en/items/en-ready/original", "/en/items/en-ready?utm_source=legacy", "?utm_source=legacy"],
      ["/en/items/en-ready/original.data", "/en/items/en-ready.data?utm_source=legacy", "?utm_source=legacy"],
    ] as const) {
      const orig = resolveRedirect(from, search);
      assert.equal(orig?.status, 301, `${from}${search}`);
      assert.equal(orig?.location, to, `${from}${search}`);
      assert.equal(orig?.headers["Cache-Control"], "private, no-store", `${from}${search} preserves query strings so it must never enter shared caches`);
    }

    // Waiting-for-EN ZH pages must also be capped to <= 60s at SSR (via upstream X-Accel-Expires / waitingEn),
    // while ready historical ZH pages keep their long edge TTL.
    for (const waitingPath of ["/items/en-untranslated", "/daily/2026-10-03", "/story/story-en-wait"]) {
      const res = await fetch(`${web.origin}${waitingPath}`);
      assert.equal(res.status, 200, waitingPath);
      const sMaxAge = Number(res.headers.get("cache-control")?.match(/s-maxage=(\d+)/)?.[1] ?? "999999");
      assert.ok(sMaxAge > 0 && sMaxAge <= 60, `${waitingPath} must cap SSR s-maxage <= 60 while waiting for EN (got ${res.headers.get("cache-control")})`);
    }
    const readyZh = await fetch(`${web.origin}/items/en-ready`);
    assert.equal(readyZh.status, 200);
    const readySMaxAge = Number(readyZh.headers.get("cache-control")?.match(/s-maxage=(\d+)/)?.[1] ?? "0");
    assert.ok(readySMaxAge >= 3600, `/items/en-ready historical ZH page keeps long edge TTL (got ${readyZh.headers.get("cache-control")})`);
  }
});

// Media revocation cache concurrency guard: an invalidation arriving while a pre-withdrawal query
// is in flight must never poison the cache or clobber a newer load.
test("Gate 6d: revocation cache rejects stale pre-withdrawal snapshots when invalidated mid-flight", async () => {
  setCacheNotifyConnectedForTest(true);
  try {
    const nowMs = Date.parse(FIXTURE_AT);
    const revokedHash = "revoked-hash-after-withdrawal";
    const expiresAt = nowMs + 60_000;
    const firstGate = Promise.withResolvers<Map<string, number>>();
    const secondGate = Promise.withResolvers<Map<string, number>>();
    let loads = 0;

    const cache = createRevocationCache(async () => {
      loads++;
      if (loads === 1) return firstGate.promise;
      if (loads === 2) return secondGate.promise;
      return new Map([[revokedHash, expiresAt]]);
    });

    // 1. Caller A starts loading before withdrawal.
    const callerA = cache.get(nowMs);
    assert.equal(loads, 1);

    // 2. Withdrawal commits and invalidation fires while load #1 is still in flight.
    cache.invalidate();

    // 3. Caller B arrives after invalidation -> must start a fresh load #2 instead of sharing stale load #1.
    const callerB = cache.get(nowMs);
    assert.equal(loads, 2);

    // 4. Stale pre-withdrawal load #1 resolves first -> must NOT poison the cache or clear load #2.
    firstGate.resolve(new Map());
    // 5. Post-withdrawal load #2 resolves -> BOTH callers must observe the revoked hash.
    secondGate.resolve(new Map([[revokedHash, expiresAt]]));

    const [mapA, mapB] = await Promise.all([callerA, callerB]);
    assert.equal(mapA.get(revokedHash), expiresAt, "caller A must retry and observe post-withdrawal state");
    assert.equal(mapB.get(revokedHash), expiresAt, "caller B must observe post-withdrawal state");

    // 6. Subsequent reads hit the post-withdrawal cache with zero extra loads within 60s TTL.
    const cached = await cache.get(nowMs);
    assert.equal(cached.get(revokedHash), expiresAt);
    assert.equal(loads, 2, "stale load #1 must not have poisoned or cleared the post-withdrawal cache");

    // 7. After the 60s freshness TTL, the cache self-heals with a fresh load even without an explicit notify.
    const refreshed = await cache.get(nowMs + 60_000);
    assert.equal(refreshed.get(revokedHash), expiresAt);
    assert.equal(loads, 3, "cache must self-heal after 60s TTL even if a NOTIFY was missed");
  } finally {
    setCacheNotifyConnectedForTest(null);
  }
});
