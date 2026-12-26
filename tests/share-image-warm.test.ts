// Failure cases: warming depends on a removed HTTP listener; the worker and API create different
// card bytes; a correction reuses an old card; withdrawal bypasses visibility through a cached image;
// a render/cache failure interrupts the best-effort preparation step.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import sharp from "sharp";
import { CATEGORY_KEYS } from "@aihot/contracts/taxonomy";

const directory = await mkdtemp(path.join(os.tmpdir(), "share-image-warm-"));
process.env.AIHOT_DATA_DIR = directory;
const { sql, closeDb } = await import("@aihot/backend/db");
const { stopBoss } = await import("@aihot/backend/jobs/queue");
const { upsertMaterial } = await import("@aihot/backend/content/materials");
const { publishArticle } = await import("@aihot/backend/publication/publish");
const { warmShareImage } = await import("@aihot/backend/jobs/media");
const { buildApp } = await import("../apps/api/src/app.ts");
const app = await buildApp();
after(async () => { await app.close(); await stopBoss(); await closeDb(); await rm(directory, { recursive: true, force: true }); });

test("the worker warms the API's current public PNG without an HTTP server", async () => {
  const source = `share-warm-${tag()}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext)
    VALUES (${source}, 'Share fixture', 'rss', 'T1', 'editorial', true, true)`;
  const { articleId } = await upsertMaterial({ sourceId: source, url: `https://example.org/${source}`, title: "Share fixture",
    bodyText: "A public article with a prepared share card.", bodyHtml: "<p>A public article.</p>", bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 60_000) });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, reason_zh, score, selected)
    VALUES (${articleId}, 1, 'rule', 'pass', ${CATEGORY_KEYS[0]!}, '分享图预热验证', 'API 与 worker 复用同一份图片', 'fixture', 90, true)`;
  await publishArticle(articleId, { releasedAt: new Date(Date.now() - 60_000) });
  // There is no serving process here: an implementation that asks one for the card returns false.
  assert.equal(await warmShareImage(articleId), true, "a prepared public card must not depend on a serving process");

  const cache = path.join(directory, "ogcache");
  const buckets = await readdir(cache);
  assert.equal(buckets.length, 1);
  assert.match(buckets[0]!, /^[0-9a-f]{2}$/, "ogcache writes into two-character hash subdirectories");
  const files = await readdir(path.join(cache, buckets[0]!));
  assert.equal(files.length, 1);
  assert.ok(files[0]!.startsWith(buckets[0]!) && files[0]!.endsWith(".png"));
  const file = path.join(cache, buckets[0]!, files[0]!);
  const png = await readFile(file);
  const metadata = await sharp(png).metadata();
  assert.deepEqual([metadata.format, metadata.width, metadata.height], ["png", 1200, 630]);
  const response = await app.inject(`/og/items/${articleId}.png`);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.rawPayload, png);
  assert.equal(response.headers["cache-control"], "public, max-age=300, s-maxage=3600, must-revalidate");

  // The reverse proxy can serve cached bytes only after the same visibility and ETag checks.
  const previousAccel = process.env.MEDIA_ACCEL_REDIRECT;
  const posterUrl = `/og/posters/${articleId}.png`;
  const local = { remoteAddress: "127.0.0.1", headers: { "x-aihot-accel": "1" } };
  try {
    process.env.MEDIA_ACCEL_REDIRECT = "1";
    const warm = await app.inject({ ...local, url: `/og/items/${articleId}.png` });
    assert.equal(warm.headers["x-accel-redirect"], `/_internal_ogcache/${buckets[0]}/${files[0]}`);
    assert.equal(warm.headers.etag, response.headers.etag);
    const cold = await Promise.all(Array.from({ length: 4 }, () => app.inject({ ...local, url: posterUrl })));
    const redirect = String(cold[0]!.headers["x-accel-redirect"]);
    assert.match(redirect, /^\/_internal_ogcache\/([a-f0-9]{2})\/poster-\1[a-f0-9]{22}\.png$/);
    for (const result of cold) {
      assert.equal(result.statusCode, 200);
      assert.equal(result.headers["x-accel-redirect"], redirect);
      assert.equal(result.rawPayload.length, 0);
    }
    const direct = await app.inject({ ...local, remoteAddress: "192.0.2.2", url: posterUrl });
    assert.equal(direct.headers["x-accel-redirect"], undefined);
    assert.deepEqual(direct.rawPayload, await readFile(path.join(cache, redirect.slice("/_internal_ogcache/".length))));
    assert.equal(cold[0]!.headers.etag, direct.headers.etag);
    const fresh = await app.inject({ ...local, url: posterUrl, headers: { ...local.headers, "if-none-match": direct.headers.etag! } });
    assert.equal(fresh.statusCode, 304);
    assert.equal(fresh.headers["x-accel-redirect"], undefined);
  } finally {
    if (previousAccel == null) delete process.env.MEDIA_ACCEL_REDIRECT;
    else process.env.MEDIA_ACCEL_REDIRECT = previousAccel;
  }

  // Historical items (>24h) get 7-day shared CDN caching while keeping private max-age <= 300s.
  await sql`UPDATE publications SET timeline_at = now() - interval '3 days' WHERE article_id = ${articleId}`;
  const historical = await app.inject(`/og/items/${articleId}.png`);
  assert.equal(historical.statusCode, 200);
  assert.equal(historical.headers["cache-control"], "public, max-age=300, s-maxage=604800, must-revalidate");

  // Legacy flat ogcache/<hash>.png files remain readable without re-rendering, and ensureOgFile resolves the flat path.
  const { ensureOgFile, renderOg, ogEtag } = await import("@aihot/backend/media/og");
  const legacyCard = { kicker: "Legacy", title: "Flat cache fallback", subtitle: null };
  const legacyTag = ogEtag(legacyCard);
  const sentinelPng = Buffer.from("legacy-flat-og-png");
  await writeFile(path.join(cache, `${legacyTag}.png`), sentinelPng);
  assert.deepEqual((await renderOg(legacyCard)).png, sentinelPng);
  assert.equal((await ensureOgFile(legacyCard)).relPath, `${legacyTag}.png`);

  // Stories within the 48h hot-ranking window stay at 1h s-maxage even while unranked; settled (>48h) unranked stories get 7d.
  const storyPublicId = randomUUID();
  const [story] = await sql<{ id: number }[]>`
    INSERT INTO stories (public_id, title, digest, first_report_at, latest_at)
    VALUES (${storyPublicId}, '热点窗口事件验证', '验证 48 小时热点窗口与历史缓存分界', now() - interval '30 hours', now() - interval '30 hours')
    RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`
    INSERT INTO facts (public_id, story_id, title) VALUES (${`fact-${storyPublicId}`}, ${story!.id}, '初始报道') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${articleId}, 'primary')`;
  await sql`UPDATE publications SET published_at = now() - interval '30 hours', timeline_at = now() - interval '30 hours' WHERE article_id = ${articleId}`;
  const story30h = await app.inject(`/og/stories/${storyPublicId}.png`);
  assert.equal(story30h.statusCode, 200);
  assert.equal(story30h.headers["cache-control"], "public, max-age=300, s-maxage=3600, must-revalidate", "30h unranked story still within 48h hot window must not cache 7d");
  await sql`UPDATE publications SET published_at = now() - interval '50 hours', timeline_at = now() - interval '50 hours' WHERE article_id = ${articleId}`;
  // Public report is 50h old, while stories.latest_at is still 30h old (e.g. a recent signal or summary-only report): must stay 1h.
  const storySignal30h = await app.inject(`/og/stories/${storyPublicId}.png`);
  assert.equal(storySignal30h.statusCode, 200);
  assert.equal(storySignal30h.headers["cache-control"], "public, max-age=300, s-maxage=3600, must-revalidate", "recent story signal (<48h) keeps 1h s-maxage even if latest public report is >48h old");
  await sql`UPDATE stories SET latest_at = now() - interval '50 hours' WHERE id = ${story!.id}`;
  const story50h = await app.inject(`/og/stories/${storyPublicId}.png`);
  assert.equal(story50h.statusCode, 200);
  assert.equal(story50h.headers["cache-control"], "public, max-age=300, s-maxage=604800, must-revalidate", "settled >48h unranked story gets 7d shared cache");

  await sql`UPDATE publications SET title = '修正后的分享图标题' WHERE article_id = ${articleId}`;
  assert.equal(await warmShareImage(articleId), true);
  const corrected = await app.inject(`/og/items/${articleId}.png`);
  assert.equal(corrected.statusCode, 200);
  assert.notEqual(corrected.headers.etag, response.headers.etag);
  assert.notDeepEqual(corrected.rawPayload, png);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${articleId}`;
  assert.equal(await warmShareImage(articleId), false);
  assert.equal((await app.inject(`/og/items/${articleId}.png`)).statusCode, 404);
  assert.equal((await app.inject(posterUrl)).statusCode, 404);
  assert.equal(await warmShareImage("missing-share-fixture"), false);

  await sql`UPDATE publications SET visibility = 'public' WHERE article_id = ${articleId}`;
  await rm(cache, { recursive: true, force: true });
  await writeFile(cache, "not a directory");
  assert.equal(await warmShareImage(articleId), false, "a disk failure remains best effort");
});
