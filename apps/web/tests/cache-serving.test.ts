// In-process HTTP through the merged Fastify + React Router SSR + unified origin cache stack.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test, type TestContext } from "node:test";
import { installModules } from "@aihot/backend/modules";
import { MODULES } from "@aihot/site/modules";
import { pollFor } from "../../../tests/poll.ts";
import { createMergedTestApp, feedItem } from "./web-server.ts";

async function site(t: TestContext, prefreshMinTtlSec?: number) {
  const { app, originCache } = await createMergedTestApp({
    originCache: { listenDb: false, ...(prefreshMinTtlSec !== undefined ? { prefreshMinTtlSec } : {}) },
    web: { apiTransport: null },
  });
  t.after(() => app.close());
  const get = (url: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    app.inject({ method: "GET", url, headers, signal });
  return { app, cache: originCache!, get };
}

test("SSR keeps unrelated renders public, coalesces invalidated followers and finishes after a reader disconnects", async (t) => {
  const { cache, get } = await site(t);
  const calls = new Map<string, number>();
  const gate = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const pathname = new URL(url).pathname;
    calls.set(pathname, 1 + (calls.get(pathname) ?? 0));
    await gate.promise;
    return Response.json(pathname.endsWith("/hot") ? { entries: [] } : {});
  });
  const unrelated = get("/about.data");
  const leader = get("/hot.data");
  const followers = Array.from({ length: 8 }, () => get("/hot.data?ref=share"));
  await pollFor(() => calls.has("/api/site/contact") && calls.has("/api/site/hot"), "held renders");
  cache.invalidate("lists");
  gate.resolve();
  assert.equal((await leader).headers["cache-control"], "private, no-store");
  assert.match(String((await unrelated).headers["cache-control"]), /^public/);
  for (const answer of await Promise.all(followers)) assert.match(String(answer.headers["cache-control"]), /^public/);
  assert.equal((await get("/about.data?utm_source=x")).statusCode, 200);
  assert.equal(calls.get("/api/site/contact"), 1);
  assert.equal(calls.get("/api/site/hot"), 2);

  cache.invalidate("lists");
  const next = Promise.withResolvers<void>();
  let reads = 0;
  t.mock.method(globalThis, "fetch", async () => { reads++; await next.promise; return Response.json({ entries: [] }); });
  const abort = new AbortController();
  const departed = get("/hot.data", {}, abort.signal).catch(() => null);
  await pollFor(() => reads === 1, "leader rendering");
  const survivor = get("/hot.data");
  abort.abort();
  next.resolve();
  await departed;
  assert.equal((await survivor).statusCode, 200);
  assert.equal((await get("/hot.data")).statusCode, 200);
  assert.equal(reads, 1);
});

test("public SSR reads use the requested route regardless of the Host header", async (t) => {
  const { cache, get } = await site(t);
  const pathname = "/hot.data";
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    reads.push(new URL(url).pathname);
    return Response.json({ entries: [], marker: "hot-route-fixture" });
  });

  for (const host of ["a.com?x=", "[invalid"]) {
    cache.invalidate("all");
    reads.length = 0;
    const first = await get(pathname, { host });
    assert.equal(first.statusCode, 200, host);
    assert.match(first.body, /hot-route-fixture/);
    const hit = await get(pathname, { host: "localhost" });
    assert.equal(hit.statusCode, 200);
    assert.equal(hit.body, first.body);
    assert.deepEqual(reads, ["/api/site/hot"]);
  }

  cache.invalidate("all");
  const unshared = await get(pathname, { host: "[invalid", cookie: "theme=dark" });
  assert.equal(unshared.statusCode, 200);
  assert.match(unshared.body, /hot-route-fixture/);
  assert.equal(cache.stats().entries, 0);
});

test("unrelated publications leave a filtered list reusable but advance the update time shown on searches", async (t) => {
  const { get, cache } = await site(t);
  const item = feedItem({ id: "cached-item", title: "First report" });
  let freshness = "2026-12-11T02:00:00Z";
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json({
    filters: { channel: "all", category: null, tag: "Agent", q: new URL(url).searchParams.get("q"), tab: "time" },
    items: [item], page: 1, pageCount: 1, total: 1, todayCount: 0, freshness,
  }));
  const paths = ["/all?tag=Agent", "/all.data?tag=Agent", "/all?tag=Agent&q=report", "/all.data?tag=Agent&q=report"];
  const first = await Promise.all(paths.map(path => get(path)));
  const recheck = () => Promise.all(paths.map((path, i) => get(path, { "if-none-match": String(first[i]!.headers.etag) })));
  freshness = "2026-12-11T02:05:00Z";
  cache.invalidate("lists");
  const next = await recheck();
  assert.deepEqual(next.map(r => r.statusCode), [304, 304, 200, 200]);
  assert.match(next[2]!.body, /10:05/);
  item.title = "Corrected report";
  cache.invalidate("lists");
  for (const response of await recheck()) {
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /Corrected report/);
  }
});

test("SSR lazily stores exactly the requested encoding and checks validators before compression", async (t) => {
  const { cache, get } = await site(t);
  const first = await get("/terms", { "accept-encoding": "identity" });
  assert.equal(first.statusCode, 200);
  const size = cache.stats().bytes;
  assert.ok(size > 0);
  const tag = String(first.headers.etag);
  assert.equal((await get("/terms", { "if-none-match": tag, "accept-encoding": "br" })).statusCode, 304);
  assert.equal(cache.stats().bytes, size);
  const br = await get("/terms", { "accept-encoding": "br" });
  assert.equal(br.headers["content-encoding"], "br");
  assert.equal(cache.stats().bytes, size + br.rawPayload.length);
  const gz = await Promise.all(Array.from({ length: 6 }, () => get("/terms", { "accept-encoding": "gzip" })));
  assert.ok(gz.every((res) => res.headers["content-encoding"] === "gzip"));
  assert.equal(cache.stats().bytes, size + br.rawPayload.length + gz[0]!.rawPayload.length);
  cache.invalidate("all");
  assert.equal((await get("/terms", { "accept-encoding": "gzip", "if-none-match": tag })).statusCode, 304);
  assert.equal(cache.stats().bytes, size);
});

test("a fractional render second preserves the same absolute short deadline for browser and edge", async (t) => {
  let now = 1_800_000_000_950;
  t.mock.method(Date, "now", () => now);
  const deadline = Math.floor(now / 1000) + 20;
  const { get } = await site(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({ entries: [] }, { headers: { "X-Accel-Expires": "@" + deadline } }));
  for (const seconds of [20, 15]) {
    const result = await get("/hot.data");
    assert.equal(result.headers["cache-control"], `public, max-age=${seconds}, s-maxage=${seconds}, must-revalidate`);
    assert.equal(result.headers["x-accel-expires"], "@" + deadline);
    now += 5_000;
  }
});

test("SSR prefresh swaps a hot result before expiry and never reuses an expired or withdrawn page", async (t) => {
  const { cache, get } = await site(t, 15);
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  let renders = 0;
  let gate = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async () => {
    const render = ++renders;
    if (render === 2 || render === 3) await gate.promise;
    return Response.json({ entries: [], render, padding: "x".repeat(2048) }, { headers: { "X-Accel-Expires": "@" + (now / 1000 + 20) } });
  });
  const key = "/hot.data";
  const first = await get(key, { "accept-encoding": "br" });
  await get(key);
  now += 16_000;
  assert.equal((await get(key)).headers.etag, first.headers.etag);
  await pollFor(() => renders === 2, "background render");
  gate.resolve();
  await pollFor(async () => (await get(key, { "accept-encoding": "br" })).headers.etag !== first.headers.etag, "replacement render");
  assert.ok(cache.stats().bytes > 2048 + 512, "refresh preserves pre-compressed representation");
  gate = Promise.withResolvers<void>();
  await get(key);
  now += 16_000;
  await get(key);
  await pollFor(() => renders === 3, "second refresh");
  now += 4_000;
  const current = await get(key);
  gate.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal((await get(key)).headers.etag, current.headers.etag);
  assert.equal(renders, 4);

  // A background prefresh invalidated mid-flight by withdrawal must never write back to cache.
  gate = Promise.withResolvers<void>();
  let holdNext = true;
  t.mock.method(globalThis, "fetch", async () => {
    const render = ++renders;
    if (holdNext) {
      holdNext = false;
      await gate.promise;
    }
    return Response.json({ entries: [], render, padding: "x".repeat(2048) }, { headers: { "X-Accel-Expires": "@" + (now / 1000 + 20) } });
  });
  await get(key);
  now += 16_000;
  await get(key);
  await pollFor(() => renders === 5, "third refresh started");
  cache.invalidate("lists");
  assert.equal(cache.stats().entries, 0);
  gate.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(cache.stats().entries, 0, "invalidated background prefresh must not repopulate cache");
});

test("invalidated upstream reads never authorize caching on any of the six page loaders", async (t) => {
  const { cache, get } = await site(t);
  for (const [page, endpoint, payload] of [
    ["/all", "/pool", { items: [], total: 0, page: 1, pageCount: 1 }],
    ["/hot", "/hot", { entries: [] }],
    ["/story/abc", "/stories/abc", { sourceCount: 0 }],
    ["/topics/abc", "/topics/abc", {}],
    ["/daily", "/reports/daily/latest-page", { index: [], report: null }],
    ["/changelog", "/changelog", { releases: [] }],
  ] as const) {
    let reads = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(new URL(url).pathname, "/api/site" + endpoint);
      return Response.json(payload, { headers: ++reads === 1 ? { "X-Accel-Expires": "0" } : { "Cache-Control": "private, no-store" } });
    });
    for (let read = 0; read < 2; read++) {
      const result = await get(page + ".data");
      assert.equal(result.statusCode, 200, page);
      assert.equal(result.headers["x-accel-expires"], "0", page);
      assert.doesNotMatch(String(result.headers["cache-control"]), /public/, page);
    }
    assert.equal(reads, 2);
    assert.equal(cache.stats().entries, 0);
  }
});

test("home search redirects preserve the original query while ordinary public pages share canonical keys", async (t) => {
  const { get } = await site(t);
  const query = "?ref=source&q=two%20words&tab=relevance";
  const redirect = await get("/" + query);
  assert.equal(redirect.statusCode, 302);
  assert.equal(redirect.headers.location, "/all" + query);
});

test("cold documents and cached 200/304 bot reads invoke requestAnswered directly in-process", { skip: !MODULES.length && "no module reports document reads" }, async (t) => {
  const recorded: Array<[string | undefined, string, number]> = [];
  installModules([{
    name: "capture-bot-reads",
    on: {
      requestAnswered(req, reply, pathname) {
        recorded.push([req.headers["user-agent"], pathname, reply.statusCode]);
      },
    },
  }]);
  t.after(() => installModules([]));
  const { get } = await site(t);
  const headers = { "user-agent": "Googlebot" };
  const first = await get("/terms", headers);
  await get("/terms", headers);
  await get("/terms", { ...headers, "if-none-match": String(first.headers.etag) });
  await get("/terms", { "user-agent": "browser" });
  // Cold miss, cached 200 hit, and cached 304 hit all fire requestAnswered in-process without HTTP batching.
  const botHits = recorded.filter(([ua]) => ua === "Googlebot");
  assert.deepEqual(botHits, [
    ["Googlebot", "/terms", 200],
    ["Googlebot", "/terms", 200],
    ["Googlebot", "/terms", 304],
  ]);
});

test("leaderboard loaders honor upstream cache deadlines, absorb random queries and evict topics on invalidation", { skip: !MODULES.some((m) => m.name === "leaderboard") && "no leaderboard module" }, async (t) => {
  const { cache, get } = await site(t);
  const boardPayload = { run: { generatedAt: "2026-11-01T00:00:00Z" }, models: {}, boards: [{ board: { key: "overall" }, entries: [], filterEntries: [], pending: [] }] };
  for (const [page, endpoint, payload] of [
    ["/leaderboard", "/leaderboard/boards", boardPayload],
    ["/leaderboard/foo", "/leaderboard/models/foo", { run: {}, model: { slug: "foo", name: "Foo" } }],
    ["/leaderboard/sources", "/leaderboard/sources", { run: {}, groups: [] }],
    ["/leaderboard/sources/s1", "/leaderboard/sources/s1", { run: {}, source: { key: "s1", name: "S1" }, rows: [] }],
    ["/leaderboard/rules", "/leaderboard/rules", { run: {}, domains: [] }],
  ] as const) {
    let reads = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(new URL(url).pathname, "/api/site" + endpoint);
      return Response.json(payload, { headers: ++reads === 1 ? { "X-Accel-Expires": "0" } : { "Cache-Control": "private, no-store" } });
    });
    for (let read = 0; read < 2; read++) {
      const result = await get(page + ".data");
      assert.equal(result.statusCode, 200, page);
      assert.equal(result.headers["x-accel-expires"], "0", page);
      assert.doesNotMatch(String(result.headers["cache-control"]), /public/, page);
    }
    assert.equal(reads, 2, page);
    assert.equal(cache.stats().entries, 0, page);
  }

  let reads = 0;
  const deadline = Math.floor(Date.now() / 1000) + 1800;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const pathname = new URL(url).pathname;
    reads++;
    if (pathname === "/api/site/topics/openai") return Response.json({}, { headers: { "X-Accel-Expires": "@" + deadline } });
    assert.equal(pathname, "/api/site/leaderboard/boards");
    return Response.json(boardPayload, { headers: { "X-Accel-Expires": "@" + deadline } });
  });
  const first = await get("/leaderboard.data");
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["x-accel-expires"], "@" + deadline);
  for (const query of ["?cb=1", "?cb=2&from=coding", "?utm_source=x"]) {
    const hit = await get("/leaderboard.data" + query);
    assert.equal(hit.statusCode, 200);
    assert.equal(hit.headers["x-accel-expires"], "@" + deadline);
  }
  assert.equal(reads, 1, "random query params on leaderboard share one cache entry");
  assert.equal((await get("/topics/openai.data")).statusCode, 200);
  assert.equal(cache.stats().entries, 2);
  cache.invalidate("leaderboard");
  assert.equal(cache.stats().entries, 0, "leaderboard invalidation evicts both leaderboard and topics");
});

test("non-canonical paths over raw HTTP never enter origin cache or bypass scope invalidation", async (t) => {
  const { app, cache } = await site(t);
  let version = "v1";
  const deadline = Math.floor(Date.now() / 1000) + 120;
  t.mock.method(globalThis, "fetch", async () => Response.json(
    { entries: [], version },
    { headers: { "X-Accel-Expires": "@" + deadline } },
  ));
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const port = Number(new URL(address).port);
  const rawGet = (reqPath: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: reqPath, method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });

  // Non-canonical aliases (.., ., %2e%2e) must never create cache entries or survive invalidation.
  for (const alias of ["/x/../hot.data", "/./hot.data", "/x/%2e%2e/hot.data"]) {
    const first = await rawGet(alias);
    assert.equal(first.status, 200, alias);
    assert.match(first.body, /"v1"/, alias);
  }
  assert.equal(cache.stats().entries, 0, "non-canonical paths must not enter origin cache");

  version = "v2";
  cache.invalidate("lists");
  const afterUpdate = await rawGet("/x/../hot.data");
  assert.equal(afterUpdate.status, 200);
  assert.match(afterUpdate.body, /"v2"/, "non-canonical alias must see post-invalidation content");
  assert.equal(cache.stats().entries, 0);

  // Canonical path still caches and evicts cleanly on scope invalidation.
  const canonical = await rawGet("/hot.data");
  assert.equal(canonical.status, 200);
  assert.equal(cache.stats().entries, 1);
  cache.invalidate("lists");
  assert.equal(cache.stats().entries, 0);
});

test("invalidated render with 1s remaining never returns 304 and cookie-bearing disconnect aborts upstream fetch", async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { app, cache, get } = await site(t);

  // 1. Capture ETag of a valid render, then start a second render invalidated mid-flight with 1s left.
  const first = await (async () => {
    t.mock.method(globalThis, "fetch", async () => Response.json(
      { entries: [], tag: "same" },
      { headers: { "X-Accel-Expires": "@" + (now / 1000 + 20) } },
    ));
    return get("/hot.data");
  })();
  const etag = String(first.headers.etag);
  assert.ok(etag.startsWith('W/"p-'));
  cache.invalidate("lists");

  const gate = Promise.withResolvers<void>();
  let entered = false;
  t.mock.method(globalThis, "fetch", async () => {
    entered = true;
    await gate.promise;
    return Response.json({ entries: [], tag: "same" }, { headers: { "X-Accel-Expires": "@" + (now / 1000 + 1) } });
  });
  const racedPromise = get("/hot.data", { "if-none-match": etag });
  await pollFor(() => entered, "raced 1s render entered");
  cache.invalidate("lists");
  gate.resolve();
  const raced = await racedPromise;
  assert.equal(raced.statusCode, 200, "invalidated 1s-remaining response must not answer 304");
  assert.equal(raced.headers["cache-control"], "private, no-store");
  assert.equal(raced.headers["x-accel-expires"], "0");

  // 2. Cookie-bearing GET aborts its in-flight fetch promptly when client disconnects before response finishes.
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const port = Number(new URL(address).port);
  let aborted = false;
  let fetchStarted = false;
  const hang = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    fetchStarted = true;
    init?.signal?.addEventListener("abort", () => { aborted = true; hang.resolve(); }, { once: true });
    await hang.promise;
    throw new DOMException("Aborted", "AbortError");
  });
  const req = httpRequest({ host: "127.0.0.1", port, path: "/hot.data", method: "GET", headers: { cookie: "aihot_reader=sess" } });
  req.on("error", () => {});
  req.end();
  await pollFor(() => fetchStarted, "cookie-bearing fetch started");
  req.destroy();
  await pollFor(() => aborted, "cookie-bearing disconnect aborted upstream fetch");
});
