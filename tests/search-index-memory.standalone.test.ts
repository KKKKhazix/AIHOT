import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { ENGLISH } from "@aihot/contracts/english";
import { sql, type Db } from "@aihot/backend/db";
import { dispatchLocalCacheInvalidation, setCacheNotifyConnectedForTest } from "@aihot/backend/lib/cache-notify";
import { sha256 } from "@aihot/backend/lib/ids";
import {
  BitSlicedIndexForTest, createCorpusFromRowsForTest, isSearchIndexDirtyForTest, removeHashSlotForTest,
  resetSearchIndexForTest, searchListedBySubstrings, searchPoolIds, setFullXorMaxPubsForTest,
} from "@aihot/backend/publication/search-index";

const at = new Date("2026-01-01T12:00:00Z");
const browse = { filters: { channel: "all", category: null, tag: null }, tab: "time", now: at,
  offset: 0, limit: 40, cap: 2000, terms: [] as string[], entityTag: null } as const;
const api = { mode: "all", by: "timeline", category: null, windowStartMs: 0, nowMs: +at, after: null, limit: 40 } as const;

function pub(id: string, title: string, summary: string | null = null) {
  return { article_id: id, source_id: "source", visibility: "public", eligible: true, selected: false,
    seat: true, channel: "news" as const, category: null, tags: [] as string[], score: null,
    timeline_at: at, sort_at: at, pub_or_disc: at, visible_after: null, title, summary,
    search_text: [title, summary].filter(Boolean).join(" "), updated_at: at, row_sig: "1" };
}

function fixtureDb(rowsFor: (query: TemplateStringsArray) => unknown[]) {
  return ((query: TemplateStringsArray) => {
    const rows = rowsFor(query);
    return Object.assign(Promise.resolve(rows), {
      async forEach(accept: (row: unknown) => void) {
        rows.forEach(accept);
        return { count: rows.length };
      },
    });
  }) as unknown as Db;
}

function accuracyTests() {
  test("removing an absent or already removed slot preserves the other publications sharing a hash", () => {
    const slots = new Map<string, number | number[]>([["shared", [0, 3, 5]]]);
    const remove = (slot: number) => removeHashSlotForTest(slots, "shared", slot);
    remove(9);
    assert.deepEqual(slots.get("shared"), [0, 3, 5]);
    remove(3);
    remove(3);
    assert.deepEqual(slots.get("shared"), [0, 5]);
    remove(5);
    remove(5);
    assert.equal(slots.get("shared"), 0);
    remove(0);
    remove(0);
    assert.equal(slots.has("shared"), false);
    slots.set("shared", [7]);
    remove(7);
    assert.equal(slots.has("shared"), false);
  });

  test("compact search preserves direct/body ordering, short Han matches, v1 boundaries and visibility", async () => {
    const rows = [
      pub("a", "芯片 GPU"), pub("b", "新品", "GPU"), pub("c", "机房"), pub("d", "公告"),
      { ...pub("e", "芯片 GPU"), visibility: "withdrawn" },
      { ...pub("f", "芯片 GPU"), eligible: false, selected: true, visible_after: new Date(+at + 1) },
      { ...pub("g", "公告"), tags: ["entity:chip"] },
    ];
    const bodies = ["", "gpu 规格", "superGPU 核心", "GPU acceleration", "gpu", "gpu", ""];
    const pool = rows.map((r, i) => ({ article_id: r.article_id, direct: r.search_text, body: bodies[i]!, row_sig: "2" }));
    const c = await createCorpusFromRowsForTest(rows.length, rows, pool);
    for (const term of ["芯", "芯片"]) assert.deepEqual(c.pool({ ...browse, terms: [term] }), { ids: ["a"], total: 1 });
    for (const term of ["g", "gp", "gpu"]) assert.deepEqual(c.pool({ ...browse, terms: [term] }), { ids: ["b", "a"], total: 2 });
    assert.deepEqual(c.pool({ ...browse, tab: "relevance", terms: ["gpu"] }).ids, ["a", "b", "d", "c"]);
    assert.deepEqual(c.v1({ ...api, terms: ["gpu"] }), ["d", "b", "a"]);
    assert.deepEqual(c.v1({ ...api, terms: ["gpu", "accel"] }), ["d"]);
    assert.deepEqual(c.pool({ ...browse, terms: ["absent"], entityTag: "entity:chip" }).ids, ["g"]);
    const differing = await createCorpusFromRowsForTest(1, [rows[0]!], [{ ...pool[0]!, direct: "Other" }]);
    assert.deepEqual(differing.pool({ ...browse, terms: ["gpu"] }), { ids: ["a"], total: 0 });
  });

  test("listed substrings intersect terms, verify the report text, then apply visibility, ordering and the limit", async t => {
    resetSearchIndexForTest();
    t.after(resetSearchIndexForTest);
    const rows = [
      pub("a", "preABC-7"), pub("b", "preABC_7"), { ...pub("c", "preABC.7"), timeline_at: new Date(+at - 1) },
      pub("mixed", "abc words then 7"), pub("body", "no terms"),
      { ...pub("blocked", "abc7"), source_id: "isolated" },
      { ...pub("withdrawn", "abc7"), visibility: "withdrawn" },
      { ...pub("future", "abc7"), selected: true, visible_after: new Date(+at + 1) },
      { ...pub("ordinary", "abc7"), visible_after: new Date(+at + 1) },
      { ...pub("unreleased", "abc7"), selected: true },
    ];
    const db = fixtureDb(query => {
      const text = query.join("?");
      if (text.includes("pg_current_snapshot")) return [{ snap: "one", db_now: at }];
      if (text.includes("count(*)::int AS n")) return [{ n: text.includes("publications") ? rows.length : 0 }];
      if (text.includes("title, summary, search_text")) return rows;
      if (text.includes("SELECT article_id, direct, body")) return [{ article_id: "body", direct: "", body: "ABC7", row_sig: "1" }];
      if (text.includes("SELECT id, tier, participation_mode")) return [{ id: "isolated", tier: "T2", participation_mode: "isolated", row_sig: "1" }];
      return [];
    });
    Object.assign(db, { unsafe: async () => [{ snap: "one" }] });
    const opts = { tokens: ["bC", "7", ""], compactKey: "ABC7", now: at };
    assert.deepEqual(await searchListedBySubstrings(db, opts), ["ordinary", "b", "a", "c"]);
    assert.deepEqual(await searchListedBySubstrings(db, { ...opts, limit: 1 }), ["ordinary"]);
    assert.deepEqual(await searchListedBySubstrings(db, { ...opts, tokens: ["missing", "7"] }), []);
  });

  test("English hashes cover a shared summary, slot zero and revoked originals", { skip: !ENGLISH }, async () => {
    const rows = [pub("a", "独家报道", "共用摘要"), pub("b", "共用摘要", "共用摘要")];
    const pool = rows.map(r => ({ article_id: r.article_id, direct: r.search_text, body: "", row_sig: "1" }));
    const copies = [
      { zh_hash: sha256("独家报道"), en: "Exclusive", original_of: null, updated_at: at, row_sig: "1" },
      { zh_hash: sha256("共用摘要"), en: "Shared title", original_of: "original", updated_at: at, row_sig: "2" },
    ];
    for (const [allowed, expected] of [[["original"], ["b", "a"]], [[], []]] as const) {
      const c = await createCorpusFromRowsForTest(2, rows, pool, copies, allowed);
      assert.deepEqual(c.pool({ ...browse, terms: ["exclusive"] }).ids, ["a"]);
      assert.deepEqual(c.v1({ ...api, terms: ["shared"] }), expected);
      assert.deepEqual(c.pool({ ...browse, terms: ["shared"] }).ids, expected);
    }
  });

  test("clean connected searches issue no SQL; invalidation during synchronization requires another snapshot", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: +at });
    resetSearchIndexForTest();
    setFullXorMaxPubsForTest(0);
    setCacheNotifyConnectedForTest(true);
    t.after(() => {
      setFullXorMaxPubsForTest(5000);
      resetSearchIndexForTest();
      setCacheNotifyConnectedForTest(null);
    });
    const row = { ...pub("id", "searchable"), updated_at: new Date(+at - 86_400_000) };
    let statements = 0;
    let snapshot = "fixed";
    let duringSnapshot: (() => void) | undefined;
    const db = fixtureDb(query => {
      statements++;
      const text = query.join("?");
      if (text.includes("pg_current_snapshot")) {
        duringSnapshot?.();
        return [{ snap: snapshot, db_now: at }];
      }
      if (text.includes("SELECT updated_at AS m")) return [{ m: row.updated_at }];
      if (text.includes("AS rpub_n")) return [{ pub_max: row.updated_at, rpub_n: 0, rpub_xor: "0", blk_n: 0,
        blk_xor: "0", source_n: 0, source_xor: "0", en_max: null, ren_n: 0, ren_xor: "0" }];
      if (text.includes("count(*)::int AS n")) return [{ n: text.includes("publications") ? 1 : 0 }];
      if (text.includes("title, summary, search_text")) return [row];
      return [];
    });
    const begin = t.mock.method(sql, "begin", async (isolation: string, body: (db: Db) => Promise<unknown>) => {
      assert.equal(isolation, "isolation level repeatable read read only");
      return body(db);
    });
    const probe = t.mock.method(sql, "unsafe", async (query: string) => {
      assert.match(query, /pg_current_snapshot\(\).*FROM pool_search/);
      statements++;
      return [{ snap: snapshot }];
    });
    const read = () => searchPoolIds(sql, { ...browse, terms: ["searchable"] });
    assert.deepEqual((await read()).ids, ["id"]);
    assert.equal(isSearchIndexDirtyForTest(), false);
    const warm = statements;
    dispatchLocalCacheInvalidation("hot");
    await read();
    assert.equal(statements, warm);
    dispatchLocalCacheInvalidation("lists");
    assert.equal(isSearchIndexDirtyForTest(), true);
    duringSnapshot = () => dispatchLocalCacheInvalidation("content-wide:id");
    await read();
    assert.equal(statements, warm + 1);
    assert.equal(isSearchIndexDirtyForTest(), true, "a content-wide change during the snapshot still needs a sync");
    duringSnapshot = undefined;
    await read();
    await read();
    assert.equal(statements, warm + 2);
    t.mock.timers.tick(60_000);
    await read();
    assert.equal(statements, warm + 3);
    const reconnect = () => {
      setCacheNotifyConnectedForTest(false);
      setCacheNotifyConnectedForTest(true);
    };
    reconnect();
    duringSnapshot = reconnect;
    await read();
    assert.equal(statements, warm + 4);
    duringSnapshot = undefined;
    await read();
    await read();
    assert.equal(statements, warm + 5, "a reconnect during sync requires exactly one further snapshot");
    const transactions = begin.mock.callCount();
    assert.equal(probe.mock.callCount(), 0);
    setCacheNotifyConnectedForTest(false);
    await read();
    await read();
    assert.equal(statements, warm + 7);
    assert.equal(probe.mock.callCount(), 2);
    assert.equal(begin.mock.callCount(), transactions, "unchanged offline snapshots cost a single SELECT each");
    snapshot = "unrelated-commit";
    await read();
    assert.equal(probe.mock.callCount(), 3);
    assert.equal(begin.mock.callCount(), transactions + 1, "a changed offline snapshot opens a consistent transaction");
    const synced = statements;
    await read();
    assert.equal(statements, synced + 1);
    assert.equal(begin.mock.callCount(), transactions + 1);
    setFullXorMaxPubsForTest(1);
    setCacheNotifyConnectedForTest(true);
    dispatchLocalCacheInvalidation("content-wide:id");
    assert.equal(isSearchIndexDirtyForTest(), true);
    const probes = probe.mock.callCount();
    await read();
    assert.equal(isSearchIndexDirtyForTest(), false);
    await read();
    assert.equal(statements, synced + 3, "small connected sites check each snapshot with one SELECT");
    assert.equal(probe.mock.callCount(), probes + 2);
    assert.equal(begin.mock.callCount(), transactions + 1);
  });

  test("the safety read detects a revoked old translation even when the latest translation is unchanged", { skip: !ENGLISH }, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: +at });
    resetSearchIndexForTest();
    setFullXorMaxPubsForTest(0);
    setCacheNotifyConnectedForTest(true);
    t.after(() => {
      resetSearchIndexForTest();
      setFullXorMaxPubsForTest(5000);
      setCacheNotifyConnectedForTest(null);
    });
    const old = new Date(+at - 86_400_000);
    const row = { ...pub("p", "原文"), updated_at: old };
    const latest = { zh_hash: sha256("其他"), en: "other", updated_at: old, original_of: null, row_sig: "2" };
    const removed = { zh_hash: sha256(row.title), en: "exclusive", updated_at: new Date(+old - 1000), original_of: null, row_sig: "1" };
    let revoked = false;
    const db = fixtureDb(query => {
      const text = query.join("?");
      if (text.includes("pg_current_snapshot")) return [{ snap: revoked ? "after" : "before", db_now: at }];
      if (text.includes("AS rpub_n")) return [{ pub_max: old, rpub_n: 0, rpub_xor: "0", blk_n: 0, blk_xor: "0",
        source_n: 0, source_xor: "0", en_max: old, ren_n: 0, ren_xor: "0" }];
      if (text.includes("AS sig")) return [{ n: 1, sig: "2" }];
      if (text.includes("count(*)::int AS n")) return [{ n: text.includes("english_copy") && !revoked ? 2 : 1 }];
      if (text.includes("SELECT updated_at AS m")) return [{ m: old }];
      if (text.includes("title, summary, search_text")) return [row];
      if (text.includes("ORDER BY zh_hash")) return revoked ? [latest] : [removed, latest];
      return [];
    });
    t.mock.method(sql, "begin", (_isolation: string, body: (db: Db) => Promise<unknown>) => body(db));
    const read = () => searchPoolIds(sql, { ...browse, terms: ["exclusive"] });
    assert.deepEqual((await read()).ids, ["p"]);
    revoked = true;
    assert.deepEqual((await read()).ids, ["p"]);
    t.mock.timers.tick(60_000);
    assert.deepEqual((await read()).ids, []);
  });
}

const count = 51_000;
function article(i: number) {
  const title = `芯片研究进展第${i}期：新一代推理系统发布`;
  const summary = `本次实验比较不同规模模型在实际应用中的性能。研究团队公布了训练设置、测试数据以及多轮对照实验的结果。第${i}次评估涵盖中英文任务和长文本推理。`;
  return { ...pub(String(i), title, summary), search_text: `${title} ${summary} 人工智能 inference research update` };
}

// Deterministic mixed-language reports with different numbers, topics, phrases and lengths per row.
const subjects = ["模型训练", "推理服务", "开发团队", "设备厂商", "研究小组", "数据中心", "编译器", "应用平台"];
const findings = ["完成了新一轮评估", "公布了对比结果", "缩短了执行时间", "改进了数据处理", "增加了上下文长度", "验证了计算效率"];
const workloads = ["document ranking", "speech recognition", "multilingual inference", "long context evaluation", "vision benchmarks"];
function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
}

// Vary the prose without charging either search implementation for generating millions of sentences.
// PostgreSQL supplies already-written bodies. Both processes start with the same paragraph fixtures.
function makeParagraphs() {
  return Array.from({ length: 4096 }, (_, i) => {
    const draw = random(i + 1);
    return Array.from({ length: 8 }, () =>
      `${subjects[draw(subjects.length)]}${findings[draw(findings.length)]}。Trial ${draw(10000)} measured ${draw(1000)} ms on ${workloads[draw(workloads.length)]}.
`
    ).join("");
  });
}

function body(i: number, paragraphs: string[]) {
  const draw = random(i + 1);
  const target = 6144 + draw(4096);
  const pieces = [`Report ${i}.
`];
  let bytes = Buffer.byteLength(pieces[0]!);
  while (bytes < target) {
    const paragraph = paragraphs[draw(paragraphs.length)]!;
    const length = Buffer.byteLength(paragraph);
    if (bytes + length > 10240) break;
    pieces.push(paragraph);
    bytes += length;
  }
  return pieces.join("");
}

// One materialized PG-sized result, then an event-loop turn before the next keyset page.
async function* batched<T>(rows: Iterable<T>) {
  let batch: T[] = [];
  for (const row of rows) {
    batch.push(row);
    if (batch.length === 2000) {
      yield* batch;
      batch = [];
      await setImmediate();
    }
  }
  yield* batch;
}

// The production pool query calls postgres.js forEach while its 2,000-row page is decoded.
async function* streamed<T>(rows: Iterable<T>) {
  let received = 0;
  for (const row of rows) {
    yield row;
    if (++received % 2000 === 0) await setImmediate();
  }
}

function* publications() {
  for (let i = 0; i < count; i++) yield article(i);
}
function* poolRows(paragraphs: string[]) {
  for (let i = 0; i < count; i++) yield { article_id: String(i), direct: article(i).search_text, body: body(i, paragraphs), row_sig: "1" };
}

// Reconstruct the previous resident representation, including its shared direct/search buffer,
// per-Chinese-text sets, per-slot metadata and the same byte-gram matrix. Stream both fixtures:
// neither measurement charges the old implementation for holding two complete SQL results.
async function uncompressed(paragraphs: string[]) {
  const pool = new Map<string, { directStr: string; directBuf: Buffer; bodyBuf: Buffer; rowSig: bigint }>();
  const pubs = new Map();
  const bySlot = [];
  const chinese = new Map<string, Set<number>>();
  const index = new BitSlicedIndexForTest(1024, 4096);
  index.reset(count);
  let stored = index.byteLength;
  for await (const r of batched(poolRows(paragraphs))) {
    const directStr = r.direct.toLowerCase();
    const directBuf = Buffer.from(directStr);
    const bodyBuf = Buffer.from(r.body.toLowerCase());
    pool.set(r.article_id, { directStr, directBuf, bodyBuf, rowSig: 1n });
    stored += directBuf.length + bodyBuf.length + 2 * directStr.length;
  }
  for await (const r of batched(publications())) {
    const slot = index.allocSlot();
    const entry = pool.get(r.article_id)!;
    const searchTextStr = r.search_text.toLowerCase();
    const searchTextBuf = entry.directStr === searchTextStr ? entry.directBuf : Buffer.from(searchTextStr);
    const titleLowerBuf = Buffer.from(r.title.toLowerCase());
    const meta = { slot, id: r.article_id, sourceId: r.source_id, visibility: r.visibility, eligible: r.eligible,
      selected: r.selected, seat: r.seat, channel: r.channel, category: r.category, tags: r.tags, score: r.score,
      timelineAtMs: +r.timeline_at, sortAtMs: +r.sort_at, publishedOrDiscoveredMs: +r.pub_or_disc, visibleAfterMs: -Infinity,
      titleZh: r.title, summaryZh: r.summary, searchTextStr, searchTextBuf, titleLowerBuf, rowSig: 1n };
    pubs.set(r.article_id, meta);
    bySlot[slot] = meta;
    index.addBuffer(slot, searchTextBuf);
    index.addBuffer(slot, titleLowerBuf);
    index.addBuffer(slot, entry.bodyBuf);
    for (const key of [r.title, r.summary!]) {
      let slots = chinese.get(key);
      if (!slots) chinese.set(key, slots = new Set());
      slots.add(slot);
      stored += 8;
    }
    stored += titleLowerBuf.length + 2 * (searchTextStr.length + r.title.length + r.summary!.length);
    if (searchTextBuf !== entry.directBuf) stored += searchTextBuf.length;
  }
  return { pool, pubs, bySlot, chinese, index, storedBytes: () => stored };
}

async function measure(mode: string) {
  const paragraphs = makeParagraphs();
  global.gc!();
  const start = process.memoryUsage();
  const index = mode === "before" ? await uncompressed(paragraphs)
    : await createCorpusFromRowsForTest(count, batched(publications()), streamed(poolRows(paragraphs)));
  // Let Node finish its queued native buffer/stream cleanup, as it does between PostgreSQL batches.
  await setImmediate();
  global.gc!();
  await setImmediate();
  global.gc!();
  const end = process.memoryUsage();
  // Use the retained structure after GC so both subprocesses measure a live corpus.
  return { stored: index.storedBytes(), heap: end.heapUsed - start.heapUsed, external: end.external - start.external,
    rss: end.rss - start.rss };
}

const mode = process.argv[2];
if (mode === "before" || mode === "after") {
  console.log(JSON.stringify(await measure(mode)));
} else {
  accuracyTests();
  test("51,000 articles cut retained text bytes, live heap plus external memory and RSS growth by at least half", () => {
    const run = (mode: string): Awaited<ReturnType<typeof measure>> => JSON.parse(execFileSync(process.execPath,
      ["--expose-gc", import.meta.filename, mode], { encoding: "utf8" }));
    const before = run("before");
    const after = run("after");
    for (const key of ["stored", "heap", "external", "rss"] as const) {
      const mb = (bytes: number) => (bytes / 1_000_000).toFixed(2);
      console.log(`51,000 rows ${key}: ${mb(before[key])} -> ${mb(after[key])} MB`);
    }
    assert.ok(after.stored <= before.stored / 2);
    assert.ok(after.heap + after.external <= (before.heap + before.external) / 2);
    assert.ok(after.rss <= before.rss / 2);
  });
}
