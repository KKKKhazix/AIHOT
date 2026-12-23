import { pollFor } from "./poll.ts";
// Failure cases: concurrent claims duplicate a fact; an ambiguous webhook reply looks delivered;
// a retry bypasses target disable/withdrawal; a mirror sends after the first target awaited a withdrawal.
// A lost reply must still suppress regrouped siblings; enabling a group must not replay older items.
import { gate, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { addDays, beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import { compactSentDeliveryPayloads, deliverContent, ensureContentTargets, FEISHU_REPORT_TARGET, markStaleDeliveries, resendDelivery } from "@aihot/backend/notify/deliver";
import { pushDueReports } from "@aihot/backend/notify/reports";
import { pushSelected } from "@aihot/backend/notify/selected";
import { dueDaily, dueMonthly, dueWeekly } from "@aihot/backend/reports/compose";

const T = tag();
const TARGET = `test-delivery-${T}`;
const WEBHOOK = "https://delivery.invalid/test";
const ids: number[] = [];
const requests: number[] = [];
let answer = async (_id: number) => Response.json({ code: 0 });

before(async () => {
  process.env.TEST_DELIVERY_WEBHOOK = WEBHOOK;
  // Exercise the live branch entirely in-process; any unexpected network request fails the test.
  globalThis.fetch = (async (input, init) => {
    assert.equal(String(input), WEBHOOK);
    const id = JSON.parse(String(init?.body)).card.id as number;
    requests.push(id);
    return answer(id);
  }) as typeof fetch;
  config.feishuContentPushEnabled = true;
  await sql`INSERT INTO notify_targets (key, purpose, kind, config_ref, enabled)
    VALUES (${TARGET}, 'content', 'feishu_webhook', 'TEST_DELIVERY_WEBHOOK', true)`;
});
const realFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = realFetch;
  config.feishuContentPushEnabled = false;
  await closeDb();
});

/** A delivery that sends the card it stored (a selected article's card is built afresh instead). */
async function delivery(status = "unknown") {
  const [row] = await sql<{ id: number }[]>`INSERT INTO deliveries (target_key, subject_kind, subject_id, dedupe_key, status)
    VALUES (${TARGET}, 'test', 'test', ${`${T}-${ids.length}`}, ${status}) RETURNING id`;
  ids.push(row.id);
  await sql`UPDATE deliveries SET payload = ${sql.json({ id: row.id })} WHERE id = ${row.id}`;
  return row.id;
}
const state = async (id: number) => (await sql<{ status: string; attempts: number; version: string }[]>`
  SELECT status, attempts, updated_at::text AS version FROM deliveries WHERE id = ${id}`)[0];
test("disabled pushes and missing credentials leave the retry available without sending", async () => {
  const id = await delivery();
  const before = await state(id);
  config.feishuContentPushEnabled = false;
  try { await assert.rejects(resendDelivery(id), /disabled/); }
  finally { config.feishuContentPushEnabled = true; }
  delete process.env.TEST_DELIVERY_WEBHOOK;
  try { await assert.rejects(resendDelivery(id), /webhook not configured/); }
  finally { process.env.TEST_DELIVERY_WEBHOOK = WEBHOOK; }
  assert.deepEqual(await state(id), before);
  assert.equal(requests.filter((n) => n === id).length, 0);
});

test("only an explicit webhook acknowledgement counts as delivered", async () => {
  for (const [reply, expected] of [
    [() => new Response("<html>proxy error</html>"), "unknown"],
    [() => Response.json({}), "unknown"],
    [() => Response.json(null), "unknown"],
    [() => Response.json({ code: 0 }, { status: 503 }), "unknown"],
    [() => Response.json({ code: 99 }), "failed"],
    [() => new Response("rejected", { status: 400 }), "failed"],
    [() => Response.json({ StatusCode: 0 }), "sent"],
    [() => Response.json({ code: 0 }), "sent"],
    [() => { throw new Error("connection lost"); }, "unknown"],
  ] as const) {
    const id = await delivery("failed");
    answer = async () => reply();
    try {
      assert.equal((await resendDelivery(id)).status, expected);
      assert.equal((await state(id)).status, expected);
    } finally { answer = async () => Response.json({ code: 0 }); }
  }
});

test("a disabled target cannot receive a manual retry", async () => {
  const id = await delivery();
  const before = await state(id);
  await sql`UPDATE notify_targets SET enabled = false WHERE key = ${TARGET}`;
  try {
    await assert.rejects(resendDelivery(id), /disabled|停用/);
    assert.deepEqual(await state(id), before);
    assert.equal(requests.filter((n) => n === id).length, 0);
  } finally { await sql`UPDATE notify_targets SET enabled = true WHERE key = ${TARGET}`; }
});

async function selectedItem(source = TARGET) {
  const id = `delivery-item-${tag()}`;
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${source}, 'Delivery test', 'rss', 'T1') ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
    VALUES (${id}, ${source}, ${id}, 'https://example.com/delivery', ${id}, now() - interval '1 minute', now() - interval '1 minute')`;
  await sql`INSERT INTO publications (article_id, title, source_id, channel, url, published_at, discovered_at, timeline_at, sort_at, eligible, selected, visible_after, visibility)
    VALUES (${id}, ${id}, ${source}, 'news', 'https://example.com/delivery', now() - interval '1 minute', now() - interval '1 minute', now() - interval '1 minute', now() - interval '1 minute', true, true, now() - interval '1 minute', 'public')`;
  return id;
}

const event = async () => (await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, 'one event') RETURNING id`)[0]!.id;
/** Another selected report of `fact`, arriving `at`. */
async function alsoIn(fact: number, at: Date, source = TARGET) {
  const id = await selectedItem(source);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact}, ${id}, 'report')`;
  await sql`UPDATE publications SET fact_id = ${fact}, discovered_at = ${at}, timeline_at = ${at} WHERE article_id = ${id}`;
  return id;
}
/** A selected report with a fact of its own, arriving `at`: one side of `story`, or a fact outside any event. */
async function reportOf(story: number | null, at: Date, source = TARGET) {
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title)
    VALUES (${`delivery-fact-${tag()}`}, ${story}, 'one side of the event') RETURNING id`;
  return { id: await alsoIn(fact!.id, at, source), fact: fact!.id };
}
const cardsOf = async (articleId: string) => (await sql<{ target_key: string }[]>`
  SELECT target_key FROM deliveries WHERE subject_kind = 'selected' AND subject_id = ${articleId} AND status = 'sent' ORDER BY target_key`).map((r) => r.target_key);
// Arrivals around the coming Beijing midnight: the day is the readers' day, every report is still live
// when it is pushed, and no test waits for a clock.
const MIDNIGHT = beijingMidnight(addDays(beijingDate(new Date()), 1)).getTime();
const EVENING = new Date(MIDNIGHT - 20 * 60_000), LATER = new Date(MIDNIGHT - 30_000);
const MORNING = new Date(MIDNIGHT + 30_000), DAY_AFTER = new Date(MIDNIGHT + 86_400_000 + 30_000);

test("a withdrawn selected item cannot be sent through manual recovery", async () => {
  const articleId = await selectedItem();
  const id = await delivery();
  await sql`UPDATE deliveries SET subject_kind = 'selected', subject_id = ${articleId} WHERE id = ${id}`;
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${articleId}`;
  await assert.rejects(resendDelivery(id), /不可推送|not public|不再/);
  assert.equal(requests.filter((n) => n === id).length, 0);
  assert.equal((await state(id)).status, "unknown");
});

test("a withdrawal while one target is sending stops the following mirror", async () => {
  const articleId = await selectedItem();
  const mirror = `${TARGET}-mirror`;
  await sql`INSERT INTO notify_targets (key, purpose, kind, config_ref, enabled)
    VALUES (${mirror}, 'content', 'feishu_webhook', 'TEST_DELIVERY_WEBHOOK', true)`;
  const arrived = gate();
  const finish = gate();
  const before = requests.length;
  answer = async () => { arrived.open(); await finish.promise; return Response.json({ code: 0 }); };
  const sending = pushSelected(articleId);
  try {
    await arrived.promise;
    await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${articleId}`;
    finish.open();
    await sending;
    assert.equal(requests.length - before, 1, "only the already in-flight card leaves");
  } finally {
    finish.open(); await sending;
    answer = async () => Response.json({ code: 0 });
    await sql`UPDATE notify_targets SET enabled = false WHERE key = ${mirror}`;
  }
});

test("a lost webhook reply still suppresses another report later grouped into the same fact", async () => {
  const first = await selectedItem();
  const sibling = await selectedItem();
  const before = requests.length;
  answer = async () => { throw new Error("reply lost after the group may have received the card"); };
  try { await pushSelected(first); }
  finally { answer = async () => Response.json({ code: 0 }); }
  assert.equal(requests.length - before, 1);
  const [sent] = await sql<{ status: string }[]>`SELECT status FROM deliveries WHERE target_key = ${TARGET} AND subject_id = ${first}`;
  assert.equal(sent!.status, "unknown");

  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, title) VALUES (${`delivery-fact-${tag()}`}, 'same announcement') RETURNING id`;
  for (const id of [first, sibling]) {
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${id}, 'report')`;
    await sql`UPDATE publications SET fact_id = ${fact!.id} WHERE article_id = ${id}`;
  }
  await pushSelected(sibling);
  assert.equal(requests.length - before, 1, "an unknown sibling outcome is not permission to send again");
  assert.equal((await sql`SELECT 1 FROM deliveries WHERE target_key = ${TARGET} AND subject_id = ${sibling}`).length, 0);

  await pushSelected(await selectedItem());
  assert.equal(requests.length - before, 2, "an unrelated announcement can still be delivered");
});

// Failure cases: an already sent article is temporarily removed for regrouping, then reselected
// under a fact key; an earlier fact becomes a different fact; pending/sending/unknown self-deliveries
// are mistaken for permission to send again; a definitely failed delivery loses manual recovery.
test("regrouping the same selected article cannot send it again under a new fact identity", async () => {
  for (const status of ["sent", "unknown", "pending", "sending", "failed"] as const) {
    const id = await selectedItem();
    const before = requests.length;
    await pushSelected(id);
    assert.equal(requests.length - before, 1, "the initial selected article was actually sent through the local webhook");
    const [original] = await sql<{ id: number }[]>`UPDATE deliveries SET status=${status}
      WHERE target_key=${TARGET} AND subject_kind='selected' AND subject_id=${id} RETURNING id`;
    const [fact] = await sql<{ id: number }[]>`INSERT INTO facts(public_id,title)
      VALUES(${`self-delivery-fact-${tag()}`},'confirmed announcement') RETURNING id`;
    await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES(${fact!.id},${id},'report')`;
    await sql`UPDATE publications SET fact_id=${fact!.id} WHERE article_id=${id}`;
    if (status === "failed") {
      await resendDelivery(original!.id);
      assert.equal(requests.length - before, 2, "a confirmed failed delivery still has explicit recovery");
    }
    const sent = requests.length;
    await pushSelected(id);
    assert.equal(requests.length, sent, `${status} self-delivery must not be repeated with a new dedupe key`);
    assert.equal((await sql`SELECT 1 FROM deliveries WHERE target_key=${TARGET} AND subject_id=${id}`).length, 1);
  }
});

// Failure cases: every side of one event sends its own card the same night; the second group still gets
// the later sides; the day turns at UTC midnight; a side held back and selected again after regrouping
// goes out late past midnight; an article found days ago and placed as today's news (a partner article)
// counts on the day it was found; one card a day lets a fact repeat on the next day; a fact outside any
// event is held by an unrelated one.
test("an event sends each group one card a Beijing day, and a fact never a second one", async () => {
  const second = `${TARGET}-second`;
  await sql`INSERT INTO notify_targets (key, purpose, kind, config_ref, enabled) VALUES (${second}, 'content', 'feishu_webhook', 'TEST_DELIVERY_WEBHOOK', true)`;
  const groups = [TARGET, second];
  try {
    const story = await event();
    const first = await reportOf(story, EVENING), side = await reportOf(story, LATER);
    const before = requests.length;
    await pushSelected(first.id);
    assert.deepEqual(await cardsOf(first.id), groups);
    assert.equal((await pushSelected(side.id)).status, "skipped");
    assert.equal(requests.length - before, 2, "another side of the event the same day stays on the site");
    assert.equal((await sql`SELECT 1 FROM deliveries WHERE subject_id = ${side.id}`).length, 0);
    await pushSelected(side.id, MORNING);
    assert.equal(requests.length - before, 2, "selected again past midnight, it is still a side of its own day");
    const placed = await reportOf(story, LATER);
    await sql`UPDATE publications SET discovered_at = ${new Date(+LATER - 3 * 86_400_000)} WHERE article_id = ${placed.id}`;
    await pushSelected(placed.id);
    assert.equal(requests.length - before, 2, "found days ago and placed as today's news, it is a side of today");

    const alone = await reportOf(null, LATER);
    await pushSelected(alone.id);
    assert.deepEqual(await cardsOf(alone.id), groups, "a fact outside any event is nobody's side");

    const next = await reportOf(story, MORNING), another = await reportOf(story, MORNING);
    await pushSelected(next.id);
    assert.deepEqual(await cardsOf(next.id), groups, "past Beijing midnight the event may speak again");
    await pushSelected(another.id);
    assert.deepEqual(await cardsOf(another.id), [], "and again only once");

    const repeat = await alsoIn(first.fact, DAY_AFTER);
    const sent = requests.length;
    await pushSelected(repeat);
    assert.equal(requests.length, sent, "a fact the groups were told is not told again on a later day");
  } finally { await sql`UPDATE notify_targets SET enabled = false WHERE key = ${second}`; }
});

// Failure cases: a card that did not arrive frees the event for the next side, or its fact for a report
// of the next day, so recovery by hand makes two cards; or recovery sends a different report from the
// one that failed.
test("a first card that failed still stands for its event that day and its fact until it is sent again by hand", async () => {
  const story = await event();
  const first = await reportOf(story, EVENING), side = await reportOf(story, LATER);
  const nextDay = await alsoIn(first.fact, MORNING);
  const before = requests.length;
  answer = async () => Response.json({ code: 99 });
  try { await pushSelected(first.id); }
  finally { answer = async () => Response.json({ code: 0 }); }
  const [failed] = await sql<{ id: number; status: string }[]>`SELECT id, status FROM deliveries WHERE target_key = ${TARGET} AND subject_id = ${first.id}`;
  assert.equal(failed!.status, "failed");
  await pushSelected(side.id);
  await pushSelected(nextDay);
  assert.equal(requests.length - before, 1);
  assert.equal((await resendDelivery(failed!.id)).status, "sent");
  await pushSelected(side.id);
  await pushSelected(nextDay);
  assert.equal(requests.length - before, 2);
  assert.deepEqual([await cardsOf(first.id), await cardsOf(side.id), await cardsOf(nextDay)], [[TARGET], [], []]);
});

// Failure cases: an event merged into another after its card went out leaves the survivor free to send a
// second card that day, or holds the survivor back on the next day.
test("the card an event sent before it was merged away that day is the surviving event's card", async () => {
  const survivor = await event(), merged = await event();
  const sent = await reportOf(merged, EVENING);
  await pushSelected(sent.id);
  // As mergeStoryInto moves them: the facts go to the survivor, and the merged event points at it.
  await sql`UPDATE facts SET story_id = ${survivor} WHERE story_id = ${merged}`;
  await sql`UPDATE stories SET merged_into = ${survivor} WHERE id = ${merged}`;
  const side = await reportOf(survivor, LATER), next = await reportOf(survivor, MORNING);
  await pushSelected(side.id);
  await pushSelected(next.id);
  assert.deepEqual([await cardsOf(sent.id), await cardsOf(side.id), await cardsOf(next.id)], [[TARGET], [], [TARGET]]);
});

// Failure cases: the owner's own article takes the event's card of the day, or waits behind it.
// Failure cases: the owner's own article is held because another report of the same news went first, or
// holds that report back; or, regrouped and selected again, it is sent a second time.
test("an independent selected source neither takes nor waits for the event's card of the day, nor for its fact's", async () => {
  const own = `${TARGET}-own`;
  installModules([{ name: "test-presentation", independentSelectedSources: [own] }]);
  try {
    const story = await event();
    const reports = [await reportOf(story, EVENING, own), await reportOf(story, EVENING), await reportOf(story, EVENING), await reportOf(story, EVENING, own)];
    for (const report of reports) await pushSelected(report.id);
    assert.deepEqual(await Promise.all(reports.map((r) => cardsOf(r.id))), [[TARGET], [TARGET], [], [TARGET]]);

    // Grouped into the fact of a card the group already has, the owner's article is still sent; and its
    // card does not hold back the next day's report of that fact.
    const sameFact = await alsoIn(reports[1]!.fact, LATER, own);
    await pushSelected(sameFact);
    assert.deepEqual(await cardsOf(sameFact), [TARGET], "the owner's article beside an official card of the same news");
    const other = await event();
    const first = await reportOf(other, EVENING, own);
    await pushSelected(first.id);
    const official = await alsoIn(first.fact, MORNING);
    await pushSelected(official);
    assert.deepEqual(await cardsOf(official), [TARGET], "the news gets its card though the owner's article on it went first");
    const before = requests.length;
    await pushSelected(sameFact);
    assert.equal(requests.length, before, "once sent, the owner's article is not sent again");
    // Sent, or dropped by hand, under its fact's key before each of the owner's articles was keyed by itself:
    // that card still counts, a drop as much as a send.
    for (const status of ["sent", "skipped"]) {
      const earlier = await reportOf(null, EVENING, own);
      await sql`INSERT INTO deliveries (target_key, subject_kind, subject_id, dedupe_key, status)
        VALUES (${TARGET}, 'selected', ${earlier.id}, ${`selected:fact:${earlier.fact}`}, ${status})`;
      await pushSelected(earlier.id);
      assert.equal(requests.length, before, `an article ${status} under the earlier key is not sent again`);
    }
    // Two of the owner's articles on the same news: each its own card.
    const one = await reportOf(null, EVENING, own);
    const two = await alsoIn(one.fact, LATER, own);
    for (const id of [one.id, two]) await pushSelected(id);
    assert.deepEqual([await cardsOf(one.id), await cardsOf(two)], [[TARGET], [TARGET]], "two of the owner's articles on one fact, two cards");
  } finally { installModules([]); }
});

/** A selected digest (a composite report, a page of several items) naming `facts`, arriving `at`. */
async function digestOf(facts: number[], at: Date) {
  const id = await selectedItem();
  const [analysis] = await sql<{ id: number }[]>`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
    VALUES (${id}, 1, 'rule', 'pass', 'ai-models', ${id}, '汇总', 80, true, ${sql.json({ scope: "composite" })}) RETURNING id`;
  await sql`UPDATE publications SET analysis_id = ${analysis!.id}, discovered_at = ${at}, timeline_at = ${at} WHERE article_id = ${id}`;
  for (const fact of facts) await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact}, ${id}, 'mention')`;
  return id;
}

// Failure cases: a digest naming one event sent beside that event's card of the day; a digest arriving first
// taking the event's card, so the event's own news is held back; a digest naming two events held by one of
// them; the event's card of one day holding a digest of the next.
test("a digest naming one event goes under that event's card of the day, and never takes it", async () => {
  const story = await event(), other = await event();
  const elsewhere = await reportOf(other, EVENING);
  const first = await digestOf([elsewhere.fact], EVENING);
  await pushSelected(first);
  const launch = await reportOf(other, EVENING);
  await pushSelected(launch.id);
  assert.deepEqual([await cardsOf(first), await cardsOf(launch.id)], [[TARGET], [TARGET]], "arriving first it is sent, and the event still gets its card");

  const news = await reportOf(story, EVENING), listing = await reportOf(story, EVENING);
  await pushSelected(news.id);
  const under = await digestOf([news.fact, listing.fact], LATER);
  const both = await digestOf([news.fact, elsewhere.fact], LATER);
  const nextDay = await digestOf([news.fact], MORNING);
  for (const id of [under, both, nextDay]) await pushSelected(id);
  assert.deepEqual(await cardsOf(under), [], "the event (both facts it names) had its card that day");
  assert.deepEqual(await cardsOf(both), [TARGET], "a digest of two events stands on its own");
  assert.deepEqual(await cardsOf(nextDay), [TARGET], "the event's card of one day does not hold the next day's");
});

// Failure cases: a launch post an outage held back arrives a day later, or two, and the groups are told of
// yesterday's launch again, also by a digest of it, under an event merged away since, or when the card went out on a
// day in between; a late post of an event never told, or whose card failed, is lost; a page that states only a date,
// or a partner article placed today (found days ago or first stored now), waits behind an earlier card.
test("a post that arrives days late goes under the card its event has had since it was posted", async () => {
  const posted = async (id: string, at: Date, time = at.toISOString()) => {
    await sql`UPDATE articles SET published_at = ${at}, publication_time = ${time} WHERE id = ${id}`;
    await sql`UPDATE publications SET published_at = ${at} WHERE article_id = ${id}`;
    return id;
  };
  const story = await event(), untold = await event(), merged = await event(), survivor = await event(), between = await event(), failed = await event();
  const launch = await reportOf(story, EVENING), before = await reportOf(merged, EVENING);
  await pushSelected(launch.id);
  await pushSelected(before.id);
  await pushSelected((await reportOf(between, MORNING)).id);
  const lost = await reportOf(failed, EVENING);
  answer = async () => Response.json({ code: 99 });
  try { await pushSelected(lost.id); } finally { answer = async () => Response.json({ code: 0 }); }

  const nextDay = await posted((await reportOf(story, MORNING)).id, LATER);
  const twoDays = await posted((await reportOf(between, DAY_AFTER)).id, LATER);
  const digest = await posted(await digestOf([launch.fact], MORNING), LATER);
  const news = await posted((await reportOf(untold, MORNING)).id, LATER);
  const retold = await posted((await reportOf(failed, MORNING)).id, LATER);
  const dated = await posted((await reportOf(story, MORNING)).id, beijingMidnight(beijingDate(LATER)), beijingDate(LATER));
  for (const id of [nextDay, twoDays, digest, news, retold]) await pushSelected(id);
  assert.deepEqual([await cardsOf(nextDay), await cardsOf(twoDays), await cardsOf(digest)], [[], [], []], "the event had its card since they were posted");
  assert.deepEqual([await cardsOf(news), await cardsOf(retold)], [[TARGET], [TARGET]], "late, but the groups were never told, or that card failed");
  await pushSelected(dated);
  assert.deepEqual(await cardsOf(dated), [TARGET], "a date alone does not say which Beijing day it was");

  await sql`UPDATE facts SET story_id = ${survivor} WHERE story_id = ${merged}`;
  await sql`UPDATE stories SET merged_into = ${survivor} WHERE id = ${merged}`;
  const afterMerge = await posted((await reportOf(survivor, MORNING)).id, LATER);
  await pushSelected(afterMerge);
  assert.deepEqual(await cardsOf(afterMerge), [], "the card of an event merged into this one counts for those days too");

  const known = await posted((await reportOf(story, DAY_AFTER)).id, LATER);
  await sql`UPDATE publications SET discovered_at = ${MORNING} WHERE article_id = ${known}`;
  const stored = await posted((await reportOf(between, DAY_AFTER)).id, LATER);
  await sql`INSERT INTO article_discoveries (article_id, source_id, via) VALUES (${stored}, ${TARGET}, 'selection')`;
  await pushSelected(known);
  await pushSelected(stored);
  assert.deepEqual([await cardsOf(known), await cardsOf(stored)], [[TARGET], [TARGET]], "placed as today's news, it is not yesterday's");
});

test("enabling a group excludes earlier content and includes content arriving at its activation time", async () => {
  const enabledAt = new Date(Date.now() - 60_000);
  const before = requests.length;
  await sql`UPDATE notify_targets SET enabled_at = ${enabledAt} WHERE key = ${TARGET}`;
  try {
    for (const [offset, expected] of [[-1, 0], [0, 1]] as const) {
      const id = await selectedItem();
      await sql`UPDATE publications SET discovered_at = ${new Date(enabledAt.getTime() + offset)} WHERE article_id = ${id}`;
      await pushSelected(id);
      assert.equal(requests.length - before, expected, `arrival ${offset}ms relative to activation`);
      assert.equal((await sql`SELECT 1 FROM deliveries WHERE target_key = ${TARGET} AND subject_id = ${id}`).length, expected);
    }
  } finally { await sql`UPDATE notify_targets SET enabled_at = NULL WHERE key = ${TARGET}`; }
});

test("concurrent sibling claims reserve a target once, including the pending delivery", async () => {
  const blocker = gate<number>();
  const release = gate();
  const holding = sql.begin(async (tx) => {
    await tx`LOCK TABLE deliveries IN SHARE MODE`;
    blocker.open((await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
    await release.promise;
  });
  const pid = await blocker.promise;
  const subjects = [`${T}-sibling-a`, `${T}-sibling-b`];
  const before = requests.length;
  const done = Promise.all(subjects.map((subjectId) => deliverContent({
    subjectKind: "test", subjectId, dedupeKey: subjectId, contentAt: new Date(), card: { id: 999 }, siblings: subjects,
  })));
  try {
    await pollFor(async () => {
      const [row] = await sql<{ n: number }[]>`WITH RECURSIVE waiting(pid) AS (
        SELECT pid FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
        UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
      ) SELECT count(*)::int AS n FROM waiting`;
      return row!.n >= 2;
    }, "concurrent requests to reach the database lock");
  } finally { release.open(); await holding; }
  await done;
  assert.equal(requests.length - before, 1);
});

test("the Feishu report group receives each new current edition once and never selected articles", async () => {
  const now = new Date("2026-11-19T11:00:00+08:00");
  const enabledAt = new Date(now.getTime() - 60_000);
  const old = new Date(now.getTime() - 120_000);
  const reportWebhook = "https://delivery.invalid/reports";
  const editions = { daily: dueDaily(now), weekly: dueWeekly(now), monthly: dueMonthly(now) } as const;
  const calls: Array<{ url: string; title: string; links: string[]; text: string[]; bytes: number }> = [];
  const previousFetch = globalThis.fetch;
  let rejectNextReport = false;
  process.env.FEISHU_REPORT_WEBHOOK_URL = reportWebhook;
  await ensureContentTargets();
  await sql`UPDATE notify_targets SET enabled = true, enabled_at = ${enabledAt} WHERE key = ${FEISHU_REPORT_TARGET}`;
  const content = { lead: { title: "The main story", leadParagraph: "The overview" } };
  const entry = (title: string) => ({ itemId: `${T}-${title}`, title, summary: `摘要：${title}`, sourceUrl: `https://example.com/${title}` });
  const story = entry("main");
  const flash = entry("flash");
  const pick = entry("pick");
  const removed = { ...entry("removed"), itemId: await selectedItem() };
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${removed.itemId}`;
  const daily = { leadItemId: story.itemId, sections: [{ label: "要闻", items: [story, removed] }],
    highlights: [story.itemId, pick.itemId], picks: [pick], flashes: [flash] };
  for (const [kind, key] of Object.entries(editions)) {
    await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at, created_at)
      VALUES (${kind}, ${key}, ${old}, ${now}, ${sql.json(kind === "daily" ? daily : content)}, ${now}, ${kind === "daily" ? old : now})`;
  }
  await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at, created_at)
    VALUES ('daily', '2026-11-18', ${old}, ${now}, ${sql.json(content)}, ${now}, ${now})`;

  globalThis.fetch = (async (input, init) => {
    const body = String(init?.body);
    const { card } = JSON.parse(body);
    const elements = card.body?.elements ?? [];
    calls.push({ url: String(input), title: card.header?.title.content,
      links: elements.flatMap((e: any) => (e.behaviors ?? []).map((b: any) => b.default_url)),
      text: elements.flatMap((e: any) => e.tag === "div" ? [e.text.content] : []), bytes: Buffer.byteLength(body) });
    const code = rejectNextReport ? 1 : 0;
    rejectNextReport = false;
    return Response.json({ code });
  }) as typeof fetch;
  try {
    await pushSelected(await selectedItem());
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, WEBHOOK);
    calls.length = 0;
    await Promise.all([pushDueReports(now), pushDueReports(now)]);
    assert.deepEqual(calls.flatMap((c) => c.links).sort(), [
      `${config.siteUrl}/monthly/${editions.monthly}`, `${config.siteUrl}/weekly/${editions.weekly}`,
    ]);
    await sql`UPDATE reports SET created_at = ${now} WHERE kind = 'daily' AND key = ${editions.daily}`;
    rejectNextReport = true;
    await pushDueReports(now);
    await pushDueReports(now);
    assert.equal(calls.length, 3);
    const dailyCard = calls[2]!;
    assert.match(dailyCard.title, /日报/);
    assert.deepEqual(dailyCard.links, [story.sourceUrl, pick.sourceUrl, flash.sourceUrl, `${config.siteUrl}/daily/${editions.daily}`]);
    for (const item of [story, flash, pick]) assert.match(dailyCard.text.join("\n"), new RegExp(item.summary));
    assert.doesNotMatch(dailyCard.text.join("\n"), /removed/);
    assert.ok(calls.every((c) => c.url === reportWebhook));
    const [failed] = await sql<{ id: number; status: string }[]>`SELECT id, status FROM deliveries
      WHERE target_key = ${FEISHU_REPORT_TARGET} AND dedupe_key = ${`report:daily:${editions.daily}`}`;
    assert.equal(failed!.status, "failed");
    assert.equal((await resendDelivery(failed!.id)).status, "sent");
    assert.deepEqual(calls[3], dailyCard);

    const nextDay = new Date(now.getTime() + 86_400_000);
    const entries = Array.from({ length: 22 }, (_, i) => ({ ...entry(`news-${i}`),
      summary: "详".repeat(200), sourceUrl: `https://example.com/news/${i}?ref=${"a".repeat(1600)}` }));
    await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at, created_at)
      VALUES ('daily', ${dueDaily(nextDay)}, ${now}, ${nextDay}, ${sql.json({ sections: [{ label: "要闻", items: entries.slice(0, 12) }], flashes: entries.slice(12) })}, ${nextDay}, ${nextDay})`;
    calls.length = 0;
    rejectNextReport = true;
    await Promise.all([pushDueReports(nextDay), pushDueReports(nextDay)]);
    await pushDueReports(nextDay);
    assert.ok(calls.length > 1, "a long issue is split into cards");
    assert.ok(calls.every((c) => c.url === reportWebhook && c.bytes <= 20_000));
    const fullDailyUrl = `${config.siteUrl}/daily/${dueDaily(nextDay)}`;
    assert.ok(calls.every((c) => c.links.at(-1) === fullDailyUrl));
    assert.deepEqual(calls.flatMap((c) => c.links.slice(0, -1)), entries.map((item) => item.sourceUrl));

    // Recreate a worker stopping on its first card, before it can claim the remaining cards.
    const splitSubject = `daily:${dueDaily(nextDay)}`;
    const remainingCards = calls.slice(1);
    const [interrupted] = await sql<{ id: number }[]>`UPDATE deliveries SET status = 'sending', sent_at = NULL,
      updated_at = now() - interval '16 minutes'
      WHERE target_key = ${FEISHU_REPORT_TARGET} AND dedupe_key = ${`report:${splitSubject}:part:1`} AND status = 'failed' RETURNING id`;
    await sql`DELETE FROM deliveries WHERE target_key = ${FEISHU_REPORT_TARGET} AND subject_kind = 'report'
      AND subject_id LIKE ${`${splitSubject}:part:%`} AND id <> ${interrupted!.id}`;
    calls.length = 0;
    await pushDueReports(nextDay);
    assert.equal(calls.length, 0);
    await markStaleDeliveries();
    const [stale] = await sql<{ status: string }[]>`SELECT status FROM deliveries WHERE id = ${interrupted!.id}`;
    assert.equal(stale!.status, "unknown");
    await pushDueReports(nextDay);
    await pushDueReports(nextDay);
    assert.deepEqual(calls, remainingCards);

    const quietDay = new Date(nextDay.getTime() + 86_400_000);
    await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at, created_at)
      VALUES ('daily', ${dueDaily(quietDay)}, ${nextDay}, ${quietDay}, ${sql.json(content)}, ${quietDay}, ${quietDay})`;
    calls.length = 0;
    await pushDueReports(quietDay);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.links, [`${config.siteUrl}/daily/${dueDaily(quietDay)}`]);
  } finally {
    globalThis.fetch = previousFetch;
    delete process.env.FEISHU_REPORT_WEBHOOK_URL;
  }
});

test("payload compaction keeps delivery identities and every unsettled or failed payload", async () => {
  const old = new Date("2001-01-01Z"), before = new Date("2001-02-01Z");
  for (const status of ["sent", "skipped", "sending", "pending", "unknown", "failed"]) {
    await sql`INSERT INTO deliveries (target_key,subject_kind,subject_id,dedupe_key,status,payload,sent_at,updated_at)
      VALUES (${TARGET}, 'compact', 'subject', ${status}, ${status}, '{"card":"original"}',
        ${status === "sent" ? old : null}, ${status === "sent" ? before : old})`;
  }
  await sql`INSERT INTO deliveries (target_key,subject_kind,subject_id,dedupe_key,status,payload,sent_at,updated_at)
    VALUES (${TARGET},'compact','subject','boundary','sent','{"card":"original"}',${before},${old}),
      (${TARGET},'compact','subject','missing','skipped',NULL,NULL,${old})`;
  const rows = () => sql`SELECT id, dedupe_key, status, payload FROM deliveries WHERE subject_kind='compact' ORDER BY id`;
  const original = await rows();
  assert.equal(await compactSentDeliveryPayloads(before), 2);
  assert.deepEqual([...(await rows())], original.map(r => ["sent","skipped"].includes(r.dedupe_key)
    ? { ...r, payload: { _archived: true } } : r));
  assert.equal(await compactSentDeliveryPayloads(before), 0);
});
