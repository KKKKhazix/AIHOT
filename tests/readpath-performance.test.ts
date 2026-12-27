// Search ranking, capped totals, public scope, licensed RSS bodies, report fallback headlines and
// conditional reads, on a disposable database through the real HTTP handlers and SQL.
import { tag } from './setup.ts';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { config } from '@aihot/backend/config';
import { closeDb, sql } from '@aihot/backend/db';
import { sha256 } from '@aihot/backend/lib/ids';
import { loadPool } from '@aihot/backend/publication/pool';
import { publishArticle } from '@aihot/backend/publication/publish';
import { closeSearchIndex, getDiskBuildCountForTest, refreshDiskSearchIndex, resetSearchIndexForTest, searchV1Ids, setFullXorMaxPubsForTest } from '@aihot/backend/publication/search-index';
import { v1Items } from '@aihot/backend/publication/v1';
import { itemFeed } from '@aihot/backend/publication/feeds';
import { listReports } from '@aihot/backend/publication/reports';
import { buildApp } from '../apps/api/src/app.ts';

const T = `readperf${tag()}`;
const SOURCE = `test-${T}`;
const now = new Date();
const id = (n: number) => `${T}-${String(n).padStart(4, '0')}`;
const filters = { channel: 'all' as const, category: null, tag: T, now };
const app = await buildApp();

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
    VALUES (${SOURCE}, 'Performance fixture', 'rss', 'T1', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, published_at, body_html, language)
    SELECT ${T} || '-' || lpad(n::text, 4, '0'), ${SOURCE}, ${T} || '-' || n, 'https://example.org/' || ${T} || '/' || n,
      ${T} || CASE WHEN n = 1 THEN ' needle' ELSE ' general' END, ${now}, ${now}, ${now}, '<p>licensed body</p>', 'en'
    FROM generate_series(1, 2108) n`;
  // Last updated a minute ago: an edit stamped with the database's clock is newer even after the VM's clock steps back.
  await sql`INSERT INTO publications (article_id, title, source_id, channel, url, discovered_at, timeline_at, published_at, sort_at,
      eligible, selected, visible_after, visibility, search_text, tags, summary, body_mode, syndicate, updated_at)
    SELECT a.id, a.title, a.source_id, 'news', a.url, a.discovered_at, a.timeline_at, a.published_at, a.timeline_at,
      a.id <> ${id(2108)}, a.id = ${id(2108)}, ${new Date(+now - 1000)},
      CASE WHEN a.id = ${id(2106)} THEN 'withdrawn' ELSE 'public' END,
      ${T} || ' needle', ${[T]}, 'fixture summary', 'full', false, ${new Date(+now - 60_000)} FROM articles a WHERE a.source_id = ${SOURCE}`;
  await sql`INSERT INTO pool_search (article_id, direct, body)
    SELECT article_id, search_text, CASE WHEN right(article_id, 4)::int % 2 = 0 THEN 'needle bodyonly' ELSE 'needle' END
    FROM publications WHERE source_id = ${SOURCE} AND eligible`;
});

after(async () => {
  await app.close();
  await closeDb();
});

test('relevance ranks all candidates, caps the public total at 2000 and keeps empty page totals', async () => {
  const first = await loadPool({ ...filters, q: `${T} needle`, tab: 'relevance' });
  assert.equal(first.total, 2000);
  assert.equal(first.pageCount, 50);
  assert.equal(first.items.length, 40);
  assert.equal(first.items[0]!.id, id(1), 'title match outranks more recent body/direct matches');
  assert.equal(first.items[1]!.id, id(2107), 'ties use timeline then id descending');
  const last = await loadPool({ ...filters, q: `${T} needle`, tab: 'relevance', page: 500 });
  assert.equal(last.page, 50);
  assert.equal(last.items.length, 40);
  assert.equal(last.total, 2000);
  const sparse = await loadPool({ ...filters, q: `${T} general`, tab: 'relevance', page: 2 });
  assert.deepEqual([sparse.total, sparse.items.length], [0, 0]);
  const beyond = await loadPool({ ...filters, q: `${T} bodyonly`, tab: 'relevance', page: 50 });
  assert.deepEqual([beyond.total, beyond.items.length, beyond.pageCount], [1052, 0, 27], 'an empty deep page still has the capped total');
  const empty = await loadPool({ ...filters, q: 'absent-needle-xyz', tab: 'relevance', page: 50 });
  assert.deepEqual([empty.total, empty.items.length, empty.pageCount], [0, 0, 1]);
});

test('unfiltered single-term relevance combines direct/body scores and retains one-sided and empty matches', async () => {
  const shared = `fieldboth${tag()}`;
  const direct = `fielddirect${tag()}`;
  const body = `fieldbody${tag()}`;
  await sql`UPDATE pool_search SET direct = direct || ' ' || ${shared} WHERE article_id IN (${id(1)}, ${id(2)})`;
  await sql`UPDATE pool_search SET body = body || ' ' || ${shared} WHERE article_id IN (${id(2)}, ${id(3)})`;
  await sql`UPDATE pool_search SET direct = direct || ' ' || ${direct}, body = body || ' ' || ${body} WHERE article_id = ${id(4)}`;
  // Include a withdrawn match.
  await sql`UPDATE pool_search SET direct = direct || ' ' || ${shared} WHERE article_id = ${id(2106)}`;
  const query = { ...filters, tag: null, tab: 'relevance' as const };
  const result = await loadPool({ ...query, q: shared });
  assert.deepEqual(result.items.map((i) => i.id), [id(2), id(1), id(3)], 'both fields score 4, direct scores 3, body scores 1');
  assert.equal(result.total, 3);
  for (const q of [direct, body]) {
    const side = await loadPool({ ...query, q });
    assert.deepEqual(side.items.map((i) => i.id), [id(4)]);
    assert.equal(side.total, 1);
  }
  const beyond = await loadPool({ ...query, q: shared, page: 50 });
  assert.deepEqual([beyond.items, beyond.total, beyond.pageCount], [[], 3, 1]);
  const empty = await loadPool({ ...query, q: `missing${tag()}` });
  assert.deepEqual([empty.items, empty.total], [[], 0]);
});

test('v1 search allows terms to match direct text and body, retaining time cursor order and public scope', async () => {
  const query = { mode: 'all' as const, window: '7d' as const, by: 'timeline' as const, category: null, q: `${T} bodyonly`, limit: 40, cursor: null };
  const first = await v1Items(query, now);
  const expected = Array.from({ length: 40 }, (_, i) => id(2104 - i * 2));
  assert.deepEqual(first.items.map((i) => i.id), expected);
  assert.equal(first.page.hasMore, true);
  const next = await v1Items({ ...query, cursor: first.page.nextCursor }, now);
  assert.equal(next.items[0]!.id, id(2024));
  const selected = await v1Items({ ...query, mode: 'selected', q: T }, now);
  assert.deepEqual(selected.items.map((i) => i.id), [id(2108)], 'selected direct matches do not require a pool_search row');
});

test('RSS summary excludes bodies; full RSS includes only licensed items', async () => {
  await sql`UPDATE publications SET selected = true, syndicate = true WHERE article_id = ${id(1)}`;
  const summary = await itemFeed('selected', null, { now });
  const full = await itemFeed('selected-full', null, { now });
  assert.ok(summary.includes(`<guid isPermaLink="false">${id(1)}</guid>`));
  assert.ok(!summary.includes('<content:encoded>'));
  assert.ok(full.includes('licensed body'));
  await sql`UPDATE publications SET syndicate = false WHERE article_id = ${id(1)}`;
  const revoked = await itemFeed('selected-full', null, { now });
  // Restrict the assertion to this item's XML: unrelated fixtures may legitimately syndicate.
  const item = revoked.split('<item>').find((i) => i.includes(`<guid isPermaLink="false">${id(1)}</guid>`))!;
  assert.ok(!item.includes('<content:encoded>'));
});

test('report directories skip a withdrawn lead for the next citation, including absent historical ones', async () => {
  const content = { sections: [
    { label: 'first', items: [{ itemId: id(2106), title: 'Withdrawn first' }] },
    { label: 'second', items: [{ itemId: `${T}-historical`, title: 'Historical fallback' }, { itemId: id(2), title: 'Third item' }] },
  ] };
  const key = `2097-12-${String(1 + Math.floor(Math.random() * 28)).padStart(2, '0')}`;
  await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at)
    VALUES ('daily', ${key}, ${now}, ${now}, ${sql.json(content)}, ${now})`;
  const entry = (await listReports('daily')).find((r) => r.key === key)!;
  assert.deepEqual([entry.title, entry.count], ['Historical fallback', 3]);
  const full = (await app.inject({ method: 'GET', url: '/api/site/reports/daily' })).json().items;
  const navigation = (await app.inject({ method: 'GET', url: `/api/site/reports/daily/navigation/${key}` })).json().items;
  assert.deepEqual(navigation.map((e: { key: string }) => e.key), full.map((e: { key: string }) => e.key), 'all keys preserve issue numbers and calendar marks');
  const month = (await app.inject({ method: 'GET', url: `/api/site/reports/daily/months/${key.slice(0, 7)}` })).json().items;
  assert.equal(month.find((e: { key: string }) => e.key === key).title, 'Historical fallback');
});

test('unchanged pool and timeline revalidate with 304 while a content change returns a new body', async () => {
  for (const path of [`/api/site/pool?tag=${T}`, `/api/site/timeline?tag=${T}`]) {
    const first = await app.inject({ method: 'GET', url: path });
    assert.equal(first.statusCode, 200, path);
    const same = await app.inject({ method: 'GET', url: path, headers: { 'if-none-match': String(first.headers.etag) } });
    assert.equal(same.statusCode, 304, path);
    assert.equal(same.body, '');
    await sql`UPDATE publications SET title = title || ' edited', updated_at = now() WHERE article_id = ${id(1)}`;
    const changed = await app.inject({ method: 'GET', url: path, headers: { 'if-none-match': String(first.headers.etag) } });
    assert.equal(changed.statusCode, 200, path);
  }
});

test('in-memory search tracks body-only pool_search updates, out-of-order timestamps, revocations and withdrawals on the production watermark path', async () => {
  const wmSource = `test-wm-${T}`;
  const artId = `${T}-watermark`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, next_fetch_at)
    VALUES (${wmSource}, 'Watermark fixture', 'rss', 'T1', 'editorial', true, '2100-01-01')`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, published_at, body_status, body_text, grouping_status, language)
    VALUES (${artId}, ${wmSource}, ${artId}, ${`https://example.org/${artId}`}, 'Watermark report', ${now}, ${now}, ${now}, 'ok', 'initial body', 'complete', 'en')`;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
    VALUES (${artId}, 1, 'rule', 'pass', 'ai-models', '水印测试标题', '水印测试摘要', 80, false)`;
  await publishArticle(artId);

  setFullXorMaxPubsForTest(0);
  try {
    const token = `bodydelta_${tag()}`;
    assert.equal((await loadPool({ ...filters, tag: null, tab: 'relevance', q: token, now })).total, 0);

    // Exercise publishArticleTx updating pool_search.body alone while publications columns stay identical.
    await sql`UPDATE articles SET body_text = ${`initial body ${token}`} WHERE id = ${artId}`;
    await publishArticle(artId);
    const afterAdd = await loadPool({ ...filters, tag: null, tab: 'relevance', q: token, now });
    assert.deepEqual(afterAdd.items.map((i) => i.id), [artId]);
    assert.equal((await v1Items({ mode: 'all', window: '7d', by: 'timeline', category: null, q: token, limit: 10, cursor: null }, now)).items[0]?.id, artId);

    // A publication transaction that commits after a later one still has an older updated_at.
    const olderToken = `oldercommit_${tag()}`;
    const olderQuery = { ...filters, tag: null, tab: 'relevance' as const, q: olderToken, now };
    await sql.begin(async tx => {
      await tx`UPDATE publications SET title = title || ' ' || ${olderToken}, search_text = search_text || ' ' || ${olderToken}, updated_at = now() WHERE article_id = ${artId}`;
      await tx`UPDATE pool_search SET direct = direct || ' ' || ${olderToken} WHERE article_id = ${artId}`;
      await sql`UPDATE publications SET updated_at = now() WHERE article_id = ${id(2)}`;
      assert.equal((await loadPool(olderQuery)).total, 0, 'the later writer has committed while the older writer is still open');
    });
    assert.deepEqual((await loadPool(olderQuery)).items.map((i) => i.id), [artId]);

    // Unconditional updated_at index catches eligible=true -> false revocation.
    await sql`UPDATE publications SET eligible = false, selected = false, updated_at = now() WHERE article_id = ${artId}`;
    assert.equal((await loadPool({ ...filters, tag: null, tab: 'relevance', q: token, now })).total, 0);

    // An old, original-restricted article stays in the restricted set as it is withdrawn and restored.
    // Warm after aging it out of the recent window so neither change can be found there.
    await sql`UPDATE publications SET eligible = true, suppress_original = true, body_mode = 'summary',
      title = title || ' ' || ${token}, search_text = search_text || ' ' || ${token},
      updated_at = now() - interval '1 day' WHERE article_id = ${artId}`;
    await sql`UPDATE pool_search SET direct = direct || ' ' || ${token} WHERE article_id = ${artId}`;
    const readMatches = async () => {
      const input = { ...filters, tag: null, q: token, now };
      const [byRelevance, byTime, api] = await Promise.all([
        loadPool({ ...input, tab: 'relevance' }),
        loadPool({ ...input, tab: 'time' }),
        searchV1Ids(sql, {
          mode: 'all', by: 'timeline', category: null, terms: [token],
          windowStartMs: +now - 86_400_000, nowMs: +now, after: null, limit: 10,
        }),
      ]);
      return [byRelevance.total, byTime.total, api];
    };
    assert.deepEqual(await readMatches(), [1, 1, [artId]]);
    try {
      await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${artId}`;
      assert.deepEqual(await readMatches(), [0, 0, []], 'a withdrawn article contributes no matches to any search');
      await sql`UPDATE publications SET visibility = 'public' WHERE article_id = ${artId}`;
      assert.deepEqual(await readMatches(), [1, 1, [artId]], 'restoring a restricted article restores its searchable summary');
    } finally {
      await sql`UPDATE publications SET visibility = 'public', suppress_original = false, body_mode = 'full', updated_at = now() WHERE article_id = ${artId}`;
    }
  } finally {
    setFullXorMaxPubsForTest(5_000);
  }
});

test('worker disk index refresh throttles within cooldown, skips zero-change snapshots, and rebuilds at threshold or after cooldown', async () => {
  const indexDir = path.join(config.dataDir, 'search-index', sha256(config.databaseUrl).slice(0, 16));
  const legacyPath = path.join(indexDir, 'current.sqlite');
  await mkdir(indexDir, { recursive: true });
  await writeFile(legacyPath, 'previous release uses this file');
  const first = await refreshDiskSearchIndex({ force: true });
  assert.equal(first.rebuilt, true);
  assert.ok(first.docs >= 2108);

  // An unrelated DB commit advances PG snapshot while search data stays unchanged: never rebuild even far past cooldown.
  await sql`INSERT INTO settings (key, value, updated_by) VALUES (${`search-noop-${T}`}, '{}'::jsonb, 'test')
            ON CONFLICT (key) DO UPDATE SET updated_at = now()`;
  const zeroChangePastCooldown = await refreshDiskSearchIndex({ minIntervalMs: 60_000, nowMs: Date.now() + 3_600_000 });
  assert.equal(zeroChangePastCooldown.rebuilt, false, 'zero-change snapshots never rewrite the disk index after cooldown');

  // A small change inside cooldown is skipped on disk (API serves it via bounded delta overlay).
  const token1 = `diskcool_${tag()}`;
  await sql`UPDATE publications SET title = title || ' ' || ${token1}, search_text = search_text || ' ' || ${token1}, updated_at = now() WHERE article_id = ${id(5)}`;
  await sql`UPDATE pool_search SET direct = direct || ' ' || ${token1} WHERE article_id = ${id(5)}`;
  const throttled = await refreshDiskSearchIndex({ minIntervalMs: 15 * 60_000, maxPendingChanges: 200 });
  assert.equal(throttled.rebuilt, false, 'small changes inside cooldown skip full disk rebuild');
  assert.deepEqual((await loadPool({ ...filters, tag: null, tab: 'time', q: token1, now })).items.map((i) => i.id), [id(5)]);

  // Reaching maxPendingChanges forces an early disk rebuild even inside cooldown.
  const token2 = `diskthresh_${tag()}`;
  await sql`UPDATE publications SET title = title || ' ' || ${token2}, search_text = search_text || ' ' || ${token2}, updated_at = now() WHERE article_id = ${id(6)}`;
  await sql`UPDATE pool_search SET direct = direct || ' ' || ${token2} WHERE article_id = ${id(6)}`;
  const atThreshold = await refreshDiskSearchIndex({ minIntervalMs: 15 * 60_000, maxPendingChanges: 2 });
  assert.equal(atThreshold.rebuilt, true, 'hitting pending change threshold triggers disk rebuild inside cooldown');
  assert.deepEqual((await loadPool({ ...filters, tag: null, tab: 'time', q: token2, now })).items.map((i) => i.id), [id(6)]);

  // A small change after cooldown elapses triggers a normal disk rebuild.
  const token3 = `diskafter_${tag()}`;
  await sql`UPDATE publications SET title = title || ' ' || ${token3}, search_text = search_text || ' ' || ${token3}, updated_at = now() WHERE article_id = ${id(7)}`;
  await sql`UPDATE pool_search SET direct = direct || ' ' || ${token3} WHERE article_id = ${id(7)}`;
  const afterCooldown = await refreshDiskSearchIndex({ minIntervalMs: 15 * 60_000, maxPendingChanges: 200, nowMs: Date.now() + 16 * 60_000 });
  assert.equal(afterCooldown.rebuilt, true, 'changes after cooldown elapses trigger disk rebuild');
  assert.deepEqual((await loadPool({ ...filters, tag: null, tab: 'time', q: token3, now })).items.map((i) => i.id), [id(7)]);

  // PostgreSQL advisory xact lock: a concurrent connection holding the build lock causes background refresh to skip,
  // and concurrent cold start (worker refresh + API read) builds the new index strictly once.
  const indexFiles = (await readdir(indexDir)).filter(name => /^current-v\d+(?:-en)?\.sqlite$/.test(name));
  assert.equal(indexFiles.length, 1);
  const indexPath = path.join(indexDir, indexFiles[0]!);
  const lockKey = `search-index:disk-build:${legacyPath}`;
  let releaseHolder!: () => void;
  const holderReleased = new Promise<void>((r) => { releaseHolder = r; });
  let lockAcquired!: () => void;
  const holderReady = new Promise<void>((r) => { lockAcquired = r; });
  const holderTx = sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    lockAcquired();
    await holderReleased;
  });
  await holderReady;
  try {
    const buildsBeforeSkip = getDiskBuildCountForTest();
    const skippedWhileLocked = await refreshDiskSearchIndex();
    assert.deepEqual(skippedWhileLocked, { rebuilt: false, docs: afterCooldown.docs }, 'a busy build lock still reports the current disk size');
    assert.equal(getDiskBuildCountForTest(), buildsBeforeSkip, 'no disk build runs while another connection holds the lock');
  } finally {
    releaseHolder();
    await holderTx;
  }

  resetSearchIndexForTest();
  const buildsBeforeCold = getDiskBuildCountForTest();
  const [, coldSearch] = await Promise.all([
    refreshDiskSearchIndex(),
    loadPool({ ...filters, tag: null, tab: 'time', q: token3, now }),
  ]);
  assert.deepEqual(coldSearch.items.map((i) => i.id), [id(7)]);
  assert.equal(getDiskBuildCountForTest() - buildsBeforeCold, 1, 'concurrent cold start serializes into strictly one disk build');

  // Even a matching snapshot is unusable if the search schema is damaged.
  closeSearchIndex();
  const damaged = new DatabaseSync(indexPath);
  try { damaged.exec('DROP TABLE doc_pool'); } finally { damaged.close(); }
  const repaired = await refreshDiskSearchIndex({ minIntervalMs: 15 * 60_000 });
  assert.deepEqual(repaired, { rebuilt: true, docs: afterCooldown.docs });
  assert.deepEqual((await loadPool({ ...filters, tag: null, tab: 'time', q: token3, now })).items.map((i) => i.id), [id(7)]);
  assert.equal(await readFile(legacyPath, 'utf8'), 'previous release uses this file');
});
