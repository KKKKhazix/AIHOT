// Passes an api-owned request to the api process and streams the answer back; the web server and the
// development server both use it. Only end-to-end headers cross: the hop-by-hop ones (RFC 9110 §7.6.1)
// describe one connection, and the hop to the api is a different, pooled one.
import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { markApiUnhealthy, orderedApiUpstreams, preferredApiBaseUrl } from "./api.server.ts";
import { logError } from "./errors.server.ts";

const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "te", "transfer-encoding", "upgrade"];

/** The headers minus the hop-by-hop ones, including any the Connection header names. */
function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const drop = new Set([...HOP_BY_HOP, ...String(headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim())]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !drop.has(name)));
}

/** `set` replaces headers after the filter: the proxy's own facts, which a client cannot remove. */
export function proxyToApi(req: IncomingMessage, res: ServerResponse, set: OutgoingHttpHeaders = {}): void {
  const headers: OutgoingHttpHeaders = { ...endToEnd(req.headers), ...set };
  // A body without a length arrived chunked; it goes on chunked, since Node frames only some methods
  // that way by default (not DELETE, for one) and an unframed body would corrupt the pooled connection.
  if (req.headers["transfer-encoding"] && req.headers["content-length"] === undefined) headers["transfer-encoding"] = "chunked";
  // Even GET/HEAD can carry a streamed body. Only a bodyless read can be sent again.
  const replayable = (req.method === "GET" || req.method === "HEAD") && !headers["transfer-encoding"] && Number(headers["content-length"] ?? 0) === 0;
  const upstreams = replayable ? orderedApiUpstreams() : [preferredApiBaseUrl()];
  let upstream: ClientRequest;
  function attempt(index: number) {
    const base = upstreams[index]!;
    const url = new URL(base);
    const outgoing = httpRequest({ hostname: url.hostname, port: url.port, path: req.url, method: req.method, headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, endToEnd(up.headers));
      up.on("error", () => res.destroy());
      up.pipe(res);
    });
    upstream = outgoing;
    outgoing.on("error", (error) => {
      if (res.destroyed || (req.destroyed && !req.complete)) return;
      if (res.headersSent) { res.destroy(); return; }
      markApiUnhealthy(base);
      if (index + 1 < upstreams.length) { attempt(index + 1); return; }
      logError(error, { msg: "api proxy request failed", method: req.method, path: req.url });
      res.statusCode = 502;
      res.end("api unavailable");
    });
    outgoing.setTimeout(65_000, () => outgoing.destroy(new Error("api proxy timeout")));
    if (replayable) outgoing.end();
    else req.pipe(outgoing);
  }
  attempt(0);
  req.on("close", () => { if (!req.complete) upstream.destroy(); });
  res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
}
