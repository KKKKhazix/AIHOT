// Signed image proxy. Only addresses this site signed are served; a missing, wrong or expired signature
// is refused without any upstream fetch, so the proxy can never serve as a free image host.
// Validate before reading prepared bytes or returning 304; calculate a fresh
// remaining lifetime on every request so the CDN never inherits an aged HTTP response's max-age.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { enqueue, QUEUES } from "@aihot/backend/jobs/queue";
import {
  evictCachedMedia,
  failureSeconds,
  ImageBudgetExceeded,
  locateGifVideo,
  prepareMediaFile,
} from "@aihot/backend/media/images";
import { GIF_VIDEO_MODE, LONGEST_CACHE_SECONDS, X_VIDEO_MODE, verifyProxyRequest } from "@aihot/backend/media/imgproxy";
import { isMediaRevokedHash, mediaUrlHash } from "@aihot/backend/media/revocations";
import { etagMatches, looseQuery, QueryError } from "../http/respond.ts";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Zero-copy X-Accel-Redirect is used only behind a configured local reverse proxy that injects X-Aihot-Accel: 1. */
export function canAccelRedirect(req: FastifyRequest): boolean {
  return process.env.MEDIA_ACCEL_REDIRECT === "1"
    && req.headers["x-aihot-accel"] === "1"
    && LOOPBACK.has(req.socket.remoteAddress ?? "");
}

function imageCacheControl(exp: string, limit: number): string {
  const remaining = Math.min(limit, Number(exp) - Math.floor(Date.now() / 1000));
  return remaining > 0 ? `public, max-age=${remaining}, s-maxage=${remaining}` : "no-store";
}

function queueRendition(url: string, mode: string, format?: "mp4") {
  const key = createHash("sha256").update(`${mode}|${url}`).digest("hex");
  return enqueue(QUEUES.prepareMedia, { url, mode, ...(format ? { format } : {}) }, { singletonKey: `rendition:${key}` });
}

function hasDuplicateProxyKey(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const qIndex = rawUrl.indexOf("?");
  if (qIndex < 0) return false;
  const params = new URLSearchParams(rawUrl.slice(qIndex + 1));
  return params.getAll("u").length > 1
    || params.getAll("mode").length > 1
    || params.getAll("exp").length > 1
    || params.getAll("sig").length > 1;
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
      // Cache keys include u, mode, exp and sig (and bypass duplicate/malformed names), so deterministic
      // invalid or expired refusals cannot poison valid signed URLs and can safely absorb repeated 400/403 hits.
      const refusalCache = hasDuplicateProxyKey(req.raw.url)
        ? "no-store"
        : verdict.reason === "expired"
          ? "public, max-age=86400, s-maxage=86400"
          : "public, max-age=300, s-maxage=300";
      return reply.code(malformed ? 400 : 403)
        .header("Cache-Control", refusalCache)
        .header("X-Img-Proxy-Sig", verdict.reason === "expired" ? "expired" : "invalid")
        .type("text/plain; charset=utf-8").send(malformed ? "invalid query\n" : "forbidden\n");
    }
    const urlHash = mediaUrlHash(verdict.url);
    if (await isMediaRevokedHash(urlHash)) {
      return reply.code(410)
        .header("Cache-Control", "no-store")
        .header("X-Img-Proxy-Sig", "revoked")
        .type("text/plain; charset=utf-8").send("gone\n");
    }
    reply.header("X-Img-Proxy-Sig", "valid");
    try {
      const video = verdict.mode === GIF_VIDEO_MODE;
      let file: string;
      let relPath: string;
      let size: number;
      let type: string;
      let etag: string;
      let body: Buffer | undefined;
      let pending = false;
      let queued = false;

      if (video) {
        const located = await locateGifVideo(verdict.url);
        if (located.status === "unavailable") {
          return reply.code(404)
            .header("Cache-Control", imageCacheControl(q.exp!, 6 * 3600))
            .type("text/plain; charset=utf-8").send("not found\n");
        }
        if (located.status === "pending") {
          await queueRendition(verdict.url, GIF_VIDEO_MODE, "mp4");
          return reply.code(202).header("Cache-Control", "no-store").send();
        }
        ({ file, relPath, size, etag } = located);
        type = "video/mp4";
      } else {
        // Legacy -avif and image-1200 URLs serve canonical renditions, falling back to existing legacy
        // disk files on canonical miss so valid signed URLs never regress to 502 if upstream vanished.
        const legacyDiskMode = verdict.avif ? `${verdict.mode}-avif` : verdict.mode;
        const prepared = await prepareMediaFile(verdict.url, verdict.mode, legacyDiskMode);
        ({ file, relPath, size, type, etag, body } = prepared);
        pending = Boolean(prepared.pendingAnimation);
        if (pending || prepared.pendingVideo) {
          try {
            if (prepared.pendingVideo) await queueRendition(verdict.url, GIF_VIDEO_MODE, "mp4");
            else await queueRendition(verdict.url, verdict.mode);
            queued = true;
          } catch (error) {
            req.log.warn({ err: error }, "img-proxy preparation enqueue failed");
          }
        }
      }
      // Re-check revocation after all async work (download, transcode, queue enqueue) so an in-flight
      // request that raced with a withdrawal never emits a cacheable 200/304 or leaves a rendition on disk.
      if (await isMediaRevokedHash(urlHash)) {
        await evictCachedMedia([verdict.url]);
        return reply.code(410)
          .header("Cache-Control", "no-store")
          .header("X-Img-Proxy-Sig", "revoked")
          .type("text/plain; charset=utf-8").send("gone\n");
      }
      // A validator describes the actual representation, including a GIF replaced by prepared WebP.
      // It is deliberately checked after signature verification and image preparation.
      reply
        .header("Content-Type", type)
        .header("Cache-Control", pending && !queued ? "no-store" : imageCacheControl(q.exp!, pending ? 60 : LONGEST_CACHE_SECONDS))
        .header("ETag", etag)
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      if (etagMatches(req.headers["if-none-match"], etag)) return reply.code(304).send();
      const isVideo = verdict.mode === X_VIDEO_MODE || video;
      if (isVideo) reply.header("Accept-Ranges", "bytes");
      if (canAccelRedirect(req)) {
        return reply.header("X-Accel-Redirect", `/_internal_imgcache/${relPath}`).send();
      }
      if (isVideo) {
        // Safari probes the first two bytes before requesting the media. Stream single ranges from
        // the cached disk file without loading multi-megabyte MP4s into V8 heap.
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
        const ifRange = req.headers["if-range"];
        if (range && (range[1] || range[2]) && (!ifRange || ifRange === etag)) {
          const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
          const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
          if (size === 0 || start > end || start >= size) {
            return reply.code(416).header("Cache-Control", "no-store").header("Content-Range", `bytes */${size}`).send();
          }
          reply.code(206)
            .header("Content-Range", `bytes ${start}-${end}/${size}`)
            .header("Content-Length", String(end - start + 1));
          if (req.method === "HEAD") return reply.send();
          return reply.send(body ? body.subarray(start, end + 1) : createReadStream(file, { start, end }));
        }
      }
      if (req.method === "HEAD") return reply.header("Content-Length", String(size)).send();
      if (body) return reply.send(body);
      return reply.header("Content-Length", String(size)).send(createReadStream(file));
    } catch (error) {
      if (error instanceof ImageBudgetExceeded) {
        return reply.code(503).header("Retry-After", "60").header("Cache-Control", "no-store").type("text/plain; charset=utf-8").send("Image proxy is busy; try again later");
      }
      req.log.warn({ err: error, host: new URL(verdict.url).hostname, imageKey: urlHash, mode: verdict.mode }, "img-proxy upstream failed");
      return reply.code(502).header("Cache-Control", imageCacheControl(q.exp!, failureSeconds(error))).type("text/plain; charset=utf-8").send("Upstream image unavailable");
    }
  });
}
