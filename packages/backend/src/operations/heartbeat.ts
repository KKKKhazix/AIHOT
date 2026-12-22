// Process heartbeats for the runs view and the watchdog: one settings row per process role.
import { hostname } from "node:os";
import { sql, type Db } from "../db.ts";
import { logError } from "../lib/log-error.ts";
import { notifyServerError } from "../modules.ts";

const startedAt = new Date().toISOString();
const release = process.env.AIHOT_RELEASE ?? "dev";

/** What a process writes to `settings.heartbeat.<role>` (the runs view and the watchdog read it). */
export type Heartbeat = {
  pid: number;
  host: string;
  release: string;
  startedAt: string;
  at: string;
  /** Written once when the process is asked to stop. */
  stoppedAt?: string;
};

/** Writes this process's beat and returns the one it replaced. */
async function beat(role: string, stopped = false): Promise<Heartbeat | null> {
  const key = `heartbeat.${role}`;
  const at = new Date().toISOString();
  const value: Heartbeat = { pid: process.pid, host: hostname(), release, startedAt, at, ...(stopped ? { stoppedAt: at } : {}) };
  const [row] = await sql<{ previous: Heartbeat | null }[]>`WITH previous AS (SELECT value FROM settings WHERE key = ${key})
    INSERT INTO settings (key, value, updated_by) VALUES (${key}, ${sql.json(value)}, ${role})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()
    RETURNING (SELECT value FROM previous) AS previous`;
  return row!.previous;
}

/**
 * systemd restarts a crashed process within seconds, so nothing else notices (in December 2026 the web process
 * ran out of memory for days unseen). A deploy changes the release and an orderly stop leaves `stoppedAt`; a
 * process that takes over a beat with neither follows a crash. The message stays constant so that repeats join
 * one error signature.
 */
function reportCrash(role: string, previous: Heartbeat | null): void {
  // Its own beat comes back when the write landed but its answer was lost.
  if (!previous || previous.release !== release || previous.stoppedAt || previous.startedAt === startedAt) return;
  const source = role.startsWith("api") ? "api" : "worker";
  notifyServerError({ source, phase: "job", job: "process", msg: "process crashed", error: new Error(`${source} process exited without an orderly stop and was restarted`) });
}

/** Beats now and every minute. Call the returned function once everything else has closed: it records an orderly stop. */
export function startHeartbeat(role: string): () => Promise<void> {
  let tookOver = false;
  let writing = Promise.resolve();
  // One write at a time: a beat held up by the database must not land on top of a later one or the stop mark.
  const write = (stopped = false) => writing = writing.then(() => beat(role, stopped)).then((previous) => {
    if (!tookOver) reportCrash(role, previous);
    tookOver = true;
  }).catch((error: unknown) => console.warn(JSON.stringify({ level: "warn", msg: "heartbeat write failed", role, err: logError(error) })));
  void write();
  const timer = setInterval(() => void write(), 60_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    return write(true);
  };
}

/** Reads one process role's latest heartbeat record. */
export async function readHeartbeat(role: string, db: Db = sql): Promise<{ value: Heartbeat; updated_at: Date } | null> {
  const [row] = await db<{ value: Heartbeat; updated_at: Date }[]>`SELECT value, updated_at FROM settings WHERE key = ${`heartbeat.${role}`}`;
  return row ?? null;
}

/** Lists all recorded process heartbeats ordered by role name. */
export async function listHeartbeats(): Promise<Array<{ role: string; value: Heartbeat; updated_at: Date }>> {
  const rows = await sql<{ key: string; value: Heartbeat; updated_at: Date }[]>`SELECT key, value, updated_at FROM settings WHERE key LIKE 'heartbeat.%' ORDER BY key`;
  return rows.map((h) => ({ role: h.key.slice("heartbeat.".length), value: h.value, updated_at: h.updated_at }));
}
