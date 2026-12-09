// DB-backed tests for the multi-source stories archive (/api/site/stories, /api/site/en/stories),
// sitemap registration (/stories & /en/stories in pages.xml / en-pages.xml), /en/llms.txt HTTP serving,
// and timeline indexable story + tagTopics enrichment.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { ENGLISH, needsEnglish } from "@aihot/contracts/english";
import type { StoriesArchiveResponse, TimelineResponse } from "@aihot/contracts/site";
import { closeDb, sql } from "@aihot/backend/db";
import { sha256 } from "@aihot/backend/lib/ids";
import { loadStoriesArchive } from "@aihot/backend/publication/stories";
import { buildApp } from "../apps/api/src/app.ts";

const T = `stories-arc-${tag()}`;
const SRC_A = `${T}-a`;
const SRC_B = `${T}-b`;
const NOW = new Date();
const T1 = new Date(NOW.getTime() - 1 * 3_600_000);
const T2 = new Date(NOW.getTime() - 2 * 3_600_000);
const T3 = new Date(NOW.getTime() - 3 * 3_600_000);

const STORY_EN_READY = randomUUID();
const STORY_EN_PARTIAL = randomUUID();
const STORY_ZH_ONLY = randomUUID();
const STORY_SINGLE = randomUUID();

let app: Awaited<ReturnType<typeof buildApp>>;

async function addEnCopy(zh: string, en: string) {
  await sql`INSERT INTO english_copy (zh_hash, zh, kind, en)
    VALUES (${sha256(zh)}, ${zh}, 'text', ${en})
    ON CONFLICT (zh_hash) DO UPDATE SET en = EXCLUDED.en`;
}

async function seedReport(opts: {
  id: string;
  sourceId: string;
  at: Date;
  title: string;
  summary: string;
  tags?: string[];
  storyId?: number;
  factId?: number;
}) {
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, language, timeline_at, discovered_at, body_status, body_text, body_html)
    VALUES (${opts.id}, ${opts.sourceId}, ${opts.id}, ${`https://example.org/${opts.id}`}, ${opts.title}, 'en', ${opts.at}, ${opts.at}, 'ok', 'Fixture body text.', '<p>Fixture body text.</p>')`;
  await sql`INSERT INTO publications (article_id, source_id, title, summary, url, timeline_at, discovered_at, sort_at,
      selected, seat, eligible, indexable, visibility, visible_after, channel, category, body_mode, tags, story_id, fact_id, updated_at)
    VALUES (${opts.id}, ${opts.sourceId}, ${opts.title}, ${opts.summary}, ${`https://example.org/${opts.id}`},
      ${opts.at}, ${opts.at}, ${opts.at}, true, true, true, true, 'public', ${opts.at}, 'news', 'ai-models', 'full',
      ${opts.tags ?? ["模型发布", "Agent"]}, ${opts.storyId ?? null}, ${opts.factId ?? null}, ${opts.at})`;
}

async function seedStory(opts: {
  publicId: string;
  title: string;
  summary: string;
  at: Date;
  sources: string[];
  prefix: string;
}) {
  const [st] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, summary, first_report_at, latest_at)
    VALUES (${opts.publicId}, ${opts.title}, ${opts.summary}, ${opts.at}, ${opts.at}) RETURNING id`;
  const [f] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title)
    VALUES (${randomUUID()}, ${st!.id}, '事实') RETURNING id`;
  for (let i = 0; i < opts.sources.length; i++) {
    const id = `${opts.prefix}-${i}`;
    await seedReport({
      id,
      sourceId: opts.sources[i]!,
      at: opts.at,
      title: `${opts.title} 报道 ${i}`,
      summary: opts.summary,
      storyId: Number(st!.id),
      factId: Number(f!.id),
    });
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${f!.id}, ${id}, ${i === 0 ? "primary" : "report"})`;
  }
}

before(async () => {
  app = await buildApp();
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext) VALUES
    (${SRC_A}, 'Archive Source A', 'rss', 'T1', 'editorial', true, true),
    (${SRC_B}, 'Archive Source B', 'rss', 'T1', 'editorial', true, true)`;

  const readyTitle = `${T} 完整双语多源事件`;
  const readySummary = `${T} 完整双语多源事件摘要。`;
  await addEnCopy(readyTitle, "Fully Translated Multi-Source Event");
  await addEnCopy(readySummary, "Fully translated multi-source summary.");
  await seedStory({ publicId: STORY_EN_READY, title: readyTitle, summary: readySummary, at: T2, sources: [SRC_A, SRC_B], prefix: `${T}-ready` });

  const partialTitle = `${T} 仅标题英文多源事件`;
  const partialSummary = `${T} 尚未翻译的事件正文摘要。`;
  await addEnCopy(partialTitle, "Title Only Translated Event");
  await seedStory({ publicId: STORY_EN_PARTIAL, title: partialTitle, summary: partialSummary, at: T1, sources: [SRC_A, SRC_B], prefix: `${T}-partial` });

  await seedStory({ publicId: STORY_ZH_ONLY, title: `${T} 纯中文多源事件`, summary: `${T} 纯中文事件摘要。`, at: T3, sources: [SRC_A, SRC_B], prefix: `${T}-zh` });
  await seedStory({ publicId: STORY_SINGLE, title: `${T} 单信源事件`, summary: `${T} 单信源事件摘要。`, at: T1, sources: [SRC_A], prefix: `${T}-single` });
});

after(async () => {
  await app?.close();
  await closeDb();
});

test("stories archive lists multi-source stories newest first, filters /en/stories atomically, and handles pagination edge cases", async () => {
  const zhRes = await app.inject("/api/site/stories?page=1");
  assert.equal(zhRes.statusCode, 200);
  assert.match(String(zhRes.headers["cache-control"] ?? ""), /s-maxage=300/);
  const zh = zhRes.json() as StoriesArchiveResponse;
  const zhIds = zh.entries.map((e) => e.publicId);
  assert.ok(zhIds.includes(STORY_EN_PARTIAL));
  assert.ok(zhIds.includes(STORY_EN_READY));
  assert.ok(zhIds.includes(STORY_ZH_ONLY));
  assert.ok(!zhIds.includes(STORY_SINGLE), "single-source story must never appear in stories archive");
  assert.ok(zhIds.indexOf(STORY_EN_PARTIAL) < zhIds.indexOf(STORY_EN_READY), "ordered newest first");
  const readyEntry = zh.entries.find((e) => e.publicId === STORY_EN_READY)!;
  assert.equal(readyEntry.sourceCount, 2);
  assert.equal(readyEntry.reportCount, 2);

  // Finding #8: rewriting an older story's digest with a newer digest_updated_at must NOT invert archive card latestAt or status vs sort order.
  const [olderRow] = await sql<{ id: number; digest_updated_at: Date | null }[]>`
    SELECT id, digest_updated_at FROM stories WHERE public_id = ${STORY_ZH_ONLY}`;
  const futureDigestAt = new Date(Date.now() + 60_000);
  await sql`UPDATE stories SET digest_updated_at = ${futureDigestAt} WHERE id = ${olderRow!.id}`;
  try {
    const afterRewrite = await loadStoriesArchive(1, new Date());
    assert.ok(afterRewrite);
    const orderedIds = afterRewrite.entries.map((e) => e.publicId);
    const partialIdx = orderedIds.indexOf(STORY_EN_PARTIAL);
    const olderIdx = orderedIds.indexOf(STORY_ZH_ONLY);
    assert.ok(partialIdx >= 0 && olderIdx > partialIdx, "older coverage story stays after newer coverage story");
    assert.equal(afterRewrite.entries[olderIdx]!.latestAt, T3.toISOString(), "card latestAt reflects coverage time, not digest rewrite time");
    assert.equal(afterRewrite.latestAt, afterRewrite.entries[0]!.latestAt, "archive header latestAt stays monotonic with entries[0]");
  } finally {
    await sql`UPDATE stories SET digest_updated_at = ${olderRow!.digest_updated_at} WHERE id = ${olderRow!.id}`;
  }
  assert.ok(readyEntry.topics.some((t) => t.slug === "agent"));

  // Past-end redirects 307 to last page; invalid page returns 404
  const pastRes = await app.inject("/api/site/stories?page=999");
  assert.equal(pastRes.statusCode, 307);
  assert.equal(pastRes.headers.location, `/api/site/stories?page=${zh.pageCount}`);
  assert.equal((await app.inject("/api/site/stories?page=0")).statusCode, 404);
  assert.equal((await app.inject("/api/site/stories?page=abc")).statusCode, 404);

  if (ENGLISH) {
    const enRes = await app.inject("/api/site/en/stories?page=1");
    assert.equal(enRes.statusCode, 200);
    assert.match(String(enRes.headers["cache-control"] ?? ""), /s-maxage=300/);
    const en = enRes.json() as StoriesArchiveResponse;
    const enIds = en.entries.map((e) => e.publicId);
    assert.ok(enIds.includes(STORY_EN_READY), "atomically EN-ready story appears on /en/stories");
    assert.ok(!enIds.includes(STORY_EN_PARTIAL), "partially translated story must stay out of /en/stories");
    assert.ok(!enIds.includes(STORY_ZH_ONLY), "untranslated ZH story must stay out of /en/stories");
    assert.ok(!enIds.includes(STORY_SINGLE), "single-source story stays out of /en/stories");
    for (const entry of en.entries) {
      assert.equal(needsEnglish(entry.title), false, `EN stories title must never contain CJK: "${entry.title}"`);
      if (entry.summary) assert.equal(needsEnglish(entry.summary), false, `EN stories summary must never contain CJK: "${entry.summary}"`);
    }
  }
});

test("pages.xml and en-pages.xml register /stories and /en/stories with accurate lastmod, and /en/llms.txt serves 200+304", async () => {
  const pagesXml = (await app.inject("/sitemaps/pages.xml")).body;
  assert.match(pagesXml, /<url>\s*<loc>[^<]*\/stories<\/loc>\s*<lastmod>[^<]+<\/lastmod>/, "pages.xml must list /stories with <lastmod>");

  if (ENGLISH) {
    const enPagesXml = (await app.inject("/sitemaps/en-pages.xml")).body;
    assert.match(enPagesXml, /<url>\s*<loc>[^<]*\/en\/stories<\/loc>\s*<lastmod>[^<]+<\/lastmod>/, "en-pages.xml must list /en/stories with <lastmod>");

    const llmsEn = await app.inject("/en/llms.txt");
    assert.equal(llmsEn.statusCode, 200);
    assert.match(String(llmsEn.headers["content-type"] ?? ""), /^text\/plain;/);
    assert.ok(llmsEn.body.includes("/en/stories"));
    assert.ok(llmsEn.body.includes("/sitemaps/en-news.xml"));
    const etag = String(llmsEn.headers.etag ?? "");
    assert.ok(etag, "/en/llms.txt must emit an ETag");
    const notMod = await app.inject({ method: "GET", url: "/en/llms.txt", headers: { "if-none-match": etag } });
    assert.equal(notMod.statusCode, 304);
  }
});

test("timeline enriches cards with tagTopics and indexable multi-source story links only", async () => {
  const res = await app.inject("/api/site/timeline?limit=40");
  assert.equal(res.statusCode, 200);
  const body = res.json() as TimelineResponse;
  assert.ok(body.tagTopics && body.tagTopics.Agent === "agent", "timeline must include tagTopics");
  const multiCard = body.cards.find((c) => c.item.story?.publicId === STORY_EN_READY);
  assert.ok(multiCard?.item.story?.indexable === true, "multi-source story card exposes indexable story ref");
  const singleCard = body.cards.find((c) => c.item.id === `${T}-single-0`);
  assert.equal(singleCard?.item.story, undefined, "single-source story must not attach story link on timeline card");
});
