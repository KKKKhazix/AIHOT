import { tag } from './setup.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { ALERTS } from '@aihot/site';
import { config } from '@aihot/backend/config';
import { sql, closeDb } from '@aihot/backend/db';
import { getBoss, stopBoss } from '@aihot/backend/jobs/queue';
import { shutdownSignal } from '@aihot/backend/lib/shutdown';
import { collectFindings } from '@aihot/backend/operations/alerts';
import { collectSource, scheduleDueSources } from '@aihot/backend/sources/collect';
import { sourceHealth } from '@aihot/backend/sources/health';
import { previewSource } from '@aihot/backend/admin/sources';

const T = tag();
let version = 1;
let broken = false;
let redirectNew = false;
let onAbortHit: (() => void) | null = null;
const requests: Array<{ path: string; etag?: string; modified?: string }> = [];
const modified = 'Mon, 28 Sep 2026 10:00:00 GMT';
const server = http.createServer((req, res) => {
  const path = req.url ?? '/';
  requests.push({ path, etag: req.headers['if-none-match'], modified: req.headers['if-modified-since'] });
  if (path === '/abort-mid-fetch') { onAbortHit?.(); res.destroy(); return; }
  if (path === '/redirect') { res.writeHead(302, { location: redirectNew ? '/new.xml' : '/old.xml' }); res.end(); return; }
  if (path === '/web.html') {
    const webEtag = `"web-v${version}"`;
    if (req.headers['if-none-match'] === webEtag) { res.writeHead(304, { etag: webEtag }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', etag: webEtag });
    res.end(`<html><body><article><a href="https://example.org/web-cond-${T}/${version}"><h3>Web Entry ${version} ${T}</h3></a></article></body></html>`);
    return;
  }
  if (path === '/list.json') {
    const jsonEtag = `"json-v${version}"`;
    if (req.headers['if-none-match'] === jsonEtag) { res.writeHead(304, { etag: jsonEtag }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json', etag: jsonEtag });
    res.end(JSON.stringify({ items: [{ title: `JSON Entry ${version} ${T}`, url: `https://example.org/json-cond-${T}/${version}` }] }));
    return;
  }
  const etag = path === '/modified.xml' ? undefined : path === '/feed.xml' ? `"v${version}"` : '"shared"';
  if ((etag && req.headers['if-none-match'] === etag) || (!etag && req.headers['if-modified-since'] === modified)) {
    res.writeHead(304, { ...(etag ? { etag } : {}), 'last-modified': modified }); res.end(); return;
  }
  const entries = Array.from({ length: path === '/feed.xml' ? 40 : 1 }, (_, i) =>
    `<item><title>Entry ${i} ${path === '/feed.xml' && i === 0 ? version : path} ${T}</title><link>https://example.org/rss-conditional-${T}/${path.replaceAll('/', '')}/${i}</link><pubDate>${new Date(Date.now() - 1000 * i).toUTCString()}</pubDate></item>`).join('');
  res.writeHead(200, { 'content-type': 'application/rss+xml', ...(etag ? { etag } : {}), 'last-modified': modified });
  res.end(broken ? '<not-feed/>' : `<rss version="2.0"><channel><title>Feed</title>${entries}</channel></rss>`);
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
config.allowPrivateNetworkFetch = true;
after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await stopBoss(); await closeDb(); });
async function source(id: string, path: string, initialized = true) {
  await sql`INSERT INTO sources (id,name,kind,config,tier,participation_mode,cursor,next_fetch_at)
    VALUES (${id},'RSS conditional test','rss',${sql.json({ feedUrl: base + path })},'T1','editorial',${initialized ? sql.json({ initializedAt: new Date().toISOString() }) : null},'2100-01-01')`;
}
const cursor = async (id: string) => (await sql`SELECT cursor FROM sources WHERE id=${id}`)[0]!.cursor;

test('RSS first backfill, ordinary window, 304, revision and config edits preserve collection behavior', async () => {
  const id = `rss-conditional-${T}`;
  await source(id, '/feed.xml', false);
  assert.equal((await collectSource(id)).created, 30);
  assert.equal((await cursor(id)).rss, undefined, 'the first backfill cap must not freeze the ordinary window');
  assert.equal((await collectSource(id)).created, 10);
  assert.equal((await cursor(id)).rss.etag, '"v1"');
  const runsBefore304 = Number((await sql<{ n: string }[]>`SELECT count(*) AS n FROM fetch_runs WHERE source_id=${id}`)[0]!.n);
  const cursorBefore304 = await cursor(id);
  const third = await collectSource(id);
  assert.deepEqual([third.status, third.found, third.created, third.revised], ['ok', 0, 0, 0]);
  assert.equal(requests.at(-1)!.etag, '"v1"');
  assert.equal(Number((await sql<{ n: string }[]>`SELECT count(*) AS n FROM fetch_runs WHERE source_id=${id}`)[0]!.n), runsBefore304, 'unchanged 304 on a healthy source must not append fetch_runs');
  assert.deepEqual(await cursor(id), cursorBefore304, 'unchanged 304 must not rewrite sources.cursor JSONB');
  const [healthy] = await sql`SELECT health,fail_count FROM sources WHERE id=${id}`;
  assert.deepEqual({ ...healthy }, { health: 'ok', fail_count: 0 });
  // When last_ok_at ages past the liveness heartbeat, a 304 refreshes last_ok_at via HOT update,
  // flushes skippedOk into one direct ok fetch_runs row, and leaves sources.cursor untouched.
  const staleOk = new Date(Date.now() - 2 * 3600_000);
  await sql`UPDATE sources SET last_ok_at = ${staleOk}, interval_minutes = 10 WHERE id=${id}`;
  assert.deepEqual((await collectSource(id)).status, 'ok');
  const [refreshed] = await sql<{ last_ok_at: Date }[]>`SELECT last_ok_at FROM sources WHERE id=${id}`;
  assert.ok(refreshed!.last_ok_at.getTime() > staleOk.getTime(), 'stale last_ok_at refreshes on 304 heartbeat');
  assert.equal(Number((await sql<{ n: string }[]>`SELECT count(*) AS n FROM fetch_runs WHERE source_id=${id}`)[0]!.n), runsBefore304 + 1, 'heartbeat flushes skippedOk into one settled ok fetch_runs row');
  const [hbRun] = await sql<{ detail: Record<string, unknown> | null }[]>`SELECT detail FROM fetch_runs WHERE source_id=${id} ORDER BY id DESC LIMIT 1`;
  assert.equal(hbRun!.detail?.skippedOk, 1, 'heartbeat fetch_runs row carries skipped 304 count');
  assert.deepEqual(await cursor(id), cursorBefore304, 'heartbeat refresh leaves sources.cursor untouched');
  // A source recovering from a spent-budget error (health='ok', fail_count=0, last_error!=null) via 304
  // MUST record an ok fetch_runs row and clear last_error.
  await sql`UPDATE sources SET health = 'ok', fail_count = 0, last_error = 'Budget for jina exhausted (minute)' WHERE id=${id}`;
  assert.equal((await collectSource(id)).status, 'ok');
  assert.equal(Number((await sql<{ n: string }[]>`SELECT count(*) AS n FROM fetch_runs WHERE source_id=${id}`)[0]!.n), runsBefore304 + 2, 'budget-error recovery via 304 records an ok run');
  const [budgetRecovered] = await sql`SELECT health,fail_count,last_error FROM sources WHERE id=${id}`;
  assert.deepEqual({ ...budgetRecovered }, { health: 'ok', fail_count: 0, last_error: null });
  // A source recovering from failure via 304 DOES record an ok fetch_runs row and clears fail_count/health.
  await sql`UPDATE sources SET fail_count = 2, health = 'degraded', last_error = 'timeout' WHERE id=${id}`;
  assert.equal((await collectSource(id)).status, 'ok');
  assert.equal(Number((await sql<{ n: string }[]>`SELECT count(*) AS n FROM fetch_runs WHERE source_id=${id}`)[0]!.n), runsBefore304 + 3, 'health recovery via 304 records an ok run');
  const [recovered] = await sql`SELECT health,fail_count,last_error FROM sources WHERE id=${id}`;
  assert.deepEqual({ ...recovered }, { health: 'ok', fail_count: 0, last_error: null });
  version = 2;
  assert.equal((await collectSource(id)).revised, 1, 'a changed feed is parsed and stored normally');
  await sql`UPDATE sources SET config=config || '{"summaryIsBody":true}'::jsonb WHERE id=${id}`;
  assert.equal((await collectSource(id)).status, 'ok');
  assert.equal(requests.at(-1)!.etag, undefined, 'config edits must reprocess unchanged bytes');
  await collectSource(id, { force: true });
  assert.equal(requests.at(-1)!.etag, undefined, 'manual recollection bypasses validation');
  const [saved] = await sql`SELECT id,kind,config,cursor FROM sources WHERE id=${id}`;
  assert.equal((await previewSource(saved as never)).count, 40, 'preview still returns items for an unchanged feed');
  assert.equal(requests.at(-1)!.etag, undefined);
  const beforeFailure = await cursor(id);
  version = 3; broken = true;
  assert.equal((await collectSource(id)).status, 'failed');
  assert.deepEqual(await cursor(id), beforeFailure, 'failed parsing never advances the success validator');
  broken = false;
  assert.equal((await collectSource(id)).revised, 1);
  assert.equal(requests.at(-1)!.etag, '"v2"');
});

test('Last-Modified works without ETag and changing redirect targets cannot accept an unrelated 304', async () => {
  const lm = `rss-modified-${T}`;
  await source(lm, '/modified.xml');
  assert.equal((await collectSource(lm)).created, 1);
  assert.equal((await collectSource(lm)).found, 0);
  assert.equal(requests.at(-1)!.modified, modified);
  const redirect = `rss-redirect-${T}`;
  await source(redirect, '/redirect');
  assert.equal((await collectSource(redirect)).created, 1);
  redirectNew = true;
  assert.equal((await collectSource(redirect)).created, 1, 'new destination is fetched without old destination validators');
  assert.equal(requests.at(-1)!.path, '/new.xml');
  assert.equal(requests.at(-1)!.etag, undefined);
});

test('web_list and json_list honour conditional 304 and revalidate after config edits', async () => {
  version = 1;
  const webId = `web-conditional-${T}`;
  await sql`INSERT INTO sources (id,name,kind,config,tier,participation_mode,cursor,next_fetch_at)
    VALUES (${webId},'Web conditional test','web_list',${sql.json({ url: `${base}/web.html`, parseMode: 'html', itemSelector: 'article a', titleSelector: 'h3' })},'T1','editorial',${sql.json({ initializedAt: new Date().toISOString() })},'2100-01-01')`;
  assert.equal((await collectSource(webId)).created, 1);
  assert.equal((await cursor(webId)).listing.etag, '"web-v1"');
  const secondWeb = await collectSource(webId);
  assert.deepEqual([secondWeb.status, secondWeb.found, secondWeb.created], ['ok', 0, 0]);
  assert.equal(requests.at(-1)!.etag, '"web-v1"');

  const jsonId = `json-conditional-${T}`;
  await sql`INSERT INTO sources (id,name,kind,config,tier,participation_mode,cursor,next_fetch_at)
    VALUES (${jsonId},'JSON conditional test','json_list',${sql.json({ url: `${base}/list.json`, itemsPath: 'items', titlePaths: ['title'], urlTemplate: '{raw:url}' })},'T1','editorial',${sql.json({ initializedAt: new Date().toISOString() })},'2100-01-01')`;
  assert.equal((await collectSource(jsonId)).created, 1);
  assert.equal((await cursor(jsonId)).listing.etag, '"json-v1"');
  const secondJson = await collectSource(jsonId);
  assert.deepEqual([secondJson.status, secondJson.found, secondJson.created], ['ok', 0, 0]);
  assert.equal(requests.at(-1)!.etag, '"json-v1"');
  await sql`UPDATE sources SET config = config || '{"acceptLanguage":"en"}'::jsonb WHERE id = ${jsonId}`;
  await collectSource(jsonId);
  assert.equal(requests.at(-1)!.etag, undefined, 'config edits bypass old listing validator');
});

test('304 heartbeat honours editorial quietMinutes and hot-signal grace boundaries without false content.collect alerts', async () => {
  version = 1;
  broken = false;
  await getBoss();
  const prevCollect = process.env.COLLECT_ENABLED;
  process.env.COLLECT_ENABLED = 'true';
  const quietMin = Math.min(Number(process.env.ALERT_QUIET_MINUTES || ALERTS.quietMinutes), 1440);
  const quietFetchMin = Math.min(Math.max(ALERTS.quietWhileFetchingMinutes, quietMin), 1440);
  const edSlowId = `rss-ed-slow-${T}`;
  const ed15Id = `rss-ed-15-${T}`;
  const sig60Id = `rss-sig-60-${T}`;
  try {
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, interval_minutes, cursor, next_fetch_at) VALUES
      (${edSlowId}, 'Editorial Slow', 'rss', ${sql.json({ feedUrl: `${base}/modified.xml` })}, 'T2', 'editorial', ${quietMin}, ${sql.json({ initializedAt: new Date().toISOString() })}, '2100-01-01'),
      (${ed15Id}, 'Editorial 15m', 'rss', ${sql.json({ feedUrl: `${base}/modified.xml` })}, 'T1', 'editorial', 15, ${sql.json({ initializedAt: new Date().toISOString() })}, '2100-01-01'),
      (${sig60Id}, 'Signal 60m', 'rss', ${sql.json({ feedUrl: `${base}/modified.xml` })}, 'T2', 'hot_signal', 60, ${sql.json({ initializedAt: new Date().toISOString() })}, '2100-01-01')`;
    for (const id of [edSlowId, ed15Id, sig60Id]) assert.equal((await collectSource(id)).status, 'ok');

    // Editorial source with interval === quietMin: a 304 must refresh last_ok_at via HOT update
    // (0 new fetch_runs, untouched cursor) so content.collect never false-alarms.
    const now = Date.now();
    const articleAgeMin = quietMin + Math.max(1, Math.min(30, Math.floor((quietFetchMin - quietMin) / 2)));
    const oldRun = new Date(now - (quietMin + 30) * 60_000);
    await sql`DELETE FROM fetch_runs`;
    await sql`UPDATE articles SET discovered_at = ${new Date(now - articleAgeMin * 60_000)}`;
    await sql`UPDATE sources SET last_ok_at = ${oldRun} WHERE enabled = true`;
    await sql`UPDATE sources SET last_ok_at = ${new Date(now - quietMin * 60_000)}, next_fetch_at = now() + make_interval(mins => interval_minutes) WHERE id = ${edSlowId}`;
    const slowCursorBefore = await cursor(edSlowId);
    assert.equal((await collectSource(edSlowId)).status, 'ok');
    const [slowAfter] = await sql<{ last_ok_at: Date }[]>`SELECT last_ok_at FROM sources WHERE id = ${edSlowId}`;
    assert.ok(now - slowAfter!.last_ok_at.getTime() < 60_000, 'interval=quietMin editorial source refreshes last_ok_at on 304');
    assert.equal(Number((await sql<{ n: string }[]>`SELECT count(*) AS n FROM fetch_runs WHERE source_id = ${edSlowId}`)[0]!.n), 1, 'editorial heartbeat writes one direct ok row');
    assert.deepEqual(await cursor(edSlowId), slowCursorBefore, 'editorial heartbeat leaves cursor untouched');
    assert.equal((await collectFindings(Date.now())).find((f) => f.key === 'content.collect'), undefined, 'interval=quietMin editorial 304 prevents false content.collect alert');

    // Editorial 15m source with quietMin >= 60: threshold is quietMin - 15 - 5 (<= 40m for quietMin=60), so 41m ago refreshes before hitting 60m.
    if (quietMin === 60) {
      const at41m = new Date(Date.now() - 41 * 60_000);
      await sql`UPDATE sources SET last_ok_at = ${at41m}, next_fetch_at = now() + interval '15 minutes' WHERE id = ${ed15Id}`;
      assert.equal((await collectSource(ed15Id)).status, 'ok');
      const [ed15After] = await sql<{ last_ok_at: Date }[]>`SELECT last_ok_at FROM sources WHERE id = ${ed15Id}`;
      assert.ok(ed15After!.last_ok_at.getTime() > at41m.getTime(), '15m editorial source refreshes at 41m before jitter can cross 60m');
    }

    // Hot-signal 60m source: grace is 180m, threshold is 180 - 60 - 5 = 115m.
    // 60m ago skips the heartbeat (0 writes); 116m ago refreshes well ahead of 180m grace.
    const at60m = new Date(Date.now() - 60 * 60_000);
    await sql`UPDATE sources SET last_ok_at = ${at60m}, next_fetch_at = now() + interval '60 minutes' WHERE id = ${sig60Id}`;
    assert.equal((await collectSource(sig60Id)).status, 'ok');
    const [sigSkip] = await sql<{ last_ok_at: Date }[]>`SELECT last_ok_at FROM sources WHERE id = ${sig60Id}`;
    assert.equal(sigSkip!.last_ok_at.getTime(), at60m.getTime(), '60m hot_signal skips heartbeat at 60m (< 115m)');
    const at116m = new Date(Date.now() - 116 * 60_000);
    await sql`UPDATE sources SET last_ok_at = ${at116m}, next_fetch_at = now() + interval '60 minutes' WHERE id = ${sig60Id}`;
    assert.equal((await collectSource(sig60Id)).status, 'ok');
    const [sigRefresh] = await sql<{ last_ok_at: Date }[]>`SELECT last_ok_at FROM sources WHERE id = ${sig60Id}`;
    assert.ok(sigRefresh!.last_ok_at.getTime() > at116m.getTime(), '60m hot_signal refreshes at 116m inside 180m grace');
  } finally {
    if (prevCollect === undefined) delete process.env.COLLECT_ENABLED; else process.env.COLLECT_ENABLED = prevCollect;
    await sql`DELETE FROM sources WHERE id IN (${edSlowId}, ${ed15Id}, ${sig60Id})`;
  }
});

test('scheduleDueSources caps crash lease at 10m while preserving <10m cadence, advancing 304s, and pulling back shutdown aborts within 2m', async (t) => {
  await getBoss();
  const fastId = `rss-fast-5m-${T}`;
  const slowAbortId = `rss-abort-180m-${T}`;
  const slow304Id = `rss-slow304-180m-${T}`;
  let aborted = false;
  t.mock.getter(shutdownSignal.signal, 'aborted', () => aborted);
  try {
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, interval_minutes, health, last_ok_at, cursor, next_fetch_at) VALUES
      (${fastId}, 'Fast 5m', 'rss', ${sql.json({ feedUrl: `${base}/modified.xml` })}, 'T1', 'editorial', 5, 'ok', now(), ${sql.json({ initializedAt: new Date().toISOString() })}, now() - interval '1 minute'),
      (${slowAbortId}, 'Slow 180m', 'rss', ${sql.json({ feedUrl: `${base}/abort-mid-fetch` })}, 'T2', 'editorial', 180, 'ok', now(), ${sql.json({ initializedAt: new Date().toISOString() })}, now() - interval '1 minute'),
      (${slow304Id}, 'Slow 304 180m', 'rss', ${sql.json({ feedUrl: `${base}/modified.xml` })}, 'T2', 'hot_signal', 180, 'ok', now(), ${sql.json({ initializedAt: new Date().toISOString() })}, '2100-01-01')`;
    assert.equal((await collectSource(slow304Id)).status, 'ok');
    await sql`UPDATE sources SET next_fetch_at = now() - interval '1 minute' WHERE id = ${slow304Id}`;

    const beforeSched = Date.now();
    await scheduleDueSources();
    const rows = await sql<{ id: string; next_fetch_at: Date }[]>`SELECT id, next_fetch_at FROM sources WHERE id IN (${fastId}, ${slowAbortId}, ${slow304Id})`;
    const byId = new Map(rows.map((r) => [r.id, r.next_fetch_at.getTime()]));
    const fastDelayMs = byId.get(fastId)! - beforeSched;
    assert.ok(fastDelayMs > 3 * 60_000 && fastDelayMs < 7 * 60_000, `5m source must schedule ~5m ahead, got ${Math.round(fastDelayMs / 60_000)}m`);
    const slowLeaseMs = byId.get(slowAbortId)! - beforeSched;
    assert.ok(slowLeaseMs > 8 * 60_000 && slowLeaseMs <= 10 * 60_000 + 5_000, `180m source must lease <=10m so SIGKILL recovers promptly, got ${Math.round(slowLeaseMs / 60_000)}m`);

    // Unchanged 304 on the leased 180m hot_signal source advances next_fetch_at to ~180m without writing fetch_runs.
    const runsBefore = Number((await sql<{ n: string }[]>`SELECT count(*) AS n FROM fetch_runs WHERE source_id = ${slow304Id}`)[0]!.n);
    assert.equal((await collectSource(slow304Id)).status, 'ok');
    const [after304] = await sql<{ next_fetch_at: Date }[]>`SELECT next_fetch_at FROM sources WHERE id = ${slow304Id}`;
    assert.ok(after304!.next_fetch_at.getTime() - Date.now() > 170 * 60_000, '304 advances 180m source from 10m lease to full 180m interval');
    assert.equal(Number((await sql<{ n: string }[]>`SELECT count(*) AS n FROM fetch_runs WHERE source_id = ${slow304Id}`)[0]!.n), runsBefore, '180m 304 inside grace still skips fetch_runs');

    // Simulate blue-green SIGTERM aborting an in-flight fetch on the 180m source.
    onAbortHit = () => { aborted = true; };
    await assert.rejects(collectSource(slowAbortId));
    const [afterAbort] = await sql<{ next_fetch_at: Date }[]>`SELECT next_fetch_at FROM sources WHERE id = ${slowAbortId}`;
    const retryDelayMs = afterAbort!.next_fetch_at.getTime() - Date.now();
    assert.ok(retryDelayMs <= 2 * 60_000 + 5_000, `aborted fetch must pull next_fetch_at back to <=2m retry window, got ${Math.round(retryDelayMs / 1000)}s`);
  } finally {
    onAbortHit = null;
    aborted = false;
    await sql`DELETE FROM sources WHERE id IN (${fastId}, ${slowAbortId}, ${slow304Id})`;
  }
});

test('sourceHealth preserves exact 7-day failure ratios across skipped 304 polls flushed via detail.skippedOk', async () => {
  const ratioId = `rss-ratio-${T}`;
  try {
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, interval_minutes, health, last_ok_at, cursor, next_fetch_at)
      VALUES (${ratioId}, 'Ratio Test', 'rss', ${sql.json({ feedUrl: `${base}/modified.xml` })}, 'T1', 'editorial', 10, 'ok', now(), ${sql.json({ initializedAt: new Date().toISOString(), rss: { lastModified: modified } })}, now() + interval '10 minutes')`;
    // 5 parse failures + 5 recoveries (10 rows): without skipped 304s this would be 5/10 = 50% (falsely unstable).
    for (let i = 0; i < 5; i++) {
      await sql`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, error) VALUES
        (${ratioId}, now() - interval '1 hour', now() - interval '1 hour', 'failed', 'no items matched (html)'),
        (${ratioId}, now() - interval '50 minutes', now() - interval '50 minutes', 'ok', NULL)`;
    }
    // 45 skipped 304s + 1 heartbeat 304 flushing skippedOk = 45 -> total runs = 10 + 1 + 45 = 56 (5/56 = 8.9% < 10%).
    for (let i = 0; i < 45; i++) assert.equal((await collectSource(ratioId)).status, 'ok');
    await sql`UPDATE sources SET last_ok_at = now() - interval '2 hours' WHERE id = ${ratioId}`;
    assert.equal((await collectSource(ratioId)).status, 'ok');

    const editorial = (await sourceHealth()).find((g) => g.mode === 'editorial')!;
    const row = editorial.sources.find((s) => s.id === ratioId)!;
    assert.equal(row.unusable, 5);
    assert.equal(row.runs, 56, 'sourceHealth must include flushed detail.skippedOk in total runs');
    assert.equal(editorial.unstable.some((s) => s.id === ratioId), false, '5/56 (<10%) must not false-alarm as unstable');
  } finally {
    await sql`DELETE FROM sources WHERE id = ${ratioId}`;
  }
});
