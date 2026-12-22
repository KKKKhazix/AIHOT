// A source can serve uses besides the news pipeline: a module declares each one (its admin label and the
// slowest pace it accepts), a source names the uses it serves, and the admin lists, filters and edits them.
// A use no installed module declares is refused, and a use's pace speeds its sources up without ever
// slowing the news pipeline's own pace or a paid listing's floor; an X account outside the news is read at its uses' pace.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { ZodError } from "zod";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { queueProcessing } from "@aihot/backend/jobs/content";
import { QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import { defineServerModule, installModules } from "@aihot/backend/modules";
import { createSource, listSources, sourceDetail, updateSource } from "@aihot/backend/admin/sources";
import { adaptIntervals, collectSource, scheduleDueSources } from "@aihot/backend/sources/collect";
import { planXShards, tweetToCandidate } from "@aihot/backend/sources/x";

const BASE_MODULES = [defineServerModule({
  name: "watcher",
  sourceUses: { watch: { label: "盯梢", minutes: 20 }, slow: { label: "慢慢看", minutes: 90 } },
})];
installModules(BASE_MODULES);
const T = tag();
after(async () => { await stopBoss(); await closeDb(); });

const feed = (id: string, uses?: string[]) => ({
  id: `uses-${id}-${T}`, name: `用途 ${id} ${T}`, kind: "rss", config: { feedUrl: `https://example.com/${id}-${T}.xml` }, ...(uses ? { uses } : {}),
});

test("a source names the uses it serves; one no installed module declares is refused", async () => {
  const served = await createSource(feed("served", ["watch", "watch"]), "test");
  assert.ok(served.created);
  assert.deepEqual(served.source.uses, ["watch"], "named once");
  const plain = await createSource(feed("plain"), "test");
  assert.ok(plain.created);
  assert.deepEqual(plain.source.uses, [], "the news pipeline alone");
  await assert.rejects(createSource(feed("unknown", ["nobody"]), "test"), (e: unknown) => e instanceof ZodError && /用途/.test(e.message));
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sources WHERE id = ${`uses-unknown-${T}`}`;
  assert.equal(n, 0);
});

test("an admin edit changes a source's uses and is audited; an unknown use is refused", async () => {
  const created = await createSource(feed("edited"), "test");
  assert.ok(created.created);
  const id = created.source.id;
  const after = await updateSource(id, { patch: { uses: ["watch", "slow"] }, version: new Date(created.source.updated_at as unknown as string).toISOString(), reason: "加用途" }, "test");
  assert.deepEqual(after!.uses, ["watch", "slow"]);
  const [audit] = await sql<{ before: { uses: string[] }; after: { uses: string[] } }[]>`
    SELECT before, after FROM audit_log WHERE subject = ${`source:${id}`} AND action = 'source.update' ORDER BY id DESC LIMIT 1`;
  assert.deepEqual(audit!.before.uses, []);
  assert.deepEqual(audit!.after.uses, ["watch", "slow"]);
  await assert.rejects(updateSource(id, { patch: { uses: ["nobody"] }, version: new Date(after!.updated_at as Date).toISOString() }, "test"), ZodError);
});

test("the admin lists sources by use and names each use", async () => {
  await createSource(feed("listed", ["slow"]), "test");
  await createSource(feed("unlisted"), "test");
  const list = await listSources({ q: T, use: "slow" });
  assert.ok(list.rows.length >= 1);
  assert.ok(list.rows.every((r) => r.uses.includes("slow")), "only sources serving the use");
  assert.ok(list.rows.some((r) => r.id === `uses-listed-${T}`));
  assert.deepEqual(list.useLabels, { watch: "盯梢", slow: "慢慢看" });
  const detail = await sourceDetail(`uses-listed-${T}`);
  assert.deepEqual(detail!.source.uses, ["slow"]);
  assert.deepEqual(detail!.useLabels, { watch: "盯梢", slow: "慢慢看" });
});

test("a source given a use, or created with one, keeps the use's pace from then on, not from the next daily adaptation", async () => {
  await sql`INSERT INTO sources (id, name, kind, config, participation_mode, interval_minutes, next_fetch_at)
    VALUES (${`uses-slowsignal-${T}`}, 'slow signal', 'rss', ${sql.json({ feedUrl: `https://example.com/slow-${T}.xml` })}, 'hot_signal', 180, now() + interval '3 hours')`;
  const [before] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM sources WHERE id = ${`uses-slowsignal-${T}`}`;
  await updateSource(`uses-slowsignal-${T}`, { patch: { uses: ["watch"] }, version: before!.updated_at.toISOString() }, "test");
  const [given] = await sql<{ interval_minutes: number; due_in: number }[]>`
    SELECT interval_minutes, extract(epoch FROM next_fetch_at - now())::int / 60 AS due_in FROM sources WHERE id = ${`uses-slowsignal-${T}`}`;
  assert.equal(given!.interval_minutes, 20);
  assert.ok(given!.due_in <= 20, `read within the use's pace, not in ${given!.due_in} minutes`);
  const created = await createSource({ ...feed("born-watched", ["watch"]), interval_minutes: 60 }, "test");
  assert.ok(created.created);
  const [born] = await sql<{ interval_minutes: number }[]>`SELECT interval_minutes FROM sources WHERE id = ${created.source.id}`;
  assert.equal(born!.interval_minutes, 20);
  // A faster pace of its own stays, whatever its output would make of it.
  const quick = await createSource({ ...feed("born-quick", ["watch"]), interval_minutes: 15 }, "test");
  assert.ok(quick.created);
  assert.equal(quick.source.interval_minutes, 15);
  const plain = await createSource({ ...feed("quick-later"), interval_minutes: 15 }, "test");
  assert.ok(plain.created);
  const later = await updateSource(plain.source.id, { patch: { uses: ["slow"] }, version: new Date(plain.source.updated_at as unknown as string).toISOString() }, "test");
  assert.equal(later!.interval_minutes, 15);
  // A listing paid per read still waits its hour, however soon its uses ask for it.
  const paid = await createSource({
    id: `uses-paid-${T}`, name: `paid ${T}`, kind: "web_list", uses: ["watch"],
    config: { url: `https://r.jina.ai/https://example.com/paid-${T}`, itemSelector: "a", linkSelector: "a" },
  }, "test");
  assert.ok(paid.created);
  assert.equal(paid.source.interval_minutes, 60);
  // A WeChat account is read when the phone shows it updated, not by interval: a use leaves it as it is.
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, interval_minutes)
    VALUES (${`uses-mp-${T}`}, 'mp', 'mp_account', ${sql.json({ ghid: `gh_${T}` })}, 'T1_5', 'editorial', 120)`;
  const [mp] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM sources WHERE id = ${`uses-mp-${T}`}`;
  const watched = await updateSource(`uses-mp-${T}`, { patch: { uses: ["watch"] }, version: mp!.updated_at.toISOString() }, "test");
  assert.equal(watched!.interval_minutes, 120);
});

test("a use's pace speeds its sources up, never slows the news pipeline's pace and keeps a paid listing's floor", async () => {
  installModules([defineServerModule({
    name: "watcher",
    sourceUses: {
      watch: { label: "盯梢", minutes: 20 },
      slow: { label: "慢慢看", minutes: 90 },
      idle: { label: "慢盯", minutes: 180 },
      live: { label: "实时", minutes: 180, unfilteredX: true },
    },
  })]);
  try {
    // Accounts read by shard: a plain query and a watermark.
    const x = (id: string, mode: string, uses: string[], tier = "T2") => sql`
      INSERT INTO sources (id, name, kind, config, tier, participation_mode, uses, interval_minutes, cursor)
      VALUES (${`uses-${id}-${T}`}, ${id}, 'x_search', ${sql.json({ query: `from:${id.split("-").map((w) => w[0]).join("")}${T.slice(-8)} -filter:replies` })}, ${tier}, ${mode}, ${uses}, 45, ${sql.json({ lastTweetId: "1" })})`;
    await x("isolated-watch", "isolated", ["watch"]);
    await x("isolated-slow", "isolated", ["slow"]);
    await x("isolated-idle", "isolated", ["idle"]);
    await x("isolated-alone", "isolated", []);
    await x("editorial-watch", "editorial", ["watch"]);
    await x("editorial-slow", "editorial", ["slow"]);
    await x("hot-alone", "hot_signal", []);
    await x("hot-watch", "hot_signal", ["watch"]);
    await x("hot-slow", "hot_signal", ["slow"]);
    await x("hot-idle", "hot_signal", ["idle"]);
    await x("hot-t1-idle", "hot_signal", ["idle"], "T1");
    await x("hot-live", "hot_signal", ["live"]);
    await sql`
      INSERT INTO sources (id, name, kind, config, participation_mode, uses, interval_minutes)
      VALUES (${`uses-jina-${T}`}, 'jina', 'web_list', ${sql.json({ url: `https://r.jina.ai/https://example.com/list-${T}` })}, 'isolated', ${["watch"]}, 45)`;
    await adaptIntervals();
    const minutes = Object.fromEntries((await sql<{ id: string; interval_minutes: number }[]>`
      SELECT id, interval_minutes FROM sources WHERE id LIKE ${`uses-%-${T}`}`).map((r) => [r.id.slice(5, -T.length - 1), r.interval_minutes]));
    assert.equal(minutes["isolated-watch"], 20, "the use asks for twenty minutes");
    assert.equal(minutes["isolated-slow"], 90, "outside the news only its use reads it, at the use's pace however slow");
    assert.equal(minutes["isolated-idle"], 180, "isolated X keeps slow 180m module pace");
    assert.equal(minutes["isolated-alone"], 60, "nothing asks: the shard's own pace");
    assert.equal(minutes["editorial-watch"], 10, "the news pipeline is faster than the use");
    assert.equal(minutes["editorial-slow"], 10, "a slower use leaves the news pipeline's pace alone");
    assert.equal(minutes["hot-alone"], 120, "pure hot-signal shards read every two hours");
    assert.equal(minutes["hot-watch"], 20, "a faster use speeds up a hot-signal shard");
    assert.equal(minutes["hot-slow"], 90, "filtered hot-signal shards keep 120m baseline and only speed up to the use's 90m pace");
    assert.equal(minutes["hot-idle"], 120, "a slower 180m module use never amplifies T2 hot-signal shards down to 60m");
    assert.equal(minutes["hot-t1-idle"], 60, "official T1 hot-signal accounts stay unfiltered at hourly cadence");
    assert.equal(minutes["hot-live"], 60, "a use explicitly requesting unfilteredX stays at hourly cadence");
    assert.equal(minutes["jina"], 60, "listings paid per read stay hourly");
  } finally {
    installModules(BASE_MODULES);
  }
});

test("needsBody pre-filters non-editorial body extraction while leaving editorial and unfiltered uses untouched", async () => {
  installModules([defineServerModule({
    name: "watcher",
    sourceUses: {
      filtered: {
        label: "筛正文",
        minutes: 180,
        needsBody: (post) => /free|免费/i.test(`${post.title} ${post.excerpt ?? ""} ${post.bodyText ?? ""}`),
      },
      whole: { label: "全量", minutes: 180 },
    },
  })]);
  try {
    const mk = (id: string, kind: "web_list" | "x_search", mode: "isolated" | "hot_signal" | "editorial", uses: string[]) => sql`
      INSERT INTO sources (id, name, kind, config, tier, participation_mode, uses, next_fetch_at)
      VALUES (${`gate-${id}-${T}`}, ${id}, ${kind}, ${sql.json(kind === "web_list" ? { url: `https://example.com/${id}` } : { query: `from:u${id.replace(/\W/g, "")} -filter:replies` })}, 'T2', ${mode}, ${uses}, '2100-01-01')`;
    await mk("iso-web", "web_list", "isolated", ["filtered"]);
    await mk("hs-web", "web_list", "hot_signal", ["filtered"]);
    await mk("ed-web", "web_list", "editorial", ["filtered"]);
    await mk("iso-both", "web_list", "isolated", ["filtered", "whole"]);
    await mk("iso-x", "x_search", "isolated", ["filtered"]);

    const routed = async (sourceId: string, title: string, suffix: string, xText?: string) => {
      const mat = xText
        ? {
            ...tweetToCandidate({
              id_str: suffix, tweet_created_at: new Date().toISOString(), full_text: `${xText} https://t.co/a`, lang: "zh",
              user: { name: "u", screen_name: "u" },
              entities: { urls: [{ url: "https://t.co/a", expanded_url: `https://x.com/i/article/${suffix}` }] },
            }),
            sourceId: `gate-${sourceId}-${T}`,
            via: "fetch" as const,
          }
        : { sourceId: `gate-${sourceId}-${T}`, url: `https://example.com/${sourceId}/${suffix}-${T}`, title, publishedAt: new Date(Date.now() - 60_000), bodyStatus: "pending" as const, via: "fetch" as const };
      const { articleId } = await upsertMaterial(mat);
      await queueProcessing(articleId);
      return (await sql<{ name: string }[]>`SELECT name FROM pgboss.job WHERE singleton_key = ${articleId} ORDER BY created_on DESC LIMIT 1`)[0]?.name;
    };

    assert.equal(await routed("iso-web", "普通的框架发布公告", "1"), QUEUES.groupSignal, "irrelevant isolated web_list skips extractBody");
    assert.equal(await routed("iso-web", "新用户免费领 100 万 Token", "2"), QUEUES.extractBody, "matching isolated web_list extracts body");
    assert.equal(await routed("hs-web", "普通的行业新闻讨论", "3"), QUEUES.groupSignal, "irrelevant hot_signal web_list skips extractBody");
    assert.equal(await routed("hs-web", "Free API credits announced", "4"), QUEUES.extractBody, "matching hot_signal web_list extracts body");
    assert.equal(await routed("ed-web", "普通的编辑新闻报道", "5"), QUEUES.extractBody, "editorial sources are never pre-filtered");
    assert.equal(await routed("iso-both", "普通的文章标题", "6"), QUEUES.extractBody, "a co-attached unfiltered use still requests the full body");
    const baseId = BigInt(Date.now()) * 1000n;
    assert.equal(await routed("iso-x", "", String(baseId + 1n), "今天聊聊架构设计心得"), QUEUES.groupSignal, "irrelevant isolated X Article skips paid extraction");
    assert.equal(await routed("iso-x", "", String(baseId + 2n), "这个厂商免费送额度"), QUEUES.extractBody, "matching isolated X Article still extracts");
  } finally {
    installModules(BASE_MODULES);
  }
});

test("the source list shows health and the failure reason, failing sources first", async () => {
  const prefix = `healthcheck-${T}`;
  await sql`INSERT INTO sources (id, name, kind, health, fail_count, last_error) VALUES
    (${`${prefix}-ok`}, ${`${prefix} A`}, 'rss', 'ok', 0, NULL), (${`${prefix}-failing`}, ${`${prefix} B`}, 'rss', 'failing', 6, 'HTTP 503')`;
  const { rows, totals } = await listSources({ q: prefix });
  assert.deepEqual(rows.map(({ id, health, fail_count, last_error }) => ({ id, health, fail_count, last_error })), [
    { id: `${prefix}-failing`, health: "failing", fail_count: 6, last_error: "HTTP 503" },
    { id: `${prefix}-ok`, health: "ok", fail_count: 0, last_error: null },
  ]);
  assert.ok(totals.failing >= 1);
});

test("free T1 editorial HTTP sources default to and adapt to 10-minute intervals while paid Jina listings stay hourly", async () => {
  const freeT1 = await createSource({
    id: `t1-free-${T}`, name: `T1 free ${T}`, kind: "rss", tier: "T1", participation_mode: "editorial",
    config: { feedUrl: `https://example.com/t1-${T}.xml` },
  }, "test");
  assert.ok(freeT1.created);
  assert.equal(freeT1.source.interval_minutes, 10, "free T1 editorial HTTP source starts at 10 minutes");

  const paidT1 = await createSource({
    id: `t1-paid-${T}`, name: `T1 paid ${T}`, kind: "web_list", tier: "T1", participation_mode: "editorial",
    interval_minutes: 30,
    config: { url: `https://r.jina.ai/https://example.com/t1-paid-${T}`, itemSelector: "a", linkSelector: "a" },
  }, "test");
  assert.ok(paidT1.created);
  assert.equal(paidT1.source.interval_minutes, 60, "paid Jina listing clamps explicit 30m creation interval to the 60-minute floor");

  const editedPaid = await updateSource(
    paidT1.source.id,
    { patch: { interval_minutes: 15 }, version: new Date(paidT1.source.updated_at as unknown as string).toISOString(), reason: "try 15m" },
    "test",
  );
  assert.equal(editedPaid!.interval_minutes, 60, "editing a paid Jina listing below 60m stays clamped at 60m");

  // Seed high recent output (perDay = 10 -> unconstrained formula 48m < 60m) so adaptIntervals exercises its hourly floor.
  for (let i = 0; i < 70; i++) {
    const aid = `t1-paid-art-${i}-${T}`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${aid}, ${paidT1.source.id}, ${aid}, ${`https://example.com/${aid}`}, ${aid}, now() - interval '1 hour', now() - interval '1 hour')`;
  }
  await sql`UPDATE sources SET interval_minutes = 60 WHERE id = ${freeT1.source.id}`;
  await sql`UPDATE sources SET interval_minutes = 120 WHERE id = ${paidT1.source.id}`;
  await adaptIntervals();
  const rows = Object.fromEntries((await sql<{ id: string; interval_minutes: number }[]>`
    SELECT id, interval_minutes FROM sources WHERE id IN (${freeT1.source.id}, ${paidT1.source.id})`).map((r) => [r.id, r.interval_minutes]));
  assert.equal(rows[freeT1.source.id], 10, "adaptIntervals tightens quiet free T1 editorial HTTP sources to 10 minutes");
  assert.equal(rows[paidT1.source.id], 60, "active paid Jina listings never drop below the 60-minute floor");
});

test("adaptIntervals backs off non-T1 sources silent for 14+ days while keeping fresh, T1, discovery-active, and module-paced sources fast", async () => {
  const mk = async (id: string, kind: "rss" | "web_list", tier: "T1" | "T2", mode: "editorial" | "hot_signal", url: string, createdDaysAgo: number, uses: string[] = [], intervalMinutes = 30, nextFetchHours = 0) => {
    const fullId = `dormant-${id}-${T}`;
    const config = kind === "rss" ? { feedUrl: url } : { url, itemSelector: "a", linkSelector: "a" };
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, uses, interval_minutes, created_at, next_fetch_at)
      VALUES (${fullId}, ${id}, ${kind}, ${sql.json(config as never)}, ${tier}, ${mode}, ${uses}, ${intervalMinutes},
        now() - make_interval(days => ${createdDaysAgo}),
        CASE WHEN ${nextFetchHours} > 0 THEN now() + make_interval(hours => ${nextFetchHours}) ELSE NULL END)`;
    return fullId;
  };
  const quietEd = await mk("quiet-ed", "rss", "T2", "editorial", `https://example.com/qe-${T}.xml`, 20);
  const newEd = await mk("new-ed", "rss", "T2", "editorial", `https://example.com/ne-${T}.xml`, 3);
  const quietT1 = await mk("quiet-t1", "rss", "T1", "editorial", `https://example.com/qt1-${T}.xml`, 20);
  const quietT1Jina = await mk("quiet-t1-jina", "web_list", "T1", "editorial", `https://r.jina.ai/https://example.com/qt1j-${T}`, 20);
  const quietSig = await mk("quiet-sig", "rss", "T2", "hot_signal", `https://example.com/qs-${T}.xml`, 20);
  const quietJina = await mk("quiet-jina", "web_list", "T2", "editorial", `https://r.jina.ai/https://example.com/qj-${T}`, 20);
  const watchedEd = await mk("watched-ed", "rss", "T2", "editorial", `https://example.com/we-${T}.xml`, 20, ["watch"]);
  const aggActive = await mk("agg-active", "rss", "T2", "editorial", `https://example.com/agg-${T}.xml`, 20, [], 180, 3);

  // An aggregator whose recent discovery was attributed to quietT1 is active via article_discoveries, not dormant.
  const attrId = `attr-${T}`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, backfill)
    VALUES (${attrId}, ${quietT1}, ${attrId}, ${`https://example.com/${attrId}`}, 'Attributed', now() - interval '2 days', now() - interval '2 days', false)`;
  await sql`INSERT INTO article_discoveries (article_id, source_id, via, discovered_at)
    VALUES (${attrId}, ${aggActive}, 'fetch', now() - interval '2 days')`;

  await adaptIntervals();
  const rows = Object.fromEntries((await sql<{ id: string; interval_minutes: number; next_fetch_at: Date | null }[]>`
    SELECT id, interval_minutes, next_fetch_at FROM sources
    WHERE id IN ${sql([quietEd, newEd, quietT1, quietT1Jina, quietSig, quietJina, watchedEd, aggActive])}`).map((r) => [r.id, r]));
  assert.equal(rows[quietEd]!.interval_minutes, 180, "14d-dormant T2 editorial feed backs off to 3h");
  assert.equal(rows[newEd]!.interval_minutes, 60, "recently added T2 editorial feed stays at 1h");
  assert.equal(rows[quietT1]!.interval_minutes, 10, "free T1 editorial HTTP stays at 10m");
  assert.equal(rows[quietT1Jina]!.interval_minutes, 120, "paid T1 editorial listing keeps 2h ceiling instead of 4h backoff");
  assert.equal(rows[quietSig]!.interval_minutes, 360, "14d-dormant non-sharded hot_signal backs off to 6h");
  assert.equal(rows[quietJina]!.interval_minutes, 240, "14d-dormant non-T1 paid Jina listing backs off to 4h");
  assert.equal(rows[watchedEd]!.interval_minutes, 20, "module use pace still overrides dormant backoff");
  assert.equal(rows[aggActive]!.interval_minutes, 60, "source with recent article_discoveries is not treated as dormant");
  assert.ok(rows[aggActive]!.next_fetch_at && rows[aggActive]!.next_fetch_at.getTime() <= Date.now() + 65 * 60_000,
    "recovering to a shorter interval pulls an existing far next_fetch_at forward");
});

test("adaptIntervals preserves official channel pacing through 30 days of silence and backs off other dormant sources", async () => {
  const mk = async (
    id: string,
    kind: "rss" | "web_list" | "x_search",
    tier: "T1" | "T1_5" | "T2",
    mode: "editorial" | "hot_signal" | "isolated",
    config: Record<string, unknown>,
    createdDaysAgo: number,
    intervalMinutes: number,
    uses: string[] = [],
    nextFetchHours = 0,
  ) => {
    const fullId = `dormant30-${id}-${T}`;
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, uses, interval_minutes, created_at, next_fetch_at)
      VALUES (${fullId}, ${id}, ${kind}, ${sql.json(config as never)}, ${tier}, ${mode}, ${uses}, ${intervalMinutes},
        now() - make_interval(days => ${createdDaysAgo}),
        CASE WHEN ${nextFetchHours} > 0 THEN now() + make_interval(hours => ${nextFetchHours}) ELSE NULL END)`;
    return fullId;
  };

  const t1Zero = await mk("t1-zero", "rss", "T1", "editorial", { feedUrl: `https://example.com/t1z-${T}.xml` }, 45, 1440, [], 20);
  const releaseLog = await mk("release-log", "web_list", "T1", "editorial", { url: `https://example.com/updates-${T}/`, parseMode: "docusaurus_changelog" }, 60, 10, ["watch"]);
  const t2Zero = await mk("t2-zero", "rss", "T2", "editorial", { feedUrl: `https://example.com/t2z-${T}.xml` }, 35, 30);
  const jinaZero = await mk("jina-zero", "web_list", "T1", "editorial", { url: `https://r.jina.ai/https://example.com/jz-${T}`, itemSelector: "a", linkSelector: "a" }, 40, 120);
  const xZero = await mk("x-zero", "x_search", "T2", "editorial", { query: `from:silent_${T}` }, 40, 1440);
  const officialX = await mk("official-x", "x_search", "T1_5", "editorial", { query: "from:launch -filter:replies", publisherRole: "organization" }, 40, 1440, [], 20);
  const personalX = await mk("personal-x", "x_search", "T1_5", "editorial", { query: "from:author -filter:replies", publisherRole: "person" }, 40, 30);
  const moduleX = await mk("module-x", "x_search", "T1_5", "isolated", { query: "from:offers -filter:replies" }, 40, 1440, ["slow"]);
  await sql`UPDATE sources SET cursor = ${sql.json({ lastTweetId: "100" })} WHERE id IN ${sql([officialX, personalX, moduleX])}`;
  const devFeed = await mk("dev-feed", "rss", "T1_5", "editorial", { feedUrl: "https://example.com/api.xml", publisherRole: "organization" }, 21, 60);
  const usesZero = await mk("uses-zero", "rss", "T2", "editorial", { feedUrl: `https://example.com/uz-${T}.xml` }, 40, 1440, ["watch"]);
  const backfillOnly = await mk("backfill-only", "rss", "T2", "editorial", { feedUrl: `https://example.com/bf-${T}.xml` }, 45, 60);
  const freshZero = await mk("fresh-zero", "rss", "T1", "editorial", { feedUrl: `https://example.com/fz-${T}.xml` }, 10, 60);
  const discActive = await mk("disc-active", "rss", "T2", "editorial", { feedUrl: `https://example.com/da-${T}.xml` }, 45, 1440, [], 20);

  // Backfill-only output in the last 30 days does not count as live output.
  const bfArt = `d30-bf-${T}`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, backfill)
    VALUES (${bfArt}, ${backfillOnly}, ${bfArt}, ${`https://example.com/${bfArt}`}, 'Backfill', now() - interval '5 days', now() - interval '5 days', true)`;

  // Discovery-active source (attributed elsewhere) must recover from 1440m.
  const discArt = `d30-disc-${T}`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, backfill)
    VALUES (${discArt}, ${freshZero}, ${discArt}, ${`https://example.com/${discArt}`}, 'Attributed', now() - interval '20 days', now() - interval '20 days', false)`;
  await sql`INSERT INTO article_discoveries (article_id, source_id, via, discovered_at)
    VALUES (${discArt}, ${discActive}, 'fetch', now() - interval '20 days')`;

  await adaptIntervals();
  const ids = [t1Zero, releaseLog, t2Zero, jinaZero, xZero, officialX, personalX, moduleX, devFeed, usesZero, backfillOnly, freshZero, discActive];
  const read = async () => Object.fromEntries((await sql<{ id: string; interval_minutes: number; next_fetch_at: Date | null }[]>`
    SELECT id, interval_minutes, next_fetch_at FROM sources WHERE id IN ${sql(ids)}`).map((r) => [r.id, r]));

  const before = await read();
  assert.equal(before[t1Zero]!.interval_minutes, 10, "restore official feeds already slowed to daily checks");
  assert.ok(before[t1Zero]!.next_fetch_at && before[t1Zero]!.next_fetch_at.getTime() <= Date.now() + 10 * 60_000,
    "advance the next check even before the first new release");
  assert.equal(before[releaseLog]!.interval_minutes, 10, "a quiet official changelog shared with another module stays fast");
  assert.equal(before[t2Zero]!.interval_minutes, 1440, "30d-dormant T2 editorial source converges from 30m to 1440m");
  assert.equal(before[jinaZero]!.interval_minutes, 120, "quiet paid official listing stays at its two-hour ceiling");
  assert.equal(before[officialX]!.interval_minutes, 10, "an official X account returns to the news pipeline's pace");
  assert.ok(before[officialX]!.next_fetch_at && before[officialX]!.next_fetch_at.getTime() <= Date.now() + 10 * 60_000);
  assert.equal(before[personalX]!.interval_minutes, 1440, "an employee's personal account is still eligible for daily checks");
  assert.equal(before[moduleX]!.interval_minutes, 90, "an official X account outside the news retains the module's pace");
  assert.equal(before[devFeed]!.interval_minutes, 60, "an official developer feed avoids the 14-day backoff");
  assert.equal(before[xZero]!.interval_minutes, 1440, "30d-dormant sharded X source stays at 1440m");
  assert.equal(before[usesZero]!.interval_minutes, 1440, "30d-dormant module-used source stays at 1440m");
  assert.equal(before[backfillOnly]!.interval_minutes, 1440, "backfill-only output does not prevent 30d dormancy");
  assert.equal(before[freshZero]!.interval_minutes, 10, "source younger than 30 days keeps normal T1 10m cadence");
  assert.equal(before[discActive]!.interval_minutes, 180, "source with non-backfill discovery within 30d recovers from 1440m (14d-dormant T2 -> 180m)");

  // Other dormant sources still return to their normal cadence on new output.
  const wokeArt = `d30-woke-${T}`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, backfill)
    VALUES (${wokeArt}, ${t2Zero}, ${wokeArt}, ${`https://example.com/${wokeArt}`}, 'Woke up', now() - interval '1 hour', now() - interval '1 hour', false)`;
  await adaptIntervals();
  const after = await read();
  assert.equal(after[t2Zero]!.interval_minutes, 60, "a fresh article restores hourly checks for a quiet T2 feed");

  // Dormant 1440m standalone source keeps >= 1440m next_fetch_at even on ordinary fetch failure (never shortened to 360m).
  const failingDormant = await mk("fail-dormant", "rss", "T2", "editorial", { feedUrl: "http://127.0.0.1:1/unreachable.xml" }, 45, 1440);
  const failBefore = Date.now();
  const failRes = await collectSource(failingDormant, { force: true });
  assert.equal(failRes.status, "failed");
  const [failedRow] = await sql<{ next_fetch_at: Date | null }[]>`SELECT next_fetch_at FROM sources WHERE id = ${failingDormant}`;
  assert.ok(failedRow?.next_fetch_at && failedRow.next_fetch_at.getTime() >= failBefore + 1435 * 60_000,
    "failing 1440m dormant source must keep >= 1440m backoff instead of capping down to 360m");

  // Dormant 1440m sharded X account (with watermark) is partitioned out of active shards so active accounts never wake it early.
  const hAct = `act_${T.slice(0, 8)}`;
  const hDor = `dor_${T.slice(0, 8)}`;
  const xActive = await mk("x-active-shard", "x_search", "T2", "editorial", { query: `from:${hAct} -filter:replies` }, 45, 30);
  const xDormant = await mk("x-dormant-shard", "x_search", "T2", "editorial", { query: `from:${hDor} -filter:replies` }, 45, 1440);
  const farFuture = new Date(Date.now() + 20 * 3600_000);
  await sql`UPDATE sources SET cursor = ${sql.json({ lastTweetId: "100" })}::jsonb, next_fetch_at = now() - interval '1 minute' WHERE id = ${xActive}`;
  await sql`UPDATE sources SET cursor = ${sql.json({ lastTweetId: "100" })}::jsonb, next_fetch_at = ${farFuture} WHERE id = ${xDormant}`;
  const shards = planXShards([
    { id: xActive, kind: "x_search", config: { query: `from:${hAct} -filter:replies` }, cursor: { lastTweetId: "100" }, participation_mode: "editorial", tier: "T2", uses: [], interval_minutes: 30 },
    { id: xDormant, kind: "x_search", config: { query: `from:${hDor} -filter:replies` }, cursor: { lastTweetId: "100" }, participation_mode: "editorial", tier: "T2", uses: [], interval_minutes: 1440 },
  ]);
  assert.equal(shards.length, 2, "dormant 1440m X account is placed in its own shard separate from active accounts");
  // While a 1440m account still carries an unread xBacklog from its prior active shard, it stays in the active shard to drain promptly.
  const backlogShards = planXShards([
    { id: xActive, kind: "x_search", config: { query: `from:${hAct} -filter:replies` }, cursor: { lastTweetId: "100" }, participation_mode: "editorial", tier: "T2", uses: [], interval_minutes: 30 },
    { id: xDormant, kind: "x_search", config: { query: `from:${hDor} -filter:replies` }, cursor: { lastTweetId: "100", xBacklog: [{ query: "q", sinceId: "90", cursor: "c1" }] }, participation_mode: "editorial", tier: "T2", uses: [], interval_minutes: 1440 },
  ]);
  assert.equal(backlogShards.length, 1, "dormant X account carrying unread xBacklog stays in active shard until backlog drains");
  await scheduleDueSources();
  const [dormantAfterSched] = await sql<{ next_fetch_at: Date | null }[]>`SELECT next_fetch_at FROM sources WHERE id = ${xDormant}`;
  assert.ok(dormantAfterSched?.next_fetch_at && Math.abs(dormantAfterSched.next_fetch_at.getTime() - farFuture.getTime()) < 5_000,
    "scheduling due active X shard leaves dormant X account's far-out next_fetch_at untouched");
});
