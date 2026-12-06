import "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { request as httpRequest } from "node:http";
import Fastify from "fastify";
import {
  canonicalCachePath,
  parseCacheLifetime,
  rewriteCacheControl,
  selectContentEncoding,
  shouldEvictPath,
} from "@aihot/contracts/http-cache";
import { closeDb, sql } from "@aihot/backend/db";
import { notifyPublicCache } from "@aihot/backend/lib/cache-notify";
import { attachOriginCache } from "../apps/api/src/http/origin-cache.ts";
import { sendJsonWithEtag } from "../apps/api/src/http/respond.ts";
import { pollFor } from "./poll.ts";

after(closeDb);

test("http-cache pure helpers negotiate encoding, clamp remaining TTL without restarting browser deadline, and match canonical scopes", () => {
  assert.equal(selectContentEncoding("gzip, deflate, br"), "br");
  assert.equal(selectContentEncoding("gzip;q=1.0, br;q=0.5"), "gzip");
  assert.equal(selectContentEncoding("br;q=0, gzip"), "gzip");
  assert.equal(selectContentEncoding("identity"), null);
  assert.equal(selectContentEncoding(undefined), null);

  const now = 1_700_000_000_950;
  assert.equal(parseCacheLifetime("private, max-age=60", undefined, now), null);
  assert.equal(parseCacheLifetime("no-store", undefined, now), null);
  assert.equal(parseCacheLifetime("public, max-age=60", "0", now), null);

  const life = parseCacheLifetime("public, max-age=60, s-maxage=300, must-revalidate", `@${Math.floor(now / 1000) + 120}`, now);
  assert.ok(life);
  assert.equal(life.expiresAtMs, Math.floor(now / 1000) * 1000 + 120_000);
  assert.equal(life.browserExpiresAtMs, Math.floor(now / 1000) * 1000 + 60_000);
  // Same second (even at .950ms): cold response preserves exact remaining seconds (no off-by-one 59/119).
  assert.equal(rewriteCacheControl(life, now), "public, max-age=60, s-maxage=120, must-revalidate");
  // At +30s: shared remaining = 90s, browser remaining = 30s (never restarts to 60s).
  assert.equal(rewriteCacheControl(life, now + 30_000), "public, max-age=30, s-maxage=90, must-revalidate");
  // At +80s: shared remaining = 40s, browser deadline already passed -> max-age=0.
  assert.equal(rewriteCacheControl(life, now + 80_000), "public, max-age=0, s-maxage=40, must-revalidate");
  // At +120s: expired -> no-cache (never floored to 1s).
  assert.equal(rewriteCacheControl(life, now + 120_000), "no-cache");

  assert.equal(canonicalCachePath("/%68ot"), "/hot");
  assert.equal(shouldEvictPath("/%68ot", "lists"), true);
  assert.equal(shouldEvictPath("/items/%61bc", "article:abc"), true);
  assert.equal(shouldEvictPath("/items/abc", "article:abc"), true);
  assert.equal(shouldEvictPath("/items/xyz", "article:abc"), false);
  assert.equal(shouldEvictPath("/api/v1/items", "article:abc"), false);
  assert.equal(shouldEvictPath("/api/v1/items", "content-wide:abc"), true);
  assert.equal(shouldEvictPath("/leaderboard/gpt-5", "content-wide:abc"), false);
  assert.equal(shouldEvictPath("/leaderboard/gpt-5", "leaderboard"), true);
  assert.equal(shouldEvictPath("/codex-reset", "reset:codex"), true);
  assert.equal(shouldEvictPath("/claude-reset", "reset:codex"), false);
  assert.equal(shouldEvictPath("/daily/2026-10-01", "reports"), true);
  assert.equal(shouldEvictPath("/about", "all"), true);
});

test("origin cache pre-compresses, coalesces singleflight, short-circuits 304, handles mid-flight invalidation, PG LISTEN drops, and graceful close with active SSE", async () => {
  const app = Fastify({ logger: false });
  attachOriginCache(app);

  let onCloseRan = false;
  app.addHook("onClose", async () => {
    onCloseRan = true;
  });

  let hits = 0;
  let version = 1;
  let releaseGate!: () => void;
  let gate: Promise<void> | null = new Promise<void>((r) => { releaseGate = r; });

  app.get("/api/v1/items", async (req, reply) => {
    hits++;
    if (gate) await gate;
    const payload = { version, filler: "aihot-origin-cache-test-".repeat(120) };
    return sendJsonWithEtag(req, reply, payload, {
      etagPrefix: "test-items",
      cacheControl: "public, max-age=30, s-maxage=60, must-revalidate",
    });
  });

  app.get("/api/v1/private-only", async (req, reply) => {
    return sendJsonWithEtag(req, reply, { secret: version }, {
      etagPrefix: "priv",
      cacheControl: "private, max-age=60",
    });
  });

  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const sseScopes: string[] = [];
  const sseEvents: string[] = [];
  let sseReady = false;
  let sseEnded = false;
  const sseUrl = new URL("/api/internal/cache-events", address);
  const sseReq = httpRequest(
    { hostname: sseUrl.hostname, port: sseUrl.port, path: sseUrl.pathname, headers: { accept: "text/event-stream" } },
    (res) => {
      assert.equal(res.statusCode, 200);
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let evName = "message";
          const data: string[] = [];
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trim());
          }
          if (evName === "ready") {
            sseReady = true;
            sseEvents.push("ready");
          } else if (evName === "paused") {
            sseEvents.push("paused");
          } else if (data.length > 0) {
            sseScopes.push(data.join("\n"));
          }
        }
      });
      res.on("end", () => { sseEnded = true; });
      res.on("close", () => { sseEnded = true; });
    },
  );
  sseReq.end();
  await pollFor(async () => (sseReady ? true : undefined), "SSE stream ready");

  // External/proxied callers must never reach /api/internal/cache-events.
  const blocked = await app.inject({
    method: "GET",
    url: "/api/internal/cache-events",
    headers: { "x-forwarded-for": "203.0.113.5" },
  });
  assert.equal(blocked.statusCode, 404);

  // 6 concurrent misses (including one with a stale If-None-Match) coalesce into 1 handler execution.
  const burstPromise = Promise.all([
    app.inject({ method: "GET", url: "/api/v1/items", headers: { "accept-encoding": "br, gzip", "if-none-match": 'W/"stale"' } }),
    app.inject({ method: "GET", url: "/api/v1/items", headers: { "accept-encoding": "br" } }),
    app.inject({ method: "GET", url: "/api/v1/items", headers: { "accept-encoding": "gzip" } }),
    app.inject({ method: "GET", url: "/api/v1/items", headers: { "accept-encoding": "identity" } }),
    app.inject({ method: "GET", url: "/api/v1/items", headers: { "accept-encoding": "br" } }),
    app.inject({ method: "GET", url: "/api/v1/items", headers: { "accept-encoding": "gzip" } }),
  ]);
  await pollFor(async () => (hits === 1 ? true : undefined), "singleflight leader reached handler");
  gate = null;
  releaseGate();
  const burst = await burstPromise;
  assert.equal(hits, 1, "singleflight must run the route handler once");

  const [rBr1, rBr2, rGz, rRaw] = burst;
  assert.equal(rBr1!.statusCode, 200);
  assert.equal(rBr1!.headers["content-encoding"], "br");
  assert.equal(JSON.parse(brotliDecompressSync(rBr1!.rawPayload).toString("utf8")).version, 1);

  assert.equal(rBr2!.headers["content-encoding"], "br");
  assert.equal(rGz!.headers["content-encoding"], "gzip");
  assert.equal(JSON.parse(gunzipSync(rGz!.rawPayload).toString("utf8")).version, 1);

  assert.equal(rRaw!.headers["content-encoding"], undefined);
  assert.equal(JSON.parse(rRaw!.body).version, 1);

  const etag = String(rRaw!.headers.etag);
  assert.match(etag, /^W\/"test-items-/);

  // Matching If-None-Match short-circuits to 304 from memory without re-running the handler.
  const notMod = await app.inject({
    method: "GET",
    url: "/api/v1/items",
    headers: { "if-none-match": etag, "accept-encoding": "br" },
  });
  assert.equal(notMod.statusCode, 304);
  assert.equal(notMod.body, "");
  assert.equal(notMod.headers.etag, etag);
  assert.equal(hits, 1);

  // Both s-maxage and browser max-age strictly decrease over time without restarting TTL.
  await pollFor(async () => {
    const aged = await app.inject({ method: "GET", url: "/api/v1/items", headers: { "accept-encoding": "identity" } });
    assert.equal(aged.statusCode, 200);
    assert.equal(hits, 1);
    const cc = String(aged.headers["cache-control"]);
    const sMax = Number(/s-maxage=(\d+)/.exec(cc)?.[1] ?? 60);
    const bMax = Number(/(?:^|,)\s*max-age=(\d+)/.exec(cc)?.[1] ?? 30);
    return sMax < 60 && bMax < 30 ? { sMax, bMax } : undefined;
  }, "remaining s-maxage and max-age both tick down");

  // Private routes are never cached, yet still honor If-None-Match -> 304.
  const p1 = await app.inject({ method: "GET", url: "/api/v1/private-only" });
  assert.equal(p1.statusCode, 200);
  const p2 = await app.inject({ method: "GET", url: "/api/v1/private-only", headers: { "if-none-match": String(p1.headers.etag) } });
  assert.equal(p2.statusCode, 304);

  // PostgreSQL NOTIFY immediately evicts matching cache entries and broadcasts over SSE.
  version = 2;
  await notifyPublicCache("lists");
  await pollFor(async () => (sseScopes.includes("lists") ? true : undefined), "SSE invalidation broadcast");

  // Mid-flight invalidation: a leader racing with withdrawal returns private, no-store,
  // and waiting followers re-fetch fresh data instead of receiving the pre-withdrawal snapshot.
  let releaseRace!: () => void;
  gate = new Promise<void>((r) => { releaseRace = r; });
  const leaderPromise = app.inject({ method: "GET", url: "/api/v1/items", headers: { "accept-encoding": "identity" } });
  await pollFor(async () => (hits === 2 ? true : undefined), "raced leader entered handler");
  const followerPromise = app.inject({ method: "GET", url: "/api/v1/items", headers: { "accept-encoding": "identity" } });
  version = 3;
  const scopesBefore = sseScopes.length;
  await notifyPublicCache("lists");
  await pollFor(async () => (sseScopes.length > scopesBefore ? true : undefined), "mid-flight invalidation delivered");
  gate = null;
  releaseRace();
  const [leaderRes, followerRes] = await Promise.all([leaderPromise, followerPromise]);
  assert.equal(leaderRes.headers["cache-control"], "private, no-store", "raced leader must not be publicly cached");
  assert.equal(JSON.parse(followerRes.body).version, 3, "waiting follower must see fresh post-invalidation content");

  // Dropping the dedicated PG LISTEN backend pauses caching and broadcasts `paused`, then recovers with `ready`.
  const eventsBeforeDrop = sseEvents.length;
  await sql`
    SELECT pg_terminate_backend(pid)
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND pid <> pg_backend_pid()
      AND query ILIKE 'LISTEN %aihot_public_cache%'`;
  await pollFor(
    async () => (sseEvents.slice(eventsBeforeDrop).includes("paused") ? true : undefined),
    "SSE received paused on PG LISTEN drop",
  );
  await pollFor(
    async () => {
      const tail = sseEvents.slice(eventsBeforeDrop);
      const pausedAt = tail.indexOf("paused");
      return pausedAt >= 0 && tail.slice(pausedAt + 1).includes("ready") ? true : undefined;
    },
    "PG LISTEN reconnected and broadcast ready",
  );

  // Blocking #1 regression: app.close() must NOT hang while an SSE client stays connected,
  // and downstream onClose hooks (e.g. analytics flush) must still run.
  await app.close();
  assert.equal(onCloseRan, true, "onClose hooks must run promptly with an active SSE client");
  await pollFor(async () => (sseEnded ? true : undefined), "SSE client ended cleanly by preClose");
  sseReq.destroy();
});
