// Check new migrations against the PR base; deployed SQL is immutable in both engine and module trees.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { FIRST_ONLINE_MIGRATION, migrationDataPlacementViolations, migrationPlan } from "./migration-safety.ts";

const isEngineMigration = (file: string) => /^database\/migrations\/[^/]+\.sql$/.test(file);
const isModuleMigration = (file: string) => /^modules\/[^/]+\/migrations\/[^/]+\.sql$/.test(file);
const isMigration = (file: string) => isEngineMigration(file) || isModuleMigration(file);

export function checkMigrations(root: string, base: string): string[] {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const before = new Set(git("ls-tree", "-r", "--name-only", base).split("\n").filter(isMigration));
  const current = git("ls-files", "--cached", "--others", "--exclude-standard").split("\n").filter((file) => isMigration(file) && existsSync(path.join(root, file)));
  const currentModuleByName = new Map<string, string>();
  for (const file of current) {
    if (isModuleMigration(file)) currentModuleByName.set(path.basename(file), file);
  }
  const problems: string[] = [];
  const priorModuleNames = new Set<string>();
  for (const file of before) {
    if (isEngineMigration(file)) {
      if (!existsSync(path.join(root, file)) || readFileSync(path.join(root, file), "utf8") !== git("show", `${base}:${file}`)) {
        problems.push(`${file}: deployed migrations are immutable; add a new migration`);
      }
      continue;
    }
    const name = path.basename(file);
    priorModuleNames.add(name);
    const target = existsSync(path.join(root, file)) ? file : currentModuleByName.get(name);
    if (!target || readFileSync(path.join(root, target), "utf8") !== git("show", `${base}:${file}`)) {
      problems.push(`${file}: deployed migrations are immutable; add a new migration`);
    }
  }
  const names = new Set<string>();
  for (const file of current) {
    const name = path.basename(file);
    if (names.has(name)) problems.push(`${file}: two migrations are named ${name}`);
    names.add(name);
    if (before.has(file) || (isModuleMigration(file) && priorModuleNames.has(name))) continue;
    if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(name) || Number(name.slice(0, 4)) < FIRST_ONLINE_MIGRATION) {
      problems.push(`${file}: new migrations start at ${String(FIRST_ONLINE_MIGRATION).padStart(4, "0")} and use NNNN_name.sql`);
      continue;
    }
    const sqlText = readFileSync(path.join(root, file), "utf8");
    try { migrationPlan(sqlText); }
    catch (error) { problems.push(`${file}: ${(error as Error).message}`); continue; }
    for (const issue of migrationDataPlacementViolations(sqlText)) problems.push(`${file}: ${issue}`);
  }
  return problems;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { base: { type: "string", default: "HEAD" } } });
  const problems = checkMigrations(path.resolve(import.meta.dirname, ".."), values.base!);
  if (problems.length) { console.error(problems.join("\n")); process.exitCode = 1; }
  else console.log("migration history and online safety checked");
}
