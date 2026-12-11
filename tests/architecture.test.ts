// Architecture boundaries and web rules that otherwise hold only by convention, and nothing kept that
// nothing uses. Each rule reads the source and names what breaks it; its message is its documentation.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { assertNoViolations, sourceFiles, stripComments, topLevelCalls, type Violation } from "./source-checks.ts";
import {
  engineRetentionPrunedTables,
  EPHEMERAL_TABLE_PATTERN,
  moduleRetentionPrunedTables,
  pendingRemovalColumnWriteViolations,
  pgBossScheduleViolations,
  publicCacheViolations,
  sharedFetchAndCircuitViolations,
} from "./arch-guards.ts";
import { LARGE_BLOB_COLUMN_PATTERN } from "../scripts/migration-safety.ts";
import { presentationAssertions, rawLoaderPaths } from "./lesson-checks.ts";
import { clockViolationsByFile } from "./test-clock.ts";
import { after, test } from "node:test";
import { parse } from "@babel/parser";
import { importCycles, staticImportGraph, workspaceImportPath } from "./import-graph.ts";
import { fontSizeViolations } from "./font-size.ts";
import { cssMotionTokens, motionViolations } from "./motion.ts";
import { routerLinkViolations, webTextViolations } from "./web-text.ts";
import { ARTICLE_ID_PATTERN } from "@aihot/contracts/taxonomy";
import { SITE } from "@aihot/site";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { closeDb, sql } from "@aihot/backend/db";
import { QUEUE_OPTIONS } from "@aihot/backend/jobs/queue";
import type { TableRetentionClass } from "@aihot/backend/modules";

after(closeDb);

test("test fixtures and identities do not depend on the wall clock", () => {
  assertNoViolations(clockViolationsByFile());
});

test("page loaders identify document and data requests by the same pathname", async () => {
  const { pagePathname } = await import("../apps/web/app/lib/api.server.ts");
  for (const [document, data] of [["/", "/_.data"], ["/example", "/example.data"], ["/example/2026-11", "/example/2026-11.data"]]) {
    for (const path of [document, data]) assert.equal(pagePathname(new Request(`https://example.org${path}?page=2`)), document);
  }
  const found = rawLoaderPaths();
  assert.deepEqual(found, [], found.join("\n"));
});

test("browser assertions describe visible behavior", () => {
  assertNoViolations(presentationAssertions());
});

const ROOT = path.resolve(import.meta.dirname, "..");
const BACKEND = "packages/backend/src";

function sources(dir: string, kind = /\.tsx?$/): Array<{ file: string; text: string }> {
  return sourceFiles(dir).filter(file => kind.test(file))
    .map(file => ({ file, text: readFileSync(path.join(ROOT, file), "utf8") }));
}

/** Module specifiers a file imports (static, dynamic and type imports). */
const specifiers = (text: string) => [...text.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]!);

test("browser suites run in the web checks, isolated from the backend tests", () => {
  const misplaced = sourceFiles("*.test.ts").filter(file =>
    /^(?:modules\/[^/]+\/)?tests\//.test(file)
    && /\b(?:chromium|firefox|webkit)\.launch\s*\(/.test(readFileSync(path.join(ROOT, file), "utf8")));
  assert.deepEqual(misplaced, [], `请把使用浏览器的测试放进 apps/web/tests 或本模块的 web/tests，随网页测试顺序运行：\n${misplaced.join("\n")}`);
});

/** A specifier as a path under packages/backend/src (`events/group.ts`), or null outside the backend. */
function backendPath(file: string, spec: string): string | null {
  if (spec.startsWith("@aihot/backend/")) return `${spec.slice("@aihot/backend/".length)}.ts`;
  if (!spec.startsWith(".")) return null;
  const target = path.posix.relative(BACKEND, path.posix.join(path.posix.dirname(file), spec));
  return target.startsWith("..") ? null : target;
}

function violations(files: Array<{ file: string; text: string }>, broken: (file: string, spec: string) => boolean): string[] {
  return files.flatMap(({ file, text }) => specifiers(text).filter((spec) => broken(file, spec)).map((spec) => `${file} → ${spec}`));
}

test("static imports and re-exports do not form initialization cycles", () => {
  const paths = importCycles(staticImportGraph()).map(files => files.join(" → "));
  assert.deepEqual(paths, [], `请把环中共享的规则放回业务所有者，移除反向依赖：\n${paths.join("\n")}`);
});

test("workspace package.json dependencies form a cycle-free DAG and contracts stays free of react-router", () => {
  const pkgFiles = execFileSync("git", ["ls-files", "*package.json"], { cwd: ROOT, encoding: "utf8" }).trim().split("\n").filter(Boolean);
  const graph = new Map<string, Set<string>>();
  for (const file of pkgFiles) {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, file), "utf8")) as {
      name?: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies });
    if (file === "packages/contracts/package.json") {
      assert.equal(deps.includes("react-router"), false, "@aihot/contracts must stay framework-free without react-router");
    }
    if (pkg.name) graph.set(pkg.name, new Set(deps.filter((d) => d.startsWith("@aihot/"))));
  }
  const cycles = importCycles(graph).map((nodes) => nodes.join(" → "));
  assert.deepEqual(cycles, [], `workspace package.json 存在循环依赖环：\n${cycles.join("\n")}`);
});

test("web routes stay isolated from backend internals and the in-process SSR bridge never reaches DB or paid providers", () => {
  const server = /^(?:packages\/backend\/|apps\/(?:api|worker)\/|modules\/[^/]+\/(?:backend\/|api\/|server(?:\.|$))|site\/modules\/server(?:\.|$))/;
  const webViolations = violations([...sources("apps/web/app"), ...moduleWeb()], (file, spec) =>
    spec === "postgres" || spec === "pg-boss" || server.test(workspaceImportPath(file, spec) ?? ""));
  assert.deepEqual(webViolations, [], "网页只能通过统一只读请求层获取数据，不得直接引入服务端实现或数据库；共享定义放在契约中");

  const bridgeForbidden = /^(?:packages\/backend\/src\/(?:db\.ts|providers\/|admin\/|jobs\/|editorial\/|events\/|sources\/|notify\/)|apps\/worker\/|modules\/[^/]+\/(?:backend\/|api\/|server(?:\.|$)))/;
  const bridgeViolations = violations(
    sources("apps/api/src/http").filter(({ file }) => file === "apps/api/src/http/web.ts"),
    (file, spec) => spec === "postgres" || spec === "pg-boss" || bridgeForbidden.test(workspaceImportPath(file, spec) ?? ""),
  );
  assert.deepEqual(bridgeViolations, [], "apps/api/src/http/web.ts 只负责进程内分发只读请求与渲染页面，不得直接引入数据库、写模块或付费 provider");
});

test("packages never import the apps, contracts stay pure, and nothing below the admin imports it", () => {
  assert.deepEqual(violations(sources("packages"), (file, spec) => workspaceImportPath(file, spec)?.startsWith("apps/") === true),
    [], "共享包依赖应用代码，请将共用定义放回业务包或契约");
  assert.deepEqual(violations(sources("packages/contracts/src"), (file, spec) => {
    const target = workspaceImportPath(file, spec);
    return !!target && !target.startsWith("packages/contracts/") && !target.startsWith("site/") && !target.startsWith("industry/");
  }), [], "contracts 只承载纯数据结构与规则，不得依赖 backend、apps 或 modules");
  const found = violations([...sources("packages/backend/src"), ...sources("apps/worker")], (file, spec) =>
    !file.startsWith("packages/backend/src/admin/") && (backendPath(file, spec)?.startsWith("admin/") ?? false));
  assert.deepEqual(found, [], "admin/ is the top layer: move what others need to the folder that owns it");
});

test("backend directories keep decoupled boundaries and shutdownSignal has one source", () => {
  const editorialAndEvents = violations([...sources(BACKEND + "/editorial"), ...sources(BACKEND + "/events")], (file, spec) => {
    const target = backendPath(file, spec);
    return !!target?.startsWith("jobs/") && target !== "jobs/queue.ts";
  });
  assert.deepEqual(editorialAndEvents, [], "submit work through jobs/queue.ts; worker implementations depend on editorial and events");
  const reportsToJobs = violations(sources(BACKEND + "/reports"), (file, spec) => backendPath(file, spec)?.startsWith("jobs/") ?? false);
  assert.deepEqual(reportsToJobs, [], "reports/ must not import jobs/");
  const mediaOut = violations(sources(BACKEND + "/media"), (file, spec) => {
    const target = backendPath(file, spec);
    return !!target && (target.startsWith("publication/") || target.startsWith("notify/"));
  });
  assert.deepEqual(mediaOut, [], "media/ must not depend on publication/ or notify/");
  const modulesOut = violations(sources(BACKEND).filter(({ file }) => file === `${BACKEND}/modules.ts`), (file, spec) =>
    backendPath(file, spec)?.startsWith("notify/") ?? false);
  assert.deepEqual(modulesOut, [], "modules.ts must not depend on notify/");
  const shutdownImports = [...sources(BACKEND), ...sources("apps"), ...modules()].flatMap(({ file, text }) =>
    [...stripComments(text).matchAll(/\bimport\s+\{[^}]*\bshutdownSignal\b[^}]*\}\s+from\s+["']([^"']+)["']/g)]
      .filter(([, spec]) => backendPath(file, spec!) !== "lib/shutdown.ts")
      .map(([, spec]) => `${file} → ${spec}`));
  assert.deepEqual(shutdownImports, [], "import shutdownSignal only from backend/lib/shutdown.ts");
});

// Public routes read through the public read faces; the rest are the reader's own writes (feedback) and
// the image proxy. Admin and ingest routes may call any backend use case.
const PRIVATE_ROUTES = new Set(["admin-auth.ts", "ingest.ts"]);
const PUBLIC_READS = [
  /^publication\//, /^site\//, /^lib\//, /^config\.ts$/, /^operations\/feedback\.ts$/, /^media\//, /^jobs\/queue\.ts$/, /^modules\.ts$/,
];

test("public routes read content only through the public read layer", () => {
  const routes = sources("apps/api/src/routes").filter(({ file }) => !PRIVATE_ROUTES.has(path.posix.basename(file)));
  const found = violations(routes, (file, spec) => {
    const target = backendPath(file, spec);
    return target !== null && !PUBLIC_READS.some((allowed) => allowed.test(target));
  });
  assert.deepEqual(found, [], "a public route imports backend internals; add or reuse a function in publication/");
});

// Engine tables whose rules must not be rewritten elsewhere: the public projection and its sync ledger,
// paid receipts, content pushes, grouping, and the audit trail. Other code reads them freely.
const OWNERS: Record<string, string> = {
  publications: "publication/", selected_ledger: "publication/", selected_state: "publication/", pool_search: "publication/",
  receipts: "providers/receipts.ts", receipt_attempts: "providers/receipts.ts", embeddings: "providers/embeddings.ts",
  deliveries: "notify/", discovery_push_state: "operations/discovery-push-state.ts",
  facts: "events/", fact_articles: "events/", stories: "events/", story_signals: "events/", story_aliases: "events/", story_links: "events/",
  story_digests: "events/", grouping_decisions: "events/", grouping_overrides: "events/", hot_rankings: "events/hot.ts", story_heat_hourly: "events/hot.ts",
  reports: "reports/", report_revisions: "reports/",
  article_discoveries: "content/materials.ts", article_revisions: "content/materials.ts",
  english_copy: "editorial/english.ts", quote_translations: "editorial/translate.ts", translation_attempts: "editorial/translate.ts",
  admin_sessions: "admin/auth.ts", admin_users: "admin/auth.ts", editorial_overrides: "admin/content.ts",
  selectbench_runs: "admin/selectbench.ts", selectbench_results: "admin/selectbench.ts",
  audit_log: "audit.ts",
  feedback_submission_state: "operations/feedback.ts",
  media_revocations: "media/revocations.ts", media_displays: "media/revocations.ts",
};

// Engine settings keys that belong to one owner; callers read and write them through that owner's functions.
const SETTINGS_OWNERS: ReadonlyArray<{ pattern: RegExp; key: string; owner: string }> = [
  { pattern: /["'`]webhook\.event\./, key: "webhook.event.*", owner: "notify/agent.ts" },
  { pattern: /["'`]models\./, key: "models.*", owner: "editorial/models.ts" },
  { pattern: /["'`]heartbeat\./, key: "heartbeat.*", owner: "operations/heartbeat.ts" },
  { pattern: /["'`]backup\.last["'`]/, key: "backup.last", owner: "operations/backup.ts" },
  { pattern: /["'`]contact_qr["'`]/, key: "contact_qr", owner: "site/contact.ts" },
];

test("the tables that carry a rule are written only by the code that owns it", () => {
  const found: string[] = [];
  for (const { file, text } of [...sources("packages/backend/src"), ...sources("apps/api/src"), ...sources("apps/worker/src"), ...modules()]) {
    const own = path.posix.relative(BACKEND, file);
    for (const [, table] of text.matchAll(/\b(?:INSERT\s+INTO|DELETE\s+FROM|UPDATE)\s+([a-z_]+)\b/gi)) {
      const owner = OWNERS[table!.toLowerCase()];
      if (owner && !own.startsWith(owner)) found.push(`${file} writes ${table} (owner ${owner})`);
    }
  }
  assert.deepEqual(found, []);
});

// media_displays (what public pages show) must follow every write of an article's media: a missed write lets a
// withdrawal skip the new image, or another article's withdrawal revoke an image still shown.
const MEDIA_WRITE = /\bUPDATE\s+articles\b[^`]*?\bSET\b[^`]*?\b(?:body_html|cover|media|x_post|x_article)\s*=|\b(?:INSERT\s+INTO|UPDATE)\s+translations\b[^`]*?\bbody_html\b/i;
const MEDIA_RECORDED = /\b(?:refreshShownMedia|updatePresentation|reviseMaterial|publishArticleTx|publishArticle)\(/;
const MEDIA_WRITES_SHOWING_NOTHING: Record<string, string> = {
  "packages/backend/src/sources/x-renames.ts": "sets the post author's ID, never its media",
};
test("writes of an article's media re-record what its public pages show", () => {
  const found: string[] = [];
  for (const { file, text } of [...sources("packages/backend/src"), ...modules()]) {
    const clean = stripComments(text);
    if (MEDIA_WRITE.test(clean) && !MEDIA_RECORDED.test(clean) && !MEDIA_WRITES_SHOWING_NOTHING[file]) found.push(file);
  }
  assert.deepEqual(found, [], "call refreshShownMedia (publication/publish.ts) after writing an article's media");
});

test("encapsulated settings keys are queried only by their owners", () => {
  const found: string[] = [];
  for (const { file, text } of [...sources(BACKEND), ...sources("apps/api/src"), ...sources("apps/worker/src"), ...modules()]) {
    const clean = stripComments(text);
    if (!/\b(?:FROM|INTO|UPDATE)\s+settings\b/i.test(clean)) continue;
    const own = path.posix.relative(BACKEND, file);
    for (const rule of SETTINGS_OWNERS) {
      if (rule.pattern.test(clean) && !own.startsWith(rule.owner)) {
        found.push(`${file} queries settings key ${rule.key} directly (owner ${rule.owner})`);
      }
    }
  }
  assert.deepEqual(found, []);
});

// The composite rule compares a scope with the 'composite' literal: =, <>, != or IS [NOT] DISTINCT FROM.
test("the public scope and the composite rule are spelled once, in publication/scope.ts", () => {
  const found = [...sources("packages/backend/src"), ...modules()]
    .filter(({ file }) => !file.endsWith("publication/scope.ts"))
    .filter(({ text }) => /(?:=|<>|DISTINCT FROM)\s*'composite'|visible_after <= \$\{/i.test(text))
    .map(({ file }) => file);
  assert.deepEqual(found, [], "use the predicates of publication/scope.ts");
});

test("public article lists share their fields and browse predicate", () => {
  const found: string[] = [];
  for (const { file, text } of [...sources(BACKEND), ...sources("apps/api/src"), ...modules()]) {
    // A SELECT can follow a CTE or contain an optional SQL fragment. Inspect each field list separately.
    for (const match of text.matchAll(/(?:\bSELECT\s+|sql`)([^;`]*?)\bFROM\b|(?:\bSELECT\s+|sql`)([^;`]+?)`/gi)) {
      const projection = match[1] ?? match[2]!;
      if (/\bp\.article_id\s+AS\s+id\b/i.test(projection) && ["p.title", "p.summary", "p.url", "p.category", "p.published_at", "s.name"].every(c => projection.includes(c))
        && !(file === `${BACKEND}/publication/items.ts` && text.slice(0, match.index).endsWith("PUBLIC_ITEM_COLUMNS = "))) {
        found.push(`${file}:${text.slice(0, match.index).split("\n").length} 请引用 publication/items.ts 的 PUBLIC_ITEM_COLUMNS`);
      }
    }
    if (file !== `${BACKEND}/publication/scope.ts` && /\bp\.score\s*(?:>=|>)\s*\$\{SELECTION\.browseFloor\}/.test(text)) {
      found.push(`${file} 请使用 publication/scope.ts 的 browsedCondition`);
    }
  }
  assert.deepEqual(found, [], found.join("\n"));
});

test("WeChat post identity is decoded only by lib/url.ts", () => {
  const duplicates = [...sources(BACKEND), ...modules()].filter(({ file, text }) => file !== `${BACKEND}/lib/url.ts`
    && /(?:searchParams\.(?:get|set)\(\s*["']__biz["']|\[\s*["']__biz["']\s*,\s*["']mid["']\s*,\s*["']idx["'])/.test(text));
  assert.deepEqual(duplicates.map(({ file }) => file), [],
    "使用 wechatPostUrl 读取公众号文章编号，使用 materialIdentityForUrl 查历史签名或短链；采集列表和入库统一用 resolveMaterialIdentity");
});

// Nothing kept that nothing uses. Stored state and settings outlive the code that used them, and an
// unread field still costs a query; each check names what to delete. They compare names, so a column
// whose name its table's code also uses for something else slips through. Tests, fixtures and local
// tools do not make anything used.
const PRODUCTION = ["packages/backend/src", "packages/contracts/src", "apps/api/src", "apps/worker/src", "apps/web/app"];
/** The site's modules (modules/<name>/), their tests and local tools left out. */
const modules = (kind?: RegExp) => (existsSync(path.join(ROOT, "modules")) ? sources("modules", kind).filter(({ file }) => !/\/(tests|scripts)\//.test(file)) : []);
/** The modules' pages: each one's web.tsx and web/ folder. */
const moduleWeb = (kind?: RegExp) => modules(kind).filter(({ file }) => /^modules\/[^/]+\/web(?:\.|\/)/.test(file));
const production = () => [...PRODUCTION.flatMap((dir) => sources(dir)), ...modules()];
const words = (text: string) => new Set(text.match(/[A-Za-z_][A-Za-z0-9_]*/g));

test("article identifiers use the same format at every entry point", () => {
  const copies = production().filter(({ file, text }) =>
    file !== "packages/contracts/src/taxonomy.ts" && text.includes(ARTICLE_ID_PATTERN.toString()));
  assert.deepEqual(copies.map(({ file }) => file), [], "请引用 @aihot/contracts/taxonomy 的 ARTICLE_ID_PATTERN 校验文章编号");
});

// Retention and storage classification for every engine table. Site modules declare their own tables on
// `ServerModule.tables`, keeping the open-source export free of production-only module and table names.
const ENGINE_TABLE_RETENTION: Readonly<Record<string, TableRetentionClass>> = {
  // Pending blue/green removal (engine web admin login retired).
  admin_sessions: "pending_removal",
  admin_users: "pending_removal",
  // Automatically pruned or payload-compacted by daily retention (operations/retention.ts) / refresh.
  articles: "bounded",
  deliveries: "bounded",
  delivery_leases: "bounded",
  embeddings: "bounded",
  feedback_bans: "bounded",
  feedback_submission_state: "bounded",
  fetch_runs: "bounded",
  grouping_decisions: "bounded",
  hot_rankings: "bounded",
  ingest_events: "bounded",
  job_runs: "bounded",
  media_revocations: "bounded",
  receipts: "bounded",
  story_heat_hourly: "bounded",
  // Core business truth, configuration, ledgers, and 1-to-1 projections.
  analyses: "core",
  article_discoveries: "core",
  article_revisions: "core",
  audit_log: "core",
  budgets: "core",
  discovery_push_state: "core",
  editorial_overrides: "core",
  english_copy: "core",
  fact_articles: "core",
  facts: "core",
  feedback: "core",
  grouping_overrides: "core",
  media_displays: "core",
  notify_targets: "core",
  pool_search: "core",
  publications: "core",
  quote_translations: "core",
  receipt_attempts: "core",
  report_revisions: "core",
  reports: "core",
  selectbench_results: "core",
  selectbench_runs: "core",
  selected_ledger: "core",
  selected_state: "core",
  service_prices: "core",
  settings: "core",
  sources: "core",
  stories: "core",
  story_aliases: "core",
  story_digests: "core",
  story_links: "core",
  story_signals: "core",
  translation_attempts: "core",
  translations: "core",
};

const CORE_ENGINE_HTML_COLUMNS = new Set(["articles.body_html", "translations.body_html"]);

function allDeclaredTableRetentions(): {
  combined: Map<string, { kind: TableRetentionClass; owner: string }>;
  overlaps: string[];
} {
  const combined = new Map<string, { kind: TableRetentionClass; owner: string }>();
  const overlaps: string[] = [];
  for (const [table, kind] of Object.entries(ENGINE_TABLE_RETENTION)) {
    combined.set(table, { kind, owner: "engine" });
  }
  for (const mod of SERVER_MODULES) {
    for (const [table, kind] of Object.entries(mod.tables ?? {})) {
      const prev = combined.get(table);
      if (prev) overlaps.push(`${table} declared by both ${prev.owner} and module:${mod.name}`);
      else combined.set(table, { kind, owner: `module:${mod.name}` });
    }
  }
  return { combined, overlaps };
}

test("every table and column is used by the code that reads and writes the database", async () => {
  const files = [...["packages/backend/src", "apps/api/src", "apps/worker/src"].flatMap((dir) => sources(dir)), ...modules()].map(({ text }) => words(text));
  const columns = await sql<{ table_name: string; column_name: string }[]>`
    SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> 'schema_migrations'`;
  const { combined } = allDeclaredTableRetentions();
  const pendingRemovalTables = new Set([...combined.entries()].filter(([, v]) => v.kind === "pending_removal").map(([t]) => t));
  const unused = new Set<string>();
  for (const { table_name: table, column_name: column } of columns) {
    if (pendingRemovalTables.has(table)) continue;
    const users = files.filter((names) => names.has(table));
    if (users.length === 0) unused.add(`table ${table}`);
    // created_at is the row's own timestamp, kept on every table for operations (service_prices uses updated_at instead).
    else if (column !== "created_at" && !(table === "service_prices" && column === "updated_at") && !users.some((names) => names.has(column))) unused.add(`${table}.${column}`);
  }
  assert.deepEqual([...unused], [], "drop it with a migration in the same change");
});

test("every active table declares a valid retention class backed by real pruning or zero-write guarantees", async () => {
  const { combined, overlaps } = allDeclaredTableRetentions();
  assert.deepEqual(overlaps, [], "every PostgreSQL table must belong to either the engine or exactly one module");

  const columns = await sql<{ table_name: string; column_name: string; data_type: string; column_default: string | null }[]>`
    SELECT table_name, column_name, data_type, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name <> 'schema_migrations'`;
  const activeTables = new Set(columns.map((c) => c.table_name));

  const undeclared = [...activeTables].filter((t) => !combined.has(t)).sort();
  assert.deepEqual(
    undeclared,
    [],
    "新表必须在 ENGINE_TABLE_RETENTION（引擎表）或对应模块的 ServerModule.tables 中声明留存分类（bounded / core / pending_removal）",
  );

  const stale = [...combined.keys()].filter((t) => !activeTables.has(t)).sort();
  assert.deepEqual(stale, [], "已删除的表请同步从 ENGINE_TABLE_RETENTION 或 ServerModule.tables 移除");

  const serverFiles = [...sources(BACKEND), ...sources("apps/api/src"), ...sources("apps/worker/src"), ...modules()];
  const strippedServer = serverFiles.map(({ file, text }) => ({ file, clean: stripComments(text) }));

  // Trace exact retention() AST call graphs (not whole-folder text scans) so ordinary business UPDATEs cannot masquerade as retention pruning.
  const enginePruned = engineRetentionPrunedTables(ROOT);
  const modulePrunedCache = new Map<string, Set<string>>();
  const prunedForModule = (modName: string) => {
    let set = modulePrunedCache.get(modName);
    if (!set) {
      set = moduleRetentionPrunedTables(ROOT, modName);
      modulePrunedCache.set(modName, set);
    }
    return set;
  };

  const modByName = new Map(SERVER_MODULES.map((m) => [m.name, m]));
  const retentionIssues: string[] = [];
  for (const [table, { kind, owner }] of combined) {
    if (kind === "core" && EPHEMERAL_TABLE_PATTERN.test(table)) {
      retentionIssues.push(`${table} (${owner}): ephemeral/high-volume table name cannot be classified as unretained "core"; use local rolling files or classify "bounded" with daily retention`);
    }
    if (kind === "pending_removal") {
      const insertRe = new RegExp(`\\bINSERT\\s+INTO\\s+(?:(?:"?public"?\\.)?"?${table}"?)\\b`, "i");
      for (const { file, clean } of strippedServer) {
        if (insertRe.test(clean)) {
          retentionIssues.push(`${table} is pending_removal but ${file} still executes INSERT INTO ${table}`);
        }
      }
    }
    if (kind === "bounded") {
      if (owner === "engine") {
        if (!enginePruned.has(table)) {
          retentionIssues.push(`engine table ${table} is declared "bounded" but is not pruned or payload-compacted in dailyRetention() call graph`);
        }
      } else {
        const modName = owner.slice("module:".length);
        const mod = modByName.get(modName);
        if (typeof mod?.retention !== "function") {
          retentionIssues.push(`module ${modName} declares bounded table ${table} but exposes no retention() hook on ServerModule`);
        } else if (!prunedForModule(modName).has(table)) {
          retentionIssues.push(`module table ${table} (${modName}) is declared "bounded" but is not pruned or payload-compacted in ${modName}'s retention() call graph`);
        }
      }
    }
  }
  assert.deepEqual(retentionIssues, [], retentionIssues.join("\n"));

  // Guard against non-core web snapshots / raw HTML blobs creeping into PostgreSQL columns.
  const activeColDefault = new Map(columns.map((c) => [`${c.table_name}.${c.column_name}`, c.column_default]));
  const pendingRemovalCols = new Set<string>();
  const colIssues: string[] = [];
  for (const mod of SERVER_MODULES) {
    for (const ref of mod.pendingRemovalColumns ?? []) {
      const [table, column] = ref.split(".");
      if (!table || !column || ref.split(".").length !== 2) {
        colIssues.push(`module ${mod.name} pendingRemovalColumns entry "${ref}" must use "table.column"`);
        continue;
      }
      if (!mod.tables || !(table in mod.tables)) {
        colIssues.push(`module ${mod.name} pendingRemovalColumns entry "${ref}" references table not owned by ${mod.name}`);
        continue;
      }
      if (!activeColDefault.has(ref)) {
        colIssues.push(`module ${mod.name} pendingRemovalColumns entry "${ref}" no longer exists in DB; remove the stale declaration`);
        continue;
      }
      const def = activeColDefault.get(ref);
      if (def !== undefined && def !== null && !/^NULL(?:::\S+)?$/i.test(def.trim())) {
        colIssues.push(`module ${mod.name} pendingRemovalColumns entry "${ref}" must have no non-NULL database DEFAULT (got ${def})`);
      }
      pendingRemovalCols.add(ref);
      for (const { file, clean } of strippedServer) {
        for (const hit of pendingRemovalColumnWriteViolations(clean, table, column)) {
          colIssues.push(`${file}: ${hit}`);
        }
      }
    }
  }
  const BLOB_PG_TYPES = new Set(["text", "bytea", "json", "jsonb", "character varying"]);
  for (const { table_name: table, column_name: column, data_type: dataType } of columns) {
    if (!BLOB_PG_TYPES.has(dataType)) continue;
    if (!LARGE_BLOB_COLUMN_PATTERN.test(column)) continue;
    const ref = `${table}.${column}`;
    if (CORE_ENGINE_HTML_COLUMNS.has(ref) || pendingRemovalCols.has(ref)) continue;
    colIssues.push(`${ref} (${dataType}): store web page snapshots and raw HTML on local compressed disk (content/web-page.ts writePageSnapshot), not in PostgreSQL`);
  }
  assert.deepEqual(colIssues, [], colIssues.join("\n"));
});

test("scheduled tasks use jobs/scheduler.ts and never recreate pg-boss cron polling queues", () => {
  const byFile = new Map<string, Violation[]>();
  const files = [...sources(BACKEND), ...sources("apps"), ...modules(), ...sources("scripts")];
  for (const { file, text } of files) {
    const hits = pgBossScheduleViolations(file, text);
    if (hits.length) byFile.set(file, hits);
  }
  assertNoViolations(byFile);

  const cronQueues = [
    ...Object.keys(QUEUE_OPTIONS).filter((name) => name.startsWith("cron.")),
    ...SERVER_MODULES.flatMap((m) => (m.queues ?? []).map((q) => q.name)).filter((name) => name.startsWith("cron.")),
  ];
  assert.deepEqual(cronQueues, [], "cron.* queues are permanently retired; register recurring work via ServerModule.schedules / ENGINE_SCHEDULES");
});

// import.meta.env.DEV and the like are the web build's own flags, not environment variables.
const ENV_READ = /\b(?:process\.env|(?<!import\.meta\.)env)\.([A-Z][A-Z0-9_]+)|\b(?:process\.env|env)\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\]|\b(?:str|int|bool)\(\s*"([A-Z][A-Z0-9_]+)"/g;
const envReads = (files: Array<{ text: string }>) => new Set(files.flatMap(({ text }) => [...text.matchAll(ENV_READ)].map((m) => (m[1] ?? m[2] ?? m[3])!)));
const assigned = (file: string, pattern: RegExp) => [...readFileSync(path.join(ROOT, file), "utf8").matchAll(pattern)].map((m) => m[1]!);

// .env.example is the template. A deployment's own files, where the repository has them, set the rest
// themselves: docker-compose.yml the container settings (database address, data folder, hosts and
// ports), the Caddyfile the HTTPS domain; a server deployment may keep its own templates beside it
// (`<name>.env.example`) and set a few in its systemd units (`Environment=`). Keys and secrets are read by name through credential(group,
// NAME) or a model preset, so a name the code gives whole as a string counts as read, and so does one a
// deployment file substitutes (the database password, the HTTPS domain).
const matches = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => (m[1] ?? m[2])!);
const NAMED = /["']([A-Z][A-Z0-9_]+)["']/g;
const SUBSTITUTED = /\$\{([A-Z][A-Z0-9_]+)|\{\$([A-Z][A-Z0-9_]+)\}/g;
const COMPOSE = "docker-compose.yml";
const DEPLOYMENT = [COMPOSE, "deploy/Caddyfile"].filter((file) => existsSync(path.join(ROOT, file)));
const tracked = (pattern: string) => execFileSync("git", ["ls-files", "--", pattern], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);

test("dynamic feature valves are read only through backend/config.ts, and schedules evaluate collectionEnabled lazily", () => {
  const valves = ["COLLECT_ENABLED", "MODEL_CALLS_ENABLED", "FEISHU_INTERNAL_ENABLED"] as const;
  const copies = production().flatMap(({ file, text }) => {
    if (file === `${BACKEND}/config.ts`) return [];
    const reads = envReads([{ text }]);
    return valves.filter((v) => reads.has(v)).map((v) => `${file} reads ${v}`);
  });
  assert.deepEqual(copies, [], "请使用 backend/config.ts 的 collectionEnabled() / modelCallsEnabled() / feishuInternalEnabled()");
  const schedules = readFileSync(path.join(ROOT, "apps/worker/src/schedules.ts"), "utf8");
  assert.deepEqual(
    topLevelCalls(schedules, "collectionEnabled"),
    [],
    "apps/worker/src/schedules.ts must evaluate collectionEnabled() inside when: callbacks, not at module load",
  );
});

test("single-source server primitives are not duplicated across backend and API", () => {
  const apiFiles = [...sources("apps/api/src"), ...modules().filter(({ file }) => /^modules\/[^/]+\/api\//.test(file))];
  const rawEtag = apiFiles.flatMap(({ file, text }) =>
    stripComments(text).split("\n").flatMap((line, i) =>
      /headers\[\s*["']if-none-match["']\s*\]/i.test(line) && !/\betagMatches\s*\(/.test(line) ? [`${file}:${i + 1}`] : []));
  assert.deepEqual(rawEtag, [], "compare If-None-Match with etagMatches() from apps/api/src/http/respond.ts");

  const rawIp = apiFiles.filter(({ file, text }) =>
    file !== "apps/api/src/http/respond.ts" && /\b(?:req|request)\.ip\b/.test(stripComments(text))).map(({ file }) => file);
  assert.deepEqual(rawIp, [], "read client IP through clientIp() from apps/api/src/http/respond.ts");

  const serverCode = [...sources(BACKEND), ...sources("apps/api/src"), ...sources("apps/worker/src"), ...modules()];
  const quotedSql = serverCode.filter(({ file, text }) =>
    file !== `${BACKEND}/content/posts.ts` && /->'quoted'->>'tweetId'|substring\([^)]*->'quoted'->>'url'/i.test(stripComments(text))).map(({ file }) => file);
  assert.deepEqual(quotedSql, [], "use quotedTweetIdSql() from content/posts.ts");

  const sourceNameRegex = serverCode.filter(({ file, text }) =>
    file !== `${BACKEND}/publication/rules.ts` && /（\[\^（）\]\*）|\^X\[:：\]/.test(stripComments(text))).map(({ file }) => file);
  assert.deepEqual(sourceNameRegex, [], "use publicSourceName / publicSourceNameSql from publication/rules.ts");

  const jinaUrl = serverCode.filter(({ file, text }) =>
    file !== `${BACKEND}/providers/jina.ts` && /r\.jina\.ai/i.test(stripComments(text))).map(({ file }) => file);
  assert.deepEqual(jinaUrl, [], "reference Jina Reader through providers/jina.ts (JINA_PREFIX / fetchViaJina)");

  const screenshotDir = serverCode.filter(({ file, text }) =>
    file !== `${BACKEND}/operations/feedback.ts` && /["'`]feedback-screenshots["'`]/.test(stripComments(text))).map(({ file }) => file);
  assert.deepEqual(screenshotDir, [], "use FEEDBACK_SCREENSHOTS_DIR from operations/feedback.ts");
});

test("every environment variable the code reads is listed in a template, and every listed one is read", () => {
  const listed = new Set(tracked("*.env.example").flatMap((file) => assigned(file, /^#?\s*([A-Z][A-Z0-9_]+)=/gm)));
  const preset = new Set([
    ...(DEPLOYMENT.includes(COMPOSE) ? assigned(COMPOSE, /^\s+([A-Z][A-Z0-9_]+):\s/gm) : []),
    ...tracked("*.service").flatMap((unit) => assigned(unit, /^Environment="?([A-Z][A-Z0-9_]+)=/gm)),
  ]);
  const read = envReads(production());
  const readAnywhere = new Set([...read, ...envReads(sources("scripts")),
    ...[...production(), ...sources("scripts")].flatMap(({ text }) => matches(text, NAMED)),
    ...DEPLOYMENT.flatMap((file) => matches(readFileSync(path.join(ROOT, file), "utf8"), SUBSTITUTED))]);
  assert.deepEqual([...read].filter((name) => !listed.has(name) && !preset.has(name)), [], "list it in an environment template, or stop reading it");
  assert.deepEqual([...listed].filter((name) => !readAnywhere.has(name)), [], "no code reads it: remove it from the template");
});

// Beijing time is worked out in packages/contracts/src/time.ts. Written out by hand it drifted apart: one
// copy kept milliseconds and one did not, one threw on a 13th month, one formatted through a locale.
// Caught: offset arithmetic, a zone glued onto an interpolated date or time, Intl or SQL given the zone's
// name. A fixed instant written with its zone, or a parser's default zone, converts nothing.
const convertsBeijingTime = (line: string) =>
  /(?<![\d.])8 ?\* ?(?:3_?600|60 ?\* ?60|HOUR\b)|(?<![\d.])28_?800\b/.test(line)
  || (line.includes("+08:00") && line.includes("${"))
  || /(?:timeZone:|tz:|AT TIME ZONE) ?["']Asia\/Shanghai/.test(line);
const CONVERTS_BEIJING_TIME: Record<string, string> = {
  "packages/contracts/src/time.ts": "the conversions themselves",
  "packages/backend/src/editorial/analyze.ts": "the score input keeps the form its prompt was tuned on (whole seconds without .000)",
  "site/changelog/FeatureRelease.tsx": "a changelog entry's Beijing date and time with its zone, to the minute, in dateTime",
  "clients/watchdog/watchdog.mjs": "installed as one file away from the repository, so it cannot import time.ts",
  "clients/mp-watch/articles.ts": "installed away from the repository with only its module's contracts, so it cannot import time.ts",
};

test("Beijing time is converted only in contracts/time.ts", () => {
  const code = ["*.ts", "*.tsx", "*.mjs", "*.js"].flatMap(tracked).filter((file) => !/(^|\/)tests\/|\.test\.ts$|^reference\//.test(file));
  const lines = (file: string) => readFileSync(path.join(ROOT, file), "utf8").split("\n")
    .map((line, i) => ({ at: `${file}:${i + 1}`, line: line.replace(/\s\/\/.*$/, "") }))
    .filter(({ line }) => !/^\s*(\/\/|\/\*|\*)/.test(line));
  const found = code.filter((file) => !(file in CONVERTS_BEIJING_TIME)).flatMap((file) => lines(file).filter(({ line }) => convertsBeijingTime(line)).map(({ at }) => at));
  assert.deepEqual(found, [], "use packages/contracts/src/time.ts, or add the file to CONVERTS_BEIJING_TIME with its reason");
  const stale = Object.keys(CONVERTS_BEIJING_TIME).filter((file) => existsSync(path.join(ROOT, file)) && !lines(file).some(({ line }) => convertsBeijingTime(line)));
  assert.deepEqual(stale, [], "converts nothing any more: take it off CONVERTS_BEIJING_TIME");
});

// A module can use the engine, but it does not reach into another module; the site composes capabilities.
test("modules do not import other modules", () => {
  const installed = existsSync(path.join(ROOT, "modules")) ? readdirSync(path.join(ROOT, "modules"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];
  const implementations = sources("modules", /\.(?:tsx?|m?js)$/).filter(({ file }) => !/\/tests?\/|\.test\./.test(file));
  const moduleSpecs = (text: string) => [
    ...specifiers(text),
    ...[...text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!),
  ];
  const found: string[] = [];
  for (const { file, text } of implementations) {
    const owner = file.split("/")[1];
    const isScript = /^modules\/[^/]+\/scripts\//.test(file);
    for (const spec of moduleSpecs(stripComments(text))) {
      if (spec.startsWith(".")) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
        const target = resolved.split("/");
        if (target[0] === "modules" && target[1] !== owner) found.push(`${file} → ${spec}`);
        else if (!isScript && /^site\/modules\/server(?:\.|$)/.test(resolved)) {
          found.push(`${file} → ${spec} (only CLI scripts may import site/modules/server)`);
        }
        continue;
      }
      const target = /^@aihot\/([^/]+)/.exec(spec)?.[1];
      if (target && installed.includes(target) && target !== owner) {
        found.push(`${file} → ${spec}`);
      } else if (!isScript && /^@aihot\/site\/modules\/server(?:\.|$)/.test(spec)) {
        found.push(`${file} → ${spec} (only CLI scripts may import site/modules/server)`);
      }
    }
  }
  for (const pkgFile of tracked("modules/*/package.json")) {
    const owner = pkgFile.split("/")[1];
    const pkg = JSON.parse(readFileSync(path.join(ROOT, pkgFile), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies });
    for (const dep of deps) {
      const target = /^@aihot\/([^/]+)/.exec(dep)?.[1];
      if (target && installed.includes(target) && target !== owner) {
        found.push(`${pkgFile} → ${dep}`);
      }
    }
  }
  assert.deepEqual(found, [], "compose modules in site/modules instead of importing their implementation");
});

test("public cache invalidation uses notifyPublicCache() scopes and restricts whole-site wipes", () => {
  const byFile = new Map<string, Violation[]>();
  const files = [...sources(BACKEND), ...sources("apps/api/src"), ...sources("apps/worker/src"), ...modules(), ...sources("site", /\.ts$/)];
  for (const { file, text } of files) {
    const hits = publicCacheViolations(file, text);
    if (hits.length) byFile.set(file, hits);
  }
  assertNoViolations(byFile);
});

test("web page monitoring and circuit breakers reuse content/web-page.ts and lib/circuit.ts", () => {
  const byFile = new Map<string, Violation[]>();
  const serverFiles = [
    ...sources(BACKEND),
    ...sources("apps/api/src"),
    ...sources("apps/worker/src"),
    ...modules().filter(({ file }) => !/^modules\/[^/]+\/web(?:\.|\/)/.test(file)),
  ];
  for (const { file, text } of serverFiles) {
    // Module-level Flight JSON allowlist lives in production-only tests/runbook.standalone.test.ts; engine files have zero exceptions.
    const hits = sharedFetchAndCircuitViolations(file, text, { skipFlightCheck: file.startsWith("modules/") });
    if (hits.length) byFile.set(file, hits);
  }
  assertNoViolations(byFile);
});

// The web's own code: the app, the modules' pages, and the site's pages and drawings, stylesheets included.
// Each line is read without its comments: a word in a comment is neither a class nor a call.
const WEB_CODE = /\.(?:tsx?|css)$/;
const webSources = (kind = WEB_CODE) => [...sources("apps/web/app", kind), ...moduleWeb(kind), ...sources("site", kind)];
const webLines = () => webSources().flatMap(({ file, text }) =>
  text.split("\n")
    .map((line, i) => ({ file, at: `${file}:${i + 1}`, line: line.replace(/\/\*.*?\*\//g, "").replace(/(^|\s)\/\/.*$/, "") }))
    .filter(({ line }) => !/^\s*(\/\/|\/\*|\*)/.test(line)));

test("navigation visibility is defined in shell/nav.ts", () => {
  const outside = webLines().filter(({ file, line }) => file !== "apps/web/app/components/shell/nav.ts"
    && /\b(?:NAV\.hidden|inNav\s*\()/.test(line)).map(({ at }) => at);
  assert.deepEqual(outside, [], "请从 shell/nav.ts 引用导航项的可见状态，需要新的入口时在那里按站点设置定义一次");
});

// Corners come from the radius scale in app.css (mark 5, control 8, tile 10, card 12, panel 14, sheet 16
// pixels) or are pills (full); none takes a corner away. Before the scale, 77 hand-written radii in 12
// sizes from 4 to 20 pixels gave the same kind of box different corners. A radius worked out from a
// drawing's own size (an inline style from a variable) is the drawing's geometry and is not read.
const RADIUS_CLASS = /(?<![\w-])rounded(?:-(?:\[[^\]]*\]|\([^)]*\)|\w+))*/g;
const RADIUS_ON_SCALE = /^rounded(?:-(?:s|e|t|r|b|l|ss|se|es|ee|tl|tr|br|bl))?-(?:mark|control|tile|card|panel|sheet|full|none)$/;
const CSS_RADIUS = /border(?:-[a-z]+)*-radius\s*:\s*([^;}]+)/g;
const CSS_RADIUS_ON_SCALE = /^(?:var\(--radius-(?:mark|control|tile|card|panel|sheet)\)|9999px|0)$/;

test("corners use the radius scale", () => {
  const found = webLines().flatMap(({ at, line }) => [
    ...[...line.matchAll(RADIUS_CLASS)].map(([written]) => written).filter((written) => !RADIUS_ON_SCALE.test(written)),
    ...[...line.matchAll(CSS_RADIUS)].map(([, value]) => value!.trim()).filter((value) => !CSS_RADIUS_ON_SCALE.test(value)),
    ...(/borderRadius\s*:\s*["'`]?\d/.test(line) ? ["borderRadius"] : []),
  ].map((written) => `${at} ${written}`));
  assert.deepEqual(found, [], "use rounded-mark, -control, -tile, -card, -panel, -sheet or -full (var(--radius-…) in CSS); a size the scale lacks is added to the scale in app.css first");
});

// Copying goes through copyText in apps/web/app/lib/clipboard.ts: in-app browsers without the asynchronous
// clipboard fall back to a selection copy, and a copy that fails is reported. Five places wrote to the
// clipboard themselves and skipped the fallback; one of them never copied inside WeChat.
test("the clipboard is written only through lib/clipboard.ts", () => {
  const found = webLines()
    .filter(({ file, line }) => file !== "apps/web/app/lib/clipboard.ts" && /navigator\.clipboard|execCommand\(\s*["']copy/.test(line))
    .map(({ at }) => at);
  assert.deepEqual(found, [], "copy with copyText from lib/clipboard.ts");
});

test("components use React's layout effect directly", () => {
  const environmentChoice = /typeof\s+window\s*[!=]==?\s*["']undefined["']\s*\?\s*(?:(?:[\w.]+|\(\s*\)\s*=>\s*\{\s*\})\s*:\s*)?(?:React\.)?useLayoutEffect\b/;
  const copies = webSources(/\.tsx?$/).filter(({ text }) => environmentChoice.test(text));
  assert.deepEqual(copies.map(({ file }) => file), [], "直接使用 React 的 useLayoutEffect，服务端渲染会跳过它");
});

// Scripts read the reader's reduced-motion preference through apps/web/app/lib/motion.ts (reducedMotion,
// scrollBehavior); stylesheets keep their own media query. Written by hand it was copied into 13 files, some
// guarding against a missing matchMedia and some not, each deciding again how a jump scrolls.
test("scripts read the reduced-motion preference only through lib/motion.ts", () => {
  const found = webLines()
    .filter(({ file, line }) => !file.endsWith(".css") && file !== "apps/web/app/lib/motion.ts" && line.includes("prefers-reduced-motion"))
    .map(({ at }) => at);
  assert.deepEqual(found, [], "use reducedMotion() or scrollBehavior() from lib/motion.ts");
});

test("a gray page is only for previewers: its loader goes through grayGet and answers with GRAY_HEADERS", async () => {
  const { MODULES } = await import("@aihot/site/modules");
  const gray = MODULES.flatMap((m) => (m.pages ?? []).flatMap((p) => ("layout" in p ? p.pages : [p])).filter((p) => p.gray).map((p) => `modules/${m.name}/${p.file}`));
  for (const file of gray) {
    const text = readFileSync(path.join(ROOT, file), "utf8");
    assert.ok(/\bgrayGet\b/.test(text) && /\bGRAY_HEADERS\b/.test(text), `${file} is gray: its loader must use grayGet and GRAY_HEADERS`);
    const clean = stripComments(text);
    assert.ok(/\bpageMeta\s*\(/.test(clean) && /\bnoindex\s*:\s*true\b/.test(clean), `${file} is gray: its meta() must use pageMeta({ ..., noindex: true }) from lib/seo.ts`);
  }
});

// Pages are prefetched only when the reader presses a link (IntentLink). React Router's own prefetch runs
// on hover, focus, render or viewport; the phone tab bar kept it after every other link had moved to
// presses, so a narrow desktop window downloaded a tab's page whenever the pointer crossed it.
test("pages are prefetched only through IntentLink", () => {
  const found = webLines()
    .filter(({ file, line }) => file !== "apps/web/app/components/ui/IntentLink.tsx"
      && /\bprefetch\s*=|\bprefetch\s*:\s*["'`]|PrefetchPageLinks|rel=["']prefetch/.test(line))
    .map(({ at }) => at);
  assert.deepEqual(found, [], "link with IntentLink (in PillTabs, prefetchOnPress), which prefetches when the reader presses");
});

test("admin page loaders use adminPageGet and GRAY_HEADERS", async () => {
  const { MODULES } = await import("@aihot/site/modules");
  const pages = MODULES.flatMap((m) => (m.pages ?? []).flatMap((p) => ("layout" in p ? p.pages : [p])).filter((p) => p.admin).map((p) => `modules/${m.name}/${p.file}`));
  for (const file of pages) {
    const text = readFileSync(path.join(ROOT, file), "utf8");
    assert.ok(/\badminPageGet\b/.test(text) && /\bGRAY_HEADERS\b/.test(text), `${file} must use adminPageGet and GRAY_HEADERS`);
  }
});

// Animations use Presence.tsx (CSS transitions), CSS keyframes or the Web Animations API, not a runtime animation library.
test("web code does not import motion or framer-motion", () => {
  const found = violations([...sources("apps/web"), ...moduleWeb(), ...sources("site")], (_file, spec) => /^(?:motion|framer-motion)(?:$|\/)/.test(spec));
  assert.deepEqual(found, [], "animate with Presence.tsx, CSS keyframes or the Web Animations API instead of motion");
});

test("web font sizes use the design scale", () => {
  assertNoViolations(fontSizeViolations());
});

// One motion language (app.css, "Motion"): curves and lengths come from its tokens, animation classes exist,
// smooth scrolling respects reduced motion. Written by hand it had drifted into a dozen curves and timings.
test("web motion uses the site's curves and lengths", () => {
  assertNoViolations(motionViolations());
});

test("lib/motion.ts repeats app.css's motion tokens for scripts", async () => {
  const { MOTION } = await import("../apps/web/app/lib/motion.ts");
  assert.deepEqual({ ...MOTION }, cssMotionTokens(), "change the length or curve in app.css and lib/motion.ts together");
});

// The English edition (/en/…): reader-facing text is written in both languages where it is used, so a page
// never shows Chinese to an English reader or loses its English when the Chinese is edited (lib/i18n.ts).
// Pages without an English edition are listed in web-text.ts CHINESE_ONLY with the reason.
test("reader-facing web text has its English beside it", () => {
  assertNoViolations(webTextViolations());
});

test("site links keep the page's language", () => {
  assertNoViolations(routerLinkViolations());
});

test("web browser storage goes through lib/browser-storage.ts and filters cross-tab storage events", () => {
  const directStorageAllowed = new Set([
    "apps/web/app/lib/browser-storage.ts",
    "apps/web/app/lib/local-state.ts", // inline APPEARANCE_BOOT_SCRIPT executed before module boot
    "apps/web/app/lib/render-recovery.ts", // early crash-recovery boot path
  ]);
  const direct = webSources(/\.tsx?$/)
    .filter(({ file, text }) => !directStorageAllowed.has(file) && /\b(?:localStorage|sessionStorage)\b/.test(stripComments(text)))
    .map(({ file }) => file);
  assert.deepEqual(direct, [], "read and write browser storage through apps/web/app/lib/browser-storage.ts");

  const unfiltered = webSources(/\.tsx?$/)
    .filter(({ text }) => {
      const clean = stripComments(text);
      return /addEventListener\(\s*["']storage["']/.test(clean) && !/\bisLocalStorageEvent\b/.test(clean);
    })
    .map(({ file }) => file);
  assert.deepEqual(unfiltered, [], "guard window storage listeners with isLocalStorageEvent() from lib/browser-storage.ts");
});

test("public web loaders use loadOr404, meta titles use titled/pageMeta, and touch targets keep 44px on coarse pointers", async () => {
  const apiGetAllowed = new Set([
    "apps/web/app/entry.server.tsx", // fire-and-forget SSR status report
    "apps/web/app/lib/api.server.ts", // definition itself
    "apps/web/app/features/item/page.server.ts", // optional followups probe (.catch(() => null))
    "apps/web/app/routes/about.tsx", // optional contact/stats probes
    "apps/web/app/routes/agent.tsx", // optional health badge probe
  ]);
  const bareApiGet = [...sources("apps/web/app", /\.tsx?$/), ...moduleWeb(/\.tsx?$/)]
    .filter(({ file, text }) => !apiGetAllowed.has(file) && /\bapiGet\s*(?:<[^>]+>)?\s*\(/.test(stripComments(text)))
    .map(({ file }) => file);
  assert.deepEqual(bareApiGet, [], "use loadOr404 / grayGet / adminPageGet in page loaders so 404/503 responses keep proper status");

  const siteSuffix = new RegExp(`·\\s*${SITE.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  const hardcodedTitle = [...sources("apps/web/app", /\.tsx?$/), ...moduleWeb(/\.tsx?$/)]
    .filter(({ text }) => siteSuffix.test(stripComments(text)))
    .map(({ file }) => file);
  assert.deepEqual(hardcodedTitle, [], "use pageMeta() or titled() from lib/seo.ts instead of hardcoding the site title suffix");

  const controls = readFileSync(path.join(ROOT, "apps/web/app/components/ui/Controls.tsx"), "utf8");
  const filterSearch = readFileSync(path.join(ROOT, "apps/web/app/components/ui/FilterSearch.tsx"), "utf8");
  assert.ok(controls.includes("touch:h-11"), "Controls.tsx must keep 44px touch targets on coarse pointers");
  assert.ok(/buttonClass[\s\S]*rounded-full/.test(controls), "buttonClass in Controls.tsx must keep pill rounded-full styling");
  const sizeEntries = [...controls.matchAll(/^\s+(sm|md|lg)\s*:\s*"([^"]+)"/gm)];
  assert.ok(sizeEntries.length >= 3, "Controls.tsx must define sm, md and lg button sizes");
  for (const [, size, classes] of sizeEntries) {
    assert.ok(/\bh-11\b/.test(classes), `Controls.tsx SIZES.${size} must default to 44px height (h-11) on mobile`);
    if (/\blg:h-(?:[0-9]|10)\b/.test(classes)) {
      assert.ok(/\btouch:h-11\b/.test(classes), `Controls.tsx SIZES.${size} must restore 44px height via touch:h-11 on coarse pointers`);
    }
  }
  assert.ok(filterSearch.includes("touch:h-11"), "FilterSearch.tsx must keep 44px touch targets on coarse pointers");

  const { MODULES } = await import("@aihot/site/modules");
  const adminModuleFiles = new Set(
    MODULES.flatMap((m) => (m.pages ?? []).flatMap((p) => ("layout" in p ? p.pages : [p])).filter((p) => p.admin).map((p) => `modules/${m.name}/${p.file}`)),
  );
  const nonAdminRoutes = [...sources("apps/web/app/routes", /\.tsx$/), ...moduleWeb(/\.tsx$/)]
    .filter(({ file }) => file !== "apps/web/app/routes/admin/module-layout.tsx" && !adminModuleFiles.has(file));
  const manualMeta = nonAdminRoutes
    .filter(({ text }) => {
      const clean = stripComments(text);
      if (!/\bexport\s+(?:function|const)\s+meta\b/.test(clean)) return false;
      if (/\bpageMeta\s*\(/.test(clean)) return false;
      // Standalone noindex utility pages (e.g. rate-limit busy page or one-off migration bridge) may use titled() + robots noindex.
      return !(/\btitled\s*\(/.test(clean) && /["']noindex\b/.test(clean));
    })
    .map(({ file }) => file);
  assert.deepEqual(manualMeta, [], "public and gray route meta() exports must build metadata through pageMeta() from lib/seo.ts");
});

test("public read code never transitively imports paid providers", () => {
  const graph = staticImportGraph();
  const paidProviders = new Set([
    `${BACKEND}/providers/llm.ts`,
    `${BACKEND}/providers/embeddings.ts`,
    `${BACKEND}/providers/jina.ts`,
    `${BACKEND}/providers/socialdata.ts`,
  ]);
  const reachable = (start: string): Set<string> => {
    const seen = new Set<string>([start]);
    const stack = [start];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const next of graph.get(cur) ?? []) {
        if (!seen.has(next)) { seen.add(next); stack.push(next); }
      }
    }
    return seen;
  };
  const publicEntries = [
    ...sourceFiles(`${BACKEND}/publication/**/*.ts`),
    ...["v1.ts", "agent.ts", "feeds.ts", "mcp.ts", "static.ts", "media.ts"].map((f) => `apps/api/src/routes/${f}`),
    "apps/api/src/http/web.ts",
    ...sourceFiles("apps/web/app/**/*.{ts,tsx}"),
  ].filter((f) => graph.has(f));
  const found: string[] = [];
  for (const entry of publicEntries) {
    const reach = reachable(entry);
    for (const provider of paidProviders) {
      if (reach.has(provider)) found.push(`${entry} → ${provider}`);
    }
  }
  assert.deepEqual(found, [], "public read surfaces must only read persisted results, never invoke paid providers");
});

test("paid providers route through receipts and restrict unknown-outcome re-billing to recover.ts and llm.ts", () => {
  const providerFiles = sources(`${BACKEND}/providers`).filter(({ file }) =>
    !file.endsWith("/receipts.ts") && !file.endsWith("/circuit.ts") && !file.endsWith("/prices.ts"));
  const fetchCallNames = new Set(["fetch", "httpFetch", "guardedFetch"]);
  const bypassing: string[] = [];
  for (const { file, text } of providerFiles) {
    const ast = parse(text, { sourceType: "module", plugins: ["typescript"] });
    type AstNode = { type: string; loc?: { start: { line: number } }; [key: string]: unknown };
    const passedToPaid = new Set<string>();
    const collectPassed = (node: AstNode) => {
      if (node.type === "CallExpression" && (node.callee as AstNode).type === "Identifier" && (node.callee as AstNode).name === "paidRequest") {
        const arg = (node.arguments as AstNode[])[1];
        if (arg?.type === "Identifier") passedToPaid.add(String(arg.name));
      }
      for (const key of Object.keys(node)) {
        if (key === "loc" || key === "start" || key === "end" || key === "extra" || key.endsWith("Comments")) continue;
        const v = node[key];
        if (Array.isArray(v)) { for (const x of v) if (x && typeof x === "object" && typeof (x as AstNode).type === "string") collectPassed(x as AstNode); }
        else if (v && typeof v === "object" && typeof (v as AstNode).type === "string") collectPassed(v as AstNode);
      }
    };
    collectPassed(ast.program as unknown as AstNode);

    const checkCalls = (node: AstNode, insidePaid: boolean) => {
      let nextPaid = insidePaid;
      if (node.type === "CallExpression" && (node.callee as AstNode).type === "Identifier") {
        const name = String((node.callee as AstNode).name);
        if (name === "paidRequest") nextPaid = true;
        else if (fetchCallNames.has(name) && !insidePaid) bypassing.push(`${file}:${node.loc?.start.line ?? 0} calls ${name}() outside paidRequest()`);
      }
      if (node.type === "VariableDeclarator" && (node.id as AstNode).type === "Identifier" && passedToPaid.has(String((node.id as AstNode).name))) nextPaid = true;
      if (node.type === "FunctionDeclaration" && (node.id as AstNode | null)?.type === "Identifier" && passedToPaid.has(String((node.id as AstNode).name))) nextPaid = true;
      for (const key of Object.keys(node)) {
        if (key === "loc" || key === "start" || key === "end" || key === "extra" || key.endsWith("Comments")) continue;
        const v = node[key];
        if (Array.isArray(v)) { for (const x of v) if (x && typeof x === "object" && typeof (x as AstNode).type === "string") checkCalls(x as AstNode, nextPaid); }
        else if (v && typeof v === "object" && typeof (v as AstNode).type === "string") checkCalls(v as AstNode, nextPaid);
      }
    };
    checkCalls(ast.program as unknown as AstNode, false);
  }
  assert.deepEqual(bypassing, [], "every paid external provider fetch must execute inside paidRequest() in providers/receipts.ts");

  const serverFiles = [...sources(BACKEND), ...sources("apps/api/src"), ...sources("apps/worker/src"), ...modules()];
  const illegalRelease = serverFiles.filter(({ file, text }) =>
    file !== `${BACKEND}/providers/receipts.ts`
    && file !== `${BACKEND}/operations/recover.ts`
    && /\breleaseUnknownReceipt\b/.test(stripComments(text))).map(({ file }) => file);
  assert.deepEqual(illegalRelease, [], "only operations/recover.ts may release unknown-outcome receipts");

  const illegalFallback = serverFiles.filter(({ file, text }) => {
    if (file === `${BACKEND}/providers/receipts.ts` || file === `${BACKEND}/providers/llm.ts`) return false;
    const clean = stripComments(text);
    return (/\bpaidRequest\b/.test(clean) && /\bfallbackFor\b/.test(clean)) || /\bfallbackReceiptId\b/.test(clean);
  }).map(({ file }) => file);
  assert.deepEqual(illegalFallback, [], "only providers/llm.ts may chain a backup receipt after an unknown outcome");
});

test("paid provider calls never run inside sql.begin transactions", () => {
  const paidCallNames = new Set([
    "chatJson", "chatText", "embed", "embedTexts", "embedBatch",
    "ensureEmbeddings", "ensureInt8Embeddings", "embedTextsEphemeral",
    "fetchViaJina", "paidRequest", "fetchXPosts", "fetchXUser", "fetchXThread", "socialDataRequest",
  ]);
  const found: string[] = [];
  for (const { file, text } of [...sources(BACKEND), ...modules()]) {
    if (file.endsWith("providers/receipts.ts") || !text.includes("sql.begin")) continue;
    const ast = parse(text, { sourceType: "module", plugins: ["typescript", ...(file.endsWith(".tsx") ? ["jsx" as const] : [])] });
    const importedPaid = new Set<string>();
    for (const node of ast.program.body) {
      if (node.type === "ImportDeclaration" && /providers\/(?:llm|embeddings|jina|socialdata|dajiala|receipts)(?:\.ts)?$/.test(node.source.value)) {
        for (const spec of node.specifiers) {
          if (spec.type === "ImportSpecifier" && spec.imported.type === "Identifier" && paidCallNames.has(spec.imported.name)) {
            importedPaid.add(spec.local.name);
          }
        }
      }
    }
    if (!importedPaid.size) continue;
    type AstNode = { type: string; loc?: { start: { line: number } }; [key: string]: unknown };
    const walk = (node: AstNode, inTx: boolean) => {
      if (node.type === "CallExpression") {
        const callee = node.callee as AstNode;
        if (callee.type === "MemberExpression"
          && (callee.object as AstNode).type === "Identifier" && (callee.object as AstNode).name === "sql"
          && (callee.property as AstNode).type === "Identifier" && (callee.property as AstNode).name === "begin") {
          for (const arg of (node.arguments as AstNode[])) walk(arg, true);
          return;
        }
        if (inTx && callee.type === "Identifier" && importedPaid.has(callee.name as string)) {
          found.push(`${file}:${node.loc?.start.line ?? 0} calls ${String(callee.name)}() inside sql.begin`);
        }
      }
      for (const key of Object.keys(node)) {
        if (key === "loc" || key === "start" || key === "end" || key === "extra" || key.endsWith("Comments")) continue;
        const value = node[key];
        if (Array.isArray(value)) { for (const item of value) if (item && typeof item === "object" && typeof (item as AstNode).type === "string") walk(item as AstNode, inTx); }
        else if (value && typeof value === "object" && typeof (value as AstNode).type === "string") walk(value as AstNode, inTx);
      }
    };
    walk(ast.program as unknown as AstNode, false);
  }
  assert.deepEqual(found, [], "do not hold a database transaction open across paid network calls");
});

test("only the worker enables pg-boss supervision", () => {
  const found = [...sources(BACKEND), ...sources("apps"), ...modules(), ...sources("scripts")]
    .filter(({ file, text }) => file !== "apps/worker/src/main.ts" && file !== `${BACKEND}/jobs/queue.ts`
      && /\bsupervise\s*:\s*true\b/.test(stripComments(text)))
    .map(({ file }) => file);
  assert.deepEqual(found, [], "only apps/worker/src/main.ts may pass supervise: true to getBoss()");
});

test("public routes never expose /api/v2, trust request Host headers, or emit Set-Cookie", () => {
  const apiV2 = [...sources("apps/api/src"), ...sources("apps/web/app"), ...modules()]
    .filter(({ text }) => /["'`]\/api\/v2(?:\/|["'`])/.test(stripComments(text)))
    .map(({ file }) => file);
  assert.deepEqual(apiV2, [], "keep public APIs additive under /api/v1 and first-party endpoints under /api/site; never add /api/v2");

  const modulePublicReadRoutes = modules()
    .filter(({ file, text }) => {
      if (!/^modules\/[^/]+\/api\/.+\.ts$/.test(file)) return false;
      const clean = stripComments(text);
      return /\/api\/(?:v1|site)\//.test(clean) && !/\/api\/(?:account|admin)\//.test(clean);
    })
    .map(({ file }) => file);
  const readRoutes = [
    ...["v1.ts", "agent.ts", "feeds.ts", "static.ts", "media.ts"].map((f) => `apps/api/src/routes/${f}`),
    ...modulePublicReadRoutes,
  ];
  const violationsFound: string[] = [];
  for (const file of readRoutes) {
    const clean = stripComments(readFileSync(path.join(ROOT, file), "utf8"));
    if (/\bheaders(?:\.host|\[\s*["']host["']\s*\])|\breq(?:uest)?\.hostname\b/i.test(clean)) {
      violationsFound.push(`${file} reads request Host header; build public links from SITE / siteUrl() and use relative Location`);
    }
    if (/["']set-cookie["']/i.test(clean)) {
      violationsFound.push(`${file} sets Set-Cookie on a public cacheable endpoint`);
    }
    if (/admin\/auth/.test(clean)) {
      violationsFound.push(`${file} imports admin/auth on a public read route`);
    }
  }
  assert.deepEqual(violationsFound, [], violationsFound.join("\n"));
});

test("shared UI primitives in components/ui do not depend on features, routes, or modules", () => {
  const found = violations(sources("apps/web/app/components/ui"), (file, spec) => {
    const target = workspaceImportPath(file, spec);
    return !!target && (target.startsWith("apps/web/app/features/") || target.startsWith("apps/web/app/routes/") || target.startsWith("modules/"));
  });
  assert.deepEqual(found, [], "keep components/ui pure; move feature-specific views to features/ or the owning module's web/ folder");
});

test("shared clustering engine under events/ stays industry-agnostic without hardcoded AI brand regexes", () => {
  const brandLiteral = /\b(?:openai|anthropic|deepseek|gemini|claude|qwen|minimax|zhipu|bytedance|longcat|mimo)\b/i;
  const hardcoded = sources(`${BACKEND}/events`)
    .filter(({ text }) => brandLiteral.test(stripComments(text)))
    .map(({ file }) => file);
  assert.deepEqual(hardcoded, [], "packages/backend/src/events/ must receive industry vocabularies via @aihot/industry/taxonomy GROUPING_PACK, never hardcode AI brand patterns");
});
