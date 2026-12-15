// One journal line per server error, retaining stacks, signatures and request paths without query strings.
import { createHash } from "node:crypto";
import { isRouteErrorResponse } from "react-router";

const APP_ROOT_RE = /^.*?(?=(?:apps|packages|modules|site|industry|scripts)\/)/;

function topWebFrame(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  let fallback: string | undefined;
  for (const line of stack.split("\n")) {
    const m = /^\s*at (?:.+?\s+\((.+:\d+:\d+)\)|(.+:\d+:\d+))\s*$/.exec(line);
    const raw = (m?.[1] ?? m?.[2])?.trim().replace(/^file:\/\//, "").replace(/\?[^:)\s]*/, "");
    if (!raw || raw.startsWith("node:")) continue;
    if (raw.includes("/node_modules/") || raw.startsWith("node_modules/")) {
      fallback ??= raw.slice(raw.lastIndexOf("node_modules/"));
      continue;
    }
    const rel = raw.replace(APP_ROOT_RE, "");
    if (/^(?:apps|packages|modules|site|industry|scripts)\//.test(rel)) return rel;
    fallback ??= rel;
  }
  return fallback;
}

function signatureOf(type: string, message: string, top?: string): string {
  const norm = message
    .replace(/https?:\/\/[^\s"'()<>]+/gi, "<url>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
  const topFile = top ? top.replace(/:\d+:\d+$/, ":#") : "";
  return createHash("sha256").update(`web|${type}|${norm}|${topFile}`).digest("hex").slice(0, 16);
}

interface ErrorContext { msg: string; reqId?: string | null; method?: string; path?: string; status?: number; upstreamRequestId?: string | null }
type Report = (error: unknown, context: ErrorContext) => void;
let report: Report | null = null;

export function setWebErrorReporter(next: Report | null) {
  report = next;
}

export function logError(error: unknown, context: ErrorContext) {
  report?.(error, { ...context, path: context.path?.split("?")[0] });
  const details = (value: unknown) => {
    if (value instanceof Error) {
      const top = topWebFrame(value.stack);
      return { name: value.name, message: value.message, ...(top ? { top } : {}), stack: value.stack };
    }
    return { message: String(value) };
  };
  const primary = details(error);
  const type = "name" in primary && primary.name ? primary.name : "Error";
  const sig = signatureOf(type, primary.message, "top" in primary ? primary.top : undefined);
  console.error(JSON.stringify({
    level: "error",
    svc: "web",
    release: process.env.AIHOT_RELEASE ?? "dev",
    ...context,
    path: context.path?.split("?")[0],
    sig,
    err: {
      ...primary,
      ...(error instanceof Error && error.cause !== undefined ? { cause: details(error.cause) } : {}),
    },
  }));
}

/** Expected route refusals already appear in access logs. An actual server error keeps its stack. */
export function handleError(error: unknown, { request }: { request: Request }) {
  if (request.signal.aborted) return;
  const routeError = isRouteErrorResponse(error) ? error : null;
  if (routeError && routeError.status < 500) return;
  const cause = routeError && "error" in routeError ? routeError.error : error;
  logError(cause, { msg: "web render failed", reqId: request.headers.get("x-request-id"), method: request.method, path: new URL(request.url).pathname, status: routeError?.status });
}
