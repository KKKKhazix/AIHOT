import type { FastifyInstance } from "fastify";
import { serverModules } from "@aihot/backend/modules";
import { registerSite } from "./routes/site.ts";
import { registerFeedback } from "./routes/feedback.ts";
import { registerOg } from "./routes/og.ts";
import { registerAdminAuth } from "./routes/admin-auth.ts";
import { registerIngest } from "./routes/ingest.ts";
import { registerV1, registerV1Fallbacks } from "./routes/v1.ts";
import { registerAgent } from "./routes/agent.ts";
import { registerMedia } from "./routes/media.ts";
import { registerFeeds } from "./routes/feeds.ts";
import { registerStatic } from "./routes/static.ts";
import { registerMcp } from "./routes/mcp.ts";
import { attachL0Snapshots, isInternalL0Warmup, type L0SnapshotsOptions } from "./http/l0-snapshots.ts";
import { attachOriginCache, isInternalPrefresh, type OriginCacheOptions } from "./http/origin-cache.ts";
import { createHttpServer, registerFallback } from "./http/server.ts";
import { createWebSsrHandler, type WebSsrOptions } from "./http/web.ts";

export async function buildApp(options: { originCache?: boolean | OriginCacheOptions; l0Snapshots?: boolean | L0SnapshotsOptions; web?: boolean | WebSsrOptions } = {}): Promise<FastifyInstance> {
  const { app, skipAnalytics } = createHttpServer("api", req => isInternalPrefresh(req) || isInternalL0Warmup(req));

  registerSite(app);
  registerFeedback(app);
  registerOg(app);
  registerAdminAuth(app);
  registerIngest(app);
  registerV1(app);
  registerAgent(app);
  registerMedia(app);
  registerFeeds(app);
  registerStatic(app);
  registerMcp(app);
  for (const m of serverModules()) m.http?.(app);
  registerV1Fallbacks(app);
  const cacheOpts = options.originCache ? (options.originCache === true ? {} : options.originCache) : null;
  const waitsForDbListen = Boolean(cacheOpts && cacheOpts.listenDb !== false);
  const l0 = options.l0Snapshots
    ? attachL0Snapshots(app, {
      ...(waitsForDbListen ? { initialDbAvailable: false, warmup: false } : {}),
      ...(options.l0Snapshots === true ? {} : options.l0Snapshots),
    })
    : null;
  if (cacheOpts) {
    attachOriginCache(app, {
      ...cacheOpts,
      onInvalidate: (scope) => {
        cacheOpts.onInvalidate?.(scope);
        l0?.invalidate(scope);
      },
      onActiveChange: (active, reconnected) => {
        cacheOpts.onActiveChange?.(active, reconnected);
        l0?.setDbAvailable(active, active && (reconnected || waitsForDbListen));
      },
    });
  }

  const webHandler = options.web
    ? await createWebSsrHandler(app, {
      ...(options.web === true ? {} : options.web),
      onSkipAnalytics: (raw) => {
        skipAnalytics.add(raw);
        if (options.web && options.web !== true) options.web.onSkipAnalytics?.(raw);
      },
    })
    : null;

  registerFallback(app, webHandler);
  return app;
}
