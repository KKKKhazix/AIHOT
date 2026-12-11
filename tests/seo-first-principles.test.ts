// Mechanical DB-backed SEO & API contract gates (engine-pure, shared with the open-source edition):
// - Gate 2: Atomic EN sitemap integrity (en-news.xml present, zero Chinese titles, zero partial/ZH-origin stubs);
// - Gate 3: Full sitemap validity, monthly item sharding, <50k cap, zero cross-shard duplicates, accurate <lastmod>;
// - Gate 6b: Confirmed withdrawn HTTP 410 vs missing 404, and hot-topics heat-ban across v1 JSON, agent Markdown & MCP.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import sharp from "sharp";
import { PgBoss } from "pg-boss";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ENGLISH, needsEnglish } from "@aihot/contracts/english";
import { MCP_TOOL_NAMES } from "@aihot/contracts/mcp";
import { AVIF_MODE_SUFFIX } from "@aihot/contracts/site";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { reviseMaterial, updatePresentation } from "@aihot/backend/content/materials";
import type { HotEntry } from "@aihot/backend/events/hot";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { dispatchLocalCacheInvalidation, PUBLIC_CACHE_CHANNEL } from "@aihot/backend/lib/cache-notify";
import { sha256 } from "@aihot/backend/lib/ids";
import { proxiedImage, purgeableMediaUrls, signature } from "@aihot/backend/media/imgproxy";
import { publishArticle, republishSource } from "@aihot/backend/publication/publish";
import { loadSitemap } from "@aihot/backend/publication/sitemap";
import { TOPICS } from "@aihot/backend/publication/topics";
import { buildApp } from "../apps/api/src/app.ts";

const T = `seo-gate-${tag()}`;
const SRC_A = `${T}-src-a`;
const SRC_B = `${T}-src-b`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RECENT_AT = new Date(Date.now() - 2 * HOUR);
const PAST_MONTH_AT = new Date(Date.now() - 45 * DAY);
const LONG_EN_BODY = "This is a full English technical report covering model architecture, evaluation methodology, and real-world benchmarks. ".repeat(8);
const LONG_ZH_BODY = "这是一篇完整的中文原创报道正文，涵盖架构细节、实测对比以及部署方案分析。".repeat(12);
const SECRET_HEAT = 98.765;

let app: Awaited<ReturnType<typeof buildApp>>;

async function addEnCopy(zh: string, en: string) {
  await sql`INSERT INTO english_copy (zh_hash, zh, kind, en)
    VALUES (${sha256(zh)}, ${zh}, 'text', ${en})
    ON CONFLICT (zh_hash) DO UPDATE SET en = EXCLUDED.en`;
}

async function seedArticle(opts: {
  id: string;
  sourceId?: string;
  at: Date;
  language: "en" | "zh";
  title: string;
  summary: string;
  reason?: string | null;
  bodyText: string;
  visibility?: "public" | "withdrawn";
  withAnalysis?: boolean;
  tags?: string[];
}) {
  const src = opts.sourceId ?? SRC_A;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, language, timeline_at, discovered_at, body_status, body_text, body_html)
    VALUES (${opts.id}, ${src}, ${opts.id}, ${`https://example.org/${opts.id}`}, ${opts.title}, ${opts.language}, ${opts.at}, ${opts.at}, 'ok', ${opts.bodyText}, ${`<p>${opts.bodyText}</p>`})`;
  let analysisId: number | null = null;
  if (opts.withAnalysis !== false) {
    const [a] = await sql<{ id: number }[]>`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
      VALUES (${opts.id}, 1, 'rule', 'pass', 'ai-models', ${opts.title}, ${opts.summary}, 88, true) RETURNING id`;
    analysisId = a!.id;
  }
  await sql`INSERT INTO publications (article_id, analysis_id, source_id, title, summary, reason, url, timeline_at, discovered_at, sort_at,
      selected, seat, eligible, indexable, visibility, selected_ready_at, visible_after, channel, category, body_mode, tags, updated_at)
    VALUES (${opts.id}, ${analysisId}, ${src}, ${opts.title}, ${opts.summary}, ${opts.reason ?? null}, ${`https://example.org/${opts.id}`},
      ${opts.at}, ${opts.at}, ${opts.at}, true, ${opts.reason != null}, true, true, ${opts.visibility ?? "public"}, ${opts.at}, ${opts.at}, 'news', 'ai-models', 'full', ${opts.tags ?? []}, ${opts.at})`;
}

const IDS = {
  enFull: `${T}-en-full`,
  enPartial: `${T}-en-partial`,
  zhOrigin: `${T}-zh-origin`,
  pastMonth: `${T}-past-month`,
  withdrawn: `${T}-withdrawn`,
  storyA1: `${T}-story-a1`,
  storyA2: `${T}-story-a2`,
  storyB1: `${T}-story-b1`,
  storyB2: `${T}-story-b2`,
};
const STORY_FULL_ID = randomUUID();
const STORY_PARTIAL_ID = randomUUID();
const DAILY_FULL_KEY = "2099-09-12";
const DAILY_PARTIAL_KEY = "2099-09-11";

before(async () => {
  app = await buildApp();
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext) VALUES
    (${SRC_A}, 'Gate Source A', 'rss', 'T1', 'editorial', true, true),
    (${SRC_B}, 'Gate Source B', 'rss', 'T1', 'editorial', true, true)`;

  // 1. English-origin item with COMPLETE atomic English copy (recent, <48h).
  const fullTitle = `${T} 全英文就绪报道`;
  const fullSummary = `${T} 全英文就绪摘要。`;
  await seedArticle({ id: IDS.enFull, at: RECENT_AT, language: "en", title: fullTitle, summary: fullSummary, bodyText: LONG_EN_BODY });
  await addEnCopy(fullTitle, "Complete English Ready Article");
  await addEnCopy(fullSummary, "Complete English ready summary.");

  // 2. English-origin item with PARTIAL English copy (title translated, summary missing).
  const partialTitle = `${T} 仅标题翻译报道`;
  const partialSummary = `${T} 未翻译的中文摘要。`;
  await seedArticle({ id: IDS.enPartial, at: RECENT_AT, language: "en", title: partialTitle, summary: partialSummary, bodyText: LONG_EN_BODY });
  await addEnCopy(partialTitle, "Partial Title Only Article");

  // 3. Chinese-origin item with full English title+summary (body stripped on /en -> thinEnglish stub!).
  const zhTitle = `${T} 中文原创正文报道`;
  const zhSummary = `${T} 中文原创正文摘要。`;
  await seedArticle({ id: IDS.zhOrigin, at: RECENT_AT, language: "zh", title: zhTitle, summary: zhSummary, bodyText: LONG_ZH_BODY });
  await addEnCopy(zhTitle, "Chinese Origin Translated Title");
  await addEnCopy(zhSummary, "Chinese origin translated summary.");

  // 4. Past-month item (creates a second closed monthly shard items-YYYY-MM.xml).
  const pastTitle = `${T} 历史月份报道`;
  const pastSummary = `${T} 历史月份摘要。`;
  await seedArticle({ id: IDS.pastMonth, at: PAST_MONTH_AT, language: "en", title: pastTitle, summary: pastSummary, bodyText: LONG_EN_BODY });
  await addEnCopy(pastTitle, "Closed Month Historical Report");
  await addEnCopy(pastSummary, "Closed month historical summary.");

  // 5. Confirmed withdrawn item (must return HTTP 410, NOT 200 or 404).
  await seedArticle({ id: IDS.withdrawn, at: RECENT_AT, language: "en", title: `${T} 已撤稿报道`, summary: "撤稿摘要", bodyText: LONG_EN_BODY, visibility: "withdrawn" });

  // 6. Stories: 2-source EN-complete vs 2-source EN-partial (stories.summary matches a listed report summary).
  const storyFullTitle = `${T} 双源完整英文事件`;
  const storyFullSummary = `${T} 双源完整英文事件摘要。`;
  const storyPartTitle = `${T} 双源未完成英文事件`;
  const storyPartSummary = `${T} 双源尚未翻译事件摘要。`;
  await addEnCopy(storyFullTitle, "Multi-Source Complete English Story");
  await addEnCopy(storyFullSummary, "Multi-source complete English story summary.");
  await addEnCopy(storyPartTitle, "Multi-Source Partial Story Title");

  await seedArticle({ id: IDS.storyA1, sourceId: SRC_A, at: RECENT_AT, language: "en", title: `${T} 报道A1`, summary: storyFullSummary, bodyText: LONG_EN_BODY });
  await seedArticle({ id: IDS.storyA2, sourceId: SRC_B, at: RECENT_AT, language: "en", title: `${T} 报道A2`, summary: storyFullSummary, bodyText: LONG_EN_BODY });
  await seedArticle({ id: IDS.storyB1, sourceId: SRC_A, at: RECENT_AT, language: "en", title: `${T} 报道B1`, summary: storyPartSummary, bodyText: LONG_EN_BODY });
  await seedArticle({ id: IDS.storyB2, sourceId: SRC_B, at: RECENT_AT, language: "en", title: `${T} 报道B2`, summary: storyPartSummary, bodyText: LONG_EN_BODY });

  const [stFull] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, summary, latest_at)
    VALUES (${STORY_FULL_ID}, ${storyFullTitle}, ${storyFullSummary}, ${RECENT_AT}) RETURNING id`;
  const [fFull] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${randomUUID()}, ${stFull!.id}, '事实') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fFull!.id}, ${IDS.storyA1}, 'primary'), (${fFull!.id}, ${IDS.storyA2}, 'report')`;

  const [stPart] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, summary, latest_at)
    VALUES (${STORY_PARTIAL_ID}, ${storyPartTitle}, ${storyPartSummary}, ${RECENT_AT}) RETURNING id`;
  const [fPart] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${randomUUID()}, ${stPart!.id}, '事实') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fPart!.id}, ${IDS.storyB1}, 'primary'), (${fPart!.id}, ${IDS.storyB2}, 'report')`;

  // 7. Cited reports: one EN-complete, one EN-partial.
  const leadFull = `${T} 英文就绪头条`;
  const leadFullPara = `${T} 英文就绪导读段落。`;
  const leadPart = `${T} 英文缺失导读头条`;
  const leadPartPara = `${T} 未翻译导读段落。`;
  await addEnCopy(leadFull, "English Ready Daily Lead");
  await addEnCopy(leadFullPara, "English ready daily lead paragraph.");
  await addEnCopy(leadPart, "English Partial Daily Lead");
  const fullReportContent = {
    lead: { title: leadFull, leadParagraph: leadFullPara },
    highlights: [{ itemId: IDS.enFull, title: fullTitle, summary: fullSummary }],
    sections: [{ label: "模型", items: [{ itemId: IDS.enFull, title: fullTitle, summary: fullSummary }] }],
    flashes: [],
  };
  const partialReportContent = {
    lead: { title: leadPart, leadParagraph: leadPartPara },
    highlights: [{ itemId: IDS.enFull, title: fullTitle, summary: fullSummary }],
    sections: [],
    flashes: [],
  };
  await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at, updated_at) VALUES
    ('daily', ${DAILY_FULL_KEY}, ${PAST_MONTH_AT}, ${RECENT_AT}, ${sql.json(fullReportContent)}, ${RECENT_AT}, ${RECENT_AT}),
    ('daily', ${DAILY_PARTIAL_KEY}, ${PAST_MONTH_AT}, ${RECENT_AT}, ${sql.json(partialReportContent)}, ${RECENT_AT}, ${RECENT_AT})`;

  // 8. Published hot_rankings entry carrying a distinctive internal heat score to verify heat-ban completeness.
  const entries: HotEntry[] = [{
    rank: 1,
    storyId: stFull!.id,
    storyPublicId: STORY_FULL_ID,
    title: storyFullTitle,
    heat: SECRET_HEAT,
    trend: "up",
    trendPct: 42,
    badges: [],
    participantCount: 2,
    sourceCount: 2,
    signalCount: 0,
    reportCount: 2,
    sourceNames: ["Gate Source A", "Gate Source B"],
    latestAt: RECENT_AT.toISOString(),
    firstReportAt: RECENT_AT.toISOString(),
    representativeItemId: IDS.storyA1,
    representativeUrl: `https://example.org/${IDS.storyA1}`,
    representativeSource: "Gate Source A",
    participants: [
      { sourceId: SRC_A, name: "Gate Source A", kind: "editorial", tier: "T1" },
      { sourceId: SRC_B, name: "Gate Source B", kind: "editorial", tier: "T1" },
    ],
  }];
  await sql`INSERT INTO hot_rankings (computed_at, rule_version, entries, published) VALUES (${RECENT_AT}, 'test', ${sql.json(entries as never)}, true)`;
});

after(async () => {
  await app?.close();
  await stopBoss();
  await closeDb();
});

const extractLocs = (xml: string) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!);

function hasForbiddenHeatKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasForbiddenHeatKey);
  if (!value || typeof value !== "object") return false;
  for (const [k, v] of Object.entries(value)) {
    if (k === "heat" || k === "trendPct") return true;
    if (hasForbiddenHeatKey(v)) return true;
  }
  return false;
}

// Gate 2: Atomic EN sitemap integrity & en-news.xml purity.
test("Gate 2: EN sitemaps exclude partial translations and ZH-origin stubs, and en-news.xml carries pure English titles", { skip: !ENGLISH }, async () => {
  const indexRes = await app.inject("/sitemap.xml");
  assert.equal(indexRes.statusCode, 200);
  const indexLocs = extractLocs(indexRes.body);
  assert.ok(indexLocs.some((loc) => loc.endsWith("/sitemaps/en-news.xml")), "sitemap.xml must advertise en-news.xml");

  const enNewsRes = await app.inject("/sitemaps/en-news.xml");
  assert.equal(enNewsRes.statusCode, 200);
  assert.match(enNewsRes.body, /<news:language>en<\/news:language>/);
  const enNewsTitles = [...enNewsRes.body.matchAll(/<news:title>([^<]+)<\/news:title>/g)].map((m) => m[1]!);
  assert.ok(enNewsTitles.length > 0, "en-news.xml must list recent fully translated items");
  for (const title of enNewsTitles) {
    assert.equal(needsEnglish(title), false, `en-news.xml must never contain untranslated CJK text: "${title}"`);
  }
  assert.ok(enNewsRes.body.includes(`/en/items/${IDS.enFull}`), "EN-complete item belongs in en-news.xml");
  assert.ok(!enNewsRes.body.includes(`/en/items/${IDS.enPartial}`), "partially translated item must stay out of en-news.xml");
  assert.ok(!enNewsRes.body.includes(`/en/items/${IDS.zhOrigin}`), "ZH-origin body-stripped stub must stay out of en-news.xml");

  // Monthly en-items-* shards and en-stories / en-reports match atomic readiness.
  const enItemShards = indexLocs.filter((loc) => /\/sitemaps\/en-items-\d{4}-\d{2}\.xml$/.test(loc));
  assert.ok(enItemShards.length >= 1, "at least one en-items-YYYY-MM.xml shard must exist");
  let allEnItemsXml = "";
  for (const shard of enItemShards) {
    const res = await app.inject(new URL(shard).pathname);
    assert.equal(res.statusCode, 200, shard);
    allEnItemsXml += res.body;
  }
  assert.ok(allEnItemsXml.includes(`/en/items/${IDS.enFull}`), "EN-complete item appears in en-items shard");
  assert.ok(!allEnItemsXml.includes(`/en/items/${IDS.enPartial}`), "partial EN item excluded from en-items shard");
  assert.ok(!allEnItemsXml.includes(`/en/items/${IDS.zhOrigin}`), "ZH-origin stub excluded from en-items shard");
  assert.ok(!allEnItemsXml.includes(`/en/items/${IDS.withdrawn}`), "withdrawn item excluded from en-items shard");

  const enStoriesRes = await app.inject("/sitemaps/en-stories.xml");
  assert.equal(enStoriesRes.statusCode, 200);
  assert.ok(enStoriesRes.body.includes(`/en/story/${STORY_FULL_ID}`), "EN-complete story appears in en-stories.xml");
  assert.ok(!enStoriesRes.body.includes(`/en/story/${STORY_PARTIAL_ID}`), "partial EN story excluded from en-stories.xml");

  const enReportsRes = await app.inject("/sitemaps/en-reports.xml");
  assert.equal(enReportsRes.statusCode, 200);
  assert.ok(enReportsRes.body.includes(`/en/daily/${DAILY_FULL_KEY}`), "EN-complete report appears in en-reports.xml");
  assert.ok(!enReportsRes.body.includes(`/en/daily/${DAILY_PARTIAL_KEY}`), "partial EN report excluded from en-reports.xml");

  // API flags agree atomically with the EN sitemaps.
  const zhPartialApi = (await app.inject(`/api/site/items/${IDS.enPartial}`)).json() as { enIndexable?: boolean };
  assert.equal(zhPartialApi.enIndexable, false);
  const zhOriginApi = (await app.inject(`/api/site/items/${IDS.zhOrigin}`)).json() as { enIndexable?: boolean };
  assert.equal(zhOriginApi.enIndexable, false);
  const enOriginApi = (await app.inject(`/api/site/en/items/${IDS.zhOrigin}`)).json() as { thinEnglish?: boolean; enIndexable?: boolean };
  assert.equal(enOriginApi.thinEnglish, true);
  assert.equal(enOriginApi.enIndexable, false);
});

// Gate 3: Full sitemap structure, monthly sharding, <50k cap, zero duplicates, accurate <lastmod>.
test("Gate 3: every sitemap shard is valid, <50k URLs, monthly-sharded, deduplicated and carries accurate <lastmod>", async () => {
  const indexRes = await app.inject("/sitemap.xml");
  assert.equal(indexRes.statusCode, 200);
  assert.match(indexRes.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(indexRes.body, /<sitemapindex\b/);

  const shardLocs = extractLocs(indexRes.body);
  assert.ok(shardLocs.length >= 3);
  const monthItemShards = shardLocs.filter((loc) => /\/sitemaps\/items-\d{4}-\d{2}\.xml$/.test(loc));
  assert.ok(monthItemShards.length >= 2, `items must be sharded by Beijing month (found ${monthItemShards.join(", ")})`);

  // Backward-compatible /sitemaps/items.xml still answers 200 without duplicating index entries.
  const compatItems = await app.inject("/sitemaps/items.xml");
  assert.equal(compatItems.statusCode, 200);
  assert.ok(compatItems.body.includes(`/items/${IDS.enFull}`));
  assert.ok(compatItems.body.includes(`/items/${IDS.pastMonth}`));

  const seenNonNews = new Set<string>();
  for (const loc of shardLocs) {
    const pathname = new URL(loc).pathname;
    const res = await app.inject(pathname);
    assert.equal(res.statusCode, 200, pathname);
    assert.ok(Buffer.byteLength(res.body, "utf8") < 50 * 1024 * 1024, `${pathname} must stay under 50 MB`);
    assert.match(res.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(res.body, /<urlset\b/);
    assert.ok(!/<(?:changefreq|priority)>/.test(res.body), `${pathname} must omit deprecated changefreq/priority`);
    const urls = extractLocs(res.body);
    assert.ok(urls.length < 50_000, `${pathname} must have <50,000 URLs`);
    const isNews = pathname.endsWith("/news.xml") || pathname.endsWith("/en-news.xml");
    if (!isNews) {
      for (const u of urls) {
        assert.equal(seenNonNews.has(u), false, `duplicate URL across non-news shards: ${u} in ${pathname}`);
        seenNonNews.add(u);
      }
    }
  }

  // Cited report and dated shards carry accurate <lastmod>, propagated to sitemap.xml.
  // Policy pages (/terms, /privacy) omit deploy-volatile file mtimes.
  const reportsXml = (await app.inject("/sitemaps/reports.xml")).body;
  const fullReportUrlBlock = new RegExp(`<url>\\s*<loc>[^<]*/daily/${DAILY_FULL_KEY}</loc>\\s*<lastmod>([^<]+)</lastmod>`).exec(reportsXml);
  assert.ok(fullReportUrlBlock, "cited report in reports.xml must carry accurate <lastmod>");
  assert.ok(indexRes.body.includes("<lastmod>"), "sitemap.xml index must propagate <lastmod> from child shards");
  const pagesXml = (await app.inject("/sitemaps/pages.xml")).body;
  assert.match(pagesXml, /<url>\s*<loc>[^<]*\/<\/loc>\s*<lastmod>[^<]+<\/lastmod>/, "pages.xml homepage must carry <lastmod>");
  assert.doesNotMatch(pagesXml, /<loc>[^<]*\/(?:terms|privacy)<\/loc>\s*<lastmod>/, "policy pages must omit deploy-volatile <lastmod>");
});

// Gate 6b: Confirmed withdrawn 410 vs missing 404, and hot-topics heat-ban across HTTP v1, agent & MCP.
test("Gate 6b: withdrawn items return 410 Gone and hot-topics never leaks internal heat via v1, agent or MCP", async () => {
  const gonePaths = [
    `/api/site/items/${IDS.withdrawn}`,
    `/api/site/items/${IDS.withdrawn}/original`,
    ...(ENGLISH ? [`/api/site/en/items/${IDS.withdrawn}`] : []),
  ];
  for (const p of gonePaths) {
    const res = await app.inject(p);
    assert.equal(res.statusCode, 410, p);
    assert.equal(res.json().code, "withdrawn", p);
    assert.match(String(res.headers["cache-control"] ?? ""), /public.*s-maxage=3600/, p);
  }
  const missingRes = await app.inject("/api/site/items/nonexistent-id-000000");
  assert.equal(missingRes.statusCode, 404);

  // HTTP /api/v1/hot-topics (ZH & EN)
  for (const url of ["/api/v1/hot-topics", ...(ENGLISH ? ["/api/v1/hot-topics?lang=en"] : [])]) {
    const res = await app.inject(url);
    assert.equal(res.statusCode, 200, url);
    assert.ok(!res.body.includes(String(SECRET_HEAT)), `${url} must never leak heat numeric value`);
    const body = res.json();
    assert.ok(body.items.length >= 1, `${url} should return fixture hot story`);
    assert.equal(hasForbiddenHeatKey(body), false, `${url} must never expose heat/trendPct fields`);
  }

  // HTTP /api/v1/agent/hot (ZH & EN): data section (before agent guidance) must never leak heat scores.
  for (const url of ["/api/v1/agent/hot", ...(ENGLISH ? ["/api/v1/agent/hot?lang=en"] : [])]) {
    const res = await app.inject(url);
    assert.equal(res.statusCode, 200, url);
    assert.ok(!res.body.includes(String(SECRET_HEAT)), `${url} must never leak heat numeric value`);
    const dataSection = res.body.split(/^## (?:回答提示|How to answer)/m)[0] ?? res.body;
    assert.ok(!/\bheat\b|热度值|热度分/i.test(dataSection), `${url} data section must never emit internal heat values`);
  }

  // Live MCP tools/call for get_hot_topics (ZH & EN)
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new Client({ name: "seo-gate-mcp", version: "1.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${address}/api/mcp`)));
    for (const lang of ENGLISH ? (["zh", "en"] as const) : (["zh"] as const)) {
      const result = await client.callTool({ name: MCP_TOOL_NAMES.hot, arguments: { lang, limit: 5 } });
      const raw = JSON.stringify(result);
      assert.ok(!raw.includes(String(SECRET_HEAT)), `MCP ${MCP_TOOL_NAMES.hot} (${lang}) must never leak heat numeric value`);
      assert.equal(hasForbiddenHeatKey(result.structuredContent), false, `MCP ${MCP_TOOL_NAMES.hot} (${lang}) structuredContent must never expose heat`);
    }
  } finally {
    await client.close();
  }
});

// Blocker 1 regression: 30-day signed /api/img-proxy URLs stop answering 200 at origin immediately on
// article withdrawal or source isolation (even when cached in imgcache/), and recover if reinstated.
test("Gate 6c: withdrawn articles and isolated sources revoke 30-day /api/img-proxy URLs at origin immediately", async (t) => {
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#176b75" } }).png().toBuffer();
  const jpg = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#176b75" } }).jpeg().toBuffer();
  const gif = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), { raw: { width: 1, height: 2, channels: 3, pageHeight: 1 } }).gif({ loop: 0, delay: [80, 80] }).toBuffer();
  let upstreamHits = 0;
  const imgServer = createServer((req, res) => {
    upstreamHits++;
    if (req.url?.endsWith(".gif")) {
      res.writeHead(200, { "content-type": "image/gif" });
      res.end(gif);
      return;
    }
    if (req.url?.endsWith(".jpg")) {
      res.writeHead(200, { "content-type": "image/jpeg" });
      res.end(jpg);
      return;
    }
    res.writeHead(200, { "content-type": "image/png" });
    res.end(png);
  });
  await new Promise<void>((resolve) => imgServer.listen(0, "127.0.0.1", resolve));
  const savedPrivate = config.allowPrivateNetworkFetch;
  config.allowPrivateNetworkFetch = true;
  try {
    const imgBase = `http://127.0.0.1:${(imgServer.address() as AddressInfo).port}`;
    const withdrawnImgUrl = `${imgBase}/withdrawn-${T}.png`;
    const isolatedImgUrl = `${imgBase}/isolated-${T}.png`;
    const withdrawnArticleId = `${T}-media-withdraw`;
    const isolatedSourceId = `${T}-media-isolated-src`;
    const isolatedArticleId = `${T}-media-isolated`;

    await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext)
      VALUES (${isolatedSourceId}, 'Isolated Media Src', 'rss', 'T1', 'editorial', true, true)`;

    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, language, timeline_at, discovered_at, body_status, body_text, body_html, grouping_status)
      VALUES
        (${withdrawnArticleId}, ${SRC_A}, ${withdrawnArticleId}, ${`https://example.org/${withdrawnArticleId}`}, 'Media Withdraw Test', 'en', ${RECENT_AT}, ${RECENT_AT}, 'ok', ${LONG_EN_BODY}, ${`<p>Body</p><img src="${withdrawnImgUrl}" alt="pic">`}, 'complete'),
        (${isolatedArticleId}, ${isolatedSourceId}, ${isolatedArticleId}, ${`https://example.org/${isolatedArticleId}`}, 'Media Isolate Test', 'en', ${RECENT_AT}, ${RECENT_AT}, 'ok', ${LONG_EN_BODY}, ${`<p>Body</p><img src="${isolatedImgUrl}" alt="pic">`}, 'complete')`;
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected) VALUES
      (${withdrawnArticleId}, 1, 'rule', 'pass', 'ai-models', 'Media Withdraw Test', 'Summary', 85, true),
      (${isolatedArticleId}, 1, 'rule', 'pass', 'ai-models', 'Media Isolate Test', 'Summary', 85, true)`;
    await publishArticle(withdrawnArticleId, { releasedAt: RECENT_AT });
    await publishArticle(isolatedArticleId, { releasedAt: RECENT_AT });

    const signedWithdrawn = proxiedImage(withdrawnImgUrl, "reading")!;
    const signedIsolated = proxiedImage(isolatedImgUrl, "reading")!;

    // Populate disk imgcache/ and confirm both 30-day signed URLs initially serve 200 OK.
    const live1 = await app.inject(signedWithdrawn);
    assert.equal(live1.statusCode, 200);
    const live2 = await app.inject(signedIsolated);
    assert.equal(live2.statusCode, 200);
    const hitsBeforeRevoke = upstreamHits;

    // Withdraw article 1 -> still-valid 30-day signed URL must immediately return 410 no-store without hitting upstream.
    await sql`INSERT INTO editorial_overrides (article_id, fields, visibility) VALUES (${withdrawnArticleId}, '{}'::jsonb, 'withdrawn')`;
    await publishArticle(withdrawnArticleId);
    const revoked1 = await app.inject(signedWithdrawn);
    assert.equal(revoked1.statusCode, 410, "withdrawn article's 30-day signed image must return 410 Gone at origin");
    assert.equal(revoked1.headers["cache-control"], "no-store");
    assert.equal(revoked1.headers["x-img-proxy-sig"], "revoked");
    assert.equal(upstreamHits, hitsBeforeRevoke, "revoked image must not touch upstream or disk cache");

    // Reinstating article 1 restores origin serving.
    await sql`DELETE FROM editorial_overrides WHERE article_id = ${withdrawnArticleId}`;
    await publishArticle(withdrawnArticleId);
    const restored1 = await app.inject(signedWithdrawn);
    assert.equal(restored1.statusCode, 200, "reinstated article's image must recover cleanly");

    // Downgrading article 1 to summary-only hides body/X media and must also revoke origin serving immediately.
    await sql`INSERT INTO editorial_overrides (article_id, fields, visibility) VALUES (${withdrawnArticleId}, '{}'::jsonb, 'summary-only')`;
    await publishArticle(withdrawnArticleId);
    const summaryOnly1 = await app.inject(signedWithdrawn);
    assert.equal(summaryOnly1.statusCode, 410, "summary-only article's 30-day signed image must return 410 Gone at origin");
    assert.equal(summaryOnly1.headers["cache-control"], "no-store");
    assert.equal(summaryOnly1.headers["x-img-proxy-sig"], "revoked");

    await sql`DELETE FROM editorial_overrides WHERE article_id = ${withdrawnArticleId}`;
    await publishArticle(withdrawnArticleId);
    const restoredFromSummary = await app.inject(signedWithdrawn);
    assert.equal(restoredFromSummary.statusCode, 200, "restoring from summary-only must recover origin serving");

    // Isolating source 2 -> republishSource revokes its articles' 30-day signed media at origin immediately.
    await sql`UPDATE sources SET participation_mode = 'isolated' WHERE id = ${isolatedSourceId}`;
    await republishSource(isolatedSourceId);
    const revoked2 = await app.inject(signedIsolated);
    assert.equal(revoked2.statusCode, 410, "isolated source's 30-day signed image must return 410 Gone at origin");
    assert.equal(revoked2.headers["cache-control"], "no-store");
    assert.equal(revoked2.headers["x-img-proxy-sig"], "revoked");

    // First-time ingestion of a brand-new article from an already-isolated source must not bloat media_revocations.
    const neverPublicId = `${T}-media-never-public`;
    const neverPublicImgUrl = `${imgBase}/never-public-${T}.png`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, language, timeline_at, discovered_at, body_status, body_text, body_html, grouping_status)
      VALUES (${neverPublicId}, ${isolatedSourceId}, ${neverPublicId}, ${`https://example.org/${neverPublicId}`}, 'Never Public', 'en', ${RECENT_AT}, ${RECENT_AT}, 'ok', ${LONG_EN_BODY}, ${`<p>Body</p><img src="${neverPublicImgUrl}">`}, 'complete')`;
    await publishArticle(neverPublicId, { releasedAt: RECENT_AT });
    const [{ n: neverPublicRows }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM media_revocations WHERE url_hash = encode(sha256(convert_to(${neverPublicImgUrl}, 'UTF8')), 'hex')`;
    assert.equal(neverPublicRows, 0, "first-time hidden ingestion must not insert media_revocations rows");

    // Downgrading an editorial source to hot_signal (retaining site_fulltext=true) must also revoke media at origin.
    const hotSignalSrc = `${T}-media-hotsig-src`;
    const hotSignalArt = `${T}-media-hotsig`;
    const hotSignalImg = `${imgBase}/hotsig-${T}.png`;
    await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext)
      VALUES (${hotSignalSrc}, 'Hot Signal Src', 'rss', 'T1', 'editorial', true, true)`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, language, timeline_at, discovered_at, body_status, body_text, body_html, grouping_status)
      VALUES (${hotSignalArt}, ${hotSignalSrc}, ${hotSignalArt}, ${`https://example.org/${hotSignalArt}`}, 'Hot Signal Art', 'en', ${RECENT_AT}, ${RECENT_AT}, 'ok', ${LONG_EN_BODY}, ${`<p>Body</p><img src="${hotSignalImg}">`}, 'complete')`;
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
      VALUES (${hotSignalArt}, 1, 'rule', 'pass', 'ai-models', 'Hot Signal Art', 'Summary', 85, true)`;
    await publishArticle(hotSignalArt, { releasedAt: RECENT_AT });
    const signedHotSig = proxiedImage(hotSignalImg, "reading")!;
    assert.equal((await app.inject(signedHotSig)).statusCode, 200);
    await sql`UPDATE sources SET participation_mode = 'hot_signal' WHERE id = ${hotSignalSrc}`;
    const revokedNotified = Promise.withResolvers<void>();
    const listener = await sql.listen(PUBLIC_CACHE_CHANNEL, (payload) => {
      if (payload === "media-revocations") revokedNotified.resolve();
    });
    try {
      await republishSource(hotSignalSrc);
      await revokedNotified.promise;
    } finally {
      await listener.unlisten();
    }
    assert.equal((await app.inject(signedHotSig)).statusCode, 410, "hot_signal downgrade must revoke media at origin");

    // Restoring hot_signal -> editorial must unrevoke its media cleanly (no stuck 410 for 60 days).
    await sql`UPDATE sources SET participation_mode = 'editorial' WHERE id = ${hotSignalSrc}`;
    await republishSource(hotSignalSrc);
    assert.equal((await app.inject(signedHotSig)).statusCode, 200, "restoring hot_signal -> editorial must unrevoke media at origin");

    // Revising material over old body images must revoke the replaced image URLs before overwriting articles.body_html.
    const revArt = `${T}-media-revise`;
    const oldRevImg = `${imgBase}/rev-old-${T}.png`;
    const newRevImg = `${imgBase}/rev-new-${T}.png`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, language, timeline_at, discovered_at, body_status, body_text, body_html, grouping_status)
      VALUES (${revArt}, ${SRC_A}, ${revArt}, ${`https://example.org/${revArt}`}, 'Revise Test', 'en', ${RECENT_AT}, ${RECENT_AT}, 'ok', ${LONG_EN_BODY}, ${`<p>Old</p><img src="${oldRevImg}">`}, 'complete')`;
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
      VALUES (${revArt}, 1, 'rule', 'pass', 'ai-models', 'Revise Test', 'Summary', 85, true)`;
    await publishArticle(revArt, { releasedAt: RECENT_AT });
    const signedOldRev = proxiedImage(oldRevImg, "reading")!;
    assert.equal((await app.inject(signedOldRev)).statusCode, 200);
    await sql.begin((tx) => reviseMaterial(tx, revArt, {
      set: tx`body_html = ${`<p>New</p><img src="${newRevImg}">`}, body_text = ${LONG_EN_BODY}`,
      hash: sha256(`rev-new-${T}`),
      title: "Revise Test",
      bodyText: LONG_EN_BODY,
    }));
    assert.equal((await app.inject(signedOldRev)).statusCode, 410, "reviseMaterial must revoke overwritten prior image URLs");

    // purgeableMediaUrls includes both 30-day windows and, while any can still be live, the daily boundaries the
    // former signing issued (up to eight days ahead, until it was replaced on 2026-12-09).
    const lastDailySigning = Date.UTC(2026, 11, 9, 17);
    const purgeUrls = purgeableMediaUrls(withdrawnImgUrl, lastDailySigning);
    const legacy1dExp = Math.ceil((lastDailySigning / 1000 + 48 * 3600) / 86_400) * 86_400;
    const legacy7dExp = Math.ceil((lastDailySigning / 1000 + 7 * 86_400) / 86_400) * 86_400;
    assert.ok(purgeUrls.some((u) => u.includes(`exp=${legacy1dExp}`)), "purgeableMediaUrls must include legacy 48h daily boundary");
    assert.ok(purgeUrls.some((u) => u.includes(`exp=${legacy7dExp}`)), "purgeableMediaUrls must include legacy 7d daily boundary");
    // Once no daily URL can be live, an image is its two 30-day windows across the renditions only.
    const afterDaily = purgeableMediaUrls(withdrawnImgUrl, Date.UTC(2026, 11, 18, 1));
    assert.equal(new Set(afterDaily.map((u) => new URL(u).searchParams.get("exp"))).size, 2, "no perpetual daily boundaries after the last daily signature expired");

    // In-flight cold image request racing with withdrawal must return 410 no-store instead of 200 OK.
    const inflightStarted = Promise.withResolvers<void>();
    const inflightRelease = Promise.withResolvers<void>();
    const slowServer = createServer(async (_req, res) => {
      inflightStarted.resolve();
      await inflightRelease.promise;
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
    });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
    try {
      const slowImgUrl = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}/slow-${T}.png`;
      const slowArt = `${T}-media-inflight`;
      await sql`INSERT INTO articles (id, source_id, identity_key, url, title, language, timeline_at, discovered_at, body_status, body_text, body_html, grouping_status)
        VALUES (${slowArt}, ${SRC_A}, ${slowArt}, ${`https://example.org/${slowArt}`}, 'Inflight Test', 'en', ${RECENT_AT}, ${RECENT_AT}, 'ok', ${LONG_EN_BODY}, ${`<p>Body</p><img src="${slowImgUrl}">`}, 'complete')`;
      await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
        VALUES (${slowArt}, 1, 'rule', 'pass', 'ai-models', 'Inflight Test', 'Summary', 85, true)`;
      await publishArticle(slowArt, { releasedAt: RECENT_AT });
      const signedSlow = proxiedImage(slowImgUrl, "reading")!;

      const reqPromise = app.inject(signedSlow);
      await inflightStarted.promise;
      await sql`INSERT INTO editorial_overrides (article_id, fields, visibility) VALUES (${slowArt}, '{}'::jsonb, 'withdrawn')`;
      await publishArticle(slowArt);
      inflightRelease.resolve();

      const raced = await reqPromise;
      assert.equal(raced.statusCode, 410, "in-flight cold image request racing with withdrawal must return 410 Gone");
      assert.equal(raced.headers["cache-control"], "no-store");
      assert.equal(raced.headers["x-img-proxy-sig"], "revoked");
    } finally {
      slowServer.closeAllConnections();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }

    // In-flight animated GIF request racing with withdrawal during queueRendition enqueue must still return 410 no-store.
    const animArt = `${T}-media-anim-race`;
    const animImgUrl = `${imgBase}/anim-race-${T}.gif`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, language, timeline_at, discovered_at, body_status, body_text, body_html, grouping_status)
      VALUES (${animArt}, ${SRC_A}, ${animArt}, ${`https://example.org/${animArt}`}, 'Anim Queue Race', 'en', ${RECENT_AT}, ${RECENT_AT}, 'ok', ${LONG_EN_BODY}, ${`<p>Body</p><img src="${animImgUrl}">`}, 'complete')`;
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
      VALUES (${animArt}, 1, 'rule', 'pass', 'ai-models', 'Anim Queue Race', 'Summary', 85, true)`;
    await publishArticle(animArt, { releasedAt: RECENT_AT });
    const animExp = Math.floor(Date.now() / 1000) + 86_400;
    const signedAnim = `/api/img-proxy?u=${encodeURIComponent(animImgUrl)}&mode=card${AVIF_MODE_SUFFIX}&exp=${animExp}&sig=${signature(animImgUrl, "card", animExp)}`;
    const enqueueEntered = Promise.withResolvers<void>();
    const enqueueRelease = Promise.withResolvers<void>();
    const origSend = PgBoss.prototype.send;
    const sendMock = t.mock.method(PgBoss.prototype, "send", async function (this: PgBoss, name: string, data: object, options?: object) {
      if (name === "media.prepare" && (data as { url?: string })?.url === animImgUrl) {
        enqueueEntered.resolve();
        await enqueueRelease.promise;
        return null;
      }
      return origSend.call(this, name, data, options);
    });
    try {
      const animReq = app.inject(signedAnim);
      await enqueueEntered.promise;
      await sql`INSERT INTO editorial_overrides (article_id, fields, visibility) VALUES (${animArt}, '{}'::jsonb, 'withdrawn')`;
      await publishArticle(animArt);
      enqueueRelease.resolve();
      const animRes = await animReq;
      assert.equal(animRes.statusCode, 410, "withdrawal during queueRendition await must still return 410 Gone");
      assert.equal(animRes.headers["cache-control"], "no-store");
      assert.equal(animRes.headers["x-img-proxy-sig"], "revoked");
    } finally {
      sendMock.mock.restore();
    }
  } finally {
    config.allowPrivateNetworkFetch = savedPrivate;
    imgServer.closeAllConnections();
    await new Promise<void>((resolve) => imgServer.close(() => resolve()));
  }
});

// Gate 6d: an upstream image is revoked at origin only when the last public article showing it stops
// showing it; material that never showed it (hot_signal, isolated) revokes and notifies nothing.
async function withImages(fn: (imgBase: string) => Promise<void>) {
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#5a3d8a" } }).png().toBuffer();
  const imgServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(png);
  });
  await new Promise<void>((resolve) => imgServer.listen(0, "127.0.0.1", resolve));
  const savedPrivate = config.allowPrivateNetworkFetch;
  config.allowPrivateNetworkFetch = true;
  try {
    await fn(`http://127.0.0.1:${(imgServer.address() as AddressInfo).port}`);
  } finally {
    config.allowPrivateNetworkFetch = savedPrivate;
    imgServer.closeAllConnections();
    await new Promise<void>((resolve) => imgServer.close(() => resolve()));
  }
}

/** How many media-revocations notifications `action` sent: a sentinel sent afterwards arrives after all of them. */
async function mediaNotifications(action: () => Promise<unknown>): Promise<number> {
  const notified: string[] = [];
  const sentinel = `sentinel-${randomUUID()}`;
  const delivered = Promise.withResolvers<void>();
  const listener = await sql.listen(PUBLIC_CACHE_CHANNEL, (payload) => {
    notified.push(payload);
    if (payload === sentinel) delivered.resolve();
  });
  try {
    await action();
    await sql`SELECT pg_notify(${PUBLIC_CACHE_CHANNEL}, ${sentinel})`;
    await delivered.promise;
  } finally {
    await listener.unlisten();
  }
  return notified.filter((payload) => payload === "media-revocations").length;
}

async function revocationExpiry(url: string): Promise<number | null> {
  const [row] = await sql<{ expires_at: Date }[]>`SELECT expires_at FROM media_revocations WHERE url_hash = ${sha256(url)}`;
  return row?.expires_at.getTime() ?? null;
}

async function publishImageArticle(id: string, sourceId: string, imgUrl: string) {
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, language, timeline_at, discovered_at, body_status, body_text, body_html, grouping_status)
    VALUES (${id}, ${sourceId}, ${id}, ${`https://example.org/${id}`}, ${`Shared Media ${id}`}, 'en', ${RECENT_AT}, ${RECENT_AT}, 'ok', ${LONG_EN_BODY}, ${`<p>Body</p><img src="${imgUrl}">`}, 'complete')`;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
    VALUES (${id}, 1, 'rule', 'pass', 'ai-models', ${`Shared Media ${id}`}, 'Summary', 85, true)`;
  await publishArticle(id, { releasedAt: RECENT_AT });
}

async function setOverrideVisibility(id: string, visibility: "withdrawn" | null) {
  if (visibility) await sql`INSERT INTO editorial_overrides (article_id, fields, visibility) VALUES (${id}, '{}'::jsonb, ${visibility})`;
  else await sql`DELETE FROM editorial_overrides WHERE article_id = ${id}`;
  await publishArticle(id);
}

async function addSource(id: string, mode: "editorial" | "hot_signal") {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext)
    VALUES (${id}, ${id}, 'rss', 'T1', ${mode}, true, true)`;
}

test("Gate 6d: withdrawing one article keeps an image another public article still shows", async () => {
  await withImages(async (imgBase) => {
    const img = `${imgBase}/shared-${T}.png`;
    const keeper = `${T}-shared-keeper`;
    const leaver = `${T}-shared-leaver`;
    await publishImageArticle(keeper, SRC_A, img);
    await publishImageArticle(leaver, SRC_B, img);
    const signed = proxiedImage(img, "reading")!;
    await setOverrideVisibility(leaver, "withdrawn");
    assert.equal((await app.inject(signed)).statusCode, 200, "an image another public article still shows must not be revoked");
    assert.equal(await revocationExpiry(img), null);
    // Once nothing shows it any more it is revoked; an article showing it again reinstates it.
    await setOverrideVisibility(keeper, "withdrawn");
    assert.equal((await app.inject(signed)).statusCode, 410, "an image no public article shows any more is revoked");
    await setOverrideVisibility(leaver, null);
    assert.equal((await app.inject(signed)).statusCode, 200, "an article showing the image again reinstates it");
    assert.equal(await revocationExpiry(img), null);
  });
});

test("Gate 6d: a cover the body's own picture replaces does not count as shown", async () => {
  await withImages(async (imgBase) => {
    const cover = `${imgBase}/unseen-cover-${T}.png`;
    const own = `${imgBase}/own-picture-${T}.png`;
    const hidden = `${T}-cover-hidden`;
    const peer = `${T}-cover-peer`;
    await publishImageArticle(hidden, SRC_A, own);
    await sql`UPDATE articles SET cover = ${sql.json({ url: cover, width: 1200, height: 630 })} WHERE id = ${hidden}`;
    await publishArticle(hidden);
    await publishImageArticle(peer, SRC_B, cover);
    await setOverrideVisibility(peer, "withdrawn");
    assert.equal((await app.inject(proxiedImage(cover, "reading")!)).statusCode, 410, "a cover never drawn on the page does not keep the image served");
  });
});

test("Gate 6d: an image added outside a publish (a new presentation) is protected while shown and revoked when hidden", async () => {
  await withImages(async (imgBase) => {
    const first = `${imgBase}/presented-first-${T}.png`;
    const added = `${imgBase}/presented-added-${T}.png`;
    const presented = `${T}-presented`;
    const peer = `${T}-presented-peer`;
    await publishImageArticle(presented, SRC_A, first);
    await sql.begin((tx) => updatePresentation(tx, presented, { html: `<p>Body</p><img src="${first}"><img src="${added}">` }));
    await publishImageArticle(peer, SRC_B, added);
    const signed = proxiedImage(added, "reading")!;
    await setOverrideVisibility(peer, "withdrawn");
    assert.equal((await app.inject(signed)).statusCode, 200, "a presentation's new image counts as shown by its article");
    await setOverrideVisibility(presented, "withdrawn");
    assert.equal((await app.inject(signed)).statusCode, 410, "hiding the article revokes the image its presentation added");
  });
});

test("Gate 6d: a revocation an article's display was masking takes effect the moment it stops showing the image", async () => {
  await withImages(async (imgBase) => {
    const img = `${imgBase}/masked-${T}.png`;
    const article = `${T}-masked`;
    await publishImageArticle(article, SRC_A, img);
    // A revocation already recorded (a batch pre-revoke, a concurrent withdrawal) that the display still masks.
    await sql`INSERT INTO media_revocations (url_hash, expires_at) VALUES (${sha256(img)}, now() + interval '70 days')`;
    const signed = proxiedImage(img, "reading")!;
    assert.equal((await app.inject(signed)).statusCode, 200, "an image a public article shows is served");
    await setOverrideVisibility(article, "withdrawn");
    assert.equal((await app.inject(signed)).statusCode, 410, "stopping to show it unmasks the revocation at once, without waiting for a cache refresh");
  });
});

test("Gate 6d: rewriting hot_signal material revokes and notifies nothing, even for an image an editorial article shows", async () => {
  await withImages(async (imgBase) => {
    const hotSrc = `${T}-repost-hot-src`;
    await addSource(hotSrc, "hot_signal");
    const img = `${imgBase}/repost-${T}.png`;
    const editorial = `${T}-repost-editorial`;
    const hot = `${T}-repost-hot`;
    await publishImageArticle(editorial, SRC_A, img);
    await publishImageArticle(hot, hotSrc, img);
    assert.equal(await mediaNotifications(() => publishArticle(hot, { now: new Date(Date.now() + HOUR) })), 0, "a hot_signal rewrite sends no media-revocations notification");
    assert.equal(await mediaNotifications(() => publishArticle(hot, { now: new Date(Date.now() + 2 * HOUR) })), 0);
    assert.equal(await revocationExpiry(img), null, "hot_signal material never shown publicly revokes nothing");
    assert.equal((await app.inject(proxiedImage(img, "reading")!)).statusCode, 200, "a hot_signal rewrite never breaks an editorial article's image");
  });
});

test("Gate 6d: a source downgraded to hot_signal revokes its shown images once, and later rewrites repeat nothing", async () => {
  await withImages(async (imgBase) => {
    const src = `${T}-down-src`;
    await addSource(src, "editorial");
    const img = `${imgBase}/down-${T}.png`;
    const article = `${T}-down-art`;
    await publishImageArticle(article, src, img);
    await sql`UPDATE sources SET participation_mode = 'hot_signal' WHERE id = ${src}`;
    assert.ok(await mediaNotifications(() => republishSource(src)) > 0);
    const firstExpiry = await revocationExpiry(img);
    assert.ok(firstExpiry, "a downgraded source's shown image is revoked");
    assert.equal(await mediaNotifications(() => publishArticle(article, { now: new Date(Date.now() + HOUR) })), 0, "rewriting an already hidden article does not revoke again");
    await sql`UPDATE sources SET name = ${`${src} renamed`} WHERE id = ${src}`;
    assert.equal(await mediaNotifications(() => republishSource(src)), 0, "re-deriving an already non-editorial source does not revoke again");
    assert.equal(await revocationExpiry(img), firstExpiry, "later rewrites do not extend the revocation");
  });
});

// Regression gates for ZH waiting-EN cache cap, daily highlight fallback parity, late-selected news,
// closed-month invalidation isolation, and report <lastmod> advancement on citation withdrawal.
test("Gate 3b: closed-month EN rebuild, late-selected news, report highlight/lastmod parity, and ZH waiting-EN cap", { skip: !ENGLISH }, async (t) => {
  // 1. ZH waiting-EN item caps API s-maxage=60 AND emits absolute X-Accel-Expires so SSR cachedPage inherits <= 60s;
  // ZH-origin items omit short X-Accel-Expires and keep normal long TTL.
  const zhPartialRes = await app.inject(`/api/site/items/${IDS.enPartial}`);
  assert.match(String(zhPartialRes.headers["cache-control"] ?? ""), /s-maxage=60\b/, "waiting-EN ZH item must cap s-maxage=60");
  assert.match(String(zhPartialRes.headers["x-accel-expires"] ?? ""), /^@\d+$/, "waiting-EN ZH item must emit absolute X-Accel-Expires for SSR cachedPage");
  const zhPartialDeadline = Number(String(zhPartialRes.headers["x-accel-expires"]).slice(1));
  assert.ok(zhPartialDeadline <= Math.floor(Date.now() / 1000) + 61, "waiting-EN X-Accel-Expires must stay within 60s");
  const zhOriginRes = await app.inject(`/api/site/items/${IDS.zhOrigin}`);
  assert.match(String(zhOriginRes.headers["cache-control"] ?? ""), /s-maxage=(?:300|3600)\b/, "ZH-origin item keeps full cache TTL");
  assert.equal(zhOriginRes.headers["x-accel-expires"], undefined, "ZH-origin item must not cap SSR TTL via X-Accel-Expires");

  // 2. Late-selected item whose timeline_at is in a closed past month still enters news.xml & en-news.xml.
  const lateSelId = `${T}-late-sel-news`;
  const lateSelTitle = `${T} 上月入库今日精选新闻`;
  const lateSelSummary = `${T} 上月入库今日精选摘要。`;
  await seedArticle({ id: lateSelId, at: PAST_MONTH_AT, language: "en", title: lateSelTitle, summary: lateSelSummary, bodyText: LONG_EN_BODY });
  await sql`UPDATE publications SET visible_after = ${RECENT_AT} WHERE article_id = ${lateSelId}`;
  await addEnCopy(lateSelTitle, "Late Selected Past-Month News");
  await addEnCopy(lateSelSummary, "Late selected past-month summary.");

  // 3. Daily report without written lead whose first highlight is withdrawn picks highlight #2 identically to loadReport.
  const hlKey = "2097-05-10";
  const hlTitle2 = `${T} 次选高亮标题`;
  const hlSummary2 = `${T} 次选高亮摘要。`;
  const hlSecTitle = `${T} 普通报道标题`;
  const hlId2 = `${T}-hl-2`;
  const hlSecId = `${T}-hl-sec`;
  await seedArticle({ id: hlId2, at: PAST_MONTH_AT, language: "en", title: hlTitle2, summary: hlSummary2, bodyText: LONG_EN_BODY });
  await seedArticle({ id: hlSecId, at: PAST_MONTH_AT, language: "en", title: hlSecTitle, summary: "Section summary", bodyText: LONG_EN_BODY });
  await addEnCopy(hlTitle2, "Second Highlight Headline");
  await addEnCopy(hlSummary2, "Second highlight summary.");
  const hlContent = {
    highlights: [IDS.withdrawn, hlId2],
    sections: [{
      label: "模型",
      items: [
        { itemId: hlSecId, title: hlSecTitle, summary: "Section summary" },
        { itemId: IDS.withdrawn, title: "已撤回高亮标题", summary: "已撤回高亮摘要" },
        { itemId: hlId2, title: hlTitle2 },
      ],
    }],
    flashes: [],
  };
  await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at, updated_at)
    VALUES ('daily', ${hlKey}, ${PAST_MONTH_AT}, ${PAST_MONTH_AT}, ${sql.json(hlContent)}, ${PAST_MONTH_AT}, ${PAST_MONTH_AT})`;

  const closedId = `${T}-closed-late-en`;
  const closedTitle = `${T} 历史月延迟翻译报道`;
  const closedSummary = `${T} 历史月延迟翻译摘要。`;
  await seedArticle({ id: closedId, at: PAST_MONTH_AT, language: "en", title: closedTitle, summary: closedSummary, bodyText: LONG_EN_BODY });

  const baseTime = Date.now() + 10 * 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: baseTime });
  try {
    // First build caches the closed month with closedTitle/closedSummary still missing from english_copy.
    const first = await loadSitemap();
    assert.ok(first.files["news.xml"]!.includes(`/items/${lateSelId}`), "late-selected past-month item must appear in news.xml");
    assert.ok(first.files["en-news.xml"]!.includes(`/en/items/${lateSelId}`), "late-selected past-month item must appear in en-news.xml");
    assert.ok(first.files["en-reports.xml"]!.includes(`/en/daily/${hlKey}`), "daily report with withdrawn highlight #1 must check highlight #2 and its current summary");

    const enShardName = Object.keys(first.files).find((k) => /^en-items-\d{4}-\d{2}\.xml$/.test(k) && first.files[k]!.includes(`/en/items/${IDS.pastMonth}`));
    assert.ok(enShardName, "past-month EN shard must exist");
    assert.ok(!first.files[enShardName]!.includes(`/en/items/${closedId}`), "untranslated closed-month item stays excluded initially");

    // Routine current-day article:<id> invalidation must not wipe closed-month cache (still rebuilds on new english_copy).
    dispatchLocalCacheInvalidation("article:unrelated-recent-item");

    // Withdraw a cited item in hlKey and downgrade a selected item to summary-only -> report, / and /all <lastmod> all advance.
    const beforeMod = new RegExp(`<loc>[^<]*/daily/${hlKey}</loc>\\s*<lastmod>([^<]+)</lastmod>`).exec(first.files["reports.xml"]!)?.[1];
    const beforeHomeMod = /<loc>[^<]*\/<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/.exec(first.files["pages.xml"]!)?.[1];
    const beforeAllMod = /<loc>[^<]*\/all<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/.exec(first.files["pages.xml"]!)?.[1];
    assert.ok(beforeMod && beforeHomeMod && beforeAllMod);
    await addEnCopy(closedTitle, "Closed Month Newly Translated Article");
    await addEnCopy(closedSummary, "Closed month newly translated summary.");
    const summaryDownMs = baseTime + 5 * 60_000 + 20_000;
    await sql`UPDATE publications SET visibility = 'withdrawn', updated_at = ${new Date(baseTime + 5 * 60_000)} WHERE article_id = ${hlSecId}`;
    await sql`UPDATE publications SET visibility = 'summary-only', selected = false, updated_at = ${new Date(summaryDownMs)} WHERE article_id = ${lateSelId}`;
    t.mock.timers.tick(6 * 60_000);

    const second = await loadSitemap();
    assert.ok(second.files[enShardName]!.includes(`/en/items/${closedId}`), "closed-month EN shard must pick up new english_copy without waiting 24h");
    const afterMod = new RegExp(`<loc>[^<]*/daily/${hlKey}</loc>\\s*<lastmod>([^<]+)</lastmod>`).exec(second.files["reports.xml"]!)?.[1];
    const afterHomeMod = /<loc>[^<]*\/<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/.exec(second.files["pages.xml"]!)?.[1];
    const afterAllMod = /<loc>[^<]*\/all<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/.exec(second.files["pages.xml"]!)?.[1];
    assert.ok(afterMod && Date.parse(afterMod) > Date.parse(beforeMod), `withdrawing cited item must advance report <lastmod> (${beforeMod} -> ${afterMod})`);
    assert.ok(afterHomeMod && Date.parse(afterHomeMod) >= summaryDownMs, `summary-only removal must advance / <lastmod> (${beforeHomeMod} -> ${afterHomeMod})`);
    assert.ok(afterAllMod && Date.parse(afterAllMod) >= summaryDownMs, `summary-only removal must advance /all <lastmod> (${beforeAllMod} -> ${afterAllMod})`);
  } finally {
    t.mock.timers.reset();
  }
});

test("Gate 5b: real /api/site/topics/:slug sets 1-hour edge cache on page 1 (<=5m browser) and 5-minute edge cache on page 2+", async () => {
  const topic = TOPICS.find((t) => t.pattern === null && t.tags.length > 0) ?? TOPICS[0]!;
  const tagName = topic.tags[0]!;
  // Ensure the topic has at least 21 selected items across distinct timestamps so both page 1 and page 2 return 200.
  const baseTs = Date.now() - 10 * DAY;
  for (let i = 0; i < 21; i++) {
    const id = `${T}-topic-cache-${i}`;
    const ts = new Date(baseTs + i * 60_000);
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, language, timeline_at, discovered_at, body_status, body_text, grouping_status)
      VALUES (${id}, ${SRC_A}, ${`ik-${id}`}, ${`https://example.com/${id}`}, ${`${topic.name} item ${i}`}, 'en', ${ts}, ${ts}, 'ok', ${"Substantial topic article content. ".repeat(15)}, 'complete')`;
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, tags)
      VALUES (${id}, 1, 'rule', 'pass', 'ai-models', ${`${topic.name} 进展 ${i}`}, '摘要。', 85, true, ${[tagName]}::text[])`;
    await publishArticle(id, { releasedAt: ts });
  }
  dispatchLocalCacheInvalidation("all");

  const p1 = await app.inject({ method: "GET", url: `/api/site/topics/${encodeURIComponent(topic.slug)}?page=1` });
  assert.equal(p1.statusCode, 200, "real topic API page 1 must return 200");
  assert.equal(p1.headers["cache-control"], "public, max-age=300, s-maxage=3600");

  const p2 = await app.inject({ method: "GET", url: `/api/site/topics/${encodeURIComponent(topic.slug)}?page=2` });
  assert.equal(p2.statusCode, 200, "real topic API page 2 must return 200");
  assert.equal(p2.headers["cache-control"], "public, max-age=60, s-maxage=300");
});
