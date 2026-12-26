import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { parse } from "@babel/parser";

const root = path.resolve(import.meta.dirname, "..");
export interface Violation { line: number; fix: string }

export function assertNoViolations(violations: Map<string, Violation[]>) {
  const problems = Array.from(violations).flatMap(([file, hits]) =>
    hits.map(hit => `${file}:${hit.line} ${hit.fix}`));
  assert.deepEqual(problems, [], problems.join("\n"));
}

export function sourceFiles(...patterns: string[]): string[] {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...patterns],
    { cwd: root, encoding: "utf8" }).split("\0").filter(file => file && existsSync(path.join(root, file)));
}

export const MODULE_WEB_PATHS = ["modules/*/web.*", "modules/*/web/**", "modules/*/shared/**"] as const;

/** Reader-facing web files across the app, module web code and site TSX components (excluding tests and .d.ts). */
export function webFiles(kind = /\.tsx?$/): string[] {
  return sourceFiles("apps/web/app", ...MODULE_WEB_PATHS, "site/*.tsx")
    .filter((file) => kind.test(file) && !/\/(?:tests?|__tests__)\//.test(file) && !file.endsWith(".d.ts"));
}

/** Removes block and line comments while keeping line numbers intact for lightweight source checks. */
export function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|\s)\/\/[^\n]*/g, (comment) => comment.replace(/[^\n]/g, " "));
}

export type AstNode = { type: string; start?: number; end?: number; loc?: { start: { line: number } }; [key: string]: unknown };

export function parseTs(source: string, file?: string): AstNode {
  return parse(source, {
    sourceType: "module",
    plugins: ["typescript", ...(!file || /\.[jt]sx$/.test(file) ? ["jsx" as const] : [])],
    errorRecovery: false,
  }) as unknown as AstNode;
}

/** Visit only Babel child nodes. Each rule controls scope, ancestor state and pruning. */
export function forEachChild(node: AstNode, visit: (child: AstNode) => void): void {
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "start" || key === "end" || key === "extra" || key.endsWith("Comments")) continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && typeof (item as AstNode).type === "string") visit(item as AstNode);
      }
    } else if (value && typeof value === "object" && typeof (value as AstNode).type === "string") {
      visit(value as AstNode);
    }
  }
}

export function walk(node: AstNode, visit: (node: AstNode) => void): void {
  const descend = (current: AstNode) => {
    visit(current);
    forEachChild(current, descend);
  };
  descend(node);
}

export const FUNCTION_NODES = new Set([
  "FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod",
]);

/** Finds calls to `callee` evaluated at module top level (outside any function/arrow/method body). */
export function topLevelCalls(source: string, callee: string): Violation[] {
  const ast = parseTs(source);
  const hits: Violation[] = [];
  const visit = (node: AstNode) => {
    if (FUNCTION_NODES.has(node.type)) return;
    if (node.type === "CallExpression") {
      const target = node.callee as AstNode;
      const name = target.type === "Identifier" ? target.name
        : target.type === "MemberExpression" && !target.computed && (target.property as AstNode).type === "Identifier" ? (target.property as AstNode).name
        : null;
      if (name === callee) hits.push({ line: node.loc?.start.line ?? 0, fix: `不要在模块顶层直接调用 ${callee}()` });
    }
    forEachChild(node, visit);
  };
  visit(ast);
  return hits;
}
