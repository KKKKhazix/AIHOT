import assert from "node:assert/strict";
import { test } from "node:test";
import { cached, cachedByKey } from "@aihot/backend/lib/cache";
import {
  cacheNotifyEpoch, dispatchLocalCacheInvalidation, isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator,
  setCacheNotifyConnectedForTest,
} from "@aihot/backend/lib/cache-notify";
import { installModules, serverModules } from "@aihot/backend/modules";
import { mentionsIn } from "@aihot/backend/publication/mentions";
import { echoesOfIndependent, independentOfEcho, independentSelectedSources, isIndependentSelectedSource } from "@aihot/backend/publication/rules";
import { findTopic, matchTopicSlugs } from "@aihot/backend/publication/topics";

test("the most recently read filter survives a burst of cold filters", async () => {
  let reads = 0;
  const lookup = cachedByKey((key: number) => String(key), async () => ++reads, {
    freshMs: 60_000, maxStaleMs: 60_000, maxKeys: 3,
  });
  assert.equal(await lookup(0), 1);
  assert.equal(await lookup(1), 2);
  for (let i = 2; i < 20; i++) {
    await lookup(i);
    assert.equal(await lookup(0), 1);
  }
  assert.equal(await lookup(1), 21);
});

test("a healthy listener extends freshness and permits background refresh only up to the deadline", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let connected = true;
  let reads = 0;
  const updating = Promise.withResolvers<number>();
  const cache = cached(async () => {
    reads++;
    if (reads === 1) return 1;
    if (reads === 2) return updating.promise;
    throw new Error("refresh failed");
  }, { freshMs: 5, connectedFreshMs: 30, maxStaleMs: 60, listenHealthy: () => connected });
  assert.equal(await cache.get(), 1);
  t.mock.timers.tick(10);
  assert.equal(await cache.get(), 1);
  assert.equal(reads, 1);
  t.mock.timers.tick(20);
  assert.equal(await cache.get(), 1);
  assert.equal(reads, 2);
  t.mock.timers.tick(30);
  const expired = cache.get();
  updating.resolve(2);
  assert.equal(await expired, 2);
  connected = false;
  t.mock.timers.tick(5);
  await assert.rejects(cache.get(), /refresh failed/);
});

test("listener-only caches share concurrent reads offline, then reuse values until invalidated online", async t => {
  t.after(() => setCacheNotifyConnectedForTest(null));
  setCacheNotifyConnectedForTest(false);
  let reads = 0;
  const key = cachedByKey(String, async (_key: string) => ++reads, {
    requireListen: true, freshMs: 60_000, maxStaleMs: 120_000, maxKeys: 2,
  });
  const unregister = registerLocalCacheInvalidator(scope => { if (matchesCacheScope(scope, ["lists"])) key.clear(); });
  t.after(unregister);
  assert.deepEqual(await Promise.all([key("a"), key("a")]), [1, 1]);
  assert.equal(await key("a"), 2);
  setCacheNotifyConnectedForTest(true);
  assert.deepEqual(await Promise.all([key("a"), key("a")]), [3, 3]);
  dispatchLocalCacheInvalidation("hot");
  assert.equal(await key("a"), 3);
  dispatchLocalCacheInvalidation("article:abc");
  assert.equal(await key("a"), 4);
  setCacheNotifyConnectedForTest(false);
  assert.equal(await key("a"), 5);
  assert.equal(await key("a"), 6);
});

test("overlapping reads for an evicted filter still coalesce, including while disconnected", async () => {
  for (const connected of [true, false]) {
    const pending = Promise.withResolvers<string>();
    let reads = 0;
    const lookup = cachedByKey((key: string) => key, async key => {
      if (key !== "waiting") return key;
      reads++;
      return pending.promise;
    }, { freshMs: 60_000, maxStaleMs: 120_000, maxKeys: 1, requireListen: true, listenHealthy: () => connected });
    const first = lookup("waiting");
    await lookup("other");
    const last = lookup("waiting");
    pending.resolve("done");
    assert.deepEqual(await Promise.all([first, last]), ["done", "done"]);
    assert.equal(reads, 1);
  }
});

test("clearing an in-flight read fences both its value and its pending promise", async () => {
  const first = Promise.withResolvers<number>();
  const next = Promise.withResolvers<number>();
  let reads = 0;
  const cache = cached(() => (++reads === 1 ? first : next).promise, { freshMs: 1000, maxStaleMs: 1000 });
  const old = cache.get();
  cache.clear();
  const current = cache.get();
  first.resolve(1);
  assert.equal(await old, 1);
  assert.strictEqual(cache.get(), current);
  next.resolve(2);
  assert.equal(await cache.get(), 2);
  assert.equal(await cache.get(), 2);
  assert.equal(reads, 2);
});

test("scope matching and listener state respect independent subscriptions", t => {
  t.after(() => setCacheNotifyConnectedForTest(null));
  assert.equal(isCacheNotifyConnected(), false);
  setCacheNotifyConnectedForTest(true);
  assert.equal(isCacheNotifyConnected(), true);
  setCacheNotifyConnectedForTest(null);
  assert.equal(isCacheNotifyConnected(), false);
  const seen: string[] = [];
  const allOnly: string[] = [];
  const stop = registerLocalCacheInvalidator(scope => {
    if (matchesCacheScope(scope, new Set(["lists", "reports", "hot"]))) seen.push(scope);
    if (matchesCacheScope(scope, [], false)) allOnly.push(scope);
  });
  t.after(stop);
  const unrecognized = ["future-scope", "article:", "content-wide:", "reset:"];
  for (const scope of ["", "all", "lists", "hot", "reports", "article:abc", "content-wide:abc", "leaderboard", "free-tokens", "reset:codex", ...unrecognized]) {
    dispatchLocalCacheInvalidation(scope);
  }
  stop();
  dispatchLocalCacheInvalidation("all");
  assert.deepEqual(seen, ["", "all", "lists", "hot", "reports", "article:abc", "content-wide:abc", ...unrecognized]);
  assert.deepEqual(allOnly, ["", "all", ...unrecognized]);
  assert.equal(matchesCacheScope("reset:codex", ["reset:codex"], false), true);
});

test("the mention dictionary follows leaderboard updates and ignores unrelated known scopes", async t => {
  const previous = serverModules();
  t.after(() => installModules(previous));
  const names = ["Fixture Model"];
  let href = "/models/first";
  installModules([{ name: "fixture", mentions: async () => [{ href, names }] }]);
  assert.deepEqual(await mentionsIn(names), [{ href, names }]);
  href = "/models/second";
  for (const scope of ["lists", "article:abc", "content-wide:abc", "reports", "hot", "free-tokens", "reset:codex"]) {
    dispatchLocalCacheInvalidation(scope);
    assert.deepEqual(await mentionsIn(names), [{ href: "/models/first", names }], scope);
  }
  dispatchLocalCacheInvalidation("leaderboard");
  assert.deepEqual(await mentionsIn(names), [{ href, names }]);
});

test("the listener epoch counts transitions, including a disconnect and reconnect between reads", t => {
  t.after(() => setCacheNotifyConnectedForTest(null));
  const start = cacheNotifyEpoch();
  setCacheNotifyConnectedForTest(true);
  setCacheNotifyConnectedForTest(true);
  dispatchLocalCacheInvalidation("all");
  assert.equal(cacheNotifyEpoch(), start + 1);
  setCacheNotifyConnectedForTest(false);
  assert.equal(cacheNotifyEpoch(), start + 2);
  setCacheNotifyConnectedForTest(true);
  assert.equal(cacheNotifyEpoch(), start + 3);
  setCacheNotifyConnectedForTest(null);
  setCacheNotifyConnectedForTest(null);
  assert.equal(cacheNotifyEpoch(), start + 4);
});

test("topic matching follows the SQL membership cases and directory order", () => {
  const topics = ["agent", "meta", "anthropic"].map(slug => findTopic(slug)!);
  const cases: Array<[string, string | null, string[], string[]]> = [
    ["", null, ["Agent"], ["agent"]],
    ["Anthropic Agent", null, [], []],
    ["", null, ["entity:anthropic"], ["anthropic"]],
    ["Unrelated", null, ["entity:anthropic", "entity:openai"], []],
    ["Unrelated", "ANTHROPIC launches a model", ["entity:anthropic", "entity:openai"], ["anthropic"]],
    ["Metadata", null, ["entity:meta", "entity:openai"], []],
    ["发布Meta的新模型", null, ["entity:meta", "entity:openai"], ["meta"]],
    ["Future", null, ["Agent", "entity:anthropic"], ["anthropic", "agent"]],
  ];
  for (const [title, originalTitle, tags, expected] of cases) {
    assert.deepEqual(matchTopicSlugs({ title, originalTitle, tags }, topics), expected);
  }
});

test("independent source and echo lookups follow the installed modules", t => {
  const previous = serverModules();
  t.after(() => installModules(previous));
  installModules([{ name: "first", independentSelectedSources: ["a", "a"], independentSelectedEchoes: { x: "a", y: "a" } }]);
  const ids = independentSelectedSources();
  assert.deepEqual(ids, ["a"]);
  assert.strictEqual(independentSelectedSources(), ids);
  assert.equal(isIndependentSelectedSource("a"), true);
  assert.equal(independentOfEcho("x"), "a");
  const echoes = echoesOfIndependent("a");
  assert.deepEqual(echoes, ["x", "y"]);
  assert.strictEqual(echoesOfIndependent("a"), echoes);
  installModules([{ name: "second", independentSelectedSources: ["b"], independentSelectedEchoes: { z: "b" } }]);
  assert.deepEqual(independentSelectedSources(), ["b"]);
  assert.equal(isIndependentSelectedSource("a"), false);
  assert.equal(independentOfEcho("x"), null);
  assert.deepEqual(echoesOfIndependent("a"), []);
  assert.deepEqual(echoesOfIndependent("b"), ["z"]);
});
