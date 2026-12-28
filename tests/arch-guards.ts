// Reusable AST and static architecture checks shared by tests/architecture.test.ts,
// tests/governance-guards.standalone.test.ts, and production-only standalone guards.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { PREFIXED_CACHE_SCOPES, STATIC_CACHE_SCOPES } from "@aihot/contracts/http-cache";
import { forEachChild, FUNCTION_NODES, parseTs, stripComments, walk, type AstNode, type Violation } from "./source-checks.ts";

function unwrapTs(node: AstNode | undefined): AstNode | undefined {
  let cur = node;
  while (cur && (cur.type === "TSAsExpression" || cur.type === "TSTypeAssertion" || cur.type === "TSSatisfiesExpression" || cur.type === "TSNonNullExpression" || cur.type === "ParenthesizedExpression")) {
    cur = cur.expression as AstNode | undefined;
  }
  return cur;
}

function staticStringPrefix(node: AstNode | undefined): { value: string; exact: boolean } | null {
  const inner = unwrapTs(node);
  if (!inner) return null;
  if (inner.type === "StringLiteral") return { value: String(inner.value), exact: true };
  if (inner.type === "TemplateLiteral") {
    const quasis = inner.quasis as Array<{ value: { cooked?: string; raw: string } }>;
    const expressions = inner.expressions as unknown[];
    const head = quasis[0]?.value.cooked ?? quasis[0]?.value.raw ?? "";
    return { value: head, exact: expressions.length === 0 };
  }
  return null;
}

function memberPropertyName(node: AstNode | undefined): string | null {
  if (!node || (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression")) return null;
  const prop = node.property as AstNode | undefined;
  if (!prop) return null;
  if (!node.computed && prop.type === "Identifier") return String(prop.name);
  if (node.computed) {
    const lit = staticStringPrefix(prop);
    if (lit?.exact) return lit.value;
  }
  return null;
}

function isCallNode(node: AstNode): boolean {
  return node.type === "CallExpression" || node.type === "OptionalCallExpression";
}

function lineOf(node: AstNode): number {
  return node.loc?.start.line ?? 0;
}

const FETCH_CALLS = new Set(["fetch", "httpFetch", "guardedFetch"]);

/** The receipt must be acquired before the fetch. Only the deferred callback runs under it. */
export function unreceiptedFetchViolations(file: string, source: string): Violation[] {
  const ast = parseTs(source, file);
  const callbacks = new Set<AstNode>();
  const named = new Set<string>();
  walk(ast, (node) => {
    if (!isCallNode(node)) return;
    const callee = node.callee as AstNode;
    if (callee.type !== "Identifier" || callee.name !== "paidRequest") return;
    const run = unwrapTs((node.arguments as AstNode[])[1]);
    if (run?.type === "Identifier") named.add(String(run.name));
    else if (run && FUNCTION_NODES.has(run.type)) callbacks.add(run);
  });
  const hits: Violation[] = [];
  const visit = (node: AstNode) => {
    if (callbacks.has(node)) return;
    if (node.type === "VariableDeclarator" || node.type === "FunctionDeclaration") {
      const id = node.id as AstNode | undefined;
      const fn = node.type === "VariableDeclarator" ? unwrapTs(node.init as AstNode) : node;
      if (id?.type === "Identifier" && named.has(String(id.name)) && fn && FUNCTION_NODES.has(fn.type)) return;
    }
    if (isCallNode(node)) {
      const callee = node.callee as AstNode;
      const name = callee.type === "Identifier" ? String(callee.name) : memberPropertyName(callee);
      if (name && FETCH_CALLS.has(name)) hits.push({ line: lineOf(node), fix: `calls ${name}() outside paidRequest()` });
    }
    forEachChild(node, visit);
  };
  visit(ast);
  return hits;
}

/** Inventory declared async provider APIs so a rename cannot silently bypass the transaction guard. */
export function asyncProviderExports(file: string, source: string): string[] {
  const names: string[] = [];
  for (const node of (parseTs(source, file).program as AstNode).body as AstNode[]) {
    if (node.type !== "ExportNamedDeclaration") continue;
    const decl = node.declaration as AstNode | undefined;
    if (decl?.type === "FunctionDeclaration" && decl.async) names.push(String((decl.id as AstNode).name));
    if (decl?.type === "VariableDeclaration") {
      for (const binding of decl.declarations as AstNode[]) {
        if (unwrapTs(binding.init as AstNode)?.async) names.push(String((binding.id as AstNode).name));
      }
    }
  }
  return names;
}

export const PAID_CALLS = new Set([
  "chatJson", "ensureEmbeddings", "ensureInt8Embeddings", "embedTextsEphemeral",
  "jinaRead", "getArticle", "getTweet", "getUser", "searchTweets", "paidRequest",
]);

/** Track direct and namespace imports, including renamed bindings. Keep local lookalikes out. */
export function paidTransactionViolations(file: string, source: string): Violation[] {
  if (!source.includes("begin") || !source.includes("providers/")) return [];
  const ast = parseTs(source, file);
  const imported = new Set<string>();
  const namespaces = new Set<string>();
  const databases = new Set(["sql"]);
  for (const node of (ast.program as AstNode).body as AstNode[]) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
    const from = String((node.source as AstNode).value);
    const provider = /providers\/[^/]+$/.test(from);
    for (const spec of node.specifiers as AstNode[]) {
      if (spec.importKind === "type") continue;
      const local = String((spec.local as AstNode).name);
      if (provider && spec.type === "ImportNamespaceSpecifier") namespaces.add(local);
      if (spec.type !== "ImportSpecifier") continue;
      const name = String((spec.imported as AstNode).name);
      if (name === "sql" && /\/db(?:\.ts)?$/.test(from)) databases.add(local);
      if (provider && PAID_CALLS.has(name)) imported.add(local);
    }
  }
  if (!imported.size && !namespaces.size) return [];
  const hits: Violation[] = [];
  const visit = (node: AstNode, inTx: boolean) => {
    if (isCallNode(node)) {
      const callee = node.callee as AstNode;
      const owner = callee.object as AstNode | undefined;
      const object = owner?.type === "Identifier" ? String(owner.name) : "";
      const key = memberPropertyName(callee);
      if (key === "begin" && databases.has(object)) {
        for (const arg of node.arguments as AstNode[]) visit(arg, true);
        return;
      }
      if (inTx) {
        const direct = callee.type === "Identifier" && imported.has(String(callee.name));
        if (direct || (key && namespaces.has(object) && PAID_CALLS.has(key))) {
          hits.push({ line: lineOf(node), fix: `calls ${direct ? callee.name : key}() inside sql.begin` });
        }
      }
    }
    forEachChild(node, (child) => visit(child, inTx));
  };
  visit(ast, false);
  return hits;
}

function isPgBossTypeAnnotation(typeAnn: AstNode | undefined, pgBossNames: ReadonlySet<string>, pgBossNamespaces: ReadonlySet<string>): boolean {
  if (!typeAnn) return false;
  let matched = false;
  walk(typeAnn, (n) => {
    if (n.type === "TSTypeReference") {
      const name = n.typeName as AstNode | undefined;
      if (name?.type === "Identifier" && pgBossNames.has(String(name.name))) matched = true;
      else if (name?.type === "TSQualifiedName") {
        const left = name.left as AstNode | undefined;
        const right = name.right as AstNode | undefined;
        if (right?.type === "Identifier" && right.name === "PgBoss"
          && (!left || left.type !== "Identifier" || pgBossNamespaces.size === 0 || pgBossNamespaces.has(String(left.name)))) {
          matched = true;
        }
      }
    }
  });
  return matched;
}

function exprReturnsBoss(
  node: AstNode | undefined,
  bossBindings: ReadonlySet<string>,
  getBossNames: ReadonlySet<string>,
  pgBossNames: ReadonlySet<string>,
  queueNamespaces: ReadonlySet<string>,
  pgBossNamespaces: ReadonlySet<string>,
): boolean {
  const inner = unwrapTs(node);
  if (!inner) return false;
  if (inner.type === "AwaitExpression") {
    return exprReturnsBoss(inner.argument as AstNode | undefined, bossBindings, getBossNames, pgBossNames, queueNamespaces, pgBossNamespaces);
  }
  if (inner.type === "Identifier") {
    const name = String(inner.name);
    return bossBindings.has(name) || /boss/i.test(name);
  }
  if (inner.type === "NewExpression") {
    const callee = unwrapTs(inner.callee as AstNode);
    if (callee?.type === "Identifier" && pgBossNames.has(String(callee.name))) return true;
    const prop = memberPropertyName(callee);
    const obj = (callee as { object?: AstNode } | undefined)?.object;
    return prop === "PgBoss" && (!obj || obj.type !== "Identifier" || pgBossNamespaces.size === 0 || pgBossNamespaces.has(String(obj.name)));
  }
  if (isCallNode(inner)) {
    const callee = unwrapTs(inner.callee as AstNode);
    if (callee?.type === "Identifier" && getBossNames.has(String(callee.name))) return true;
    const prop = memberPropertyName(callee);
    const obj = (callee as { object?: AstNode } | undefined)?.object;
    return prop === "getBoss" && (!obj || obj.type !== "Identifier" || queueNamespaces.size === 0 || queueNamespaces.has(String(obj.name)));
  }
  return false;
}

const FIVE_FIELD_CRON = /^\s*(?:\*|\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)(?:\/\d+)?(?:\s+(?:\*|\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)(?:\/\d+)?){4}\s*$/;

/**
 * Prevents recreating pg-boss cron polling loops outside packages/backend/src/jobs/scheduler.ts
 * and keeps direct PgBoss instantiation / queue creation encapsulated in packages/backend/src/jobs/queue.ts.
 */
export function pgBossScheduleViolations(file: string, source: string): Violation[] {
  const hits: Violation[] = [];
  const ast = parseTs(source, file);

  const getBossNames = new Set<string>(["getBoss"]);
  const pgBossNames = new Set<string>(["PgBoss"]);
  const queueCreatorNames = new Set<string>(["ensureQueue", "createQueue", "enqueue"]);
  const workFnNames = new Set<string>(["work"]);
  const defineQueueNames = new Set<string>(["defineQueue"]);
  const queueNamespaces = new Set<string>();
  const pgBossNamespaces = new Set<string>();
  const bossBindings = new Set<string>();
  let importsPgBoss = false;

  // Pass 1: collect pg-boss / queue imports, aliases, and namespaces.
  walk(ast, (node) => {
    if (node.type !== "ImportDeclaration") return;
    const src = String((node.source as AstNode).value ?? "");
    const resolvedSrc = src.startsWith(".") ? path.posix.normalize(path.posix.join(path.posix.dirname(file), src)) : src;
    const isPgBossPkg = src === "pg-boss";
    const isQueueMod = resolvedSrc === "packages/backend/src/jobs/queue.ts"
      || resolvedSrc === "packages/backend/src/jobs/queue"
      || resolvedSrc === "packages/backend/src/modules.ts"
      || resolvedSrc === "packages/backend/src/modules"
      || /(?:^|\/)jobs\/queue(?:\.ts)?$/.test(src)
      || src === "@aihot/backend/jobs/queue"
      || src === "@aihot/backend/modules";
    if (isPgBossPkg || isQueueMod) importsPgBoss = true;
    for (const s of node.specifiers as AstNode[]) {
      if (s.type === "ImportNamespaceSpecifier" && (s.local as AstNode).type === "Identifier") {
        const local = String((s.local as AstNode).name);
        if (isPgBossPkg) pgBossNamespaces.add(local);
        if (isQueueMod) queueNamespaces.add(local);
      } else if (s.type === "ImportDefaultSpecifier" && isPgBossPkg && (s.local as AstNode).type === "Identifier") {
        pgBossNames.add(String((s.local as AstNode).name));
      } else if (s.type === "ImportSpecifier" && (s.imported as AstNode).type === "Identifier" && (s.local as AstNode).type === "Identifier") {
        const imported = String((s.imported as AstNode).name);
        const local = String((s.local as AstNode).name);
        if (isPgBossPkg && imported === "PgBoss") pgBossNames.add(local);
        if (isQueueMod) {
          if (imported === "getBoss") getBossNames.add(local);
          else if (imported === "ensureQueue" || imported === "createQueue" || imported === "enqueue") queueCreatorNames.add(local);
          else if (imported === "work") workFnNames.add(local);
          else if (imported === "defineQueue") defineQueueNames.add(local);
        }
      }
    }
  });

  // Pass 2: collect bindings (params typed PgBoss, vars initialized from getBoss/PgBoss or aliased from another boss binding).
  for (let pass = 0; pass < 3; pass++) {
    const beforeSize = bossBindings.size;
    walk(ast, (node) => {
      if (node.type === "VariableDeclarator") {
        const id = node.id as AstNode;
        if (id.type === "Identifier") {
          if (isPgBossTypeAnnotation(id.typeAnnotation as AstNode | undefined, pgBossNames, pgBossNamespaces)
            || exprReturnsBoss(node.init as AstNode | undefined, bossBindings, getBossNames, pgBossNames, queueNamespaces, pgBossNamespaces)) {
            bossBindings.add(String(id.name));
          }
        }
        return;
      }
      if (node.type === "Identifier" && isPgBossTypeAnnotation(node.typeAnnotation as AstNode | undefined, pgBossNames, pgBossNamespaces)) {
        bossBindings.add(String(node.name));
      }
    });
    if (bossBindings.size === beforeSize && pass > 0) break;
  }

  // Pass 3: check calls & instantiations.
  walk(ast, (node) => {
    if (node.type === "NewExpression") {
      const callee = unwrapTs(node.callee as AstNode);
      const isPgBoss = (callee?.type === "Identifier" && pgBossNames.has(String(callee.name)))
        || memberPropertyName(callee) === "PgBoss";
      if (isPgBoss && file !== "packages/backend/src/jobs/queue.ts") {
        hits.push({ line: lineOf(node), fix: "不要直接 new PgBoss()，请复用 packages/backend/src/jobs/queue.ts 的 getBoss()" });
      }
      return;
    }

    if (!isCallNode(node)) return;
    const callee = unwrapTs(node.callee as AstNode);
    if (!callee) return;
    const args = node.arguments as AstNode[];

    const prop = memberPropertyName(callee);
    if (prop) {
      const obj = (callee as { object?: AstNode }).object;
      const receiverIsBoss = exprReturnsBoss(obj, bossBindings, getBossNames, pgBossNames, queueNamespaces, pgBossNamespaces);
      const receiverIsQueueNs = obj?.type === "Identifier" && queueNamespaces.has(String(obj.name));
      if (prop === "schedule") {
        const arg0 = staticStringPrefix(args[0]);
        const arg1 = staticStringPrefix(args[1]);
        const looksLikeCronCall = (arg0?.value.startsWith("cron.") ?? false)
          || (arg1?.exact === true && FIVE_FIELD_CRON.test(arg1.value));
        if (receiverIsBoss || looksLikeCronCall) {
          hits.push({ line: lineOf(node), fix: "禁止调用 pg-boss schedule()；定时任务必须注册到 packages/backend/src/jobs/scheduler.ts" });
        }
      } else if (prop === "createQueue" && file !== "packages/backend/src/jobs/queue.ts" && (receiverIsBoss || importsPgBoss)) {
        hits.push({ line: lineOf(node), fix: "禁止直接调用 createQueue()；队列请声明在 jobs/queue.ts QUEUES 或 ServerModule.queues" });
      } else if (prop === "send" || prop === "work" || (receiverIsQueueNs && (prop === "ensureQueue" || prop === "enqueue"))) {
        const nameIdx = receiverIsQueueNs && prop === "work" ? 1 : 0;
        const name = staticStringPrefix(args[nameIdx]);
        if (name && name.value.startsWith("cron.")) {
          hits.push({ line: lineOf(node), fix: `禁止新建或使用 cron.* pg-boss 队列（${name.value}）；请改用 jobs/scheduler.ts` });
        }
      } else if (receiverIsQueueNs && prop === "defineQueue") {
        const objArg = unwrapTs(args[0]);
        if (objArg?.type === "ObjectExpression") {
          for (const p of objArg.properties as AstNode[]) {
            if (p.type === "ObjectProperty" && !p.computed && (p.key as AstNode).type === "Identifier" && (p.key as AstNode).name === "name") {
              const name = staticStringPrefix(p.value as AstNode);
              if (name && name.value.startsWith("cron.")) {
                hits.push({ line: lineOf(p), fix: `禁止在 ServerModule.queues 中声明 cron.* 队列（${name.value}）；请改用 schedules` });
              }
            }
          }
        }
      }
      return;
    }

    if (callee.type === "Identifier") {
      const fn = String(callee.name);
      if (queueCreatorNames.has(fn)) {
        const name = staticStringPrefix(args[0]);
        if (name && name.value.startsWith("cron.")) {
          hits.push({ line: lineOf(node), fix: `禁止创建 cron.* pg-boss 队列（${name.value}）；请改用 jobs/scheduler.ts` });
        }
      } else if (workFnNames.has(fn)) {
        const name = staticStringPrefix(args[1]);
        if (name && name.value.startsWith("cron.")) {
          hits.push({ line: lineOf(node), fix: `禁止监听 cron.* pg-boss 队列（${name.value}）；请改用 jobs/scheduler.ts` });
        }
      } else if (defineQueueNames.has(fn)) {
        const obj = unwrapTs(args[0]);
        if (obj?.type === "ObjectExpression") {
          for (const p of obj.properties as AstNode[]) {
            if (p.type === "ObjectProperty" && !p.computed && (p.key as AstNode).type === "Identifier" && (p.key as AstNode).name === "name") {
              const name = staticStringPrefix(p.value as AstNode);
              if (name && name.value.startsWith("cron.")) {
                hits.push({ line: lineOf(p), fix: `禁止在 ServerModule.queues 中声明 cron.* 队列（${name.value}）；请改用 schedules` });
              }
            }
          }
        }
      }
    }
  });

  return hits;
}

const VALID_STATIC_SCOPES = new Set<string>(STATIC_CACHE_SCOPES);

function isRegisteredScopePrefix(prefix: { value: string; exact: boolean }): boolean {
  if (prefix.exact) {
    return VALID_STATIC_SCOPES.has(prefix.value) || PREFIXED_CACHE_SCOPES.some((p) => prefix.value.startsWith(p));
  }
  return PREFIXED_CACHE_SCOPES.some((p) => prefix.value.startsWith(p));
}

const WHOLE_SITE_NOTIFY_OWNERS = new Set([
  "packages/backend/src/modules.ts",
  "packages/backend/src/jobs/queue.ts",
]);

const WHOLE_SITE_LOCAL_DISPATCH_OWNERS = new Set([
  "apps/api/src/http/origin-cache.ts",
  "apps/worker/src/main.ts",
]);

const CACHE_CHANNEL_PATTERN = /(?:^|_)?public_cache\b/i;

function isPublicCacheChannelArg(node: AstNode | undefined): boolean {
  const inner = unwrapTs(node);
  if (!inner) return false;
  if (inner.type === "Identifier" && inner.name === "PUBLIC_CACHE_CHANNEL") return true;
  const lit = staticStringPrefix(inner);
  return lit !== null && CACHE_CHANNEL_PATTERN.test(lit.value);
}

/**
 * Enforces one public-cache invalidation channel (`packages/backend/src/lib/cache-notify.ts`),
 * registered scope names from `@aihot/contracts/http-cache`, and tight ownership of whole-site `"all"` wipes.
 */
export function publicCacheViolations(file: string, source: string): Violation[] {
  const hits: Violation[] = [];
  const clean = stripComments(source);

  if (file !== "packages/backend/src/lib/cache-notify.ts") {
    clean.split("\n").forEach((line, idx) => {
      if (/\bpg_notify\s*\(/i.test(line)) {
        hits.push({ line: idx + 1, fix: "禁止直接调用 pg_notify()；清公共缓存必须经 lib/cache-notify.ts 的 notifyPublicCache(scope)" });
      }
      if (/\bNOTIFY\b[\s"']*(?:aihot_)?public_cache\b/i.test(line)) {
        hits.push({ line: idx + 1, fix: "禁止直接执行 SQL NOTIFY；清公共缓存必须经 lib/cache-notify.ts 的 notifyPublicCache(scope)" });
      }
      if (/\bLISTEN\b[\s"']*(?:aihot_)?public_cache\b/i.test(line)) {
        hits.push({ line: idx + 1, fix: "禁止自建公共缓存 LISTEN 连接；请复用 lib/cache-notify.ts 的 listenPublicCache()" });
      }
    });
  }

  const ast = parseTs(source, file);
  walk(ast, (node) => {
    if (!isCallNode(node)) return;
    const callee = unwrapTs(node.callee as AstNode);
    if (!callee) return;
    const args = node.arguments as AstNode[];

    const member = memberPropertyName(callee);
    if (file !== "packages/backend/src/lib/cache-notify.ts" && (member === "notify" || member === "listen") && isPublicCacheChannelArg(args[0])) {
      hits.push({
        line: lineOf(node),
        fix: member === "notify"
          ? "禁止绕过 notifyPublicCache() 直接调用 sql.notify() 通知公共缓存通道"
          : "禁止绕过 listenPublicCache() 直接调用 sql.listen() 监听公共缓存通道",
      });
      return;
    }

    const fn = callee.type === "Identifier" ? String(callee.name) : member;
    if (fn !== "notifyPublicCache" && fn !== "dispatchLocalCacheInvalidation" && fn !== "broadcastLocalCacheScope") return;

    const prefix = staticStringPrefix(args[0]);
    if (!prefix) return;

    if (!isRegisteredScopePrefix(prefix)) {
      hits.push({ line: lineOf(node), fix: `未注册的缓存清理范围 "${prefix.value}"；请先在 @aihot/contracts/http-cache 登记并接入 shouldEvictPath()` });
      return;
    }

    if (prefix.exact && prefix.value === "all") {
      if (fn === "notifyPublicCache" && !WHOLE_SITE_NOTIFY_OWNERS.has(file)) {
        hits.push({ line: lineOf(node), fix: '业务代码与模块禁止直接调用 notifyPublicCache("all") 清空整站缓存，请使用具体业务 scope' });
      } else if (fn !== "notifyPublicCache" && !WHOLE_SITE_LOCAL_DISPATCH_OWNERS.has(file)) {
        hits.push({ line: lineOf(node), fix: `禁止在 ${file} 调用 ${fn}("all") 清空整站本地缓存，请使用具体业务 scope` });
      }
    }
  });

  return hits;
}

export const FLIGHT_PUSH_PATTERN = /__next_f\\?\.push/;

const WEB_PAGE_PRIMITIVES: ReadonlyArray<{ pattern: RegExp; isFlight?: true; allow?: ReadonlySet<string>; fix: string }> = [
  {
    pattern: FLIGHT_PUSH_PATTERN,
    isFlight: true,
    fix: "不要重复实现 Next.js RSC 提取，请复用 packages/backend/src/content/web-page.ts 的 extractRscText / fetchWebPage",
  },
  {
    pattern: /\b(?:cf_chl_opt|_cf_chl_|acw_sc__v2)\b|challenges\.cloudflare\.com\/turnstile|hcaptcha\.com\/1\/api\.js|turing\.captcha\.qcloud\.com/i,
    fix: "通用验证码与挑战页识别已统一在 packages/backend/src/content/web-page.ts，站点特例请经 ExtraBlockDetector 注入",
  },
  {
    pattern: /rel\s*=\s*["'`]?alternate["'`]?[^>]*text\/markdown|type\s*=\s*["'`]?text\/markdown["'`]?[^>]*alternate/i,
    fix: "不要重复实现 Markdown 备选页协商，请复用 packages/backend/src/content/web-page.ts 的 fetchAlternateMarkdown / fetchWebPage",
  },
  {
    pattern: /["'`]page-snapshots["'`]/,
    allow: new Set(["packages/backend/src/operations/backup.ts"]),
    fix: "不要直接拼装 page-snapshots 目录，请使用 packages/backend/src/content/web-page.ts 的快照读写原语",
  },
];

const CIRCUIT_STATE_FIELDS = new Set(["openUntil", "cooldownUntil", "halfOpen", "circuitOpen"]);
const CIRCUIT_OWNERS = new Set([
  "packages/backend/src/lib/circuit.ts",
  "packages/backend/src/providers/circuit.ts",
]);

/**
 * Ensures web page reading/monitoring and circuit breaking converge on
 * `packages/backend/src/content/web-page.ts` and `packages/backend/src/lib/circuit.ts`.
 */
export function sharedFetchAndCircuitViolations(
  file: string,
  source: string,
  opts: { skipFlightCheck?: boolean } = {},
): Violation[] {
  const hits: Violation[] = [];
  const lines = stripComments(source).split("\n");

  if (file !== "packages/backend/src/content/web-page.ts") {
    lines.forEach((line, idx) => {
      for (const rule of WEB_PAGE_PRIMITIVES) {
        if (rule.isFlight && opts.skipFlightCheck) continue;
        if (rule.allow?.has(file)) continue;
        if (rule.pattern.test(line)) hits.push({ line: idx + 1, fix: rule.fix });
      }
    });
  }

  if (!CIRCUIT_OWNERS.has(file)) {
    const ast = parseTs(source, file);
    walk(ast, (node) => {
      if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        const id = node.id as AstNode | null | undefined;
        if (id?.type === "Identifier" && /Circuit/.test(String(id.name))) {
          hits.push({ line: lineOf(node), fix: `不要自建熔断类 ${String(id.name)}，请复用 packages/backend/src/lib/circuit.ts 的 KeyedCircuit / WindowBudgetCircuit` });
        }
        return;
      }
      if (node.type === "ClassProperty" || node.type === "ClassPrivateProperty") {
        const key = node.key as AstNode | undefined;
        const name = key?.type === "Identifier" ? String(key.name)
          : key?.type === "PrivateName" ? String(((key.id as AstNode | undefined)?.name) ?? "")
          : null;
        if (name && CIRCUIT_STATE_FIELDS.has(name)) {
          hits.push({ line: lineOf(node), fix: `不要在自定义类中维护熔断字段 ${name}，请复用 packages/backend/src/lib/circuit.ts` });
        }
        return;
      }
      if (node.type === "AssignmentExpression") {
        const left = unwrapTs(node.left as AstNode | undefined);
        const targetName = left?.type === "Identifier" ? String(left.name) : memberPropertyName(left);
        if (targetName && CIRCUIT_STATE_FIELDS.has(targetName)) {
          hits.push({ line: lineOf(node), fix: `不要手写熔断状态赋值 (${targetName} = ...)，请复用 packages/backend/src/lib/circuit.ts` });
        }
      }
    });
  }

  return hits;
}

/** Finds direct calls to global `fetch()` / `globalThis.fetch()` (ignoring method declarations and instance `.fetch()` calls). */
export function rawGlobalFetchViolations(file: string, source: string): Violation[] {
  const hits: Violation[] = [];
  const ast = parseTs(source, file);
  walk(ast, (node) => {
    if (!isCallNode(node)) return;
    const callee = unwrapTs(node.callee as AstNode);
    if (!callee) return;
    const isDirect = callee.type === "Identifier" && callee.name === "fetch";
    const member = memberPropertyName(callee);
    const obj = (callee as { object?: AstNode }).object;
    const isGlobalMember = member === "fetch"
      && obj?.type === "Identifier"
      && ["globalThis", "window", "self"].includes(String(obj.name));
    if (isDirect || isGlobalMember) {
      hits.push({ line: lineOf(node), fix: "模块服务端代码禁止直接调用裸 fetch()；请统一走 @aihot/backend/lib/http-fetch (guardedFetch / conditionalFetch) 或 @aihot/backend/content/web-page (fetchWebPage)" });
    }
  });
  return hits;
}

/**
 * High-volume, operational, or ephemeral table names that must never be registered as unretained `"core"`;
 * they must either be `"bounded"` (with automated retention pruning) or `"pending_removal"`.
 */
export const EPHEMERAL_TABLE_PATTERN =
  /(?:^|_)(?:analytics|telemetry|pageviews?|clicks?|vitals|access_logs?|request_logs?|event_logs?|sessions?|leases?|revocations?|fetch_runs|job_runs|ingest_events|snapshots?|spools?|streams?|traces?|metrics|hourly|minutely)(?:$|_)/i;

function splitSqlList(raw: string): string[] {
  const items: string[] = [];
  let cur = "";
  let paren = 0;
  let brace = 0;
  let inSingle = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inSingle) {
      cur += ch;
      if (ch === "'" && raw[i + 1] === "'") { cur += "'"; i++; }
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === "$" && raw[i + 1] === "{") { brace++; cur += "${"; i++; continue; }
    if (ch === "}" && brace > 0) { brace--; cur += ch; continue; }
    if (brace === 0) {
      if (ch === "(") paren++;
      else if (ch === ")" && paren > 0) paren--;
      else if (ch === "," && paren === 0) { items.push(cur.trim()); cur = ""; continue; }
    }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}

/** Extracts the inner text and closing index of a balanced `(...)` group starting at `openIdx`. */
function extractBalancedParen(sqlText: string, openIdx: number): { inner: string; endIdx: number } | null {
  if (sqlText[openIdx] !== "(") return null;
  let depth = 0;
  let brace = 0;
  let inSingle = false;
  for (let i = openIdx; i < sqlText.length; i++) {
    const ch = sqlText[i]!;
    if (inSingle) {
      if (ch === "'" && sqlText[i + 1] === "'") { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === "$" && sqlText[i + 1] === "{") { brace++; i++; continue; }
    if (ch === "}" && brace > 0) { brace--; continue; }
    if (brace === 0) {
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) return { inner: sqlText.slice(openIdx + 1, i), endIdx: i };
      }
    }
  }
  return null;
}

/**
 * Verifies a write-stopped `pendingRemovalColumns` column (`table.column`) never receives a non-NULL
 * value in SQL INSERT or UPDATE statements (only `NULL` or self-preserving `CASE ... THEN table.col END`).
 */
export function pendingRemovalColumnWriteViolations(source: string, table: string, column: string): string[] {
  const hits: string[] = [];
  const clean = stripComments(source);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tableRef = `(?:(?:"?public"?\\.)?"?${esc(table)}"?)`;
  const selfPreserve = new RegExp(`^CASE\\s+WHEN\\b[\\s\\S]*\\bTHEN\\s+"?${esc(table)}"?\\."?${esc(column)}"?\\s+END$`, "i");
  const isSafeValue = (expr: string) => /^NULL$/i.test(expr.trim()) || selfPreserve.test(expr.trim());

  // Inspect each backtick SQL template block that references `table`.
  for (const tpl of clean.matchAll(/`([^`]+)`/g)) {
    const sqlText = tpl[1]!;
    if (!new RegExp(`(?:"|\\b)${esc(table)}(?:"|\\b)`, "i").test(sqlText)) continue;

    // 0. postgres.js object helper writes (INSERT or UPDATE, balanced parens for nested calls like rows.map(...)):
    //    - explicit column list referencing `column`: INSERT INTO table ${tx(rows, ..., "column")} / UPDATE table SET ${tx(patch, "column")}
    //    - implicit object keys (single-arg helper): INSERT INTO table ${tx(rows.map(...))} / UPDATE table SET ${tx(patch)}
    const helperHeadRe = new RegExp(`(?:\\bINSERT\\s+INTO\\s+${tableRef}|\\bUPDATE\\s+${tableRef}(?:\\s+(?:AS\\s+)?[a-z_][a-z0-9_]*)?\\s+SET)\\s*\\$\\{\\s*[a-z_$][a-z0-9_$]*\\s*\\(`, "gi");
    for (const hm of sqlText.matchAll(helperHeadRe)) {
      const openIdx = hm.index! + hm[0]!.length - 1;
      const group = extractBalancedParen(sqlText, openIdx);
      if (!group) continue;
      const helperArgs = splitSqlList(group.inner);
      if (helperArgs.length === 1) {
        hits.push(`${table} uses implicit single-argument object helper write; pass explicit column list excluding write-stopped ${column}`);
      } else if (helperArgs.slice(1).some((arg) => new RegExp(`^["']${esc(column)}["']$`, "i").test(arg.trim()))) {
        hits.push(`${table} object helper explicitly writes write-stopped column ${column}`);
      }
    }

    // 1. INSERT INTO table (col1, col2, ...) VALUES (...), (...) / SELECT ...
    const insHeadRe = new RegExp(`\\bINSERT\\s+INTO\\s+${tableRef}\\s*\\(`, "gi");
    for (const m of insHeadRe[Symbol.matchAll](sqlText)) {
      const openCols = m.index! + m[0]!.length - 1;
      const colsGroup = extractBalancedParen(sqlText, openCols);
      if (!colsGroup) continue;
      const cols = splitSqlList(colsGroup.inner).map((c) => c.trim().replace(/^"|"$/g, "").toLowerCase());
      const idx = cols.indexOf(column.toLowerCase());
      if (idx < 0) continue;

      const afterCols = sqlText.slice(colsGroup.endIdx + 1);
      const valuesMatch = /^\s*VALUES\s*/i.exec(afterCols);
      if (valuesMatch) {
        let pos = valuesMatch[0]!.length;
        let tupleCount = 0;
        while (pos < afterCols.length) {
          while (pos < afterCols.length && /\s/.test(afterCols[pos]!)) pos++;
          if (afterCols[pos] !== "(") break;
          const tuple = extractBalancedParen(afterCols, pos);
          if (!tuple) break;
          tupleCount++;
          const vals = splitSqlList(tuple.inner);
          const val = (vals[idx] ?? "").trim();
          if (!/^NULL$/i.test(val)) {
            hits.push(`INSERT INTO ${table}(${column}) writes non-NULL value "${val.slice(0, 60)}"`);
          }
          pos = tuple.endIdx + 1;
          while (pos < afterCols.length && /\s/.test(afterCols[pos]!)) pos++;
          if (afterCols[pos] === ",") pos++;
          else break;
        }
        if (tupleCount === 0) {
          hits.push(`INSERT INTO ${table}(${column}) has unparseable VALUES clause`);
        }
      } else if (/^\s*(?:SELECT|WITH|TABLE)\b/i.test(afterCols)) {
        const selectMatch = /^\s*SELECT\s+([\s\S]*?)\bFROM\b/i.exec(afterCols);
        const selectItems = selectMatch ? splitSqlList(selectMatch[1]!) : [];
        const expr = (selectItems[idx] ?? "").trim();
        if (!/^NULL(?:\s+AS\s+\S+)?$/i.test(expr)) {
          hits.push(`INSERT INTO ${table}(${column}) SELECT writes non-NULL expression "${(expr || "SELECT").slice(0, 60)}"`);
        }
      }
    }

    // 2. UPDATE table ... SET ... / ON CONFLICT ... DO UPDATE SET ...
    const setRe = new RegExp(`(?:\\bUPDATE\\s+${tableRef}(?:\\s+(?:AS\\s+)?[a-z_][a-z0-9_]*)?\\s+SET\\b|\\bDO\\s+UPDATE\\s+SET\\b)([\\s\\S]*?)(?:\\bWHERE\\b|\\bRETURNING\\b|\\bFROM\\b|;|$)`, "gi");
    for (const m of sqlText.matchAll(setRe)) {
      for (const assign of splitSqlList(m[1]!)) {
        const eq = new RegExp(`^"?${esc(column)}"?\\s*=\\s*([\\s\\S]+)$`, "i").exec(assign);
        if (!eq) continue;
        const rhs = eq[1]!.trim();
        if (!isSafeValue(rhs)) {
          hits.push(`UPDATE ${table} SET ${column} writes non-NULL value "${rhs.slice(0, 60)}"`);
        }
      }
    }
  }
  return hits;
}

interface IndexedFile {
  prog: AstNode;
  imports: Map<string, { file: string; imported: string }>;
  defs: Map<string, AstNode>;
  src: string;
}

function resolveRetentionImport(root: string, fromFile: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith(".")) base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  else if (spec.startsWith("@aihot/backend/")) base = `packages/backend/src/${spec.slice("@aihot/backend/".length)}`;
  else return null;
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
    if (existsSync(path.join(root, cand))) return cand;
  }
  return null;
}

function indexFileForCallGraph(root: string, file: string, cache: Map<string, IndexedFile>): IndexedFile {
  const hit = cache.get(file);
  if (hit) return hit;
  const src = readFileSync(path.join(root, file), "utf8");
  const prog = parseTs(src, file).program as AstNode;
  const imports = new Map<string, { file: string; imported: string }>();
  const defs = new Map<string, AstNode>();
  for (const node of prog.body as AstNode[]) {
    if (node.type === "ImportDeclaration") {
      const target = resolveRetentionImport(root, file, String((node.source as AstNode).value ?? ""));
      if (!target) continue;
      for (const s of node.specifiers as AstNode[]) {
        if (s.type === "ImportSpecifier" && (s.imported as AstNode).type === "Identifier" && (s.local as AstNode).type === "Identifier") {
          imports.set(String((s.local as AstNode).name), { file: target, imported: String((s.imported as AstNode).name) });
        }
      }
    } else if (node.type === "FunctionDeclaration" && (node.id as AstNode | null)?.type === "Identifier") {
      defs.set(String((node.id as AstNode).name), node);
    } else if (node.type === "ExportNamedDeclaration" && node.declaration) {
      const d = node.declaration as AstNode;
      if (d.type === "FunctionDeclaration" && (d.id as AstNode | null)?.type === "Identifier") {
        defs.set(String((d.id as AstNode).name), d);
      } else if (d.type === "VariableDeclaration") {
        for (const decl of d.declarations as AstNode[]) {
          if ((decl.id as AstNode).type === "Identifier" && decl.init) defs.set(String((decl.id as AstNode).name), decl.init as AstNode);
        }
      }
    } else if (node.type === "VariableDeclaration") {
      for (const decl of node.declarations as AstNode[]) {
        if ((decl.id as AstNode).type === "Identifier" && decl.init) defs.set(String((decl.id as AstNode).name), decl.init as AstNode);
      }
    }
  }
  const indexed: IndexedFile = { prog, imports, defs, src };
  cache.set(file, indexed);
  return indexed;
}

const IMMEDIATE_CALLBACK_EXECUTORS = new Set([
  "inBatches",
  "begin",
  "map",
  "forEach",
  "flatMap",
  "filter",
  "reduce",
  "then",
  "catch",
  "finally",
]);

function calleeBaseName(callee: AstNode | undefined): string | null {
  const inner = unwrapTs(callee);
  if (!inner) return null;
  if (inner.type === "Identifier") return String(inner.name);
  return memberPropertyName(inner);
}

/** Walks a function body collecting direct SQL template snippets and direct calls while skipping uncalled nested functions. */
function walkExecutableBody(
  rootNode: AstNode,
  src: string,
  onSqlTemplate: (snippet: string) => void,
  onCall: (callNode: AstNode) => void,
): void {
  const visit = (node: AstNode, isEntry: boolean) => {
    if (!isEntry && FUNCTION_NODES.has(node.type)) return;
    if (node.type === "TemplateLiteral" && node.start !== undefined && node.end !== undefined) {
      onSqlTemplate(stripComments(src.slice(node.start, node.end)));
    }
    if (isCallNode(node)) {
      onCall(node);
      const callee = node.callee as AstNode | undefined;
      const executesInlineCallback = IMMEDIATE_CALLBACK_EXECUTORS.has(calleeBaseName(callee) ?? "");
      if (callee && typeof callee === "object" && typeof callee.type === "string") visit(callee, false);
      for (const arg of (node.arguments as AstNode[]) ?? []) {
        if (!arg || typeof arg !== "object" || typeof arg.type !== "string") continue;
        if (FUNCTION_NODES.has(arg.type)) {
          if (executesInlineCallback) visit(arg, true);
        } else {
          visit(arg, false);
        }
      }
      return;
    }
    forEachChild(node, (child) => visit(child, false));
  };
  visit(rootNode, true);
}

function collectPrunedTablesFromCallGraph(
  root: string,
  startFile: string,
  startNode: AstNode,
  allowedPrefix: string,
  cache: Map<string, IndexedFile>,
  opts: { timeBoundedDeleteOnly?: boolean } = {},
): Set<string> {
  const visited = new Set<string>();
  const pruned = new Set<string>();
  const visitFn = (file: string, node: AstNode, key: string) => {
    if (visited.has(key) || node.start === undefined || node.end === undefined) return;
    visited.add(key);
    const info = indexFileForCallGraph(root, file, cache);
    const templates: string[] = [];
    const calls: AstNode[] = [];
    walkExecutableBody(node, info.src, (tpl) => templates.push(tpl), (call) => calls.push(call));
    const combinedSql = templates.join("\n");

    for (const snippet of templates) {
      if (opts.timeBoundedDeleteOnly) {
        for (const m of snippet.matchAll(/\bDELETE\s+FROM\s+(?:(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?)\b[^`]*?<\s*now\(\)\s*-\s*interval\b/gi)) {
          pruned.add(m[1]!.toLowerCase());
        }
        continue;
      }

      // A DELETE FROM counts as retention pruning unless the same function also INSERTs into that table without a cutoff predicate (i.e. same-day rollup replace).
      for (const m of snippet.matchAll(/\bDELETE\s+FROM\s+(?:(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?)\b([^`;]*)/gi)) {
        const table = m[1]!.toLowerCase();
        const rest = m[2] ?? "";
        const hasCutoff = /<=?|\bNOT\s*\(|\binterval\b|\bexpires_at\b|\bIN\s*\(\s*SELECT\b/i.test(rest);
        const alsoInsertsSameTable = new RegExp(`\\bINSERT\\s+INTO\\s+(?:(?:"?public"?\\.)?"?${table}"?)\\b`, "i").test(combinedSql);
        if (hasCutoff || !alsoInsertsSameTable) pruned.add(table);
      }

      // An UPDATE counts as retention pruning only when it clears/compacts payloads (NULL / _archived / ARCHIVED_ / slim*Sql).
      for (const m of snippet.matchAll(/\bUPDATE\s+(?:(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?)(?:\s+(?:AS\s+)?[a-z_][a-z0-9_]*)?\s+SET\b([^`;]*)/gi)) {
        const table = m[1]!.toLowerCase();
        const setBody = m[2] ?? "";
        if (/=\s*NULL\b|_archived|ARCHIVED_|slim[A-Za-z]*Sql/i.test(setBody)) {
          pruned.add(table);
        }
      }
    }

    for (const n of calls) {
      const callee = unwrapTs(n.callee as AstNode);
      if (callee?.type !== "Identifier") continue;
      const name = String(callee.name);
      if (info.defs.has(name)) {
        visitFn(file, info.defs.get(name)!, `${file}#${name}`);
      } else if (info.imports.has(name)) {
        const imp = info.imports.get(name)!;
        if (!imp.file.startsWith(allowedPrefix)) continue;
        const target = indexFileForCallGraph(root, imp.file, cache);
        if (target.defs.has(imp.imported)) {
          visitFn(imp.file, target.defs.get(imp.imported)!, `${imp.file}#${imp.imported}`);
        }
      }
    }
  };
  visitFn(startFile, startNode, `${startFile}#entry`);
  return pruned;
}

/**
 * Traces the exact AST call graph of `dailyRetention()` in `packages/backend/src/operations/retention.ts`
 * plus active `ENGINE_SCHEDULES` `run:` callbacks in `apps/worker/src/schedules.ts` (time-bounded
 * `< now() - interval` self-pruning only, e.g. rolling 30d rankings) to return the engine tables
 * genuinely pruned or payload-compacted.
 */
export function engineRetentionPrunedTables(root: string): Set<string> {
  const cache = new Map<string, IndexedFile>();
  const entryFile = "packages/backend/src/operations/retention.ts";
  const info = indexFileForCallGraph(root, entryFile, cache);
  const fn = info.defs.get("dailyRetention");
  const pruned = fn ? collectPrunedTablesFromCallGraph(root, entryFile, fn, "packages/backend/src/", cache) : new Set<string>();

  // Trace unconditional active scheduled task `run:` callbacks in apps/worker/src/schedules.ts for time-bounded self-pruning.
  // Entries gated by `when:` can be disabled at runtime and cannot be counted as guaranteed retention.
  const schedulesFile = "apps/worker/src/schedules.ts";
  if (existsSync(path.join(root, schedulesFile))) {
    const schedInfo = indexFileForCallGraph(root, schedulesFile, cache);
    const engineSchedules = schedInfo.defs.get("ENGINE_SCHEDULES");
    if (engineSchedules?.type === "ArrayExpression") {
      for (const elem of engineSchedules.elements as Array<AstNode | null>) {
        if (elem?.type !== "ObjectExpression") continue;
        let hasWhen = false;
        let runVal: AstNode | undefined;
        for (const prop of elem.properties as AstNode[]) {
          if ((prop.type === "ObjectProperty" || prop.type === "ObjectMethod") && !prop.computed && (prop.key as AstNode).type === "Identifier") {
            const key = String((prop.key as AstNode).name);
            if (key === "when") hasWhen = true;
            else if (key === "run") runVal = prop.type === "ObjectMethod" ? prop : unwrapTs(prop.value as AstNode);
          }
        }
        if (hasWhen || !runVal) continue;
        if (runVal.type === "Identifier") {
          const imp = schedInfo.imports.get(String(runVal.name));
          if (imp && imp.file.startsWith("packages/backend/src/")) {
            const target = indexFileForCallGraph(root, imp.file, cache);
            const tfn = target.defs.get(imp.imported);
            if (tfn) {
              for (const t of collectPrunedTablesFromCallGraph(root, imp.file, tfn, "packages/backend/src/", cache, { timeBoundedDeleteOnly: true })) {
                pruned.add(t);
              }
            }
          }
        } else {
          for (const t of collectPrunedTablesFromCallGraph(root, schedulesFile, runVal, "packages/backend/src/", cache, { timeBoundedDeleteOnly: true })) {
            pruned.add(t);
          }
        }
      }
    }
  }
  return pruned;
}

/**
 * Traces the exact AST call graph of a module's `retention` hook in `modules/<name>/server.ts`
 * to return the module tables genuinely deleted or payload-compacted by that hook.
 */
export function moduleRetentionPrunedTables(root: string, moduleName: string): Set<string> {
  const cache = new Map<string, IndexedFile>();
  const serverFile = `modules/${moduleName}/server.ts`;
  if (!existsSync(path.join(root, serverFile))) return new Set();
  const info = indexFileForCallGraph(root, serverFile, cache);
  let retExpr: AstNode | null = null;
  walk(info.prog, (n) => {
    if (retExpr) return;
    if (n.type === "ObjectProperty" && !n.computed && (n.key as AstNode).type === "Identifier" && (n.key as AstNode).name === "retention") {
      retExpr = n.value as AstNode;
    } else if (n.type === "ObjectMethod" && !n.computed && (n.key as AstNode).type === "Identifier" && (n.key as AstNode).name === "retention") {
      retExpr = n;
    }
  });
  if (!retExpr) return new Set();
  const prefix = `modules/${moduleName}/`;
  const target = unwrapTs(retExpr);
  if (target?.type === "Identifier") {
    const name = String(target.name);
    if (info.imports.has(name)) {
      const imp = info.imports.get(name)!;
      if (!imp.file.startsWith(prefix)) return new Set();
      const modInfo = indexFileForCallGraph(root, imp.file, cache);
      const fn = modInfo.defs.get(imp.imported);
      return fn ? collectPrunedTablesFromCallGraph(root, imp.file, fn, prefix, cache) : new Set();
    }
    const localFn = info.defs.get(name);
    return localFn ? collectPrunedTablesFromCallGraph(root, serverFile, localFn, prefix, cache) : new Set();
  }
  return target ? collectPrunedTablesFromCallGraph(root, serverFile, target, prefix, cache) : new Set();
}
