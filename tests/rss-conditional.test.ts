import { tag } from './setup.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { config } from '@aihot/backend/config';
import { sql, closeDb } from '@aihot/backend/db';
import { stopBoss } from '@aihot/backend/jobs/queue';
import { collectSource } from '@aihot/backend/sources/collect';
import { previewSource } from '@aihot/backend/admin/sources';

const T = tag();
let version = 1;
let broken = false;
let redirectNew = false;
const requests: Array<{ path: string; etag?: string; modified?: string }> = [];
const modified = 'Mon, 28 Sep 2026 10:00:00 GMT';
const server = http.createServer((req, res) => {
  const path = req.url ?? '/';
  requests.push({ path, etag: req.headers['if-none-match'], modified: req.headers['if-modified-since'] });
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
  const third = await collectSource(id);
  assert.deepEqual([third.status, third.found, third.created, third.revised], ['ok', 0, 0, 0]);
  assert.equal(requests.at(-1)!.etag, '"v1"');
  const [run] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${id} ORDER BY id DESC LIMIT 1`;
  assert.deepEqual({ notModified: run!.detail.notModified, httpStatus: run!.detail.httpStatus }, { notModified: true, httpStatus: 304 });
  const [healthy] = await sql`SELECT health,fail_count FROM sources WHERE id=${id}`;
  assert.deepEqual({ ...healthy }, { health: 'ok', fail_count: 0 });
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
