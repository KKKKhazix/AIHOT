// In-process HTTP through the built router. Only the upstream API and its SSE connection are fixtures.
import assert from "node:assert/strict";
import http from "node:http";
import { PassThrough } from "node:stream";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import inject from "light-my-request";
import { MODULES } from "@aihot/site/modules";
import { pollFor } from "../../../tests/poll.ts";
import { createWebServer } from "../server.ts";
import { SsrCache } from "../app/lib/ssr-cache.server.ts";
import { enqueueDocumentRead, flushDocumentReads } from "../app/lib/bot-reads.server.ts";
import { proxyToApi } from "../app/lib/api-proxy.server.ts";

function connect(t: TestContext, cache: SsrCache) {
  let connections = 0;
  const response = Object.assign(new PassThrough(), { statusCode: 200 });
  const request = new PassThrough();
  const mock = t.mock.method(http, "request", (_options: unknown, opened: (res: typeof response) => void) => {
    connections++;
    queueMicrotask(() => opened(response));
    return request;
  });
  syncBuiltinESMExports();
  t.after(() => {
    cache.stop();
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  cache.start();
  response.write("event: ready\ndata: 1\n\n");
  return { response, request, connections: () => connections };
}

async function site(t: TestContext) {
  const { server, cache } = createWebServer();
  const stream = connect(t, cache);
  await pollFor(() => cache.isConnected(), "SSE ready");
  const get = (url: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    inject((req, res) => server.emit("request", req, res), { url, headers, signal });
  return { cache, get, ...stream };
}

test("SSR keeps unrelated renders public, coalesces invalidated followers and finishes after a reader disconnects", async (t) => {
  const { cache, get, response } = await site(t);
  const calls = new Map<string, number>();
  const gate = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    calls.set(path, 1 + (calls.get(path) ?? 0));
    await gate.promise;
    return Response.json(path.endsWith("/hot") ? { entries: [] } : {});
  });
  const unrelated = get("/about.data");
  const leader = get("/hot.data");
  const followers = Array.from({ length: 8 }, () => get("/hot.data?ref=share"));
  await pollFor(() => calls.has("/api/site/contact") && calls.has("/api/site/hot"), "held renders");
  response.write("data: lists\n\n");
  gate.resolve();
  assert.equal((await leader).headers["cache-control"], "private, no-store");
  assert.match(String((await unrelated).headers["cache-control"]), /^public/);
  for (const answer of await Promise.all(followers)) assert.match(String(answer.headers["cache-control"]), /^public/);
  assert.equal((await get("/about.data?utm_source=x")).statusCode, 200);
  assert.equal(calls.get("/api/site/contact"), 1);
  assert.equal(calls.get("/api/site/hot"), 2);

  cache.store.invalidate("lists");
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
  const path = "/hot.data";
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    reads.push(new URL(url).pathname);
    return Response.json({ entries: [], marker: "hot-route-fixture" });
  });

  for (const host of ["a.com?x=", "[invalid"]) {
    cache.store.invalidate("all");
    reads.length = 0;
    const first = await get(path, { host });
    assert.equal(first.statusCode, 200, host);
    assert.match(first.body, /hot-route-fixture/);
    assert.ok(cache.getFresh(path));
    const hit = await get(path, { host: "localhost" });
    assert.equal(hit.statusCode, 200);
    assert.equal(hit.body, first.body);
    assert.deepEqual(reads, ["/api/site/hot"]);
  }

  cache.store.invalidate("all");
  const unshared = await get(path, { host: "[invalid", cookie: "theme=dark" });
  assert.equal(unshared.statusCode, 200);
  assert.match(unshared.body, /hot-route-fixture/);
  assert.equal(cache.getFresh(path), null);
});

test("SSR lazily stores exactly the requested encoding and checks validators before compression", async (t) => {
  const { cache, get } = await site(t);
  const first = await get("/terms", { "accept-encoding": "identity" });
  assert.equal(first.statusCode, 200);
  const entry = cache.getFresh("/terms")!;
  assert.equal(entry.br, null);
  assert.equal(entry.gzip, null);
  const size = cache.store.bytes;
  const tag = String(first.headers.etag);
  assert.equal((await get("/terms", { "if-none-match": tag, "accept-encoding": "br" })).statusCode, 304);
  assert.equal(cache.store.bytes, size);
  const br = await get("/terms", { "accept-encoding": "br" });
  assert.equal(br.headers["content-encoding"], "br");
  assert.equal(entry.gzip, null);
  const gz = await Promise.all(Array.from({ length: 6 }, () => get("/terms", { "accept-encoding": "gzip" })));
  assert.ok(gz.every((res) => res.headers["content-encoding"] === "gzip"));
  assert.equal(cache.store.bytes, size + br.rawPayload.length + gz[0]!.rawPayload.length);
  cache.store.invalidate("all");
  assert.equal((await get("/terms", { "accept-encoding": "gzip", "if-none-match": tag })).statusCode, 304);
  assert.equal(cache.store.bytes, size);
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
  const { cache, get } = await site(t);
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
  await pollFor(() => cache.getFresh(key)?.etag !== first.headers.etag, "replacement render");
  assert.ok(cache.getFresh(key)?.br);
  gate = Promise.withResolvers<void>();
  await get(key);
  now += 16_000;
  await get(key);
  await pollFor(() => renders === 3, "second refresh");
  now += 4_000;
  assert.equal(cache.getFresh(key), null);
  const current = await get(key);
  gate.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal((await get(key)).headers.etag, current.headers.etag);
  assert.equal(renders, 4);
});

test("SSE heartbeat extends the idle deadline; a silent stream clears the cache and reconnects", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cache = new SsrCache("http://localhost", { idleTimeoutMs: 300 });
  const stream = connect(t, cache);
  await new Promise((r) => setImmediate(r));
  assert.ok(cache.isConnected());
  cache.store.begin("/test", "/test");
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(125);
    stream.response.write(": ping\n\n");
    assert.ok(cache.isConnected());
  }
  t.mock.timers.tick(299);
  assert.ok(cache.isConnected());
  t.mock.timers.tick(1);
  assert.equal(stream.request.destroyed, true);
  assert.equal(cache.isConnected(), false);
  assert.equal(cache.store.inflight.size, 0);
  t.mock.timers.tick(500);
  assert.equal(stream.connections(), 2);
  cache.stop();
  await new Promise((r) => setImmediate(r));
  assert.equal(stream.connections(), 2);
});

test("stream errors after proxy headers destroy the client response and never send a second status", async (t) => {
  const upstream = Object.assign(new PassThrough(), { setTimeout: () => {} });
  const body = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
  const mock = t.mock.method(http, "request", (_opts: unknown, opened: (response: typeof body) => void) => {
    queueMicrotask(() => opened(body));
    return upstream;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const req = Object.assign(new PassThrough(), { url: "/api/site/test", method: "GET", headers: {}, complete: true });
  const res = new http.ServerResponse(req as unknown as http.IncomingMessage);
  proxyToApi(req as unknown as http.IncomingMessage, res);
  await new Promise((r) => setImmediate(r));
  assert.ok(res.headersSent);
  upstream.emit("error", new Error("stream reset"));
  assert.equal(res.destroyed, true);
  assert.equal(res.statusCode, 200);
});

test("SSR bot reads group by reader, path and final status and post one counted batch", async (t) => {
  const sent: Array<{ url: string; method: string; items: unknown[] }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push({ url: new URL(url).pathname, method: init.method!, items: JSON.parse(String(init.body)).items });
    return new Response(null, { status: 204 });
  });
  const headers = { "x-aihot-client-ua": "Googlebot", "x-aihot-client-path": "/hot" };
  enqueueDocumentRead(headers, 200);
  enqueueDocumentRead(headers, 304);
  enqueueDocumentRead(headers, 200);
  assert.equal(sent.length, 0);
  await flushDocumentReads();
  assert.deepEqual(sent, [{ url: "/api/internal/bot-reads", method: "POST", items: [
    { headers, status: 200, count: 2 }, { headers, status: 304, count: 1 },
  ] }]);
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
    assert.equal(cache.getFresh(page + ".data"), null);
  }
});

test("home search redirects preserve the original query while ordinary public pages share canonical keys", async (t) => {
  const { get } = await site(t);
  const query = "?ref=source&q=two%20words&tab=relevance";
  const redirect = await get("/" + query);
  assert.equal(redirect.statusCode, 302);
  assert.equal(redirect.headers.location, "/all" + query);
});

test("cold documents and cached 200/304 bot reads reach the same 15-second batch", { skip: !MODULES.length && "no module reports document reads" }, async (t) => {
  const { get } = await site(t);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const posts: Array<{ headers: Record<string, string>; status: number; count: number }[]> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, "/api/internal/bot-reads");
    posts.push(JSON.parse(String(init.body)).items);
    return new Response(null, { status: 204 });
  });
  const headers = { "user-agent": "Googlebot" };
  const first = await get("/terms", headers);
  await get("/terms", headers);
  await get("/terms", { ...headers, "if-none-match": String(first.headers.etag) });
  await get("/terms", { "user-agent": "browser" });
  assert.equal(posts.length, 0);
  t.mock.timers.tick(15_000);
  await pollFor(() => posts.length === 1, "one batched POST");
  assert.deepEqual(posts[0]!.map((item) => [item.headers["x-aihot-client-ua"], item.headers["x-aihot-client-path"], item.status, item.count]),
    [["Googlebot", "/terms", 200, 2], ["Googlebot", "/terms", 304, 1]]);
});

test("leaderboard loaders honor upstream cache deadlines, absorb random queries and evict topics on SSE", { skip: !MODULES.some((m) => m.name === "leaderboard") && "no leaderboard module" }, async (t) => {
  const { cache, get, response } = await site(t);
  const boardPayload = { run: {}, models: {}, boards: [{ board: { key: "overall" }, entries: [], filterEntries: [], pending: [] }] };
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
    assert.equal(cache.getFresh(page + ".data"), null, page);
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
  assert.equal(reads, 1, "random query params on leaderboard share one SSR cache entry");
  assert.equal((await get("/topics/openai.data")).statusCode, 200);
  assert.ok(cache.getFresh("/leaderboard.data"));
  assert.ok(cache.getFresh("/topics/openai.data"));
  response.write("data: leaderboard\n\n");
  await pollFor(() => cache.getFresh("/leaderboard.data") === null && cache.getFresh("/topics/openai.data") === null, "leaderboard SSE evicts leaderboard and topics");
});
