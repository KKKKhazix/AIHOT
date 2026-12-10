import { assertProductionSecrets, config } from "@aihot/backend/config";
import { closeDb, setDbSessionTimeouts } from "@aihot/backend/db";
import { logError } from "@aihot/backend/lib/log-error";
import { installModules } from "@aihot/backend/modules";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { ADMIN, DEPLOYMENT } from "@aihot/site";
import { startHeartbeat } from "@aihot/backend/operations/heartbeat";
import { startWorkerWatchdog } from "@aihot/backend/operations/watch";
import { closeSearchIndex } from "@aihot/backend/publication/search-index";
import { buildApp } from "./app.ts";

// Bound request queries and abandoned transactions so a slow query cannot wedge the API pool.
setDbSessionTimeouts({ statementTimeoutMs: 30_000, idleInTransactionTimeoutMs: 60_000 });
installModules(SERVER_MODULES);
assertProductionSecrets([
  ["auth", "SESSION_SECRET"],
  ["auth", "IMG_PROXY_SIGN_SECRET"],
  ...DEPLOYMENT.requiredSecrets,
]);
// A site with admin pages needs a usable password.
if (config.environmentName === "production" && ADMIN && !(config.adminPassword && config.adminPassword.length >= 12)) {
  throw new Error("Refusing to start in production: set ADMIN_PASSWORD (at least 12 characters)");
}

const app = await buildApp({ originCache: true });
await app.listen({ port: config.apiPort, host: process.env.API_HOST || "127.0.0.1" });
startHeartbeat(`api:${config.apiPort}`);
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
  closeSearchIndex();
  await closeDb();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
