// Failure cases for online migrations: table scans under strong locks, unsafe retries, and hidden SQL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { migrationDataPlacementViolations, migrationPlan } from "../scripts/migration-safety.ts";

test("online migrations reject writes, blocking indexes and table rewrites before execution", () => {
  for (const statement of [
    "UPDATE articles SET selected = true;",
    "WITH batch AS (SELECT id FROM articles LIMIT 100) UPDATE articles SET selected = true;",
    "DELETE FROM articles WHERE id = 'one';",
    "TRUNCATE articles;",
    "CREATE INDEX articles_idx ON articles (id);",
    "CREATE UNIQUE INDEX articles_idx ON articles (id);",
    "ALTER TABLE articles ADD COLUMN flag text CHECK (flag IN ('a', 'b'));",
    "ALTER TABLE articles ADD COLUMN receipt bigint REFERENCES receipts(id);",
    "ALTER TABLE articles ADD COLUMN flag text NOT NULL;",
    "ALTER TABLE articles ADD COLUMN flag double precision DEFAULT random();",
    "ALTER TABLE articles ADD COLUMN id bigserial;",
    "ALTER TABLE articles ADD COLUMN created_at timestamptz DEFAULT clock_timestamp();",
    "ALTER TABLE articles ALTER COLUMN id TYPE bigint;",
    "ALTER TABLE articles ADD CONSTRAINT key UNIQUE (id);",
    "ALTER TABLE articles ADD CONSTRAINT positive CHECK (id > 0);",
    "ALTER TABLE articles ADD COLUMN flag text, ADD CONSTRAINT positive CHECK (id > 0);",
    "CREATE TABLE clone AS SELECT * FROM articles;",
    "DO $$ BEGIN UPDATE articles SET selected = true; END $$;",
    "SELECT pg_sleep(60);",
    "SET lock_timeout = 0;",
    "BEGIN; ALTER TABLE articles ADD COLUMN flag text; COMMIT;",
  ]) assert.throws(() => migrationPlan(statement), statement);
});

test("online migrations permit metadata changes and split constraint validation", () => {
  for (const statement of [
    "CREATE TABLE example (id bigint PRIMARY KEY, body text NOT NULL);",
    "ALTER TABLE articles ADD COLUMN flag text;",
    "ALTER TABLE articles ADD COLUMN IF NOT EXISTS selected boolean NOT NULL DEFAULT false;",
    "ALTER TABLE articles ADD COLUMN flag text DEFAULT 'pending' NOT NULL;",
    "ALTER TABLE articles ADD COLUMN tags text[] DEFAULT '{}'::text[];",
    "ALTER TABLE articles ADD CONSTRAINT positive CHECK (id > 0) NOT VALID;",
    "ALTER TABLE articles ADD CONSTRAINT owner FOREIGN KEY (source_id) REFERENCES sources(id) NOT VALID;",
    "ALTER TABLE articles ALTER COLUMN flag SET DEFAULT 'pending';",
    "ALTER TABLE articles ALTER COLUMN flag DROP DEFAULT;",
  ]) assert.equal(migrationPlan(statement).kind, "transaction", statement);
  assert.equal(migrationPlan("ALTER TABLE articles VALIDATE CONSTRAINT positive;").kind, "validation");
  assert.throws(() => migrationPlan("ALTER TABLE articles ADD COLUMN flag text; ALTER TABLE articles VALIDATE CONSTRAINT positive;"));
});

test("per-table storage tuning accepts only bounded factors and integral thresholds", () => {
  const plan = (options: string) => migrationPlan(`ALTER TABLE articles SET (${options});`);
  assert.equal(plan("fillfactor = 85, autovacuum_analyze_scale_factor = 0.01, autovacuum_vacuum_threshold = 20").kind, "transaction");
  for (const [name, low, high, invalid] of [
    ["fillfactor", 50, 100, ["49", "101", "80.5", "80.0"]],
    ...["autovacuum_analyze_threshold", "autovacuum_vacuum_threshold"].map(name =>
      [name, 10, 10000, ["0", "9", "10001", "50.1"]] as const),
    ...["autovacuum_analyze_scale_factor", "autovacuum_vacuum_scale_factor", "autovacuum_vacuum_insert_scale_factor"].map(name =>
      [name, 0.001, 1, ["-1", "0", "1.01", "1.00000000000000001"]] as const),
  ] as const) {
    for (const value of [low, high]) assert.equal(plan(`${name} = ${value}`).kind, "transaction");
    for (const value of invalid) assert.throws(() => plan(`${name} = ${value}`));
  }
  for (const refused of ["autovacuum_enabled = false", "unknown = 20", "fillfactor = 70, FILLFACTOR = 80",
    "fillfactor = 80 = 80", "fillfactor = 50 + 20", "fillfactor = '75'", "autovacuum_analyze_scale_factor = 1, unknown = 1"]) {
    assert.throws(() => plan(refused), refused);
  }
});

test("index drops are concurrent, retryable and limited to one unqualified name", () => {
  for (const index of ['old_idx', '"Old Index"']) {
    assert.deepEqual(migrationPlan(`DROP INDEX CONCURRENTLY IF EXISTS ${index};`), { kind: "drop-index", index });
  }
  for (const statement of [
    "DROP INDEX old_idx", "DROP INDEX IF EXISTS old_idx", "DROP INDEX CONCURRENTLY old_idx",
    "DROP INDEX CONCURRENTLY IF EXISTS old_idx CASCADE", "DROP INDEX CONCURRENTLY IF EXISTS old_idx RESTRICT",
    "DROP INDEX CONCURRENTLY IF EXISTS old_idx, other_idx", "DROP INDEX CONCURRENTLY IF EXISTS public.old_idx",
    "DROP INDEX CONCURRENTLY IF EXISTS old_idx; DROP INDEX CONCURRENTLY IF EXISTS other_idx",
  ]) assert.throws(() => migrationPlan(statement), statement);
});

// Dropping a table nothing uses: a dependent object must stop it (no CASCADE), and one statement may not
// lock several tables at once.
test("a table nothing uses can be dropped alone, never with its dependents", () => {
  assert.equal(migrationPlan("DROP TABLE IF EXISTS retired_example;").kind, "transaction");
  assert.equal(migrationPlan("-- retired\nDROP TABLE IF EXISTS public.retired_example;").kind, "transaction");
  for (const statement of [
    "DROP TABLE IF EXISTS retired_example CASCADE;",
    "DROP TABLE retired_example;",
    "DROP TABLE IF EXISTS retired_example, articles;",
    "DROP TABLE IF EXISTS retired_example; DROP TABLE IF EXISTS articles;",
    "DROP INDEX articles_idx;",
  ]) assert.throws(() => migrationPlan(statement), statement);
});

// Dropping a column or a constraint nothing uses: it must not take dependent objects along (CASCADE),
// bundle several drops or another action into one statement, or fail where it is already gone.
test("a column or a constraint nothing uses can be dropped alone, never with its dependents", () => {
  for (const statement of [
    "ALTER TABLE articles DROP COLUMN IF EXISTS flag;",
    "ALTER TABLE public.articles DROP COLUMN IF EXISTS flag;",
    "ALTER TABLE articles DROP CONSTRAINT IF EXISTS positive;",
  ]) assert.equal(migrationPlan(statement).kind, "transaction", statement);
  for (const statement of [
    "ALTER TABLE articles DROP COLUMN flag;",
    "ALTER TABLE articles DROP flag;",
    "ALTER TABLE articles DROP COLUMN IF EXISTS flag CASCADE;",
    "ALTER TABLE articles DROP COLUMN IF EXISTS flag RESTRICT;",
    "ALTER TABLE articles DROP COLUMN IF EXISTS flag, DROP COLUMN IF EXISTS note;",
    "ALTER TABLE articles DROP COLUMN IF EXISTS flag, ADD COLUMN note text;",
    "ALTER TABLE articles DROP COLUMN IF EXISTS flag; ALTER TABLE articles DROP COLUMN IF EXISTS note;",
    "ALTER TABLE articles DROP CONSTRAINT positive;",
    "ALTER TABLE articles DROP CONSTRAINT IF EXISTS positive CASCADE;",
  ]) assert.throws(() => migrationPlan(statement), statement);
});

test("concurrent indexes have one retriable statement per file, outside a transaction", () => {
  const plan = migrationPlan("CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS article_idx ON public.articles (id) WHERE id IS NOT NULL;");
  assert.deepEqual(plan, { kind: "index", index: "article_idx", table: "public.articles" });
  assert.throws(() => migrationPlan("CREATE INDEX CONCURRENTLY article_idx ON articles (id);"));
  assert.throws(() => migrationPlan("CREATE INDEX CONCURRENTLY IF NOT EXISTS article_idx ON articles (id); ALTER TABLE articles ADD COLUMN flag text;"));
});

test("comments and string literals cannot disguise dangerous statements or split safe defaults", () => {
  assert.equal(migrationPlan("/* outer /* nested */ comment */ ALTER TABLE articles ADD COLUMN note text DEFAULT 'CHECK; -- it''s text'; -- UPDATE articles\n").kind, "transaction");
  assert.throws(() => migrationPlan("CREATE /* misleading */ INDEX article_idx ON articles (id);"));
  assert.throws(() => migrationPlan("ALTER TABLE articles ADD COLUMN note text DEFAULT 'safe'; UPDATE articles SET note = 'all';"));
  assert.throws(() => migrationPlan("ALTER TABLE articles ADD COLUMN note text /* unfinished"));
});

test("online DDL cannot accumulate strong table locks across several otherwise safe statements", () => {
  assert.throws(() => migrationPlan("ALTER TABLE articles ADD COLUMN flag text; ALTER TABLE publications ADD COLUMN flag text;"), /one statement/);
  assert.throws(() => migrationPlan("CREATE TABLE example (id int); ALTER TABLE articles ADD COLUMN flag text;"), /one statement/);
});

test("statistics maintenance names one table and its columns without skipping work or evaluating expressions", () => {
  assert.equal(migrationPlan("CREATE STATISTICS article_release_stats (mcv) ON visibility, selected, seat, visible_after FROM publications;").kind, "statistics");
  assert.equal(migrationPlan("ANALYZE public.publications (visibility, selected, seat, visible_after);").kind, "statistics");
  assert.equal(migrationPlan('CREATE STATISTICS "public"."release_stats" (MCV) ON "selected", "visible_after" FROM public.publications;').kind, "statistics");
  assert.equal(migrationPlan('ANALYZE "public"."publications" ("selected");').kind, "statistics");
  for (const statement of [
    "CREATE STATISTICS IF NOT EXISTS article_release_stats (mcv) ON selected, visible_after FROM publications;",
    "CREATE STATISTICS article_release_stats ON selected, visible_after FROM publications;",
    "CREATE STATISTICS article_release_stats (mcv) ON selected, (random()) FROM publications;",
    "CREATE STATISTICS article_release_stats (dependencies) ON selected, visible_after FROM publications;",
    "CREATE STATISTICS article_release_stats (mcv, ndistinct) ON selected, visible_after FROM publications;",
    "CREATE STATISTICS article_release_stats (mcv) ON selected FROM publications;",
    "CREATE STATISTICS article_release_stats (mcv) ON selected, lower(title) FROM publications;",
    "CREATE STATISTICS article_release_stats (mcv) ON selected, (visible_after IS NOT NULL) FROM publications;",
    "CREATE STATISTICS article_release_stats (mcv) ON selected, visible_after FROM publications, articles;",
    "CREATE STATISTICS article_release_stats (mcv) ON selected, visible_after FROM publications; ANALYZE publications (selected, visible_after);",
    "ANALYZE;",
    "ANALYZE publications;",
    "ANALYZE VERBOSE publications (selected);",
    "ANALYZE publications(selected), articles(id);",
    "ANALYZE (SKIP_LOCKED) publications(selected);",
    "ANALYZE (SKIP_LOCKED true) publications(selected);",
    "ANALYZE publications (lower(title));",
    "ANALYZE publications(selected); UPDATE publications SET selected = false;",
    "ANALYZE publications (selected); SET statement_timeout = 0;",
    "VACUUM ANALYZE publications (selected);",
  ]) assert.throws(() => migrationPlan(statement), statement);
});

test("new migration data placement rejects web snapshot and raw HTML columns while allowing drops and IDs", () => {
  for (const statement of [
    "CREATE TABLE page_watch (id text PRIMARY KEY, snapshot_text text);",
    'CREATE TABLE page_watch (id text PRIMARY KEY, snapshot_text pg_catalog.text);',
    'CREATE TABLE page_watch (id text PRIMARY KEY, snapshot_text "text");',
    "CREATE TABLE page_watch (id text PRIMARY KEY, raw_html text NOT NULL);",
    "ALTER TABLE page_watch ADD COLUMN IF NOT EXISTS page_html text;",
    'ALTER TABLE page_watch ADD COLUMN IF NOT EXISTS page_html pg_catalog."text";',
    "ALTER TABLE page_watch ADD COLUMN page_snapshot jsonb;",
    "ALTER TABLE page_watch ADD COLUMN rendered_html bytea;",
    "ALTER TABLE page_watch ALTER COLUMN snapshot_text SET DEFAULT 'legacy';",
  ]) {
    assert.ok(migrationDataPlacementViolations(statement).length > 0, statement);
  }
  for (const statement of [
    "CREATE TABLE page_watch (id text PRIMARY KEY, content_hash text, snapshot_id text, source_snapshot_ids text[]);",
    "ALTER TABLE page_watch DROP COLUMN IF EXISTS snapshot_text;",
    "ALTER TABLE page_watch ALTER COLUMN snapshot_text SET DEFAULT NULL;",
    "ALTER TABLE page_watch ADD COLUMN IF NOT EXISTS diff_summary text;",
  ]) {
    assert.deepEqual(migrationDataPlacementViolations(statement), [], statement);
  }
});
