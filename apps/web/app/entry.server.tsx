// Streaming SSR with the framework's shell/bot timing and request-aware error logging.
import { PassThrough } from "node:stream";
import { createReadableStreamFromReadable } from "@react-router/node";
import { ServerRouter, type EntryContext, type ServerInstrumentation } from "react-router";
import { isPrivatePage } from "@aihot/contracts/http-policy";
import { translator } from "@aihot/contracts/i18n";
import { renderToStaticMarkup, renderToPipeableStream, type RenderToPipeableStreamOptions } from "react-dom/server";
import { isbot } from "isbot";
import { documentRead, setLocalApiTransport } from "./lib/api.server.ts";
import { handleError } from "./lib/errors.server.ts";

export { setLocalApiTransport };
export { setWebErrorReporter } from "./lib/errors.server.ts";

/** Per-request tracker: marks requests whose root loader ran (matched page, not an unmatched 404). */
const matchedRequestIds = new Set<string>();

export function takeMatchedDocument(matchId: string): boolean {
  return matchedRequestIds.delete(matchId);
}

/** Record whether this request matched an actual page route (root loader ran). */
export const instrumentations: ServerInstrumentation[] = [{
  handler(handler) {
    handler.instrument({
      async request(handle, { context, request }) {
        await handle();
        if (context?.get(documentRead) !== null) {
          const matchId = request.headers.get("x-aihot-match-id");
          if (matchId) matchedRequestIds.add(matchId);
        }
      },
    });
  },
}];

export { handleError };
export const streamTimeout = 5_000;

export default function handleRequest(request: Request, responseStatusCode: number, responseHeaders: Headers, routerContext: EntryContext): Response | Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const article = /^\/(en\/)?items\/[^/]+(?:\/original)?\/?$/.exec(pathname);
  if ((responseStatusCode === 404 || responseStatusCode === 410) && article) {
    const en = Boolean(article[1]);
    const gone = responseStatusCode === 410;
    const t = translator(en ? "en" : "zh");
    const title = gone ? t("文章已下架", "Article removed") : t("文章不存在", "Article not found");
    const copy = gone
      ? t("这条内容已下架或撤回，可以去看看最新动态。", "This article has been removed. Browse the latest articles instead.")
      : t("可以检查链接，或去看看最新动态。", "Check the link or browse the latest articles.");
    responseHeaders.set("Content-Type", "text/html; charset=utf-8");
    const page = <html lang={en ? "en" : "zh-CN"}>
      <head>
        <meta charSet="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
        <meta name="robots" content="noindex" /><link rel="icon" href="data:," /><title>{title}</title>
        <style>{":root{color-scheme:light dark}body{font:1rem/1.7 system-ui;margin:12vh auto;padding:0 1.5rem;max-width:38rem}a{color:inherit;margin-inline-end:1.5rem}"}</style>
      </head>
      <body><main>
        <h1>{title}</h1><p>{copy}</p>
        <a href={en ? "/en" : "/"}>{t("首页", "Home")}</a><a href={en ? "/en/all" : "/all"}>{t("全部动态", "All news")}</a>
      </main></body>
    </html>;
    return new Response(request.method === "HEAD" ? null : "<!doctype html>" + renderToStaticMarkup(page), { status: responseStatusCode, headers: responseHeaders });
  }
  if (request.method.toUpperCase() === "HEAD") return new Response(null, { status: responseStatusCode, headers: responseHeaders });
  return new Promise((resolve, reject) => {
    let shellRendered = false;
    const userAgent = request.headers.get("user-agent");
    // Public GET responses are buffered for SSR caching in server.ts; finish all Suspense boundaries before flushing.
    const publicRead = (request.method === "GET" || request.method === "HEAD") && !isPrivatePage(pathname);
    const ready: keyof RenderToPipeableStreamOptions = publicRead || (userAgent && isbot(userAgent)) || routerContext.isSpaMode ? "onAllReady" : "onShellReady";
    const timer = setTimeout(() => abort(), streamTimeout + 1000);
    const { pipe, abort } = renderToPipeableStream(<ServerRouter context={routerContext} url={request.url} />, {
      [ready]() {
        shellRendered = true;
        const body = new PassThrough({ final(callback) { clearTimeout(timer); callback(); } });
        responseHeaders.set("Content-Type", "text/html");
        pipe(body);
        resolve(new Response(createReadableStreamFromReadable(body), { status: responseStatusCode, headers: responseHeaders }));
      },
      onShellError(error: unknown) {
        clearTimeout(timer);
        reject(error);
      },
      onError(error: unknown) {
        responseStatusCode = 500;
        // Initial shell failures reject above and are recorded once by the router.
        if (shellRendered) handleError(error, { request });
      },
    });
  });
}
