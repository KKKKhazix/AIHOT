// Keeps full article HTML out of React Router's serialized loaderData during document SSR so the
// body is emitted once (in the rendered DOM) instead of twice (DOM + turbo-stream payload).
// During hydration, the browser reads the exact SSR innerHTML synchronously before effects
// (code highlighting, lightbox attributes) mutate the DOM, and caches it for re-renders and back-navigation.

const serverBodies = new WeakMap<object, string>();
const clientBodies = new Map<string, string>();
const CLIENT_CACHE_MAX = 32;

/** Attach raw article HTML to a loader item object on the server (invisible to serialization). */
export function attachServerBody(item: object, html: string): void {
  serverBodies.set(item, html);
}

function rememberClientBody(key: string, html: string): void {
  if (clientBodies.has(key)) return;
  clientBodies.set(key, html);
  if (clientBodies.size > CLIENT_CACHE_MAX) {
    const oldest = clientBodies.keys().next().value;
    if (oldest !== undefined) clientBodies.delete(oldest);
  }
}

function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Resolve the active body HTML for an article:
 * 1. Inline `item.body` (present on `.data` client navigations and unstripped payloads).
 * 2. Server-side WeakMap during document SSR rendering.
 * 3. Client cache or synchronous DOM read from `[data-article-body]` during initial hydration.
 */
export function resolveArticleBody(
  item: { id: string; bodyLanguage: "zh" | "original"; body: { zh: string | null; original: string | null } | null },
): string | null {
  const inline = item.bodyLanguage === "zh"
    ? (item.body?.zh ?? item.body?.original ?? null)
    : (item.body?.original ?? item.body?.zh ?? null);
  if (inline) return inline;
  const fromServer = serverBodies.get(item);
  if (fromServer) return fromServer;
  if (typeof document === "undefined") return null;
  const key = `${item.id}:${item.bodyLanguage}`;
  const cached = clientBodies.get(key);
  if (cached) return cached;
  const el = document.querySelector<HTMLElement>(`[data-article-body="${escapeAttrValue(key)}"]`);
  if (!el) return null;
  const html = el.innerHTML;
  rememberClientBody(key, html);
  return html;
}
