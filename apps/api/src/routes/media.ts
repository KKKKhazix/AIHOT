// Signed image proxy. Only addresses this site signed are served; a missing, wrong or expired signature
// is refused without any upstream fetch, so the proxy can never serve as a free image host.
// Validate before reading prepared bytes or returning 304; calculate a fresh
// remaining lifetime on every request so the CDN never inherits an aged HTTP response's max-age.
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { enqueue, QUEUES } from "@aihot/backend/jobs/queue";
import { type PreparedImage, cachedGifVideo, evictCachedMedia, failureSeconds, ImageBudgetExceeded, preparedImageEtag, produceAvif, produceImage } from "@aihot/backend/media/images";
import { AVIF_MODE_SUFFIX } from "@aihot/contracts/site";
import { GIF_VIDEO_MODE, LONGEST_CACHE_SECONDS, X_VIDEO_MODE, verifyProxyRequest } from "@aihot/backend/media/imgproxy";
import { isMediaRevoked } from "@aihot/backend/media/revocations";
import { etagMatches, looseQuery, QueryError } from "../http/respond.ts";

function imageCacheControl(exp: string, limit: number): string {
  const remaining = Math.min(limit, Number(exp) - Math.floor(Date.now() / 1000));
  return remaining > 0 ? `public, max-age=${remaining}, s-maxage=${remaining}` : "no-store";
}

function queueRendition(url: string, mode: string, format?: "mp4" | "avif") {
  const key = createHash("sha256").update(`${mode}${format === "avif" ? AVIF_MODE_SUFFIX : ""}|${url}`).digest("hex");
  return enqueue(QUEUES.prepareMedia, { url, mode, ...(format ? { format } : {}) }, { singletonKey: `rendition:${key}` });
}

export function registerMedia(app: FastifyInstance) {
  app.get("/api/img-proxy", async (req, reply) => {
    let q: Record<string, string>;
    try {
      q = looseQuery(req);
    } catch (error) {
      if (error instanceof QueryError) {
        return reply.code(400).header("Cache-Control", "no-store").header("X-Img-Proxy-Sig", "invalid").type("text/plain; charset=utf-8").send("invalid query\n");
      }
      throw error;
    }
    const verdict = verifyProxyRequest({ u: q.u, mode: q.mode, exp: q.exp, sig: q.sig });
    if (!verdict.ok) {
      const malformed = verdict.reason === "missing" || verdict.reason === "bad-url";
      return reply.code(malformed ? 400 : 403)
        .header("Cache-Control", verdict.reason === "expired" ? "public, max-age=86400" : "no-store")
        .header("X-Img-Proxy-Sig", verdict.reason === "expired" ? "expired" : "invalid")
        .type("text/plain; charset=utf-8").send(malformed ? "invalid query\n" : "forbidden\n");
    }
    if (await isMediaRevoked(verdict.url)) {
      return reply.code(410)
        .header("Cache-Control", "no-store")
        .header("X-Img-Proxy-Sig", "revoked")
        .type("text/plain; charset=utf-8").send("gone\n");
    }
    reply.header("X-Img-Proxy-Sig", "valid");
    try {
      const video = verdict.mode === GIF_VIDEO_MODE;
      const prepared = video ? await cachedGifVideo(verdict.url) : null;
      if (video && !prepared) {
        await queueRendition(verdict.url, GIF_VIDEO_MODE, "mp4");
        return reply.code(202).header("Cache-Control", "no-store").send();
      }
      const image: PreparedImage = prepared ? { body: prepared, type: "video/mp4" }
        : await (verdict.avif ? produceAvif : produceImage)(verdict.url, verdict.mode);
      const { body, type } = image;
      const pending = image.pendingAnimation || image.pendingAvif;
      let queued = false;
      if (pending || image.pendingVideo) {
        try {
          if (image.pendingVideo) await queueRendition(verdict.url, GIF_VIDEO_MODE, "mp4");
          else await queueRendition(verdict.url, verdict.mode, image.pendingAvif ? "avif" : undefined);
          queued = true;
        } catch (error) {
          req.log.warn({ err: error }, "img-proxy preparation enqueue failed");
        }
      }
      // Re-check revocation after all async work (download, transcode, queue enqueue) so an in-flight
      // request that raced with a withdrawal never emits a cacheable 200/304 or leaves a rendition on disk.
      if (await isMediaRevoked(verdict.url)) {
        await evictCachedMedia([verdict.url]);
        return reply.code(410)
          .header("Cache-Control", "no-store")
          .header("X-Img-Proxy-Sig", "revoked")
          .type("text/plain; charset=utf-8").send("gone\n");
      }
      // A validator describes the actual representation, including a GIF replaced by prepared WebP.
      // It is deliberately checked after signature verification and image preparation.
      const etag = preparedImageEtag(image);
      reply
        .header("Content-Type", type)
        .header("Cache-Control", pending && !queued ? "no-store" : imageCacheControl(q.exp!, pending ? 60 : LONGEST_CACHE_SECONDS))
        .header("ETag", etag)
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      if (etagMatches(req.headers["if-none-match"], etag)) return reply.code(304).send();
      if (verdict.mode === X_VIDEO_MODE || video) {
        reply.header("Accept-Ranges", "bytes");
        // Safari probes the first two bytes before requesting the media. Serve single ranges from
        // the same cached representation, so seeks don't fetch the upstream MP4 again.
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
        const ifRange = req.headers["if-range"];
        if (range && (range[1] || range[2]) && (!ifRange || ifRange === etag)) {
          const start = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]));
          const end = range[1] && range[2] ? Math.min(body.length - 1, Number(range[2])) : body.length - 1;
          if (start > end) return reply.code(416).header("Cache-Control", "no-store").header("Content-Range", `bytes */${body.length}`).send();
          return reply.code(206).header("Content-Range", `bytes ${start}-${end}/${body.length}`).send(body.subarray(start, end + 1));
        }
      }
      return reply.send(body);
    } catch (error) {
      if (error instanceof ImageBudgetExceeded) {
        return reply.code(503).header("Retry-After", "60").header("Cache-Control", "no-store").type("text/plain; charset=utf-8").send("Image proxy is busy; try again later");
      }
      req.log.warn({ err: error, host: new URL(verdict.url).hostname, imageKey: createHash("sha256").update(verdict.url).digest("hex"), mode: verdict.mode }, "img-proxy upstream failed");
      return reply.code(502).header("Cache-Control", imageCacheControl(q.exp!, failureSeconds(error))).type("text/plain; charset=utf-8").send("Upstream image unavailable");
    }
  });
}
