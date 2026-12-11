// A pull request cannot change deployed history or hide an unsafe migration by naming it as history.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { checkMigrations } from "../scripts/check-migrations.ts";

const root = mkdtempSync(path.join(tmpdir(), "migration-git-"));
after(() => rmSync(root, { recursive: true, force: true }));
const write = (file: string, text: string) => {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, text);
};
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
git("init", "-q");
git("config", "user.email", "test@example.invalid");
git("config", "user.name", "Test");
write("database/migrations/0001_history.sql", "UPDATE old_table SET done = true;");
git("add", ".");
git("commit", "-qm", "history");

test("unchanged history is accepted, but edits and deletions fail", () => {
  assert.deepEqual(checkMigrations(root, "HEAD"), []);
  write("database/migrations/0001_history.sql", "SELECT 1;");
  assert.match(checkMigrations(root, "HEAD").join("\n"), /immutable/);
  rmSync(path.join(root, "database/migrations/0001_history.sql"));
  assert.match(checkMigrations(root, "HEAD").join("\n"), /immutable/);
  git("restore", ".");
});

test("new module migrations are checked even when untracked or named below the cutoff", () => {
  const file = "modules/example/migrations/0002_hidden.sql";
  write(file, "CREATE TABLE example (id int);");
  assert.match(checkMigrations(root, "HEAD").join("\n"), /0055/);
  rmSync(path.join(root, file));
  write("modules/example/migrations/0055_unsafe.sql", "UPDATE old_table SET done = false;");
  assert.match(checkMigrations(root, "HEAD").join("\n"), /0055_unsafe/);
  rmSync(path.join(root, "modules/example/migrations/0055_unsafe.sql"));
  write("modules/example/migrations/0055_safe.sql", "CREATE INDEX CONCURRENTLY IF NOT EXISTS example_idx ON example (id);");
  assert.deepEqual(checkMigrations(root, "HEAD"), []);
  rmSync(path.join(root, "modules/example/migrations/0055_safe.sql"));
  write("modules/example/migrations/0055_blob.sql", "ALTER TABLE example ADD COLUMN IF NOT EXISTS snapshot_text text;");
  assert.match(checkMigrations(root, "HEAD").join("\n"), /example\.snapshot_text/);
  rmSync(path.join(root, "modules/example/migrations/0055_blob.sql"));
});

test("retired module migrations may relocate byte-identically between module directories, while engine migrations and content edits fail", () => {
  const sql = "CREATE TABLE IF NOT EXISTS retired_mod (id int);";
  write("modules/retired/migrations/0056_retired_mod.sql", sql);
  git("add", "modules/retired/migrations/0056_retired_mod.sql");
  git("commit", "-qm", "add retired module migration");

  // Byte-identical relocation into another module's migrations/ passes.
  rmSync(path.join(root, "modules/retired/migrations/0056_retired_mod.sql"));
  write("modules/ops/migrations/0056_retired_mod.sql", sql);
  assert.deepEqual(checkMigrations(root, "HEAD"), []);

  // Any edit during relocation still fails immutability.
  write("modules/ops/migrations/0056_retired_mod.sql", `${sql}\n`);
  assert.match(checkMigrations(root, "HEAD").join("\n"), /immutable/);

  // Engine migrations cannot move into modules/.
  rmSync(path.join(root, "database/migrations/0001_history.sql"));
  write("modules/ops/migrations/0001_history.sql", "UPDATE old_table SET done = true;");
  assert.match(checkMigrations(root, "HEAD").join("\n"), /0001_history\.sql: deployed migrations are immutable/);
});
