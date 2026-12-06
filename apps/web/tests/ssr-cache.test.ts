// Verifies apps/web/server.ts pre-compressed SSR cache, fast 304, singleflight coalescing,
// SSE-driven instant invalidation, and automatic cache clearing when the SSE stream drops.
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import { after, before, test } from "node:test";
import { brotliDecompressSync } from "node:zlib";
import { pollFor } from "../../../tests/poll.ts";
import { startWebServer, type WebServer } from "./web-server.ts";

let web: WebServer;
let origin: string;
let contactQr = "/qr-v1.png";
let contactHits = 0;
let sseConnected = false;
let releaseContact: (() => void) | null = null;
const sseClients = new Set<ServerResponse>();

const api = createServer((req, res) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  if (url.pathname === "/api/internal/cache-events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "close",
    });
    res.write(": connected\n\nevent: ready\ndata: 1\n\n");
    sseClients.add(res);
    sseConnected = true;
    req.on("close", () => sseClients.delete(res));
    return;
  }
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/api/site/contact") {
    contactHits++;
    const finish = () => res.end(JSON.stringify({ wechatQr: contactQr, feishuQr: "/qr.png" }));
    if (releaseContact) {
      const wait = new Promise<void>((r) => {
        const prev = releaseContact!;
        releaseContact = () => { prev(); r(); };
      });
      void wait.then(finish);
      return;
    }
    return void finish();
  }
  if (url.pathname === "/api/site/meta") return void res.end(JSON.stringify({ changelogVersion: "fixture" }));
  res.statusCode = 404;
  res.end(JSON.stringify({ code: "not_found" }));
});

function rawGet(path: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const u = new URL(path, origin);
    const req = httpRequest({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

before(async () => {
  web = await startWebServer(api);
  origin = web.origin;
  await pollFor(async () => (sseConnected ? true : undefined), "web SSE connection to api");
  // Wait until the web process finishes processing `: connected` and activates pre-compressed caching.
  await pollFor(async () => {
    const probe = await rawGet("/terms", { "accept-encoding": "br" });
    return probe.headers["content-encoding"] === "br" ? true : undefined;
  }, "web SSR cache activated after SSE connect");
});

after(() => web.stop());

test("SSR cache coalesces concurrent requests, serves pre-compressed br and 304 without upstream calls, and evicts on SSE", async () => {
  const beforeHits = contactHits;
  let gateOpen = false;
  releaseContact = () => { gateOpen = true; };

  // 5 concurrent misses coalesce into 1 upstream contact fetch + 1 SSR render.
  const burstPromise = Promise.all(Array.from({ length: 5 }, () => rawGet("/about", { "accept-encoding": "br, gzip" })));
  await pollFor(async () => (contactHits - beforeHits >= 1 ? true : undefined), "leader reached contact API");
  const release = releaseContact;
  releaseContact = null;
  release();
  assert.equal(gateOpen, true);
  const burst = await burstPromise;
  assert.equal(contactHits - beforeHits, 1, "singleflight must render /about once");

  for (const res of burst) {
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-encoding"], "br");
    assert.equal(Number(res.headers["content-length"]), res.body.length);
    const html = brotliDecompressSync(res.body).toString("utf8");
    assert.match(html, /qr-v1\.png/);
  }
  const etag = String(burst[0]!.headers.etag);
  assert.match(etag, /^W\/"p-[0-9a-f]{16}"$/);

  // Subsequent 200 and 304 requests hit SSR memory cache with 0 upstream API calls.
  const cached = await rawGet("/about", { "accept-encoding": "br" });
  assert.equal(cached.status, 200);
  assert.equal(cached.headers["content-encoding"], "br");
  assert.equal(contactHits - beforeHits, 1);

  const notMod = await rawGet("/about", { "accept-encoding": "br", "if-none-match": etag });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.body.length, 0);
  assert.equal(notMod.headers.etag, etag);
  assert.equal(contactHits - beforeHits, 1);

  // SSE invalidation evicts /about immediately so updated content is visible right away.
  contactQr = "/qr-v2.png";
  for (const client of sseClients) client.write("data: all\n\n");
  const updated = await pollFor(async () => {
    const res = await rawGet("/about", { "accept-encoding": "br", "if-none-match": etag });
    return res.status === 200 ? res : undefined;
  }, "SSE invalidation refreshed /about");
  assert.notEqual(updated.headers.etag, etag);
  assert.match(brotliDecompressSync(updated.body).toString("utf8"), /qr-v2\.png/);
  assert.equal(contactHits - beforeHits, 2);

  // Mid-flight invalidation: a render racing with invalidation returns private, no-store to the leader,
  // while waiting followers re-render fresh content instead of receiving the pre-invalidation snapshot.
  const hitsBeforeRace = contactHits;
  let releaseRaceGate = () => {};
  releaseContact = () => { releaseRaceGate(); };
  contactQr = "/qr-v2-stale.png";
  // Evict /about first so the next request is a cold render.
  for (const client of sseClients) client.write("data: all\n\n");
  const leaderPromise = rawGet("/about", { "accept-encoding": "identity" });
  await pollFor(async () => (contactHits > hitsBeforeRace ? true : undefined), "raced SSR leader started");
  const followerPromise = rawGet("/about", { "accept-encoding": "identity" });
  contactQr = "/qr-v2-fresh.png";
  for (const client of sseClients) client.write("data: all\n\n");
  const releaseRace = releaseContact;
  releaseContact = null;
  releaseRace();
  const [leaderRes, followerRes] = await Promise.all([leaderPromise, followerPromise]);
  assert.equal(leaderRes.headers["cache-control"], "private, no-store");
  assert.match(followerRes.body.toString("utf8"), /qr-v2-fresh\.png/);

  // Upstream PG LISTEN pause event clears and disables SSR cache even while SSE heartbeats keep arriving.
  contactQr = "/qr-v3-paused.png";
  for (const client of sseClients) {
    client.write("event: paused\ndata: 1\n\n");
    client.write(": ping\n\n");
  }
  const afterPause = await pollFor(async () => {
    const res = await rawGet("/about", { "accept-encoding": "br" });
    const body = res.headers["content-encoding"] === "br"
      ? brotliDecompressSync(res.body).toString("utf8")
      : res.body.toString("utf8");
    return body.includes("qr-v3-paused.png") && !res.headers["content-encoding"] ? res : undefined;
  }, "paused SSE event disabled SSR cache despite heartbeat");
  assert.equal(afterPause.status, 200);

  // Re-activating with `ready` restores pre-compressed caching, and dropping the stream clears again.
  for (const client of sseClients) client.write("event: ready\ndata: 1\n\n");
  await pollFor(async () => {
    const res = await rawGet("/about", { "accept-encoding": "br" });
    return res.headers["content-encoding"] === "br" ? true : undefined;
  }, "ready SSE event restored SSR cache");

  contactQr = "/qr-v4.png";
  for (const client of sseClients) client.end();
  sseClients.clear();
  const afterDrop = await pollFor(async () => {
    const res = await rawGet("/about", { "accept-encoding": "identity" });
    const body = res.body.toString("utf8");
    return body.includes("qr-v4.png") ? res : undefined;
  }, "SSE drop cleared SSR cache");
  assert.equal(afterDrop.status, 200);
});
