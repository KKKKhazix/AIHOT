import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { ENGLISH } from "@aihot/contracts/english";
import { sql, type Db } from "@aihot/backend/db";
import { dispatchLocalCacheInvalidation, setCacheNotifyConnectedForTest } from "@aihot/backend/lib/cache-notify";
import { sha256 } from "@aihot/backend/lib/ids";
import {
  createCorpusFromRowsForTest, isSearchIndexDirtyForTest, openCorpusFromDiskForTest,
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

function fixtureDb(rowsFor: (query: TemplateStringsArray, params: unknown[]) => unknown[]) {
  return ((query: TemplateStringsArray, ...params: unknown[]) => {
    const rows = rowsFor(query, params);
    return Object.assign(Promise.resolve(rows), {
      async forEach(accept: (row: unknown) => void) {
        rows.forEach(accept);
        return { count: rows.length };
      },
    });
  }) as unknown as Db;
}

function accuracyTests() {
  test("disk search preserves direct/body ordering, short Han matches, v1 boundaries and visibility", async () => {
    const rows = [
      pub("a", "芯片 GPU"), pub("b", "新品", "GPU"), pub("c", "机房"), pub("d", "公告"),
      { ...pub("e", "芯片 GPU"), visibility: "withdrawn" },
      { ...pub("f", "芯片 GPU"), eligible: false, selected: true, visible_after: new Date(+at + 1) },
      { ...pub("g", "公告"), tags: ["entity:chip"] },
    ];
    const bodies = ["", "gpu 规格", "superGPU 核心", "GPU acceleration", "gpu", "gpu", ""];
    const pool = rows.map((r, i) => ({ article_id: r.article_id, direct: r.search_text, body: bodies[i]!, row_sig: "2" }));
    const c = await createCorpusFromRowsForTest(rows.length, rows, pool);
    try {
      for (const term of ["芯", "芯片"]) assert.deepEqual(await c.pool({ ...browse, terms: [term] }), { ids: ["a"], total: 1 });
      for (const term of ["g", "gp", "gpu"]) assert.deepEqual(await c.pool({ ...browse, terms: [term] }), { ids: ["b", "a"], total: 2 });
      assert.deepEqual((await c.pool({ ...browse, tab: "relevance", terms: ["gpu"] })).ids, ["a", "b", "d"]);
      assert.deepEqual(await c.v1({ ...api, terms: ["gpu"] }), ["d", "b", "a"]);
      assert.deepEqual(await c.v1({ ...api, terms: ["gpu", "accel"] }), ["d"]);
      assert.deepEqual((await c.pool({ ...browse, terms: ["absent"], entityTag: "entity:chip" })).ids, ["g"]);
    } finally {
      c.close();
    }
    const differing = await createCorpusFromRowsForTest(1, [rows[0]!], [{ ...pool[0]!, direct: "Other" }]);
    try {
      assert.deepEqual(await differing.pool({ ...browse, terms: ["gpu"] }), { ids: ["a"], total: 0 });
    } finally {
      differing.close();
    }
  });

  test("a Latin or digit term must start a word in every field; names keep their capitalised parts, other terms match anywhere", async () => {
    const lower = (r: ReturnType<typeof pub>) => ({ ...r, search_text: r.search_text.toLowerCase() });
    const rows = [
      lower(pub("anthropic", "Anthropic 发布 Chrome 插件", "35 three threads")), lower(pub("hr", "企业HR工具", "HRM 选型")),
      lower(pub("chatgpt", "新功能", "ChatGPT 上线语音")), lower(pub("handle", "chatgpt-5.5 lands")),
      { ...pub("original", "原题"), original_title: "ChatGPT launches", search_text: "原题 chatgpt launches" },
      lower(pub("qwen", "Qwen4 与 GPT4o 对比")), lower(pub("english", "译文")), lower(pub("body", "正文")),
    ];
    const bodies: Record<string, string> = { anthropic: "through chromehr", body: "ask hr, not three" };
    const pool = rows.map(r => ({ article_id: r.article_id, direct: r.search_text, body: bodies[r.article_id] ?? "", row_sig: "1" }));
    pool.find(r => r.article_id === "original")!.direct += " 历史关键词";
    const copies = [{ zh_hash: sha256("译文"), en: "OpenClaw ships", original_of: null, updated_at: at, row_sig: "1" }];
    const c = await createCorpusFromRowsForTest(rows.length, rows, pool, copies);
    try {
      for (const [q, listed, inBodyOnly] of [
        ["hr", "hr", "body"], ["hrm", "hr", ""], ["h", "hr", "body"], ["thro", "", "anthropic"], ["anthr", "anthropic", ""], ["工具", "hr", ""],
        ["gpt", "chatgpt,original,qwen", ""], ["gpt 语音", "chatgpt", ""], ["chatgpt", "chatgpt,handle,original", ""], ["gpt-5.5", "handle", ""], ["t-5", "handle", ""],
        ["4", "qwen", ""], ["qwen 4", "qwen", ""], ["4o", "qwen", ""], ["5", "handle", ""], ["35", "anthropic", ""],
        ...(ENGLISH ? [["claw", "english", ""], ["law", "", ""]] : []),
      ] as const) {
        const terms = q!.split(" ");
        const direct = listed!.split(",").filter(Boolean);
        const all = [...direct, ...inBodyOnly!.split(",").filter(Boolean)].sort();
        const time = await c.pool({ ...browse, terms });
        const relevance = await c.pool({ ...browse, tab: "relevance", terms });
        assert.deepEqual([time.ids.sort(), time.total], [direct, direct.length], q);
        assert.deepEqual([relevance.ids.sort(), relevance.total], [all, all.length], q);
        assert.deepEqual((await c.v1({ ...api, terms })).sort(), all, q);
      }
      assert.deepEqual((await c.pool({ ...browse, tab: "relevance", terms: ["gpt", "历史关键词"] })).ids, ["original"]);
    } finally {
      c.close();
    }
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
      try {
        assert.deepEqual((await c.pool({ ...browse, terms: ["exclusive"] })).ids, ["a"]);
        assert.deepEqual(await c.v1({ ...api, terms: ["shared"] }), expected);
        assert.deepEqual((await c.pool({ ...browse, terms: ["shared"] })).ids, expected);
        // Verify idx_en_orig is indexed for UPDATE english SET allowed = 1 WHERE original_of = ?.
        const ro = new DatabaseSync(c.filePath, { readOnly: true });
        try {
          const plan = ro.prepare("EXPLAIN QUERY PLAN UPDATE english SET allowed = 1 WHERE original_of = ?").all("original") as Array<{ detail: string }>;
          assert.ok(plan.some(r => r.detail.includes("idx_en_orig")), `expected idx_en_orig index scan, got ${JSON.stringify(plan)}`);
        } finally {
          ro.close();
        }
      } finally {
        c.close();
      }
    }
  });

  test("atomic disk swap lets an existing read-only reader finish safely while new readers see the updated snapshot", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aihot-search-swap-"));
    try {
      const activePath = path.join(dir, "current.sqlite");
      const nextPath = path.join(dir, ".build.next.sqlite");
      const v1Rows = [pub("v1", "初始文章 alpha")];
      const built1 = await createCorpusFromRowsForTest(1, v1Rows, v1Rows.map(r => ({ article_id: r.article_id, direct: r.search_text, body: "", row_sig: "1" })), [], [], { diskPath: activePath });
      const v2Rows = [pub("v2", "更新文章 beta")];
      const built2 = await createCorpusFromRowsForTest(1, v2Rows, v2Rows.map(r => ({ article_id: r.article_id, direct: r.search_text, body: "", row_sig: "2" })), [], [], { diskPath: nextPath });
      built2.close();
      renameSync(nextPath, activePath);
      // The already-open read-only descriptor still serves v1 cleanly across POSIX rename.
      assert.deepEqual((await built1.pool({ ...browse, terms: ["alpha"] })).ids, ["v1"]);
      built1.close();
      // A newly opened reader sees v2 immediately.
      const reader2 = openCorpusFromDiskForTest(activePath);
      try {
        assert.deepEqual((await reader2.pool({ ...browse, terms: ["alpha"] })).ids, []);
        assert.deepEqual((await reader2.pool({ ...browse, terms: ["beta"] })).ids, ["v2"]);
      } finally {
        reader2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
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

  test("a large recent English window diffs signatures before checking delta overflow and fetches only changed translations", { skip: !ENGLISH }, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: +at });
    resetSearchIndexForTest();
    setFullXorMaxPubsForTest(0);
    setCacheNotifyConnectedForTest(true);
    t.after(() => {
      resetSearchIndexForTest();
      setFullXorMaxPubsForTest(5000);
      setCacheNotifyConnectedForTest(null);
    });
    const row = { ...pub("p", "最新标题"), updated_at: new Date(+at - 86_400_000) };
    const existingEn = Array.from({ length: 550 }, (_, i) => ({
      zh_hash: sha256(`历史标题${i}`), en: `historical title ${i}`, original_of: null, updated_at: at, row_sig: String(i + 10),
    }));
    const addedEn = { zh_hash: sha256(row.title), en: "freshbatch", original_of: null, updated_at: new Date(+at + 1000), row_sig: "9999" };
    let added = false;
    let fullPubScans = 0;
    const fetchedEnBatches: string[][] = [];
    const xorOf = (list: ReadonlyArray<{ row_sig: string }>) => list.reduce((acc, r) => acc ^ BigInt(r.row_sig), 0n).toString();
    const db = fixtureDb((query, params) => {
      const text = query.join("?");
      const allEn = added ? [...existingEn, addedEn] : existingEn;
      if (text.includes("pg_current_snapshot")) return [{ snap: added ? "s2" : "s1", db_now: at }];
      if (text.includes("AS rpub_n")) return [{
        pub_max: row.updated_at, rpub_n: 0, rpub_xor: "0", blk_n: 0, blk_xor: "0", source_n: 0, source_xor: "0",
        en_max: added ? addedEn.updated_at : at, ren_n: allEn.length, ren_xor: xorOf(allEn),
      }];
      if (text.includes("count(*)::int AS n")) return [{ n: allEn.length }];
      if (text.includes("SELECT updated_at AS m")) return [{ m: row.updated_at }];
      if (text.includes("title, summary, search_text")) { fullPubScans++; return [row]; }
      if (text.includes("ORDER BY zh_hash")) return allEn;
      if (text.includes("WHERE zh_hash = ANY")) {
        const batch = params[0] as string[];
        fetchedEnBatches.push(batch);
        return allEn.filter(r => batch.includes(r.zh_hash));
      }
      if (text.includes("FROM english_copy WHERE en IS NOT NULL AND updated_at >=")) return allEn.map(r => ({ zh_hash: r.zh_hash, row_sig: r.row_sig }));
      return [];
    });
    t.mock.method(sql, "begin", (_isolation: string, body: (db: Db) => Promise<unknown>) => body(db));
    assert.deepEqual((await searchPoolIds(sql, { ...browse, terms: ["freshbatch"] })).ids, []);
    assert.equal(fullPubScans, 1);
    added = true;
    dispatchLocalCacheInvalidation("lists");
    assert.deepEqual((await searchPoolIds(sql, { ...browse, terms: ["freshbatch"] })).ids, ["p"]);
    assert.equal(fullPubScans, 1, "diffing 550 unchanged recent English signatures must not trigger a full rebuild");
    assert.deepEqual(fetchedEnBatches, [[addedEn.zh_hash]], "only the single changed translation should be fetched");
  });

  test("common-term relevance yields to the event loop and v1 pre-filters selected windows with deterministic tie-breaking", async () => {
    const rows = Array.from({ length: 650 }, (_, i) => {
      const t = new Date(+at - Math.floor(i / 3) * 86_400_000);
      return {
        ...pub(`doc-${String(i).padStart(4, "0")}`, `模型系统评测 ${i}`),
        selected: i < 30, seat: i < 30, visible_after: i < 30 ? t : null,
        timeline_at: t, sort_at: t, pub_or_disc: t,
      };
    });
    const pool = rows.map(r => ({ article_id: r.article_id, direct: r.search_text, body: "模型训练正文", row_sig: "1" }));
    const c = await createCorpusFromRowsForTest(rows.length, rows, pool);
    try {
      let yieldedBeforeFinish = false;
      const searchPromise = c.pool({ ...browse, tab: "relevance", terms: ["模型"], limit: 20 });
      globalThis.setImmediate(() => { yieldedBeforeFinish = true; });
      const res = await searchPromise;
      assert.equal(res.total, 650);
      assert.equal(yieldedBeforeFinish, true, "large relevance scans must yield to the event loop");

      // v1 selected 7-day window breaks sort_ms ties by article_id DESC cleanly after cutoff.
      const v1Ids = await c.v1({
        mode: "selected", by: "timeline", category: null, terms: ["模型"],
        windowStartMs: +at - 2 * 86_400_000, nowMs: +at, after: null, limit: 5,
      });
      assert.deepEqual(v1Ids, ["doc-0002", "doc-0001", "doc-0000", "doc-0005", "doc-0004"]);
    } finally {
      c.close();
    }
  });

  test("repeated delta updates to the same publication and English keys do not double-count against MAX_DELTA_ROWS", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: +at });
    resetSearchIndexForTest();
    setFullXorMaxPubsForTest(0);
    setCacheNotifyConnectedForTest(true);
    t.after(() => {
      resetSearchIndexForTest();
      setFullXorMaxPubsForTest(5000);
      setCacheNotifyConnectedForTest(null);
    });
    const batchSize = 300;
    let round = 0, fullPubScans = 0;
    const makePubs = (r: number) => Array.from({ length: batchSize }, (_, i) => ({
      ...pub(`dup-${i}`, `固定中文标题${i}`, `摘要版本 DeltaRound${r}`),
      updated_at: new Date(+at + r * 1000), row_sig: String((r + 1) * 1000 + i),
    }));
    const makeEn = (r: number) => Array.from({ length: batchSize }, (_, i) => ({
      zh_hash: sha256(`固定中文标题${i}`), en: `repeat translation ${i} CopyTurn${r}`,
      original_of: null, updated_at: new Date(+at + r * 1000), row_sig: String((r + 1) * 10000 + i),
    }));
    const xorOf = (list: ReadonlyArray<{ row_sig: string }>) => list.reduce((acc, r) => acc ^ BigInt(r.row_sig), 0n).toString();
    const db = fixtureDb((query, params) => {
      const text = query.join("?");
      const curPubs = makePubs(round);
      const curEn = makeEn(round);
      if (text.includes("pg_current_snapshot")) return [{ snap: `s${round}`, db_now: new Date(+at + round * 1000) }];
      if (text.includes("AS rpub_n")) return [{
        pub_max: new Date(+at + round * 1000), rpub_n: curPubs.length, rpub_xor: xorOf(curPubs),
        blk_n: 0, blk_xor: "0", source_n: 0, source_xor: "0",
        en_max: new Date(+at + round * 1000), ren_n: curEn.length, ren_xor: xorOf(curEn),
      }];
      if (text.includes("SELECT updated_at AS m")) return [{ m: new Date(+at + round * 1000) }];
      if (text.includes("WHERE article_id = ANY") && text.includes("FROM publications")) {
        const ids = new Set(params[0] as string[]);
        return curPubs.filter(r => ids.has(r.article_id));
      }
      if (text.includes("WHERE article_id = ANY") && text.includes("FROM pool_search")) {
        const ids = new Set(params[0] as string[]);
        return curPubs.filter(r => ids.has(r.article_id)).map(r => ({ article_id: r.article_id, direct: r.search_text, body: "", row_sig: r.row_sig }));
      }
      if (text.includes("title, summary, search_text")) { fullPubScans++; return curPubs; }
      if (text.includes("FROM pool_search WHERE article_id >")) return curPubs.map(r => ({ article_id: r.article_id, direct: r.search_text, body: "", row_sig: r.row_sig }));
      if (text.includes("FROM publications WHERE updated_at >=")) return curPubs.map(r => ({ article_id: r.article_id, row_sig: r.row_sig }));
      if (text.includes("ORDER BY zh_hash")) return curEn;
      if (text.includes("WHERE zh_hash = ANY")) {
        const hashes = new Set(params[0] as string[]);
        return curEn.filter(r => hashes.has(r.zh_hash));
      }
      if (text.includes("FROM english_copy WHERE en IS NOT NULL AND updated_at >=")) return curEn.map(r => ({ zh_hash: r.zh_hash, row_sig: r.row_sig }));
      return [];
    });
    t.mock.method(sql, "begin", (_isolation: string, body: (db: Db) => Promise<unknown>) => body(db));
    // "DeltaRound1" is found by its part "round1" both on disk and before the next build.
    // Initial build (round 0), then update the same 300 publications twice (round 1 -> 300 in deltaPubs, round 2 -> 300+300 would overflow if double-counted).
    assert.equal((await searchPoolIds(sql, { ...browse, terms: ["round0"], limit: 5 })).total, batchSize);
    assert.equal(fullPubScans, 1);
    round = 1; dispatchLocalCacheInvalidation("lists");
    assert.equal((await searchPoolIds(sql, { ...browse, terms: ["round1"], limit: 5 })).total, batchSize);
    assert.equal(fullPubScans, 1);
    round = 2; dispatchLocalCacheInvalidation("lists");
    assert.equal((await searchPoolIds(sql, { ...browse, terms: ["round2"], limit: 5 })).total, batchSize);
    if (ENGLISH) assert.equal((await searchPoolIds(sql, { ...browse, terms: ["turn2"], limit: 5 })).total, batchSize);
    assert.equal(fullPubScans, 1, "re-updating the same 300 delta keys must not double-count and trigger a full rebuild");
  });

  test("worker shutdown disarms the search index maintainer before draining queues and awaits inflight completion before closeDb", () => {
    const workerMain = readFileSync(new URL("../apps/worker/src/main.ts", import.meta.url), "utf8");
    const shutdown = workerMain.slice(workerMain.indexOf("const shutdown"));
    const stopIndexPos = shutdown.indexOf("stopSearchIndex()");
    const stopBossPos = shutdown.indexOf("stopBoss()");
    const awaitIndexPos = shutdown.indexOf("await searchIndexStopped");
    const closeDbPos = shutdown.indexOf("await closeDb()");
    assert.ok(stopIndexPos > 0 && stopBossPos > stopIndexPos && awaitIndexPos > stopBossPos && closeDbPos > awaitIndexPos,
      "stopSearchIndex() must disarm timers before stopBoss() and await completion before closeDb()");
  });
}

const count = 51_000;
function article(i: number) {
  const title = `芯片研究进展第${i}期：新一代推理系统发布`;
  const summary = `本次实验比较不同规模模型在实际应用中的性能。研究团队公布了训练设置、测试数据以及多轮对照实验的结果。第${i}次评估涵盖中英文任务和长文本推理。`;
  return { ...pub(String(i), title, summary), search_text: `${title} ${summary} 人工智能 inference research update` };
}

const subjects = ["模型训练", "推理服务", "开发团队", "设备厂商", "研究小组", "数据中心", "编译器", "应用平台"];
const findings = ["完成了新一轮评估", "公布了对比结果", "缩短了执行时间", "改进了数据处理", "增加了上下文长度", "验证了计算效率"];
const workloads = ["document ranking", "speech recognition", "multilingual inference", "long context evaluation", "vision benchmarks"];
function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
}

function makeParagraphs() {
  return Array.from({ length: 4096 }, (_, i) => {
    const draw = random(i + 1);
    return Array.from({ length: 8 }, () =>
      `${subjects[draw(subjects.length)]}${findings[draw(findings.length)]}。Trial ${draw(10000)} measured ${draw(1000)} ms on ${workloads[draw(workloads.length)]}.\n`,
    ).join("");
  });
}

function body(i: number, paragraphs: string[]) {
  const draw = random(i + 1);
  const target = 2048 + draw(1536);
  const pieces = [`Report ${i}.${i % 250 === 0 ? " deepseek-v4 kv cache" : ""}\n`];
  let bytes = Buffer.byteLength(pieces[0]!);
  while (bytes < target) {
    const paragraph = paragraphs[draw(paragraphs.length)]!;
    const length = Buffer.byteLength(paragraph);
    if (bytes + length > 4096) break;
    pieces.push(paragraph);
    bytes += length;
  }
  return pieces.join("");
}

function* publications() {
  for (let i = 0; i < count; i++) yield article(i);
}
function* poolRows(paragraphs: string[]) {
  for (let i = 0; i < count; i++) yield { article_id: String(i), direct: article(i).search_text, body: body(i, paragraphs), row_sig: "1" };
}

function* englishRows() {
  if (!ENGLISH) return;
  for (let i = 0; i < count; i += 2) {
    const title = `芯片研究进展第${i}期：新一代推理系统发布`;
    yield {
      zh_hash: sha256(title),
      en: `Chip research progress issue ${i}: next-gen inference release`,
      original_of: i % 10 === 0 ? String(i) : null,
      updated_at: at,
      row_sig: String(i + 1),
    };
  }
}

const mode = process.argv[2];
if (mode === "reader") {
  const diskPath = process.argv[3]!;
  global.gc!();
  const start = process.memoryUsage();
  const reader = openCorpusFromDiskForTest(diskPath);
  let peakRss = process.memoryUsage().rss;
  const samplePeak = () => { const cur = process.memoryUsage().rss; if (cur > peakRss) peakRss = cur; };
  const sampler = setInterval(samplePeak, 1);
  // Run real time, relevance, short-Han, English, and v1 searches while continuously sampling in-query peak RSS.
  let hit1, hit2, hit3, hit4;
  try {
    hit1 = await reader.pool({ ...browse, tab: "relevance", terms: ["deepseek-v4"] });
    samplePeak();
    hit2 = await reader.pool({ ...browse, tab: "time", terms: ["芯片"] });
    samplePeak();
    hit3 = await reader.v1({ ...api, terms: ["kv"] });
    samplePeak();
    hit4 = ENGLISH ? await reader.pool({ ...browse, tab: "time", terms: ["inference"] }) : { ids: [], total: 1 };
    samplePeak();
  } finally {
    clearInterval(sampler);
  }
  assert.ok(hit1.total > 0 && hit2.total > 0 && hit3.length > 0 && hit4.total > 0);
  await nextImmediate();
  global.gc!();
  await nextImmediate();
  global.gc!();
  const end = process.memoryUsage();
  console.log(JSON.stringify({
    heap: end.heapUsed - start.heapUsed,
    external: end.external - start.external,
    rss: end.rss - start.rss,
    peakRss: peakRss - start.rss,
    hits: [hit1.total, hit2.total, hit3.length, hit4.total],
  }));
  reader.close();
} else {
  accuracyTests();
  test("51,000 articles served from a shared read-only disk index keep API reader memory under 30 MiB", async () => {
    const paragraphs = makeParagraphs();
    const allowed = Array.from({ length: Math.ceil(count / 10) }, (_, i) => String(i * 10));
    const built = await createCorpusFromRowsForTest(count, publications(), poolRows(paragraphs), englishRows(), allowed);
    try {
      const measured: { heap: number; external: number; rss: number; peakRss: number; hits: number[] } = JSON.parse(
        execFileSync(process.execPath, ["--expose-gc", import.meta.filename, "reader", built.filePath], { encoding: "utf8" }),
      );
      const mb = (bytes: number) => (bytes / 1_000_000).toFixed(2);
      console.log(`51,000 rows disk reader: file=${mb(built.fileBytes)} MB heap=${mb(measured.heap)} MB external=${mb(measured.external)} MB rss=${mb(measured.rss)} MB peakRss=${mb(measured.peakRss)} MB`);
      assert.ok(measured.heap + measured.external < 15 * 1024 * 1024, `expected <15 MiB heap+external, got ${mb(measured.heap + measured.external)} MB`);
      assert.ok(measured.peakRss < 30 * 1024 * 1024, `expected <30 MiB active query peak RSS growth, got ${mb(measured.peakRss)} MB`);
      assert.ok(measured.rss < 30 * 1024 * 1024, `expected <30 MiB reader RSS growth, got ${mb(measured.rss)} MB`);
    } finally {
      built.close();
    }
  });
}
