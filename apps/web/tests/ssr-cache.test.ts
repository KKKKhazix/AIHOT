// Verifies unified Fastify origin-cache + embedded Web SSR: pre-compressed Brotli, fast 304,
// singleflight coalescing, instant in-process invalidation, mid-flight race safety, and pause/resume.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { brotliDecompressSync } from "node:zlib";
import { pollFor } from "../../../tests/poll.ts";
import { createMergedTestApp } from "./web-server.ts";

let contactQr = "/qr-v1.png";
let contactHits = 0;
let contactGate: Promise<void> | null = null;
let app!: Awaited<ReturnType<typeof createMergedTestApp>>["app"];
let originCache!: NonNullable<Awaited<ReturnType<typeof createMergedTestApp>>["originCache"]>;

before(async () => {
  const created = await createMergedTestApp({
    originCache: { listenDb: false },
    web: {
      apiTransport: async (reqPath) => {
        const url = new URL(reqPath, "http://api.local");
        if (url.pathname === "/api/site/contact") {
          contactHits++;
          const wechatQr = contactQr;
          if (contactGate) await contactGate;
          return Response.json({ wechatQr, feishuQr: "/qr.png" });
        }
        if (url.pathname === "/api/site/meta") return Response.json({ changelogVersion: "fixture" });
        return Response.json({ code: "not_found" }, { status: 404 });
      },
    },
  });
  app = created.app;
  originCache = created.originCache!;
});

after(() => app?.close());

test("unified origin cache coalesces SSR misses, serves pre-compressed br and 304 without loader calls, and evicts synchronously", async () => {
  const beforeHits = contactHits;
  const burstGate = Promise.withResolvers<void>();
  contactGate = burstGate.promise;

  // 5 concurrent misses coalesce into 1 in-process loader call + 1 SSR render.
  const burstPromise = Promise.all(
    Array.from({ length: 5 }, () => app.inject({ method: "GET", url: "/about", headers: { "accept-encoding": "br, gzip" } })),
  );
  try {
    await pollFor(() => contactHits > beforeHits, "leader reached contact loader");
  } finally {
    contactGate = null;
    burstGate.resolve();
  }
  const burst = await burstPromise;
  assert.equal(contactHits - beforeHits, 1, "singleflight must render /about once");

  for (const res of burst) {
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-encoding"], "br");
    assert.equal(Number(res.headers["content-length"]), res.rawPayload.length);
    const html = brotliDecompressSync(res.rawPayload).toString("utf8");
    assert.match(html, /qr-v1\.png/);
  }
  const etag = String(burst[0]!.headers.etag);
  assert.match(etag, /^W\/"p-[0-9a-f]{16}"$/);

  // Subsequent 200 and 304 requests hit memory cache with 0 loader calls.
  const cached = await app.inject({ method: "GET", url: "/about", headers: { "accept-encoding": "br" } });
  assert.equal(cached.statusCode, 200);
  assert.equal(cached.headers["content-encoding"], "br");
  assert.equal(contactHits - beforeHits, 1);

  const notMod = await app.inject({ method: "GET", url: "/about", headers: { "accept-encoding": "br", "if-none-match": etag } });
  assert.equal(notMod.statusCode, 304);
  assert.equal(notMod.rawPayload.length, 0);
  assert.equal(notMod.headers.etag, etag);
  assert.equal(contactHits - beforeHits, 1);

  // In-process invalidation evicts /about immediately.
  contactQr = "/qr-v2.png";
  originCache.invalidate("all");
  const updated = await app.inject({ method: "GET", url: "/about", headers: { "accept-encoding": "br", "if-none-match": etag } });
  assert.equal(updated.statusCode, 200);
  assert.notEqual(updated.headers.etag, etag);
  assert.match(brotliDecompressSync(updated.rawPayload).toString("utf8"), /qr-v2\.png/);
  assert.equal(contactHits - beforeHits, 2);

  // Mid-flight invalidation: a render racing with invalidation returns private, no-store to the leader,
  // while waiting followers re-render fresh content instead of receiving the pre-invalidation snapshot.
  originCache.invalidate("all");
  const hitsBeforeRace = contactHits;
  const raceGate = Promise.withResolvers<void>();
  contactGate = raceGate.promise;
  contactQr = "/qr-v2-stale.png";
  const leaderPromise = app.inject({ method: "GET", url: "/about", headers: { "accept-encoding": "identity" } });
  let followerPromise: Promise<Awaited<ReturnType<typeof app.inject>>>;
  try {
    await pollFor(() => contactHits > hitsBeforeRace, "raced SSR leader started");
    followerPromise = app.inject({ method: "GET", url: "/about", headers: { "accept-encoding": "identity" } });
    contactQr = "/qr-v2-fresh.png";
    originCache.invalidate("all");
  } finally {
    contactGate = null;
    raceGate.resolve();
  }
  const [leaderRes, followerRes] = await Promise.all([leaderPromise, followerPromise]);
  assert.equal(leaderRes.headers["cache-control"], "private, no-store");
  assert.match(leaderRes.body, /qr-v2-stale\.png/);
  assert.match(followerRes.body, /qr-v2-fresh\.png/);

  // Pausing cache (e.g., PG LISTEN disconnect) clears and disables non-fail-open SSR caching immediately.
  contactQr = "/qr-v3-paused.png";
  originCache.setActive(false);
  const afterPause = await app.inject({ method: "GET", url: "/about", headers: { "accept-encoding": "br" } });
  assert.equal(afterPause.statusCode, 200);
  assert.equal(afterPause.headers["content-encoding"], undefined);
  assert.match(afterPause.body, /qr-v3-paused\.png/);

  // Re-activating restores pre-compressed caching.
  originCache.setActive(true);
  const restored = await app.inject({ method: "GET", url: "/about", headers: { "accept-encoding": "br" } });
  assert.equal(restored.statusCode, 200);
  assert.equal(restored.headers["content-encoding"], "br");
});
