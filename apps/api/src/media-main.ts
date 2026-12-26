// Dedicated media process: serves only /api/img-proxy, /og/* and /api/health
// so sharp/satori rendering and slow upstream image fetches never compete with core API, SSR or MCP, and
// without loading the in-memory article search index.
import type { FastifyInstance } from "fastify";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { dispatchLocalCacheInvalidation, listenPublicCache } from "@aihot/backend/lib/cache-notify";
import { stopModules } from "@aihot/backend/modules";
import { registerMedia } from "./routes/media.ts";
import { registerOg } from "./routes/og.ts";
import { createHttpServer, registerFallback } from "./http/server.ts";
import { handleHttpShutdown, prepareHttpProcess } from "./http/lifecycle.ts";

export async function buildMediaApp(): Promise<FastifyInstance> {
  const { app } = createHttpServer("media");
  registerMedia(app);
  registerOg(app);
  registerFallback(app);
  return app;
}

if (import.meta.main) {
  const listener = prepareHttpProcess({ statementTimeoutMs: 15_000, idleInTransactionTimeoutMs: 30_000 });
  const app = await buildMediaApp();
  const stopCacheListen = await listenPublicCache(
    (scope) => dispatchLocalCacheInvalidation(scope),
    {
      onConnect: () => dispatchLocalCacheInvalidation("media-revocations"),
      onDisconnect: () => dispatchLocalCacheInvalidation("media-revocations"),
    },
  ).catch((error) => {
    app.log.warn({ err: error }, "media cache LISTEN unavailable; checking revocations directly against DB");
    return null;
  });
  await app.listen(listener);

  handleHttpShutdown(async () => {
    await stopCacheListen?.();
    await app.close();
    await stopModules();
    await stopBoss();
  });
}
