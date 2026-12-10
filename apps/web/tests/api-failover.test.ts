// Exercise the built web server with two interchangeable API instances and separate invalidation streams.
import assert from "node:assert/strict";
import { once } from "node:events";
import http, { createServer, type Server, type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import inject from "light-my-request";
import { pollFor } from "../../../tests/poll.ts";
import { SsrCache } from "../app/lib/ssr-cache.server.ts";
import { startWebServer } from "./web-server.ts";

function fixture(name: string) {
  const calls: string[] = [];
  const streams = new Set<ServerResponse>();
  const state = { qr: "/" + name + ".png", changelogStatus: 200 };
  const server = createServer((req, res) => {
    const path = req.url!;
    calls.push(path);
    if (path === "/api/internal/cache-events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: ready\ndata: 1\n\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return;
    }
    res.setHeader("content-type", "application/json");
    switch (path) {
      case "/api/site/contact": return res.end(JSON.stringify({ wechatQr: state.qr, feishuQr: null }));
      case "/api/site/changelog":
        res.statusCode = state.changelogStatus;
        return res.end(JSON.stringify({ latestVersion: name, releases: [] }));
      case "/api/site/meta": return res.end(JSON.stringify({ changelogVersion: name }));
      case "/api/admin/page-access":
      case "/api/v1/probe": return res.end(JSON.stringify({ name }));
      default: res.statusCode = 404; res.end("{}");
    }
  });
  return { server, calls, streams, state };
}

async function stopApi(server: Server) {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

test("SSR, proxy and cache invalidations stay available when the preferred API stops", async (t) => {
  const primary = fixture("primary");
  const fallback = fixture("fallback");
  fallback.server.listen(0, "127.0.0.1");
  await once(fallback.server, "listening");
  const fallbackOrigin = `http://127.0.0.1:${(fallback.server.address() as AddressInfo).port}`;
  const web = await startWebServer(primary.server, { API_FALLBACK_URL: fallbackOrigin }).catch(async error => {
    await stopApi(fallback.server);
    throw error;
  });
  t.after(async () => { await web.stop(); await stopApi(fallback.server); });
  const about = async (headers: Record<string, string> = {}) => {
    const res = await fetch(web.origin + "/about", { headers: { "accept-encoding": "br", ...headers } });
    assert.equal(res.status, 200);
    return { html: await res.text(), encoding: res.headers.get("content-encoding") };
  };

  await pollFor(() => primary.streams.size, "primary SSE connection");
  await pollFor(async () => {
    const page = await about();
    assert.ok(page.html.includes(primary.state.qr));
    return page.encoding === "br";
  }, "compressed primary page");
  assert.ok(primary.calls.includes("/api/site/contact"));
  assert.deepEqual(await (await fetch(web.origin + "/api/v1/probe")).json(), { name: "primary" });
  for (const [upstream, page] of [[500, 503], [404, 404]]) {
    primary.state.changelogStatus = upstream;
    const res = await fetch(web.origin + "/changelog");
    assert.equal(res.status, page);
    await res.text();
  }
  assert.deepEqual(fallback.calls, [], "HTTP errors must not trigger failover");

  await stopApi(primary.server);
  // Bypass the existing public page so the first render must read the surviving API.
  assert.ok((await about({ cookie: "test=1" })).html.includes(fallback.state.qr));
  // A new write must use the failure the built loader just observed, without needing a retry.
  const write = await fetch(web.origin + "/api/v1/probe", { method: "POST", body: "write once" });
  assert.equal(write.status, 200);
  assert.deepEqual(await write.json(), { name: "fallback" });
  const probe = await fetch(web.origin + "/api/v1/probe");
  assert.equal(probe.status, 200);
  assert.deepEqual(await probe.json(), { name: "fallback" });
  await pollFor(() => fallback.streams.size, "fallback SSE connection");
  await pollFor(async () => {
    const page = await about();
    return page.encoding === "br" && page.html.includes(fallback.state.qr);
  }, "compressed fallback page");
  fallback.state.qr = "/fallback-updated.png";
  assert.ok(!(await about()).html.includes(fallback.state.qr), "old content is still cached");
  for (const stream of fallback.streams) stream.write("data: all\n\n");
  await pollFor(async () => {
    const page = await about();
    return page.encoding === "br" && page.html.includes(fallback.state.qr);
  }, "fallback invalidation evicts the cached page");
});

test("SSE rotates on non-200 or connection failure and backs off only after both have failed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hosts: string[] = [];
  const mock = t.mock.method(http, "request", (opts: { hostname: string }, opened: (res: PassThrough) => void) => {
    hosts.push(opts.hostname);
    const req = new PassThrough();
    queueMicrotask(() => {
      if (opts.hostname === "first.test") opened(Object.assign(new PassThrough(), { statusCode: 503 }));
      else req.emit("error", new Error("connection refused"));
    });
    return req;
  });
  syncBuiltinESMExports();
  const cache = new SsrCache(["http://first.test", "http://second.test"]);
  t.after(() => { cache.stop(); mock.mock.restore(); syncBuiltinESMExports(); });
  cache.start();
  for (const [i, delay] of [100, 500, 100, 1000].entries()) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(delay - 1);
    assert.equal(hosts.length, i + 1);
    t.mock.timers.tick(1);
  }
  assert.deepEqual(hosts, ["first.test", "second.test", "first.test", "second.test", "first.test"]);
});

test("read failover, authenticated reads and at-most-once read counts", async (t) => {
  const primary = "http://primary.test";
  const fallback = "http://fallback.test";
  const originalEnv = process.env;
  process.env = { ...originalEnv, API_BASE_URL: primary, API_FALLBACK_URL: " " + fallback + " " };
  const [api, { createWebServer }] = await Promise.all([
    import("../app/lib/api.server.ts"), import("../server.ts"),
  ]).finally(() => { process.env = originalEnv; });
  const { adminPageAccess, grayGet } = await import("../app/lib/admin.server.ts");
  const { enqueueDocumentRead, flushDocumentReads } = await import("../app/lib/bot-reads.server.ts");
  assert.deepEqual(api.API_UPSTREAMS, [primary, fallback]);
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  t.beforeEach(() => { now += 5_000; });
  const refused = Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
  const reset = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });

  await t.test("each read attempt has its own timeout; cooling upstreams remain reachable", async (t) => {
    const attempts: string[] = [];
    const signals: AbortSignal[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      attempts.push(url);
      signals.push(init.signal!);
      if (url.startsWith(primary)) throw new DOMException("timed out", "TimeoutError");
      return new Response(null, { status: 503 });
    });
    const res = await api.fetchApi("/read", { method: "HEAD", timeoutMs: 100 });
    assert.deepEqual(attempts, [primary + "/read", fallback + "/read"]);
    assert.notEqual(signals[0], signals[1]);
    assert.equal(res.status, 503);
    assert.equal(api.preferredApiBaseUrl(), fallback);
    api.markApiUnhealthy(fallback);
    assert.deepEqual(api.orderedApiUpstreams(), [primary, fallback]);
    assert.equal((await api.fetchApi("/read", { timeoutMs: 100 })).status, 503);
    assert.deepEqual(api.orderedApiUpstreams(now + 5_000), [primary, fallback]);
  });

  await t.test("caller cancellation before or during a read never retries or marks the API unhealthy", async (t) => {
    const controller = new AbortController();
    const fetch = t.mock.method(globalThis, "fetch", async () => {
      controller.abort();
      throw reset;
    });
    const read = () => api.fetchApi("/read", { signal: controller.signal, timeoutMs: 100 });
    await assert.rejects(read, { name: "AbortError" });
    await assert.rejects(read, { name: "AbortError" });
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(api.preferredApiBaseUrl(), primary);
  });

  await t.test("the proxy retries a bodyless read before headers and never replays a streamed write", async (t) => {
    const { server } = createWebServer();
    const hosts: string[] = [];
    let status: number | undefined;
    const mock = t.mock.method(http, "request", (opts: { hostname: string }, opened: (response: PassThrough) => void) => {
      hosts.push(opts.hostname);
      const outgoing = Object.assign(new PassThrough(), { setTimeout() {} });
      outgoing.once("finish", () => {
        if (!status && opts.hostname === "primary.test") { outgoing.emit("error", reset); return; }
        const response = Object.assign(new PassThrough(), { headers: {}, statusCode: status ?? 200 });
        opened(response);
        response.end(opts.hostname);
      });
      return outgoing;
    });
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    t.mock.method(console, "error", () => {});
    const proxy = (method: "GET" | "HEAD" | "POST", payload?: string) =>
      inject((req, res) => server.emit("request", req, res), { method, url: "/api/v1/probe", payload });
    for (const method of ["GET", "HEAD"] as const) {
      assert.equal((await proxy(method)).statusCode, 200);
      assert.deepEqual(hosts.splice(0), ["primary.test", "fallback.test"]);
      now += 5_000;
    }
    status = 500;
    assert.equal((await proxy("GET")).statusCode, 500);
    assert.deepEqual(hosts.splice(0), ["primary.test"]);
    status = undefined;
    assert.equal((await proxy("POST", "write once")).statusCode, 502);
    assert.deepEqual(hosts.splice(0), ["primary.test"]);
    assert.equal((await proxy("POST", "next write")).statusCode, 200);
    assert.deepEqual(hosts.splice(0), ["fallback.test"]);

    now += 5_000;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url.startsWith(primary)) throw refused;
      return Response.json({ latestVersion: "from-sibling", releases: [] });
    });
    const page = await inject((req, res) => server.emit("request", req, res), { url: "/changelog" });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /from-sibling/);
    assert.equal((await proxy("POST", "after loader failover")).statusCode, 200);
    assert.deepEqual(hosts, ["fallback.test"], "the proxy sees the built loader's cooldown");
  });

  await t.test("private page reads preserve cookies, fail over on transport errors and respect HTTP refusals", async (t) => {
    const request = new Request("http://web.test/admin/expiry", { headers: { cookie: "session=test", "user-agent": "test-reader" } });
    const accessPath = "/api/admin/page-access";
    const previewPath = "/api/admin/preview";
    const dataPath = "/api/preview/example";
    const calls: string[] = [];
    let status = 200;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      calls.push(url);
      assert.equal(new Headers(init.headers).get("cookie"), "session=test");
      assert.equal(new Headers(init.headers).get("user-agent"), "test-reader");
      if (status === 200 && url.startsWith(primary)) throw refused;
      return Response.json({ name: "reader" }, { status });
    });
    assert.deepEqual(await adminPageAccess(request), { name: "reader" });
    now += 5_000;
    assert.deepEqual(await grayGet(request, dataPath), { name: "reader" });
    assert.deepEqual(calls, [primary + accessPath, fallback + accessPath, primary + previewPath, fallback + previewPath, fallback + dataPath]);
    now += 5_000;
    for (status of [401, 404, 500]) {
      calls.length = 0;
      await assert.rejects(adminPageAccess(request));
      await assert.rejects(grayGet(request, dataPath));
      assert.deepEqual(calls, [primary + accessPath, primary + previewPath]);
    }
  });

  await t.test("only a refused connection permits replay of a counted batch", async (t) => {
    const aggregate = new TypeError("fetch failed", { cause: new AggregateError([refused, refused]) });
    assert.ok(api.isConnectRefused(refused));
    assert.ok(api.isConnectRefused(new TypeError("fetch failed", { cause: refused })));
    assert.ok(api.isConnectRefused(aggregate));
    assert.ok(!api.isConnectRefused(new AggregateError([refused, reset])));
    const calls: string[] = [];
    const bodies: string[] = [];
    const logs = t.mock.method(console, "error", () => {});
    let failure: Error | undefined = aggregate;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      calls.push(new URL(url).origin);
      bodies.push(String(init.body));
      assert.equal(init.redirect, "manual", "redirects must not replay this POST");
      if (url.startsWith(primary)) {
        if (failure) throw failure;
        return new Response(null, { status: 500 });
      }
      return new Response(null, { status: 204 });
    });
    enqueueDocumentRead({}, 200);
    enqueueDocumentRead({}, 200);
    await flushDocumentReads();
    assert.deepEqual(calls, [primary, fallback]);
    assert.equal(bodies[0], bodies[1]);
    assert.equal(JSON.parse(bodies[1]!).items[0].count, 2);
    assert.equal(logs.mock.callCount(), 0);
    assert.equal(api.preferredApiBaseUrl(), fallback);
    now += 5_000;
    for (failure of [reset, undefined]) {
      calls.length = 0;
      enqueueDocumentRead({}, 200);
      await flushDocumentReads();
      await flushDocumentReads();
      assert.deepEqual(calls, [primary]);
    }
    assert.equal(logs.mock.callCount(), 2);
  });
});
