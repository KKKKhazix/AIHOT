import "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import {
  cacheNotifyEpoch, dispatchLocalCacheInvalidation, isCacheNotifyConnected, listenPublicCache, setCacheNotifyConnectedForTest,
} from "@aihot/backend/lib/cache-notify";
import { installModules, serverModules } from "@aihot/backend/modules";
import { copyKey, englishOf } from "@aihot/backend/publication/english";
import { loadStoryFollowups } from "@aihot/backend/publication/followups";
import { loadGroupReports } from "@aihot/backend/publication/groups";
import { latestHotRanking } from "@aihot/backend/publication/hot";
import { mentionsIn } from "@aihot/backend/publication/mentions";
import { loadPool } from "@aihot/backend/publication/pool";
import { firstDaily } from "@aihot/backend/publication/reports";
import { listTopicSummaries, loadTopicPage, TOPICS } from "@aihot/backend/publication/topics";

const source = "notify-cache-source";
const published = new Date("2026-03-05T03:00:00Z");
before(async () => {
  await sql`INSERT INTO sources (id, name, kind) VALUES (${source}, 'Cache fixture', 'rss')`;
});
after(closeDb);

function useConnectedCache(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: +published + 3_600_000 });
  setCacheNotifyConnectedForTest(true);
  t.after(() => setCacheNotifyConnectedForTest(null));
  dispatchLocalCacheInvalidation("all");
}

async function article(id: string, tags: string[] = []) {
  const url = `https://example.org/${id}`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, timeline_at, discovered_at)
    VALUES (${id}, ${source}, ${id}, ${url}, ${id}, ${published}, ${published})`;
  await sql`INSERT INTO publications (article_id, source_id, title, url, channel, timeline_at, discovered_at, sort_at,
      selected, eligible, seat, visible_after, tags)
    VALUES (${id}, ${source}, ${id}, ${url}, 'news', ${published}, ${published}, ${published},
      true, true, true, ${published}, ${tags})`;
}

async function daily(key: string, content: Parameters<typeof sql.json>[0]) {
  await sql`INSERT INTO reports (kind, key, window_start, window_end, generated_at, content)
    VALUES ('daily', ${key}, ${key}::date - interval '1 day', ${key}::date, ${key}::date, ${sql.json(content)})`;
}

test("each real LISTEN connection changes the epoch, even while another stays connected", async t => {
  const start = cacheNotifyEpoch();
  const stopFirst = await listenPublicCache(() => {});
  t.after(stopFirst);
  assert.equal(cacheNotifyEpoch(), start + 1);
  const stopSecond = await listenPublicCache(() => {});
  t.after(stopSecond);
  assert.equal(cacheNotifyEpoch(), start + 2);
  await stopFirst();
  assert.equal(isCacheNotifyConnected(), true);
  assert.equal(cacheNotifyEpoch(), start + 3);
  await stopSecond();
  assert.equal(isCacheNotifyConnected(), false);
  assert.equal(cacheNotifyEpoch(), start + 4);
});

test("the first-daily map matches direct lookups for every citation and follows replacements and withdrawals", async t => {
  useConnectedCache(t);
  const ids = ["lead", "entry", "related", "flash", "pick", "absent"];
  for (const id of ids) await article(id);
  const earlier = "2026-03-05", issue = "2026-03-06", later = "2026-03-07";
  const cite = (itemId: string) => ({ itemId, title: itemId });
  await daily(issue, {
    leadItemId: "lead", sections: [{ items: [{ ...cite("lead"), related: [cite("related")] }, cite("entry")] }],
    flashes: [cite("flash")], highlights: ["pick", "entry"], picks: [cite("pick")],
  });
  await daily(later, { sections: [{ items: [cite("related")] }] });

  const read = () => Promise.all(ids.map(id => firstDaily(id)));
  async function compare(expected: Awaited<ReturnType<typeof read>>) {
    assert.deepEqual(await read(), expected);
    setCacheNotifyConnectedForTest(false);
    const direct = await read();
    assert.deepEqual(direct, expected);
    setCacheNotifyConnectedForTest(true);
    assert.deepEqual(await read(), direct);
  }
  const listed = { key: issue, lead: false };
  const initial = [{ key: issue, lead: true }, listed, listed, listed, listed, null];
  await compare(initial);

  await daily(earlier, { sections: [{ items: [cite("flash")] }] });
  assert.deepEqual(await read(), initial);
  dispatchLocalCacheInvalidation("reports");
  const withEarlier = initial.with(3, { key: earlier, lead: true });
  await compare(withEarlier);

  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = 'lead'`;
  assert.deepEqual(await read(), withEarlier);
  dispatchLocalCacheInvalidation("article:lead");
  // The next section entry leads. The related item loses its parent and first appears in the later issue.
  await compare([null, { key: issue, lead: true }, { key: later, lead: true }, withEarlier[3]!, listed, null]);
});

test("English hits and misses survive reads until a list change or withdrawal of their original", async t => {
  useConnectedCache(t);
  const original = "english-original";
  const hit = "已有翻译", miss = "待翻译";
  await article(original);
  await sql`INSERT INTO english_copy (zh_hash, zh, kind, en, original_of)
    VALUES (${copyKey(hit)}, ${hit}, 'headline', 'MixedCase', ${original})`;
  const read = () => englishOf([hit, miss]);
  const initial = new Map([[hit, "MixedCase"]]);
  assert.deepEqual(await read(), initial);

  await sql`UPDATE english_copy SET en = 'ChangedCase' WHERE zh_hash = ${copyKey(hit)}`;
  await sql`INSERT INTO english_copy (zh_hash, zh, kind, en) VALUES (${copyKey(miss)}, ${miss}, 'text', 'NewCopy')`;
  assert.deepEqual(await read(), initial);
  dispatchLocalCacheInvalidation("lists");
  const updated = new Map([[hit, "ChangedCase"], [miss, "NewCopy"]]);
  assert.deepEqual(await read(), updated);

  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${original}`;
  assert.deepEqual(await read(), updated);
  dispatchLocalCacheInvalidation(`article:${original}`);
  assert.deepEqual(await read(), new Map([[miss, "NewCopy"]]));
});

test("a translation lookup spanning a reconnect cannot cache its miss", async t => {
  useConnectedCache(t);
  const zh = "监听重连时的翻译";
  const pending = englishOf([zh]);
  setCacheNotifyConnectedForTest(false);
  setCacheNotifyConnectedForTest(true);
  assert.deepEqual(await pending, new Map());
  await sql`INSERT INTO english_copy (zh_hash, zh, kind, en) VALUES (${copyKey(zh)}, ${zh}, 'text', 'New copy')`;
  assert.deepEqual(await englishOf([zh]), new Map([[zh, "New copy"]]));
});

test("topic pages and the directory recheck offline seats and reuse connected seats until notified", async t => {
  useConnectedCache(t);
  const id = "topic-report";
  await article(id, ["Agent"]);
  const read = async () => {
    const [page, directory] = await Promise.all([loadTopicPage("agent", 1), listTopicSummaries()]);
    const topic = directory.topics.find(t => t.slug === "agent");
    assert.ok(page && topic);
    return [page.topic.latest?.title ?? null, topic.latest?.title ?? null];
  };
  setCacheNotifyConnectedForTest(false);
  assert.deepEqual(await read(), [id, id]);
  await sql`UPDATE publications SET title = 'Corrected' WHERE article_id = ${id}`;
  setCacheNotifyConnectedForTest(true);
  assert.deepEqual(await read(), ["Corrected", "Corrected"], "the index built offline needs a live seat check");

  dispatchLocalCacheInvalidation("lists");
  assert.deepEqual(await read(), ["Corrected", "Corrected"]);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${id}`;
  assert.deepEqual(await read(), ["Corrected", "Corrected"], "both headlines reuse the connected index");
  dispatchLocalCacheInvalidation("lists");
  assert.deepEqual(await read(), [null, null]);
});

test("leaderboard updates refresh mention links, company marks and topic page parts independently of pool counts", async t => {
  useConnectedCache(t);
  const previous = serverModules();
  t.after(() => installModules(previous));
  const company = TOPICS.find(topic => topic.group === "company")!;
  const names = ["Fixture Model"];
  let version = "first";
  installModules([{
    name: "fixture",
    mentions: async () => [{ href: `/models/${version}`, names }],
    topics: {
      marks: async () => ({ [company.slug]: { src: null, monogram: version, raster: false } }),
      page: { index: async () => version, read: ({ index }) => ({ recheck: [], part: () => index }) },
    },
  }]);
  const page = () => loadTopicPage(company.slug, 1);
  const initialCount = (await page())!.topic.poolTotal;
  async function check(board: string, index: string, count: number) {
    const [topicPage, mentions] = await Promise.all([page(), mentionsIn(names)]);
    assert.deepEqual(mentions, [{ href: `/models/${board}`, names }]);
    assert.equal(topicPage?.topic.brand?.monogram, board);
    assert.equal(topicPage?.modules.fixture, index);
    assert.equal(topicPage?.topic.poolTotal, count);
  }
  await check("first", "first", initialCount);
  version = "second";
  const id = "company-cache-report";
  await article(id, company.tags);
  await check("first", "first", initialCount);
  dispatchLocalCacheInvalidation("leaderboard");
  await check("second", "second", initialCount);
  version = "third";
  dispatchLocalCacheInvalidation(`content-wide:${id}`);
  await check("second", "third", initialCount + 1);

  for (const scope of ["future-scope", "article:", "content-wide:", "reset:"]) {
    version = scope;
    dispatchLocalCacheInvalidation(scope);
    await check(version, version, initialCount + 1);
  }
});

test("pool metadata, followups, group reports and ranking refresh together on article and list changes", async t => {
  useConnectedCache(t);
  const id = "group-report";
  const storyPublicId = randomUUID(), factPublicId = randomUUID();
  const filters = { channel: "all", category: null, tag: id } as const;
  await article(id, [id]);
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${storyPublicId}, 'Story') RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${factPublicId}, ${story!.id}, 'Fact') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${id}, 'primary')`;
  await sql`UPDATE publications SET story_id = ${story!.id}, fact_id = ${fact!.id} WHERE article_id = ${id}`;
  const entry = { rank: 1, storyId: story!.id, storyPublicId, title: "Story", representativeItemId: id, heat: 1,
    trend: "new", trendPct: null, badges: [], participantCount: 1, sourceCount: 1, signalCount: 0, reportCount: 1,
    sourceNames: [], latestAt: published.toISOString(), firstReportAt: published.toISOString(),
    representativeUrl: null, representativeSource: null, participants: [] };
  await sql`INSERT INTO hot_rankings (rule_version, entries) VALUES ('fixture', ${sql.json([entry])})`;

  const read = async () => {
    const [pool, followups, group, ranking] = await Promise.all([
      loadPool(filters), loadStoryFollowups(storyPublicId), loadGroupReports({ ...filters, factPublicId }), latestHotRanking(),
    ]);
    return { today: pool.todayCount, followup: followups?.items[0]?.representative.id,
      group: group?.reports[0]?.id, hot: ranking?.entries.map(e => e.representativeItemId) };
  };
  const visible = { today: 1, followup: id, group: id, hot: [id] };
  const hidden = { today: 0, followup: undefined, group: undefined, hot: [] };
  assert.deepEqual(await read(), visible);
  for (const [visibility, scope, before, after] of [
    ["withdrawn", `article:${id}`, visible, hidden],
    ["public", `content-wide:${id}`, hidden, visible],
    ["withdrawn", "lists", visible, hidden],
  ] as const) {
    await sql`UPDATE publications SET visibility = ${visibility} WHERE article_id = ${id}`;
    assert.deepEqual(await read(), before);
    dispatchLocalCacheInvalidation(scope);
    assert.deepEqual(await read(), after, scope);
  }
});
