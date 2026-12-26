// Pure unit tests and negative counterexamples for shared contracts and architecture guards.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { etagMatches } from "@aihot/contracts/http-policy";
import { monthRange } from "@aihot/contracts/time";
import { topLevelCalls } from "./source-checks.ts";
import {
  asyncProviderExports,
  engineRetentionPrunedTables,
  EPHEMERAL_TABLE_PATTERN,
  moduleRetentionPrunedTables,
  paidTransactionViolations,
  pendingRemovalColumnWriteViolations,
  pgBossScheduleViolations,
  publicCacheViolations,
  rawGlobalFetchViolations,
  sharedFetchAndCircuitViolations,
  unreceiptedFetchViolations,
} from "./arch-guards.ts";
import { clockViolations } from "./test-clock.ts";
import { fileRouterLinkViolations } from "./web-text.ts";

test("monthRange handles boundary years, leap years, and invalid months without throwing", () => {
  assert.deepEqual(monthRange("0001-12"), { start: "0001-12-01", end: "0001-12-31" });
  assert.deepEqual(monthRange("9999-12"), { start: "9999-12-01", end: "9999-12-31" });
  assert.deepEqual(monthRange("0004-02"), { start: "0004-02-01", end: "0004-02-29" });
  assert.deepEqual(monthRange("2024-02"), { start: "2024-02-01", end: "2024-02-29" });
  assert.deepEqual(monthRange("2026-02"), { start: "2026-02-01", end: "2026-02-28" });
  assert.equal(monthRange("2026-00"), null);
  assert.equal(monthRange("2026-13"), null);
  assert.equal(monthRange("2026-9"), null);
});

test("etagMatches obeys RFC 9110 quote boundaries and wildcard rules", () => {
  assert.equal(etagMatches("*", 'W/"abc"'), true);
  assert.equal(etagMatches(" * ", '"abc"'), true);
  assert.equal(etagMatches('"other,*,tag"', 'W/"abc"'), false);
  assert.equal(etagMatches('"other,*,tag"', '"other,*,tag"'), true);
  assert.equal(etagMatches('W/"a", *', 'W/"b"'), false);
  assert.equal(etagMatches('W/"a,b", "c"', '"a,b"'), true);
  assert.equal(etagMatches('W/"a,b", "c"', 'W/"c"'), true);
  assert.equal(etagMatches('W/"a,b", "c"', '"b"'), false);
  assert.equal(etagMatches(undefined, '"a"'), false);
});

test("only the deferred receipt callback can issue a paid fetch", () => {
  const issues = unreceiptedFetchViolations("provider.ts", [
    "const run = async () => guardedFetch(url);",
    "await paidRequest(meta, run);",
    "await paidRequest(meta, async () => fetch(url));",
    "await paidRequest({ key: await fetch(url) }, async () => {});",
    "await paidRequest(meta, guardedFetch(url));",
    "const result = httpFetch(url);",
    "await paidRequest(meta, result);",
    "globalThis.fetch(url);",
  ].join("\n"));
  assert.deepEqual(issues.map(issue => issue.line), [4, 5, 6, 8]);
});

test("paid transaction checks cover live provider exports, import aliases and computed access", () => {
  assert.deepEqual(asyncProviderExports("provider.ts", [
    "// export async function oldName() {}",
    "export async function request() {}",
    "export const fetchPage = async () => {}, local = () => {};",
  ].join("\n")), ["request", "fetchPage"]);
  const issues = paidTransactionViolations("caller.ts", [
    'import { sql as db } from "@aihot/backend/db";',
    'import { jinaRead as read } from "../providers/jina.ts";',
    'import * as social from "@aihot/backend/providers/socialdata";',
    'import { chatJson } from "@aihot/backend/providers/llm";',
    'import { embedTextsEphemeral } from "@aihot/backend/providers/embeddings";',
    "await read();",
    'await db["begin"](async () => {',
    "  await read();",
    "  await social.searchTweets();",
    '  await social["getTweet"]();',
    "  await social.getArticle();",
    "  await chatJson();",
    "  await embedTextsEphemeral();",
    "  social.tweetText();",
    "  getTweet();",
    "});",
    "other.begin(() => read());",
    "await sql . begin(() => read());",
    "await social.getArticle();",
  ].join("\n"));
  assert.deepEqual(issues.map(issue => issue.line), [8, 9, 10, 11, 12, 13, 18]);
});

test("architecture guards catch real counterexamples", () => {
  // Top-level call guard catches eager evaluation like `const collecting = collectionEnabled();`.
  assert.equal(topLevelCalls("const collecting = collectionEnabled();", "collectionEnabled").length, 1);
  assert.equal(
    topLevelCalls("const list = [{ when: collectionEnabled }, { when: () => collectionEnabled() && ok() }];", "collectionEnabled").length,
    0,
  );

  // Clock guard still flags now() even when an earlier interpolation contains unbalanced parens in strings/templates.
  const insertHead = "await sql`INSERT INTO items (title, published_at)";
  const nestedSql = [
    `${insertHead} VALUES (\${\`foo (bar\`}, now())\`;`,
    `${insertHead} VALUES (\${"foo )bar"}, \${new Date()})\`;`,
  ].join("\n");
  assert.equal(clockViolations(nestedSql).length, 2);

  // Router link guard catches named imports, namespace JSX/member access, and destructuring, while allowing safe hooks.
  assert.equal(fileRouterLinkViolations('import { Link } from "react-router";').length, 1);
  assert.equal(fileRouterLinkViolations('import * as Router from "react-router"; export const A = () => <Router.Link to="/x" />;').length, 1);
  assert.equal(fileRouterLinkViolations('import * as Router from "react-router"; export const go = () => Router.useNavigate();').length, 1);
  assert.equal(fileRouterLinkViolations('import * as Router from "react-router"; const { NavLink } = Router;').length, 1);
  assert.equal(fileRouterLinkViolations('import * as Router from "react-router"; export const loc = () => Router.useLocation();').length, 0);
});

test("pg-boss scheduling, data placement, public cache, fetch and circuit guards catch real counterexamples", () => {
  // pg-boss cron / direct createQueue / new PgBoss guard (including optional chaining, computed access, aliases; allowing non-pg-boss timers)
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'await boss.schedule("cron.foo", "* * * * *");').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'await (await getBoss()).schedule("x", "0 * * * *");').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'await boss?.schedule("x", "0 * * * *");').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'await boss["schedule"]("x", "0 * * * *");').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'const q = await getBoss(); await q.schedule("x", "0 * * * *");').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'import { getBoss as acquire } from "@aihot/backend/jobs/queue"; const q = await acquire(); const r = q; await r.schedule(job, expr);').length, 1);
  assert.equal(pgBossScheduleViolations("packages/backend/src/jobs/events.ts", 'import { getBoss as acquire, ensureQueue as mkq } from "./queue.ts"; const q = await acquire(); await q.schedule(job, expr); await mkq("cron.x");').length, 2);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'import { PgBoss as QueueClient } from "pg-boss"; new QueueClient({ connectionString: url });').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'import * as q from "@aihot/backend/jobs/queue"; const b = await q.getBoss(); await b.schedule(job, expr);').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'import type { PgBoss } from "pg-boss"; export function f(q: PgBoss) { return q.schedule("x", "*/5 * * * *"); }').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'await boss.createQueue("cron.foo");').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'new PgBoss({ connectionString: url });').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'await ensureQueue("cron.poll");').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", 'defineQueue({ name: "cron.poll", options: {}, worker: {}, run: async () => {} });').length, 1);
  assert.equal(pgBossScheduleViolations("apps/worker/src/foo.ts", "this.refreshTimer.schedule(run, 5000);").length, 0);
  assert.equal(pgBossScheduleViolations("packages/backend/src/jobs/queue.ts", 'await b.createQueue(name, options);').length, 0);
  assert.equal(pgBossScheduleViolations("packages/backend/src/jobs/scheduler.ts", 'await boss.deleteQueue("cron.old"); await boss.unschedule("cron.old");').length, 0);

  // Retention AST call-graph tracer excludes core engine tables that only have ordinary business UPDATEs
  // and ignores uncalled nested helper functions inside a retention hook.
  const pruned = engineRetentionPrunedTables(path.resolve(import.meta.dirname, ".."));
  assert.equal(pruned.has("job_runs"), true);
  assert.equal(pruned.has("hot_rankings"), true);
  assert.equal(pruned.has("publications"), false);
  assert.equal(pruned.has("sources"), false);
  assert.equal(pruned.has("stories"), false);
  const tmpModRoot = mkdtempSync(path.join(tmpdir(), "ret-trace-"));
  try {
    mkdirSync(path.join(tmpModRoot, "modules/demo"), { recursive: true });
    writeFileSync(
      path.join(tmpModRoot, "modules/demo/server.ts"),
      [
        "export default defineServerModule({",
        "  name: 'demo',",
        "  retention: async (now: Date) => {",
        "    const uncalled = async () => sql`DELETE FROM dead_table WHERE created_at < ${now}`;",
        "    registerDeferred(() => sql`DELETE FROM deferred_table WHERE created_at < ${now}`);",
        "    await inBatches(100, (limit) => sql`DELETE FROM live_table WHERE expires_at < ${now} LIMIT ${limit}`);",
        "    void uncalled;",
        "    return {};",
        "  },",
        "});",
      ].join("\n"),
    );
    const modPruned = moduleRetentionPrunedTables(tmpModRoot, "demo");
    assert.equal(modPruned.has("live_table"), true);
    assert.equal(modPruned.has("dead_table"), false);
    assert.equal(modPruned.has("deferred_table"), false);
  } finally {
    rmSync(tmpModRoot, { recursive: true, force: true });
  }

  // Ephemeral table naming guard & write-stopped pendingRemovalColumns guard
  assert.equal(EPHEMERAL_TABLE_PATTERN.test("page_snapshots"), true);
  assert.equal(EPHEMERAL_TABLE_PATTERN.test("click_analytics"), true);
  assert.equal(EPHEMERAL_TABLE_PATTERN.test("api_request_logs"), true);
  assert.equal(EPHEMERAL_TABLE_PATTERN.test("publications"), false);
  assert.equal(EPHEMERAL_TABLE_PATTERN.test("audit_log"), false);

  assert.equal(pendingRemovalColumnWriteViolations("await sql`UPDATE example SET snapshot_text = ${html} WHERE id = 1`;", "example", "snapshot_text").length, 1);
  assert.equal(pendingRemovalColumnWriteViolations('await sql`UPDATE "example" SET "snapshot_text" = ${html} WHERE id = 1`;', "example", "snapshot_text").length, 1);
  assert.equal(pendingRemovalColumnWriteViolations("await sql`INSERT INTO example (id, snapshot_text) VALUES (${id}, ${html})`;", "example", "snapshot_text").length, 1);
  assert.equal(pendingRemovalColumnWriteViolations("await sql`INSERT INTO example (id, snapshot_text) VALUES (${id}, ${html});`;", "example", "snapshot_text").length, 1);
  assert.equal(pendingRemovalColumnWriteViolations("await sql`INSERT INTO example (id, snapshot_text) SELECT id, html FROM other`;", "example", "snapshot_text").length, 1);
  assert.equal(pendingRemovalColumnWriteViolations('await sql`INSERT INTO example ${tx(rows, "id", "snapshot_text")}`;', "example", "snapshot_text").length, 1);
  assert.equal(pendingRemovalColumnWriteViolations('await sql`UPDATE example SET ${tx(patch, "snapshot_text")} WHERE id = 1`;', "example", "snapshot_text").length, 1);
  assert.equal(pendingRemovalColumnWriteViolations("await sql`INSERT INTO example ${tx(rows.map((r) => ({ id: r.id, snapshot_text: r.html })))}`;", "example", "snapshot_text").length, 1);
  assert.equal(pendingRemovalColumnWriteViolations("await sql`INSERT INTO example ${tx(row)}`;", "example", "snapshot_text").length, 1);
  assert.equal(pendingRemovalColumnWriteViolations("await sql`UPDATE example SET ${tx(row)} WHERE id = 1`;", "example", "snapshot_text").length, 1);
  assert.equal(pendingRemovalColumnWriteViolations('await sql`UPDATE example SET ${tx(patch, "etag")} WHERE id = 1`;', "example", "snapshot_text").length, 0);
  assert.equal(pendingRemovalColumnWriteViolations("await sql`UPDATE example SET snapshot_text = NULL WHERE id = 1`;", "example", "snapshot_text").length, 0);
  assert.equal(pendingRemovalColumnWriteViolations("await sql`INSERT INTO example (id, snapshot_text) VALUES (${id}, NULL) ON CONFLICT (id) DO UPDATE SET snapshot_text = NULL`;", "example", "snapshot_text").length, 0);
  assert.equal(pendingRemovalColumnWriteViolations("await sql`INSERT INTO example (id, snapshot_text) VALUES (1, NULL), (2, NULL);`;", "example", "snapshot_text").length, 0);
  assert.equal(pendingRemovalColumnWriteViolations("await sql`INSERT INTO example (id, url) VALUES (${id}, ${url}) ON CONFLICT (id) DO UPDATE SET snapshot_text = CASE WHEN example.url = excluded.url THEN example.snapshot_text END`;", "example", "snapshot_text").length, 0);

  // Public cache single-entry guard (including raw SQL NOTIFY, postgres.js .notify/.listen, namespace & optional-chain calls)
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", "await sql`SELECT pg_notify('aihot_public_cache', 'all')`;").length, 1);
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", "await sql`NOTIFY aihot_public_cache, 'all'`;").length, 1);
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", 'await sql.notify("aihot_public_cache", "all");').length, 1);
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", 'await sql.listen("aihot_public_cache", fn);').length, 1);
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", 'await notifyPublicCache("all");').length, 1);
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", 'await cacheNotify.notifyPublicCache("all");').length, 1);
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", 'await notifyPublicCache?.("all");').length, 1);
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", 'await notifyPublicCache("rogue" as any);').length, 1);
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", 'dispatchLocalCacheInvalidation("all");').length, 1);
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", 'await notifyPublicCache("lists");').length, 0);
  assert.equal(publicCacheViolations("packages/backend/src/foo.ts", 'await notifyPublicCache(`article:${id}`);').length, 0);
  assert.equal(publicCacheViolations("packages/backend/src/modules.ts", 'await notifyPublicCache("all");').length, 0);

  // Shared web-page & circuit breaker guard (allowing legitimate KeyedCircuit callers, types, pass-through objects & destructuring)
  assert.equal(sharedFetchAndCircuitViolations("packages/backend/src/foo.ts", 'if (html.includes("__next_f.push")) {}').length, 1);
  assert.equal(sharedFetchAndCircuitViolations("packages/backend/src/foo.ts", "const m = /self\\.__next_f\\.push\\(/.exec(html);").length, 1);
  assert.equal(sharedFetchAndCircuitViolations("packages/backend/src/foo.ts", 'const re = /cf_chl_opt/;').length, 1);
  assert.equal(sharedFetchAndCircuitViolations("packages/backend/src/foo.ts", "class HostCircuit {}").length, 1);
  assert.equal(sharedFetchAndCircuitViolations("packages/backend/src/foo.ts", "class Foo { openUntil = 0; }").length, 1);
  assert.equal(sharedFetchAndCircuitViolations("packages/backend/src/foo.ts", "state.openUntil = Date.now() + 60_000;").length, 1);
  assert.equal(sharedFetchAndCircuitViolations("packages/backend/src/foo.ts", "export function check(circuit: any, now: number) { if (circuit.openUntil > now) return true; return false; }").length, 0);
  assert.equal(sharedFetchAndCircuitViolations("packages/backend/src/foo.ts", "type Health = { openUntil: number }; export const f = (c: any) => { const { openUntil = 0 } = c.recordFailure('h'); return { openUntil }; };").length, 0);
  assert.equal(sharedFetchAndCircuitViolations("packages/backend/src/content/web-page.ts", 'if (html.includes("__next_f.push")) {}').length, 0);

  // Raw global fetch() guard
  assert.equal(rawGlobalFetchViolations("example.ts", "await fetch(url);").length, 1);
  assert.equal(rawGlobalFetchViolations("example.ts", "await globalThis.fetch(url);").length, 1);
  assert.equal(rawGlobalFetchViolations("example.ts", "const obj = { async fetch(ctx: unknown) { return ctx; } }; await obj.fetch(1);").length, 0);
});
