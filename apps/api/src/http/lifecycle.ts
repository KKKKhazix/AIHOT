import { DEPLOYMENT } from "@aihot/site";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { assertProductionSecrets, config } from "@aihot/backend/config";
import { closeDb, setDbSessionTimeouts } from "@aihot/backend/db";
import { logError } from "@aihot/backend/lib/log-error";
import { installModules } from "@aihot/backend/modules";

/** Set process-specific query budgets before opening any connections. */
export function prepareHttpProcess(timeouts: Parameters<typeof setDbSessionTimeouts>[0]) {
  setDbSessionTimeouts(timeouts);
  installModules(SERVER_MODULES);
  assertProductionSecrets([
    ["auth", "SESSION_SECRET"],
    ["auth", "IMG_PROXY_SIGN_SECRET"],
    ...DEPLOYMENT.requiredSecrets,
  ]);
  return { port: config.apiPort, host: process.env.API_HOST || "127.0.0.1" };
}

/** Drain the listener and its process-specific resources once, then close PostgreSQL last. */
export function handleHttpShutdown(drain: () => Promise<void>): void {
  process.on("unhandledRejection", (reason) => {
    console.error(JSON.stringify({ level: "error", msg: "unhandled rejection", err: logError(reason) }));
  });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 10_000).unref();
    await drain();
    await closeDb();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
