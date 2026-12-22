import { assertProductionSecrets, config } from "@aihot/backend/config";
import { closeDb, setDbSessionTimeouts } from "@aihot/backend/db";
import { logError } from "@aihot/backend/lib/log-error";
import { installModules } from "@aihot/backend/modules";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { DEPLOYMENT } from "@aihot/site";
import { startHeartbeat } from "@aihot/backend/operations/heartbeat";
import { startWorkerWatchdog } from "@aihot/backend/operations/watch";
import { closeSearchIndex } from "@aihot/backend/publication/search-index";
import { buildApp } from "./app.ts";
import { hasWebBuild } from "./http/web.ts";

// Bound request queries and abandoned transactions so a slow query cannot wedge the API pool.
setDbSessionTimeouts({ statementTimeoutMs: 30_000, idleInTransactionTimeoutMs: 60_000 });
installModules(SERVER_MODULES);
assertProductionSecrets([
  ["auth", "SESSION_SECRET"],
  ["auth", "IMG_PROXY_SIGN_SECRET"],
  ...DEPLOYMENT.requiredSecrets,
]);

const enableWeb = process.env.NODE_ENV === "production" || hasWebBuild();
const app = await buildApp({ originCache: true, l0Snapshots: true, web: enableWeb });
if (!enableWeb) {
  app.log.info("web build missing; serving API only in dev (run `npm run dev:web` or `npm run build -w @aihot/web`)");
}
const address = await app.listen({ port: config.apiPort, host: process.env.API_HOST || "127.0.0.1" });
// An ephemeral local server learns its canonical origin only after the listener owns the port.
if (process.env.SITE_URL) {
  const site = new URL(process.env.SITE_URL);
  if (site.port === "0") {
    site.port = new URL(address).port;
    process.env.SITE_URL = site.origin;
  }
}
const stopHeartbeat = startHeartbeat(`api:${config.apiPort}`);
startWorkerWatchdog();

process.on("unhandledRejection", (reason) => {
  console.error(JSON.stringify({ level: "error", msg: "unhandled rejection", err: logError(reason) }));
});

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(1), 10_000).unref();
  await app.close();
  await stopHeartbeat();
  closeSearchIndex();
  await closeDb();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
