// Error diagnostics without database row values, SQL parameters or arbitrary error properties.
// PostgreSQL may put values in its message as well as detail/where, including through a cause.
import { createHash } from "node:crypto";

export interface LoggedError {
  [key: string]: unknown;
  type: string;
  message: string;
  code?: string;
  top?: string;
  stack: string;
  cause?: LoggedError;
}

const APP_ROOT_RE = /^.*?(?=(?:apps|packages|modules|site|industry|scripts)\/)/;

/** Reduces a server stack frame path (`file:///.../packages/backend/src/x.ts:12:4`) to a clean repo-relative location. */
export function normalizeStackLocation(raw: string): { location: string; inApp: boolean } | null {
  const cleaned = raw.trim().replace(/^file:\/\//, "").replace(/\?[^:)\s]*/, "");
  if (!cleaned || cleaned.startsWith("node:")) return null;
  if (cleaned.includes("/node_modules/") || cleaned.startsWith("node_modules/")) {
    const idx = cleaned.lastIndexOf("node_modules/");
    return { location: cleaned.slice(idx), inApp: false };
  }
  const rel = cleaned.replace(APP_ROOT_RE, "");
  const inApp = /^(?:apps|packages|modules|site|industry|scripts)\//.test(rel);
  return { location: rel, inApp };
}

/** First in-app `file:line:col` in an Error stack (falling back to the first non-internal frame). */
export function topStackFrame(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  let fallback: string | undefined;
  for (const line of stack.split("\n")) {
    const m = /^\s*at (?:.+?\s+\((.+:\d+:\d+)\)|(.+:\d+:\d+))\s*$/.exec(line);
    const raw = m?.[1] ?? m?.[2];
    if (!raw) continue;
    const norm = normalizeStackLocation(raw);
    if (!norm) continue;
    if (norm.inApp) return norm.location;
    fallback ??= norm.location;
  }
  return fallback;
}

/** Normalizes volatile tokens (URLs, UUIDs, hex hashes, numbers) so occurrences of one fault share one signature. */
export function normalizeErrorText(text: string): string {
  return text
    .replace(/https?:\/\/[^\s"'()<>]+/gi, "<url>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

/** Compact 16-hex signature for grouping identical server or client faults across log lines and occurrences. */
export function errorSignature(parts: { scope: string; type: string; message: string; top?: string }): string {
  const topFile = parts.top
    ? parts.top
        .replace(/:\d+:\d+$/, ":#")
        .replace(/(\/assets\/[A-Za-z0-9._-]+?)-[A-Za-z0-9_-]{8,}(\.js\b)/, "$1$2")
    : "";
  const canonical = `${parts.scope}|${parts.type}|${normalizeErrorText(parts.message)}|${topFile}`;
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function logError(error: unknown, depth = 0): LoggedError {
  if (!(error instanceof Error)) return { type: "UnknownError", message: "Non-Error exception", stack: "" };
  const code = (error as Error & { code?: unknown }).code;
  // The query client and the queue use different PostgreSQL drivers.
  const postgres = error.name === "PostgresError" || error.constructor.name === "DatabaseError";
  const prefix = `${error.name}: ${error.message}`;
  const stack = error.stack?.startsWith(prefix)
    ? error.stack.slice(prefix.length).split("\n").filter((line) => /^\s+at /.test(line)).join("\n")
    : undefined;
  const top = topStackFrame(stack ?? error.stack);
  return {
    type: error.name,
    message: postgres ? "PostgreSQL request failed" : error.message,
    ...(typeof code === "string" && /^[A-Z0-9_]{2,64}$/.test(code) ? { code } : {}),
    ...(top ? { top } : {}),
    stack: stack ?? "",
    ...(error.cause !== undefined && depth < 3 ? { cause: logError(error.cause, depth + 1) } : {}),
  };
}
