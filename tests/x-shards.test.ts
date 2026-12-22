// X accounts share searches: one request reads a shard of accounts, each post goes to
// the source whose handle wrote it, every account keeps its own fetch run and watermark, and a failed
// search moves no watermark. The account a source reads is its query's, whatever its name shows.
import { Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { config } from "@aihot/backend/config";
import { closeDb, sql, type Tx } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { defineServerModule, installModules } from "@aihot/backend/modules";
import { KeyedCircuit } from "@aihot/backend/lib/circuit";
import { shutdownSignal } from "@aihot/backend/lib/shutdown";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { collectSource, collectXShard, scheduleDueSources } from "@aihot/backend/sources/collect";
import { refreshSourceIcons } from "@aihot/backend/sources/icons";
import { fetchXSearch, HOT_SIGNAL_DELAY_MS, HOT_SIGNAL_MIN_FAVES, planXShards, receiptWindowStart, selfThreadHandle, shardQuery, signalFilteredX, xIdAt } from "@aihot/backend/sources/x";
import { getTweet, searchRetryDelaysMs, searchTweets, socialdataServerError } from "@aihot/backend/providers/socialdata";
import { ProviderRejectedError, ReceiptUnknownError } from "@aihot/backend/providers/receipts";

const T = tag();
const HANDLES = [`sa${T}`, `sb${T}`, `sc${T}`];
const IDS = HANDLES.map((h) => `test-xs-${h}`);
const BASE = BigInt(Date.now()) * 1000n;
const WATERMARK = BASE + 100n;
// Newer than the watermark: three posts by the first account, one by the second, none by the third.
const POSTS: Array<{ id: bigint; handle: string; replyTo?: string; favorite?: number }> = [
  { id: BASE + 104n, handle: HANDLES[0]! },
  { id: BASE + 103n, handle: HANDLES[1]! },
  { id: BASE + 102n, handle: HANDLES[0]! },
  { id: BASE + 101n, handle: HANDLES[0]! },
];
const tweet = (p: { id: bigint; handle: string; replyTo?: string; favorite?: number }) => ({
  id_str: String(p.id), tweet_created_at: new Date().toISOString(), full_text: `Post ${p.id} ${T}`, lang: "en",
  in_reply_to_status_id_str: p.replyTo ?? null, favorite_count: p.favorite ?? 20, user: { name: p.handle, screen_name: p.handle },
});

/** Searches still to answer with a server error, and with a refusal (400). */
let failSearches = 0;
let refuseSearches = 0;
let failPage2 = 0;
/** Runs while a search is being answered. */
let onSearch: (() => void) | null = null;
const queries: string[] = [];
const socialdata = await stub((_hit, req) => {
  if (req.url.startsWith("/twitter/tweets/")) return tweet(POSTS[0]!);
  const q = new URL(req.url, "http://stub").searchParams.get("query") ?? "";
  queries.push(q);
  onSearch?.();
  if (failSearches > 0) {
    failSearches -= 1;
    return new Reply(500, { error: "down" });
  }
  if (refuseSearches > 0) {
    refuseSearches -= 1;
    return new Reply(400, { error: "bad query" });
  }
  const handles = new Set([...q.matchAll(/from:(\w+)/g)].map((m) => m[1]!.toLowerCase()));
  const since = BigInt(/since_id:(\d+)/.exec(q)?.[1] ?? "0");
  const max = /max_id:(\d+)/.exec(q)?.[1];
  const minFaves = Number(/min_faves:(\d+)/.exec(q)?.[1] ?? "0");
  // Two posts a page; `cursor` is the page number.
  const page = Number(new URL(req.url, "http://stub").searchParams.get("cursor") ?? 0);
  if (page === 1 && failPage2 > 0) {
    failPage2 -= 1;
    return new Reply(500, { error: "slow" });
  }
  const ids = POSTS.filter((p) => handles.has(p.handle.toLowerCase()) && p.id > since && (!max || p.id <= BigInt(max)) && (p.favorite ?? 20) >= minFaves);
  return { tweets: ids.slice(page * 2, page * 2 + 2).map(tweet), next_cursor: (page + 1) * 2 < ids.length ? String(page + 1) : null };
});
process.env.SOCIALDATA_BASE_URL = socialdata.url;
process.env.SOCIALDATA_API_KEY = "test-key";
config.allowPrivateNetworkFetch = true;
// Server errors are asked again at once here, not after the production waits.
searchRetryDelaysMs.fill(0);
/** How often one search is asked while SocialData answers with server errors. */
const TRIES = 7;

const cursorOf = async (id: string) => (await sql<{ cursor: { lastTweetId: string } }[]>`SELECT cursor FROM sources WHERE id = ${id}`)[0]!.cursor;

before(async () => {
  await sql`UPDATE budgets SET per_minute = 1000, per_hour = 10000, per_day = 100000 WHERE service = 'socialdata'`;
  for (const [i, id] of IDS.entries()) {
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, interval_minutes, cursor, next_fetch_at)
              VALUES (${id}, ${HANDLES[i]!}, 'x_search', ${sql.json({ query: `from:${HANDLES[i]!} -filter:replies`, searchType: "Latest" })}, 'T1', 'editorial', 10,
                      ${sql.json({ initializedAt: new Date().toISOString(), lastTweetId: String(WATERMARK) })}, '2100-01-01')`;
  }
});
after(async () => {
  await socialdata.close();
  await stopBoss();
  await closeDb();
});

test("shards keep to the query length and account limits, per participation mode", () => {
  installModules([defineServerModule({
    name: "watcher",
    sourceUses: { filtered: { label: "过滤", minutes: 180 }, live: { label: "实时", minutes: 60, unfilteredX: true } },
  })]);
  try {
    const long = Array.from({ length: 60 }, (_, i) => ({
      id: `s${String(i).padStart(2, "0")}`, kind: "x_search" as const, participation_mode: (i % 2 ? "hot_signal" : "editorial") as "hot_signal" | "editorial",
      tier: i % 2 === 1 && i % 15 === 0 ? "T1" : "T2",
      uses: i % 2 === 1 && i % 5 === 0 ? (i % 10 === 5 ? ["live"] : ["filtered"]) : [],
      config: { query: `from:handle_${String(i).padStart(8, "0")} -filter:replies`, ...(i % 3 === 0 ? { publisherRole: "organization" } : {}) }, cursor: { lastTweetId: "1" },
    }));
    assert.equal(signalFilteredX({ participation_mode: "hot_signal", tier: "T2", uses: ["filtered"] }), true, "default module uses keep T2 hot-signal accounts filtered");
    assert.equal(signalFilteredX({ participation_mode: "hot_signal", tier: "T1", uses: ["filtered"] }), false, "T1 official hot-signal accounts stay unfiltered");
    assert.equal(signalFilteredX({ participation_mode: "hot_signal", tier: "T1_5", uses: ["filtered"] }), false, "T1_5 official hot-signal accounts stay unfiltered");
    assert.equal(signalFilteredX({ participation_mode: "hot_signal", tier: "T2", uses: ["live"] }), false, "uses with unfilteredX stay unfiltered");
    const own = { id: "s99", kind: "x_search" as const, participation_mode: "editorial" as const, uses: [], config: { query: "from:elonmusk -filter:replies (Grok OR xAI)" }, cursor: { lastTweetId: "1" } };
    const fresh = { id: "s98", kind: "x_search" as const, participation_mode: "editorial" as const, uses: [], config: { query: "from:newaccount -filter:replies" }, cursor: null };
    const shards = planXShards([...long, own, fresh]);
    assert.deepEqual(shards.flatMap((s) => s.sourceIds).sort(), long.map((s) => s.id).sort(), "a query of its own and a first fetch stay out");
    const sampleId = "2129317661616337322";
    for (const s of shards) {
      const members = s.sourceIds.map((id) => long.find((l) => l.id === id)!);
      const handles = members.map((m) => /handle_\d+/.exec(m.config.query)![0]);
      const selfThread = !!selfThreadHandle(members[0]!);
      const filtered = signalFilteredX(members[0]!);
      assert.ok(members.every((m) => !!selfThreadHandle(m) === selfThread), "plain and self-thread accounts are kept in separate shards");
      assert.ok(members.every((m) => signalFilteredX(m) === filtered), "filtered hot-signal accounts are sharded apart from unfiltered official/live accounts");
      const q = shardQuery(handles, selfThread, filtered ? HOT_SIGNAL_MIN_FAVES : 0);
      const full = filtered ? `${q} since_id:${sampleId} max_id:${sampleId}` : `${q} since_id:${sampleId}`;
      assert.ok(full.length <= 512, `query with watermarks stays within 512 chars (got ${full.length})`);
      assert.equal([...q.matchAll(/from:/g)].length, handles.length, "each handle appears once (no nested OR branches)");
      assert.ok(s.sourceIds.length <= 24);
      assert.ok(members.every((m) => m.participation_mode === s.mode), "modes are not mixed");
    }
    assert.deepEqual(planXShards([...long].reverse()).map((s) => s.key), shards.map((s) => s.key), "the same sources give the same shards");
  } finally {
    installModules([]);
  }
});

test("one search reads a shard; each account gets its own posts, run and watermark", async () => {
  const before = queries.length;
  const res = await collectXShard(`editorial:test-${T}`, IDS);
  assert.equal(res.status, "ok");
  const asked = queries.slice(before);
  assert.equal(asked.length, 2, "one search for three accounts (two pages of posts)");
  for (const q of asked) assert.match(q, new RegExp(`^\\(from:${HANDLES[0]} OR from:${HANDLES[1]} OR from:${HANDLES[2]}\\) -filter:replies since_id:${WATERMARK}$`));
  const stored = await sql<{ source_id: string; n: number }[]>`SELECT source_id, count(*)::int AS n FROM articles WHERE source_id IN ${sql(IDS)} GROUP BY 1`;
  assert.deepEqual(Object.fromEntries(stored.map((r) => [r.source_id, r.n])), { [IDS[0]!]: 3, [IDS[1]!]: 1 });
  assert.deepEqual(await Promise.all(IDS.map(async (id) => (await cursorOf(id)).lastTweetId)), [String(BASE + 104n), String(BASE + 103n), String(WATERMARK)],
    "each account's watermark moves to its own newest post; a quiet account's stays");
  const runs = await sql<{ source_id: string; status: string; found_count: number; detail: { shard: string; accounts: number } }[]>`
    SELECT DISTINCT ON (source_id) source_id, status, found_count, detail FROM fetch_runs WHERE source_id IN ${sql(IDS)} ORDER BY source_id, id DESC`;
  assert.deepEqual(runs.map((r) => [r.status, r.found_count, r.detail.accounts]), [["ok", 3, 3], ["ok", 1, 3], ["ok", 0, 3]]);
  const [next] = await sql<{ minutes: number; interval: number }[]>`SELECT round(extract(epoch FROM next_fetch_at - now()) / 60)::int AS minutes, interval_minutes AS interval FROM sources WHERE id = ${IDS[2]!}`;
  assert.deepEqual([next!.minutes, next!.interval], [10, 10], "due again one interval later");
});

test("a page failing after the first keeps what was read and goes on from there next run", async (t) => {
  // Another watermark (still below every post): paid responses are reused only for the same search.
  await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt') || ${sql.json({ lastTweetId: String(WATERMARK - 1n) })} WHERE id IN ${sql(IDS)}`;
  await sql`DELETE FROM articles WHERE source_id IN ${sql(IDS)}`;
  failPage2 = TRIES;
  // The second page keeps failing for minutes after the first was answered.
  const started = Date.now(), before = queries.length;
  t.mock.timers.enable({ apis: ["Date"], now: started });
  onSearch = () => { if (queries.length - before > 1) t.mock.timers.tick(30_000); };
  const first = await collectXShard(`editorial:test-${T}`, IDS).finally(() => { onSearch = null; t.mock.timers.reset(); });
  assert.equal(first.status, "ok", "the accounts are not failed for a later page");
  assert.equal(queries.length - before, 1 + TRIES, "a page that failed all its tries is not asked again in the same run");
  const [paced] = await sql<{ covered: string; minutes: number }[]>`SELECT cursor->>'lastOkAt' AS covered, round(extract(epoch FROM next_fetch_at - now()) / 60)::int AS minutes FROM sources WHERE id = ${IDS[2]!}`;
  assert.equal(paced!.covered, new Date(started).toISOString(), "posts that reached the search while the second page was failing are looked for next time");
  assert.equal(paced!.minutes, 30, "the outage that cut it short is waited out as if it had failed the run");
  assert.equal(first.found, 2, "the first page is kept");
  assert.equal((await cursorOf(IDS[0]!)).lastTweetId, String(BASE + 104n), "the watermark moves to the account's newest post read");
  const cursor = (await sql<{ cursor: { lastTweetId: string; xBacklog?: unknown[] } }[]>`SELECT cursor FROM sources WHERE id = ${IDS[2]!}`)[0]!.cursor;
  assert.equal(cursor.lastTweetId, String(WATERMARK - 1n), "a quiet account keeps its own");
  assert.equal(cursor.xBacklog, undefined, "the stretch is not copied onto every account");
  const holders = await sql<{ id: string; cursor: { xBacklog?: unknown[] } }[]>`
    SELECT id, cursor FROM sources WHERE id IN ${sql(IDS)} AND cursor ? 'xBacklog'`;
  assert.deepEqual(holders.map((h) => h.id), [IDS[0]], "one account of the shard keeps the rest to read");
  assert.equal(holders[0]!.cursor.xBacklog?.length, 1);
  const partial = await sql`SELECT status FROM receipts WHERE subject = ${`x-shard:editorial:test-${T}`}
    AND request->>'query' LIKE ${`%since_id:${WATERMARK - 1n}`} ORDER BY id`;
  assert.deepEqual(partial.map((r) => r.status), ["completed", "failed"], "only received pages complete; a failed page remains retryable");
  const second = await collectXShard(`editorial:test-${T}`, IDS);
  assert.equal(second.found, 2, "the next run reads the rest");
  const stored = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM articles WHERE source_id IN ${sql(IDS)}`;
  assert.equal(stored[0]!.n, 4, "no post between the old watermark and the newest is lost");
});

test("posts of an account regrouped elsewhere since a stretch was left over still reach it", async () => {
  await sql`DELETE FROM articles WHERE source_id IN ${sql(IDS)}`;
  const stretch = { query: `${shardQuery([HANDLES[0]!, HANDLES[1]!])} since_id:${WATERMARK - 2n}`, next: "0", at: new Date().toISOString() };
  await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt') || ${sql.json({ lastTweetId: String(BASE + 104n), xBacklog: [stretch] })} WHERE id = ${IDS[0]!}`;
  await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt' - 'xBacklog') || ${sql.json({ lastTweetId: String(BASE + 104n) })} WHERE id = ${IDS[1]!}`;
  assert.equal((await collectXShard(`editorial:regrouped-${T}`, [IDS[0]!])).status, "ok");
  const [moved] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM articles WHERE source_id = ${IDS[1]!}`;
  assert.equal(moved!.n, 1, "the post goes to its account, which holds no copy of the stretch");
  await sql`UPDATE sources SET cursor = (cursor - 'xBacklog') || ${sql.json({ lastTweetId: String(WATERMARK) })} WHERE id IN ${sql(IDS)}`;
  await sql`DELETE FROM articles WHERE source_id IN ${sql(IDS)}`;
});

test("a quiet account's old newest post does not drag the shard's search back: its last check does", async () => {
  const checked = Date.now() - 45 * 60_000;
  await sql`UPDATE sources SET cursor = cursor || ${sql.json({ lastTweetId: String(WATERMARK - 3n), lastOkAt: new Date(checked).toISOString() })} WHERE id IN ${sql(IDS)}`;
  await sql`UPDATE sources SET cursor = cursor || ${sql.json({ lastTweetId: "1000" })} WHERE id = ${IDS[2]!}`;
  const before = queries.length;
  await collectXShard(`editorial:test-${T}`, IDS);
  const since = BigInt(/since_id:(\d+)/.exec(queries[before]!)![1]!);
  const expected = (BigInt(checked - 10 * 60_000 - 1288834974657) << 22n);
  assert.equal(since, expected > WATERMARK - 3n ? expected : WATERMARK - 3n, "bounded by the last checks, not by the quiet account's post");
});

test("a post in the ten minutes before a check leaves the next search those ten minutes back", async () => {
  // A real post id from two minutes ago, by the first account only.
  const recent = { id: BigInt(Date.now() - 2 * 60_000 - 1288834974657) << 22n, handle: HANDLES[0]! };
  POSTS.unshift(recent);
  const pair = [IDS[0]!, IDS[2]!];
  const key = `editorial:late-${T}`;
  try {
    await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt' - 'xBacklog') || ${sql.json({ lastTweetId: String(WATERMARK - 40n) })} WHERE id IN ${sql(pair)}`;
    assert.equal((await collectXShard(key, pair)).status, "ok");
    assert.equal((await cursorOf(IDS[0]!)).lastTweetId, String(recent.id), "the poster moves to its own newest post");
    const quiet = (await cursorOf(IDS[2]!)) as { lastTweetId: string; lastOkAt: string };
    assert.equal(quiet.lastTweetId, String(WATERMARK - 40n), "the quiet account keeps its watermark");
    const before = queries.length;
    await collectXShard(key, pair);
    const since = BigInt(/since_id:(\d+)/.exec(queries[before]!)![1]!);
    assert.equal(since, BigInt(Date.parse(quiet.lastOkAt) - 10 * 60_000 - 1288834974657) << 22n, "posts reaching the search late are still read");
  } finally {
    POSTS.splice(POSTS.indexOf(recent), 1);
  }
});

test("a failed search fails every account of the shard and moves no watermark", async () => {
  await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt') || ${sql.json({ lastTweetId: String(WATERMARK - 2n) })} WHERE id IN ${sql(IDS)}`;
  const watermark = String(WATERMARK - 2n);
  failSearches = TRIES;
  const res = await collectXShard(`editorial:test-${T}`, IDS);
  assert.equal(res.status, "failed");
  for (const id of IDS) assert.equal((await cursorOf(id)).lastTweetId, watermark);
  const failed = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM (SELECT DISTINCT ON (source_id) status FROM fetch_runs WHERE source_id IN ${sql(IDS)} ORDER BY source_id, id DESC) r WHERE status = 'failed'`;
  assert.equal(failed[0]!.n, 3);
});

// In SocialData's outages (2026-11, 2026-12) each request for the same search worked or failed on its own, and
// failed requests are not billed.
test("a server error is asked again within the run, each try an attempt on the same receipt", async () => {
  await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt' - 'xBacklog') || ${sql.json({ lastTweetId: String(WATERMARK - 3n) })} WHERE id IN ${sql(IDS)}`;
  const before = queries.length;
  failSearches = TRIES - 1;
  assert.equal((await collectXShard(`editorial:test-${T}`, IDS)).status, "ok", "the last try's answer is used");
  assert.equal(queries.length - before, TRIES + 1, "the first page until it answers, then the second page");
  const [first] = await sql<{ status: string; attempts: number }[]>`SELECT status, attempts FROM receipts
    WHERE subject = ${`x-shard:editorial:test-${T}`} AND request->>'query' LIKE ${`%since_id:${WATERMARK - 3n}`} ORDER BY id LIMIT 1`;
  assert.deepEqual([first!.status, first!.attempts], ["completed", TRIES]);
});

test("a run stops asking before its job expires, and the next run goes on from there", async (t) => {
  await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt' - 'xBacklog') || ${sql.json({ lastTweetId: String(WATERMARK - 5n) })} WHERE id IN ${sql(IDS)}`;
  await sql`DELETE FROM articles WHERE source_id IN ${sql(IDS)}`;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  onSearch = () => t.mock.timers.tick(9 * 60_000);
  failSearches = TRIES;
  try {
    let before = queries.length;
    assert.equal((await collectXShard(`editorial:slow-${T}`, IDS)).status, "failed");
    assert.equal(queries.length - before, 1, "no new try once the time is up");
    failSearches = 0;
    before = queries.length;
    const first = await collectXShard(`editorial:slow-${T}`, IDS);
    assert.deepEqual([first.status, first.found, queries.length - before], ["ok", 2, 1], "nor another page: what was read is kept");
    onSearch = null;
    assert.equal((await collectXShard(`editorial:slow-${T}`, IDS)).status, "ok");
    assert.equal((await sql`SELECT id FROM articles WHERE source_id IN ${sql(IDS)}`).length, POSTS.length, "the next run reads the rest");
  } finally {
    onSearch = null;
    failSearches = 0;
    await sql`UPDATE sources SET fail_count = 0, health = 'ok', next_fetch_at = '2100-01-01' WHERE id IN ${sql(IDS)}`;
  }
});

test("only SocialData's server errors are asked again", () => {
  assert.ok(socialdataServerError(new ProviderRejectedError("socialdata HTTP 522: origin unreachable", 522, true)));
  assert.ok(!socialdataServerError(new ProviderRejectedError("socialdata HTTP 429: slow down", 429, true)), "a rate limit is not");
  assert.ok(!socialdataServerError(new ProviderRejectedError("jina HTTP 503: busy", 503, true)), "another provider's is not");
  assert.ok(!socialdataServerError(new ReceiptUnknownError(1, "TimeoutError: The operation was aborted due to timeout")),
    "a request SocialData may have answered, and billed, is never sent again");
});

// The same outage: failed shards waited one to six hours while other searches already worked again.
test("SocialData failing a shard counts on its accounts, which wait half an hour each time; their own failures back off", async () => {
  const pace = async () => (await sql<{ minutes: number; fail_count: number; health: string }[]>`
    SELECT round(extract(epoch FROM next_fetch_at - now()) / 60)::int AS minutes, fail_count, health FROM sources WHERE id IN ${sql(IDS)} ORDER BY id`)
    .map((r) => [r.minutes, r.fail_count, r.health]);
  await sql`UPDATE sources SET fail_count = 1, health = 'degraded', cursor = (cursor - 'lastOkAt' - 'xBacklog') || ${sql.json({ lastTweetId: String(WATERMARK - 4n) })} WHERE id IN ${sql(IDS)}`;
  try {
    failSearches = TRIES;
    assert.equal((await collectXShard(`editorial:test-${T}`, IDS)).status, "failed");
    assert.deepEqual(await pace(), IDS.map(() => [30, 2, "degraded"]), "read again in half an hour, the failure still counted");
    refuseSearches = 1;
    assert.equal((await collectXShard(`editorial:test-${T}`, IDS)).status, "failed");
    assert.deepEqual(await pace(), IDS.map(() => [40, 3, "degraded"]), "a refused search is not asked again and backs off");
  } finally {
    await sql`UPDATE sources SET fail_count = 0, health = 'ok', next_fetch_at = '2100-01-01' WHERE id IN ${sql(IDS)}`;
  }
});

test("due accounts are scheduled by shard, not one by one", async () => {
  await sql`UPDATE sources SET next_fetch_at = now() - interval '1 minute' WHERE id = ${IDS[1]!}`;
  await scheduleDueSources();
  const jobs = await sql<{ name: string; data: { sourceId?: string; sourceIds?: string[] } }[]>`
    SELECT name, data FROM pgboss.job WHERE created_on > now() - interval '1 minute' AND (data->>'sourceId' IN ${sql(IDS)} OR data->'sourceIds' ?| ${IDS})`;
  assert.equal(jobs.filter((j) => j.name === "sources.fetch").length, 0, "no account of a shard is fetched on its own");
  const shard = jobs.find((j) => j.name === "sources.fetch-x");
  assert.ok(shard, "the shard with the due account is enqueued");
  assert.ok(IDS.every((id) => jobs.some((j) => j.data.sourceIds?.includes(id))), "all its accounts are read together");
});


test("verified publishers include self-thread announcements without nested OR filter branches", async () => {
  assert.equal(shardQuery(["a"]), "from:a -filter:replies");
  assert.equal(shardQuery(["a", "b"]), "(from:a OR from:b) -filter:replies");
  assert.equal(shardQuery(["a"], true), "from:a (-filter:replies OR filter:self_threads)");
  assert.equal(shardQuery(["a", "b"], true), "(from:a OR from:b) (-filter:replies OR filter:self_threads)");
  assert.equal(shardQuery(["a", "b"], false, 5), "(from:a OR from:b) -filter:replies min_faves:5");
  assert.equal(shardQuery(["a", "b"], true, 5), "(from:a OR from:b) (-filter:replies OR filter:self_threads) min_faves:5");

  await sql`UPDATE sources SET config = config || '{"publisherRole":"organization"}'::jsonb,
    cursor = (cursor - 'lastOkAt') || ${sql.json({ lastTweetId: String(WATERMARK - 8n) })} WHERE id = ${IDS[0]!}`;
  await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt') || ${sql.json({ lastTweetId: String(WATERMARK - 8n) })} WHERE id IN ${sql(IDS.slice(1))}`;
  const allSources = await sql<Array<{ id: string; kind: "x_search"; config: Record<string, unknown>; cursor: Record<string, unknown>; participation_mode: "editorial" }>>`
    SELECT id, kind, config, cursor, participation_mode FROM sources WHERE id IN ${sql(IDS)} ORDER BY id`;
  const planned = planXShards(allSources);
  assert.deepEqual(planned.map((s) => s.sourceIds), [[IDS[1], IDS[2]], [IDS[0]]], "verified publisher is sharded apart from plain accounts");

  // Even a mixed in-flight shard job uses the flat parenthesized filter clause and keeps replies off plain accounts.
  const replies = [
    { id: BASE + 106n, handle: HANDLES[0]!, replyTo: String(BASE + 104n) },
    { id: BASE + 105n, handle: HANDLES[1]!, replyTo: String(BASE + 103n) },
  ];
  POSTS.unshift(...replies);
  try {
    await sql`DELETE FROM articles WHERE source_id IN ${sql(IDS)}`;
    const before = queries.length;
    await collectXShard(`editorial:self-threads-${T}`, IDS);
    const q = queries[before]!;
    assert.ok(q.startsWith(`(from:${HANDLES[0]} OR from:${HANDLES[1]} OR from:${HANDLES[2]}) (-filter:replies OR filter:self_threads) since_id:`),
      "flat filter group avoids nested OR branches");
    assert.equal([...q.matchAll(/from:/g)].length, 3, "each handle appears once");
    const storedReplies = await sql<{ source_id: string; identity_key: string }[]>`
      SELECT source_id, identity_key FROM articles WHERE source_id IN ${sql(IDS)} AND x_post->>'replyTo' IS NOT NULL`;
    assert.deepEqual([...storedReplies], [{ source_id: IDS[0]!, identity_key: `x:${BASE + 106n}` }], "only the verified publisher keeps its thread continuation");
  } finally {
    POSTS.splice(0, replies.length);
    await sql`UPDATE sources SET config = config - 'publisherRole' WHERE id = ${IDS[0]!}`;
  }

  await sql`UPDATE sources SET config = config || '{"publisherRole":"organization"}'::jsonb WHERE id = ${IDS[0]!}`;
  try {
    const singleBefore = queries.length;
    const [verified] = await sql`SELECT * FROM sources WHERE id = ${IDS[0]!}`;
    await fetchXSearch(verified as Parameters<typeof fetchXSearch>[0]);
    assert.ok(queries[singleBefore]!.startsWith(`from:${HANDLES[0]} (-filter:replies OR filter:self_threads)`));
  } finally {
    await sql`UPDATE sources SET config = config - 'publisherRole' WHERE id = ${IDS[0]!}`;
  }
  assert.equal(selfThreadHandle({ config: { query: "from:official -filter:replies", publisherRole: "person" } }), "official");
  assert.equal(selfThreadHandle({ config: { query: "from:official -filter:replies (AI OR news)", publisherRole: "organization" } }), null, "custom query semantics stay explicit");
  assert.equal(selfThreadHandle({ config: { query: "from:media -filter:replies" } }), null);
});

// Storage may fail after a paid page arrived and another member was stored. The shard must close
// every run, preserve all watermarks and replay the saved response instead of leaving phantom runs.
test("a shard storage failure closes all runs without advancing its coverage", async () => {
  const watermark = String(WATERMARK - 20n);
  await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt' - 'xBacklog') || ${sql.json({ lastTweetId: watermark })} WHERE id IN ${sql(IDS)}`;
  await sql`DELETE FROM articles WHERE source_id IN ${sql(IDS)}`;
  await sql.unsafe(`CREATE FUNCTION fail_shard_storage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.source_id = '${IDS[1]}' THEN RAISE EXCEPTION 'injected storage failure'; END IF;
    RETURN NEW; END $$`);
  await sql`CREATE TRIGGER fail_shard_storage BEFORE INSERT ON articles FOR EACH ROW EXECUTE FUNCTION fail_shard_storage()`;
  let result;
  try { result = await collectXShard(`editorial:storage-${T}`, IDS); }
  finally { await sql`DROP TRIGGER fail_shard_storage ON articles`; await sql`DROP FUNCTION fail_shard_storage()`; }
  assert.equal(result.status, "failed");
  for (const id of IDS) assert.equal((await cursorOf(id)).lastTweetId, watermark);
  const runs = await sql`SELECT DISTINCT ON(source_id) status FROM fetch_runs WHERE source_id IN ${sql(IDS)} ORDER BY source_id,id DESC`;
  assert.ok(runs.every(r => r.status === "failed"), "no completed or permanently running member of the failed shard");
  const hits = socialdata.hits();
  assert.equal((await collectXShard(`editorial:storage-${T}`, IDS)).status, "ok");
  assert.equal(socialdata.hits(), hits, "retry reuses the received pages");
  assert.equal((await sql`SELECT id FROM articles WHERE source_id IN ${sql(IDS)}`).length, POSTS.length);
});

test("paid search receipts and coverage commit together for single sources and shards", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const [i, kind] of ["single", "shard"].entries()) {
    const watermark = String(WATERMARK - 30n - BigInt(i));
    const key = `editorial:commit-${T}`;
    const subject = kind === "single" ? `source:${IDS[0]}` : `x-shard:${key}`;
    const ids = kind === "single" ? [IDS[0]!] : IDS;
    const collect = () => kind === "single" ? collectSource(IDS[0]!, { force: true }) : collectXShard(key, IDS);
    await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt' - 'xBacklog') || ${sql.json({ lastTweetId: watermark })} WHERE id IN ${sql(ids)}`;
    await sql.unsafe(`CREATE FUNCTION fail_coverage_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.status = 'ok' THEN RAISE EXCEPTION 'injected coverage failure'; END IF;
      RETURN NEW; END $$`);
    await sql`CREATE TRIGGER fail_coverage_commit BEFORE UPDATE ON fetch_runs FOR EACH ROW EXECUTE FUNCTION fail_coverage_commit()`;
    try { assert.equal((await collect()).status, "failed"); }
    finally { await sql`DROP TRIGGER fail_coverage_commit ON fetch_runs`; await sql`DROP FUNCTION fail_coverage_commit()`; }
    const pending = await sql`SELECT status, completed_at FROM receipts WHERE subject = ${subject} AND request->>'query' LIKE ${`%since_id:${watermark}`}`;
    assert.equal(pending.length, 2);
    assert.ok(pending.every((r) => r.status === "received" && r.completed_at === null));
    for (const id of ids) assert.equal((await cursorOf(id)).lastTweetId, watermark, `${kind} rolls back its coverage`);
    const hits = socialdata.hits();
    assert.equal((await collect()).status, "ok");
    assert.equal(socialdata.hits(), hits, `${kind} reuses the saved pages after a database failure`);
    const covered = Date.parse(((await cursorOf(ids[0]!)) as { lastTweetId: string; lastOkAt: string }).lastOkAt);
    assert.equal(covered, receiptWindowStart(), `${kind}: a saved answer covers no later than the start of the half hour it was paid in`);
    const completed = await sql`SELECT status, completed_at FROM receipts WHERE subject = ${subject} AND request->>'query' LIKE ${`%since_id:${watermark}`}`;
    assert.ok(completed.every((r) => r.status === "completed" && r.completed_at !== null));
  }
});

test("a failure's run and source health either both commit or neither does", async () => {
  for (const [i, kind] of ["single", "shard"].entries()) {
    const ids = kind === "single" ? [IDS[0]!] : IDS;
    await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt' - 'xBacklog') || ${sql.json({ lastTweetId: String(WATERMARK - 70n - BigInt(i)) })} WHERE id IN ${sql(ids)}`;
    const before = await sql`SELECT id,health,fail_count,last_error,next_fetch_at FROM sources WHERE id IN ${sql(ids)} ORDER BY id`;
    const [last] = await sql`SELECT coalesce(max(id),0) AS id FROM fetch_runs`;
    await sql.unsafe(`CREATE FUNCTION fail_source_health() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.last_error IS NOT NULL THEN RAISE EXCEPTION 'injected source health failure'; END IF;
      RETURN NEW; END $$`);
    await sql`CREATE TRIGGER fail_source_health BEFORE UPDATE ON sources FOR EACH ROW EXECUTE FUNCTION fail_source_health()`;
    failSearches = TRIES;
    try {
      await assert.rejects(kind === "single" ? collectSource(IDS[0]!, { force: true }) : collectXShard(`editorial:health-${T}`, IDS), /injected source health failure/);
    } finally { await sql`DROP TRIGGER fail_source_health ON sources`; await sql`DROP FUNCTION fail_source_health()`; }
    const runs = await sql`SELECT status FROM fetch_runs WHERE id > ${last!.id} AND source_id IN ${sql(ids)}`;
    assert.equal(runs.length, ids.length);
    assert.ok(runs.every(run => run.status === "running"), `${kind} rolls back its terminal state when source health could not commit`);
    assert.deepEqual(await sql`SELECT id,health,fail_count,last_error,next_fetch_at FROM sources WHERE id IN ${sql(ids)} ORDER BY id`, before);
  }
});

test("a lost commit answer never rolls a completed collection or source back", async (t) => {
  for (const [i, kind] of ["single", "shard", "single", "shard"].entries()) {
    const ids = kind === "single" ? [IDS[0]!] : IDS;
    const watermark = String(WATERMARK - 60n - BigInt(i));
    await sql`UPDATE sources SET cursor = (cursor - 'lastOkAt' - 'xBacklog') || ${sql.json({ lastTweetId: watermark })} WHERE id IN ${sql(ids)}`;
    const [last] = await sql`SELECT coalesce(max(id),0) AS id FROM fetch_runs`;
    const begin = sql.begin;
    let stopped = false;
    const signal = t.mock.getter(shutdownSignal.signal, "aborted", () => stopped && i < 2);
    const commit = t.mock.method(sql, "begin", async (fn: (tx: Tx) => Promise<unknown>) => {
      const result = await begin(fn);
      const completed = await sql`SELECT id FROM fetch_runs WHERE id > ${last!.id} AND source_id IN ${sql(ids)} AND status = 'ok'`;
      if (!stopped && completed.length === ids.length) {
        stopped = true;
        throw new Error("injected lost commit answer");
      }
      return result;
    });
    try {
      const pending = kind === "single" ? collectSource(IDS[0]!, { force: true }) : collectXShard(`editorial:lost-${T}`, IDS);
      if (i < 2) await assert.rejects(pending, /lost commit answer/);
      else assert.equal((await pending).status, "failed", "the caller still sees its lost database answer");
    } finally { commit.mock.restore(); signal.mock.restore(); }
    const runs = await sql`SELECT status,error FROM fetch_runs WHERE id > ${last!.id} AND source_id IN ${sql(ids)}`;
    assert.equal(runs.length, ids.length);
    assert.ok(runs.every(run => run.status === "ok" && run.error === null), `${kind} preserves the committed terminal state`);
    const sources = await sql`SELECT health,fail_count FROM sources WHERE id IN ${sql(ids)}`;
    assert.ok(sources.every(source => source.health === "ok" && source.fail_count === 0), `${kind} preserves committed source health`);
  }
});

// Names show the account in many ways ("X：某人（@handle）" ends in a full-width bracket), so an account
// found by its name's last "(@handle)" never took its posts' avatar.
test("an account takes the avatar on its own latest post, whatever its name shows", async () => {
  const handle = `sd${T}`;
  const id = `test-xs-${handle}`;
  await sql`INSERT INTO sources (id, name, kind, config, next_fetch_at)
            VALUES (${id}, ${`X：某人（@${handle}）`}, 'x_search', ${sql.json({ query: `from:${handle} -filter:replies` })}, '2100-01-01')`;
  const post = (n: bigint, author: string, avatarUrl: string, minutesAgo: number) => upsertMaterial({
    sourceId: id, url: `https://x.com/${author}/status/${BASE + n}`, title: `Post ${n}`, via: "fetch", discoveredAt: new Date(Date.now() - minutesAgo * 60_000),
    xPost: { tweetId: String(BASE + n), authorName: author, handle: author, avatarUrl, text: `Post ${n} ${T}` },
  });
  await post(901n, handle.toUpperCase(), "https://pbs.twimg.com/profile_images/1/own.jpg", 2);
  await post(902n, `other${T}`, "https://pbs.twimg.com/profile_images/2/someone-else.jpg", 1);
  await refreshSourceIcons();
  const [source] = await sql<{ icon_url: string | null }[]>`SELECT icon_url FROM sources WHERE id = ${id}`;
  assert.equal(source!.icon_url, "https://pbs.twimg.com/profile_images/1/own.jpg", "its own post's avatar, not a later post by someone else");
});

test("hot-signal shards read a mature delayed window with min_faves even with default module uses, while official T1 accounts stay unfiltered", async () => {
  const hsHandles = [`ha${T}`, `hb${T}`, `hc${T}`, `hd${T}`];
  const hsIds = hsHandles.map((h) => `test-xs-${h}`);
  const windowEnd = receiptWindowStart() - HOT_SIGNAL_DELAY_MS;
  const oldChecked = windowEnd - 2 * 3600_000;
  const oldWatermark = xIdAt(oldChecked - 20 * 60_000);
  // A post already caught 2m before the previous real-time check must NOT truncate the 10-minute lookback
  // and skip a late-indexed post published 5m before that check (even when shard peers are already mature).
  const recentCaughtWatermark = xIdAt(oldChecked - 2 * 60_000);
  const transitionLate = { id: xIdAt(oldChecked - 5 * 60_000) + 5n, handle: hsHandles[1]!, favorite: HOT_SIGNAL_MIN_FAVES };
  const matureHigh = { id: xIdAt(windowEnd - 30 * 60_000) + 1n, handle: hsHandles[0]!, favorite: HOT_SIGNAL_MIN_FAVES };
  const matureLow = { id: xIdAt(windowEnd - 25 * 60_000) + 2n, handle: hsHandles[0]!, favorite: HOT_SIGNAL_MIN_FAVES - 1 };
  const tooFresh = { id: xIdAt(windowEnd + 20 * 60_000) + 3n, handle: hsHandles[1]!, favorite: 500 };
  const usedT2High = { id: xIdAt(windowEnd - 20 * 60_000) + 6n, handle: hsHandles[2]!, favorite: HOT_SIGNAL_MIN_FAVES };
  const usedT2Low = { id: xIdAt(windowEnd - 15 * 60_000) + 7n, handle: hsHandles[2]!, favorite: 0 };
  const officialLow = { id: xIdAt(windowEnd + 15 * 60_000) + 4n, handle: hsHandles[3]!, favorite: 0 };
  POSTS.unshift(tooFresh, officialLow, usedT2Low, usedT2High, matureLow, matureHigh, transitionLate);
  try {
    for (let i = 0; i < hsIds.length; i++) {
      // hsIds[0] is already mature (covered up to oldChecked - 1s); hsIds[1] transitions from a real-time
      // check that already caught a post at oldChecked - 2m (newer than transitionLate at oldChecked - 5m).
      // hsIds[2] is T2 with a default module use (stays filtered!); hsIds[3] is T1 official (stays unfiltered!).
      const cursor = i === 0 || i === 2
        ? { initializedAt: new Date(oldChecked - 86_400_000).toISOString(), lastTweetId: String(oldWatermark), lastOkAt: new Date(oldChecked).toISOString(), lastOkMature: true }
        : { initializedAt: new Date(oldChecked - 86_400_000).toISOString(), lastTweetId: String(i === 1 ? recentCaughtWatermark : oldWatermark), lastOkAt: new Date(oldChecked).toISOString() };
      await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, uses, interval_minutes, cursor, next_fetch_at)
                VALUES (${hsIds[i]!}, ${hsHandles[i]!}, 'x_search', ${sql.json({ query: `from:${hsHandles[i]!} -filter:replies`, searchType: "Latest" })},
                        ${i === 3 ? "T1" : "T2"}, 'hot_signal', ${i >= 2 ? ["free-tokens"] : []}, 120,
                        ${sql.json(cursor)},
                        '2100-01-01')`;
    }
    const purePair = [hsIds[0]!, hsIds[1]!];

    // 1. Real-time -> delayed transition: without lastOkMature, the shard steps back 10 minutes to recover late-indexed
    //    posts from before the previous real-time check, and storage failure retry in the same receipt window reuses it.
    const beforeTransition = queries.length;
    await sql.unsafe(`CREATE FUNCTION fail_hs_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.source_id = '${hsIds[0]!}' THEN RAISE EXCEPTION 'injected hot_signal write failure'; END IF;
      RETURN NEW; END $$`);
    await sql`CREATE TRIGGER fail_hs_write BEFORE INSERT ON articles FOR EACH ROW EXECUTE FUNCTION fail_hs_write()`;
    try {
      const failed = await collectXShard(`hot_signal:pure-${T}`, purePair);
      assert.equal(failed.status, "failed");
    } finally {
      await sql`DROP TRIGGER fail_hs_write ON articles`;
      await sql`DROP FUNCTION fail_hs_write()`;
    }
    assert.equal(queries.length - beforeTransition, 1);
    assert.equal(
      queries[beforeTransition]!,
      `(from:${hsHandles[0]} OR from:${hsHandles[1]}) -filter:replies min_faves:${HOT_SIGNAL_MIN_FAVES} since_id:${xIdAt(oldChecked - 10 * 60_000)} max_id:${xIdAt(windowEnd)}`,
      "first delayed read after real-time coverage keeps the 10-minute lookback and aligns max_id to the receipt window",
    );

    const ok = await collectXShard(`hot_signal:pure-${T}`, purePair);
    assert.equal(ok.status, "ok");
    assert.equal(queries.length - beforeTransition, 1, "retry in the same receipt window reuses the paid response instead of paying twice");
    assert.equal(ok.found, 2, "recovers both the late-indexed transition post and the mature post meeting min_faves");
    const storedPure = await sql<{ identity_key: string }[]>`SELECT identity_key FROM articles WHERE source_id IN ${sql(purePair)} ORDER BY identity_key`;
    assert.deepEqual(storedPure.map((r) => r.identity_key), [`x:${transitionLate.id}`, `x:${matureHigh.id}`].sort(), "low-like and immature posts are excluded");
    const cursors = await Promise.all(purePair.map(async (id) => (await cursorOf(id)) as { lastTweetId: string; lastOkAt: string; lastOkMature?: boolean }));
    assert.equal(cursors[0]!.lastOkAt, new Date(windowEnd).toISOString(), "coverage advances to the mature window ceiling, not now");
    assert.equal(cursors[0]!.lastOkMature, true, "mature window marks coverage as mature for subsequent narrow lookback");
    assert.equal(cursors[1]!.lastOkMature, true);

    // 2. Subsequent steady-state delayed run (both members already have lastOkMature = true): narrows lookback to 1 second.
    const steadyChecked = windowEnd - 2 * 3600_000;
    await sql`UPDATE sources SET cursor = cursor || ${sql.json({ lastTweetId: String(oldWatermark), lastOkAt: new Date(steadyChecked).toISOString(), lastOkMature: true })} WHERE id IN ${sql(purePair)}`;
    const beforeSteady = queries.length;
    const steady = await collectXShard(`hot_signal:steady-${T}`, purePair);
    assert.equal(steady.status, "ok");
    assert.equal(
      queries[beforeSteady]!,
      `(from:${hsHandles[0]} OR from:${hsHandles[1]}) -filter:replies min_faves:${HOT_SIGNAL_MIN_FAVES} since_id:${xIdAt(steadyChecked - 1_000)} max_id:${xIdAt(windowEnd)}`,
      "steady-state delayed shard uses the 1-second boundary cushion instead of 10-minute overlap",
    );

    // 3. T2 hot-signal account with a default module use (e.g. free-tokens) stays filtered & delayed (no min_faves:0 amplification).
    const beforeUsedT2 = queries.length;
    const usedT2 = await collectXShard(`hot_signal:used-t2-${T}`, [hsIds[2]!]);
    assert.equal(usedT2.status, "ok");
    const qUsedT2 = queries[beforeUsedT2]!;
    assert.ok(qUsedT2.includes(`min_faves:${HOT_SIGNAL_MIN_FAVES}`) && qUsedT2.includes(`max_id:${xIdAt(windowEnd)}`), "T2 hot-signal with default module use keeps min_faves and maturity delay");
    const storedUsedT2 = await sql<{ identity_key: string }[]>`SELECT identity_key FROM articles WHERE source_id = ${hsIds[2]!}`;
    assert.deepEqual(storedUsedT2.map((r) => r.identity_key), [`x:${usedT2High.id}`], "0-like chatter is filtered out at X");

    // 4. Immature real-time transition (lastOkAt > windowEnd, without lastOkMature): skips search without moving lastOkAt
    //    backwards or falsely setting lastOkMature, so the next run after windowEnd overtakes it still looks back 10 minutes.
    const newerOk = new Date(windowEnd + 30 * 60_000).toISOString();
    await sql`UPDATE sources SET cursor = (cursor - 'lastOkMature') || ${sql.json({ lastOkAt: newerOk })} WHERE id IN ${sql(purePair)}`;
    const beforeSkip = queries.length;
    const skipped = await collectXShard(`hot_signal:pure-${T}`, purePair);
    assert.equal(skipped.status, "ok");
    assert.equal(queries.length, beforeSkip, "no provider call when coverage is already ahead of the mature ceiling");
    const afterSkip = await Promise.all(purePair.map(async (id) => (await cursorOf(id)) as { lastTweetId: string; lastOkAt: string; lastOkMature?: boolean }));
    assert.deepEqual(afterSkip.map((c) => [c.lastOkAt, c.lastOkMature]), [[newerOk, undefined], [newerOk, undefined]],
      "lastOkAt never moves backwards and stays non-mature until a delayed window actually covers past it");

    // 5. Official T1 hot-signal account (or mixed transition shard): unfiltered, real-time, 10-minute lookback, and clears lastOkMature.
    await sql`UPDATE sources SET cursor = cursor || ${sql.json({ lastTweetId: String(oldWatermark), lastOkAt: new Date(oldChecked).toISOString(), lastOkMature: true })} WHERE id IN ${sql(hsIds)}`;
    const beforeOfficial = queries.length;
    const mixed = await collectXShard(`hot_signal:mixed-${T}`, [hsIds[0]!, hsIds[3]!]);
    assert.equal(mixed.status, "ok");
    const qMixed = queries[beforeOfficial]!;
    assert.ok(!qMixed.includes("min_faves:") && !qMixed.includes("max_id:"), "official T1 hot-signal accounts stay unfiltered and undelayed");
    assert.equal(BigInt(/since_id:(\d+)/.exec(qMixed)![1]!), xIdAt(oldChecked - 10 * 60_000), "unfiltered shards keep the 10-minute lookback");
    const storedOfficial = await sql<{ identity_key: string }[]>`SELECT identity_key FROM articles WHERE source_id = ${hsIds[3]!}`;
    assert.deepEqual(storedOfficial.map((r) => r.identity_key), [`x:${officialLow.id}`], "0-like fresh post still reaches the official T1 account");
    const afterMixed = (await cursorOf(hsIds[0]!)) as { lastTweetId: string; lastOkMature?: boolean };
    assert.equal(afterMixed.lastOkMature, undefined, "a real-time shard run clears lastOkMature so a later delayed run steps back 10 minutes");
    await sql`UPDATE sources SET cursor = cursor || '{"lastOkMature":true}'::jsonb WHERE id = ${hsIds[0]!}`;
    assert.equal((await collectSource(hsIds[0]!, { force: true })).status, "ok");
    const afterSingle = (await cursorOf(hsIds[0]!)) as { lastTweetId: string; lastOkMature?: boolean };
    assert.equal(afterSingle.lastOkMature, undefined, "a real-time single-source run also clears lastOkMature");
  } finally {
    POSTS.splice(0, 7);
    await sql`DELETE FROM articles WHERE source_id IN ${sql(hsIds)}`;
    await sql`DELETE FROM fetch_runs WHERE source_id IN ${sql(hsIds)}`;
    await sql`DELETE FROM sources WHERE id IN ${sql(hsIds)}`;
  }
});

test("a search that is out is asked once a minute until it answers; saved answers and lookups go on", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const waits = t.mock.method(KeyedCircuit.prototype, "waitCooldown", async () => t.mock.timers.tick(60_000));
  const search = (name: string) => searchTweets(`from:${HANDLES[0]!}`, { purpose: "source_fetch", subject: `out:${T}`, window: `${name}-${T}` });
  /** Requests sent and minutes waited by one call. */
  const asked = async (call: () => Promise<unknown>) => {
    const before = [queries.length, waits.mock.callCount()] as const;
    await call();
    return [queries.length - before[0], waits.mock.callCount() - before[1]];
  };
  try {
    assert.equal((await search("saved")).reused, false, "an answer starts the count again");
    failSearches = 7 * TRIES + 1 + 2;
    for (let i = 0; i < 7; i++) assert.deepEqual(await asked(() => assert.rejects(search("asked"))), [TRIES, 0]);
    assert.deepEqual(await asked(() => assert.rejects(search("asked"))), [1, 0], "the fiftieth failure in a row ends the tries");
    assert.deepEqual(await asked(() => search("saved")), [0, 0], "a saved answer does not wait");
    assert.ok(await getTweet(String(POSTS[0]!.id), { purpose: "source_fetch", subject: `out-lookup:${T}` }));
    for (let i = 0; i < 2; i++) assert.deepEqual(await asked(() => assert.rejects(search("asked"))), [1, 1], "one try after each minute");
    assert.deepEqual(await asked(() => search("asked")), [1, 1]);
    failSearches = TRIES - 1;
    assert.deepEqual(await asked(() => search("back")), [TRIES, 0], "an answer brings all tries back");
  } finally {
    failSearches = 0;
  }
});
