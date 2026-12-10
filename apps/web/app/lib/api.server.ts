// Server-side data client for route loaders, and the cache lifetimes routes give their pages.
// In the merged server (apps/api), loaders dispatch in-process with zero TCP loopback; in Vite dev
// or isolated web tests, they fall back to HTTP against API_BASE_URL.
import { createContext, data, redirect, type HeadersArgs } from "react-router";
import { isbot } from "isbot";
import { logError } from "./errors.server.ts";

/** Where the api listens in Vite dev or isolated tests; merged production dispatches in-process. */
export const API_BASE_URL = process.env.API_BASE_URL || "http://127.0.0.1:3001";

export type ApiTransport = (path: string, init: RequestInit & { timeoutMs: number }) => Promise<Response>;
let localApiTransport: ApiTransport | null = null;

/** Installs an in-process read/auth dispatcher owned by the host server (apps/api/src/http/web.ts). */
export function setLocalApiTransport(transport: ApiTransport | null): void {
  localApiTransport = transport;
}

export async function fetchApi(path: string, { timeoutMs, signal, ...init }: RequestInit & { timeoutMs: number }): Promise<Response> {
  signal?.throwIfAborted();
  if (localApiTransport) {
    const response = await localApiTransport(path, { ...init, signal, timeoutMs });
    signal?.throwIfAborted();
    return response;
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(API_BASE_URL + path, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  signal?.throwIfAborted();
  return response;
}

/** Set only by the root loader for a matched page. Static files and unmatched routes never set it. */
export const documentRead = createContext<Record<string, string> | null>(null);

/** Document requests and React Router's data requests identify the same page. */
export function pagePathname(request: Request): string {
  const path = new URL(request.url).pathname;
  return path === "/_.data" ? "/" : path.replace(/\.data$/, "");
}

/** An api answer other than 2xx. A merged story answers 308 with the story it now lives in. */
class ApiError extends Error {
  readonly status: number;
  readonly mergedInto: string | null;
  readonly requestId: string | null;
  constructor(status: number, mergedInto: string | null, requestId: string | null) {
    super(`api ${status}`);
    this.status = status;
    this.mergedInto = mergedInto;
    this.requestId = requestId;
  }
}

export async function apiGet<T>(path: string, init?: { signal?: AbortSignal; headers?: Record<string, string>; responseHeaders?: Headers }): Promise<T> {
  try {
    const res = await fetchApi(path, {
      headers: { accept: "application/json", "accept-encoding": "identity", "x-aihot-ssr": "1", ...init?.headers },
      redirect: "manual",
      signal: init?.signal, timeoutMs: 15_000,
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { mergedInto?: string } | null;
      throw new ApiError(res.status, res.status === 307 || res.status === 308 ? (body?.mergedInto ?? null) : null, res.headers.get("X-Request-Id"));
    }
    res.headers.forEach((value, name) => init?.responseHeaders?.set(name, value));
    return (await res.json()) as T;
  } catch (error) {
    if (!init?.signal?.aborted && (!(error instanceof ApiError) || error.status >= 500)) {
      logError(error, { msg: "ssr api request failed", method: "GET", path,
        ...(error instanceof ApiError ? { status: error.status, upstreamRequestId: error.requestId } : {}),
      });
    }
    throw error;
  }
}

/**
 * Forwarded only on loopback SSR requests for non-bot English page visits so the API can trigger
 * bounded on-demand translation for cold items/stories without allowing crawlers or prefresh to do so.
 */
export function englishDemandHeaders(request: Request, locale: string): Record<string, string> | undefined {
  if (locale !== "en") return undefined;
  if (request.headers.get("x-aihot-internal-prefresh")) return undefined;
  const ua = request.headers.get("user-agent")?.trim();
  if (!ua || isbot(ua)) return undefined;
  const ip = request.headers.get("x-real-ip")?.trim();
  return {
    "x-aihot-client-ua": ua.slice(0, 200),
    ...(ip ? { "x-aihot-client-ip": ip.slice(0, 64) } : {}),
  };
}

/**
 * Maps API failures to route responses: real 404s, the redirect of a page whose content is elsewhere
 * (`merged` gives the page of the id the api names: for good when the api says so with 308, a merged story;
 * for now with 307, a topic page past its end), the search-busy page, otherwise 503.
 */
export async function loadOr404<T>(path: string, opts: { busyRedirect?: string; merged?: (id: string) => string; responseHeaders?: Headers; signal?: AbortSignal; headers?: Record<string, string> } = {}): Promise<T> {
  try {
    return await apiGet<T>(path, { responseHeaders: opts.responseHeaders, signal: opts.signal, headers: opts.headers });
  } catch (error) {
    if (opts.signal?.aborted) throw error;
    if (error instanceof ApiError) {
      if (error.status === 404) throw data({ message: "not_found" }, { status: 404 });
      if (error.status === 410) throw data({ message: "gone" }, { status: 410 });
      if (error.mergedInto && opts.merged) throw redirect(opts.merged(error.mergedInto), error.status === 307 ? 307 : 308);
      if (error.status === 503 && opts.busyRedirect) throw redirect(opts.busyRedirect);
      if (error.status === 400) throw data({ message: "bad_request" }, { status: 400 });
    }
    throw data({ message: "unavailable" }, { status: 503 });
  }
}

/** Browsers keep a page at most this long, so a withdrawal reaches them within minutes. */
export const BROWSER_MAX_SECONDS = 300;

/** How long shared caches may keep a page that has no data to reuse; the web server writes its final cache headers (server.ts). */
export function edgeTtl(seconds: number): Record<string, string> {
  return { "Cache-Control": `public, s-maxage=${seconds}` };
}

/**
 * A page's data with the one lifetime it is cached for: shared caches keep it `seconds`, never past the
 * absolute deadline the api gave a proxy or CDN in front for its own data (`upstream`). The browser
 * reuses the result until `expiresAt`, that same deadline but at most BROWSER_MAX_SECONDS from now.
 * Time the page already spent in a cache is used up, and a revisit never renews it. Pair it with `pageHeaders`.
 */
export function cachedPage<T extends object>(seconds: number, value: T, upstream?: Headers) {
  const now = Date.now();
  const second = Math.floor(now / 1000);
  let deadline = second + seconds;
  const sourceDeadline = upstream?.get("X-Accel-Expires");
  if (sourceDeadline?.startsWith("@")) deadline = Math.min(deadline, Number(sourceDeadline.slice(1)));
  if (sourceDeadline === "0" || /(?:no-cache|no-store)/i.test(upstream?.get("Cache-Control") ?? "")) deadline = second;
  const left = (until: number) => Math.floor(until - now / 1000);
  const browserDeadline = Math.min(deadline, second + BROWSER_MAX_SECONDS);
  return data(
    { ...value, expiresAt: left(browserDeadline) > 0 ? browserDeadline * 1000 : 0 },
    { headers: left(deadline) > 0 ? { ...edgeTtl(left(deadline)), "X-Accel-Expires": `@${deadline}` } : { "Cache-Control": "no-cache", "X-Accel-Expires": "0" } },
  );
}

/** The `headers` export of a page whose loader returns `cachedPage`. */
export function pageHeaders({ loaderHeaders }: HeadersArgs) {
  return loaderHeaders;
}
