// The worker watchdog, run from the api process (the worker cannot report its own death). It keeps its
// state in settings and sends its own alerts.
import { randomUUID } from "node:crypto";
import { sql } from "../db.ts";
import { formatAlert, formatRecovery, type Finding } from "../lib/alerts.ts";
import { logError } from "../lib/log-error.ts";
import { agentConfigured, wakeAgent, flushAgentEvents } from "../notify/agent.ts";
import { sendAlert } from "../notify/feishu.ts";
import { readHeartbeat } from "./heartbeat.ts";

// The process manager restarts a crashed worker within seconds and a deploy restarts it on purpose;
// half an hour without a heartbeat means those did not help.
const WORKER_STALE_MS = 30 * 60_000;

const WORKER_DOWN: Finding = {
  key: "worker",
  level: "now",
  title: "后台处理服务停了，网站不会出现新内容",
  impact: "新内容的采集、处理、推送和日报全部暂停，网站停在旧内容上",
  heals: "系统自动重启没有成功",
  action: "把这条发给 AI 排查重启",
};

/**
 * Runs in the api process: alerts once when the worker's heartbeat is older than half an hour, and once
 * when it recovers. The stored state moves only after the message went out, so a failed send is tried
 * again at the next check; the lock keeps two api processes (two overlap during a deploy) from both sending.
 */
export async function checkWorkerHeartbeat(): Promise<void> {
  type State = { wakePending?: boolean; state?: "up" | "down"; since?: string; claim?: string; expires?: number };
  const transition = await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('watchdog.worker'))`;
    const hb = await readHeartbeat("worker", tx);
    if (!hb) return null;
    const [row] = await tx<{ value: State }[]>`SELECT value FROM settings WHERE key = 'watchdog.worker'`;
    const prior = row?.value ?? {};
    const now = Date.now();
    const state = now - hb.updated_at.getTime() > WORKER_STALE_MS ? "down" as const : "up" as const;
    const needsWake = state === "down" && prior.wakePending !== false && agentConfigured();
    if ((prior.expires ?? 0) > now) return "in-flight" as const;
    if (prior.state === state && !needsWake) return null;
    const claim = randomUUID();
    const since = state === "down" ? new Date(prior.state === "down" && prior.since ? prior.since : hb.updated_at) : new Date(now);
    await tx`INSERT INTO settings (key, value, updated_by) VALUES ('watchdog.worker',
      ${tx.json({ ...prior, claim, expires: now + 5 * 60_000 })}, 'api')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = 'api'`;
    return { prior, state, since, claim, now };
  });
  // The other checker may be sending a freshly persisted event right now.
  if (transition === "in-flight") return;
  if (transition) {
    const { state, since, prior, claim, now } = transition;
    let delivered = false;
    let wakePending = false;
    try {
      if (state === "down") {
        const woken = await wakeAgent({ ...WORKER_DOWN, since }, now);
        // A configured hub persists a transport receipt before sending. Only an unconfigured
        // hub needs the state transition itself retried after credentials become available.
        wakePending = !woken && !agentConfigured();
        if (prior.state !== "down") {
          const msg = formatAlert(woken ? { ...WORKER_DOWN, action: "已自动通知 AI 排查重启；如果半小时还没收到“已恢复”再问 AI" } : WORKER_DOWN, since, now);
          await sendAlert(msg.title, msg.lines);
        }
      } else if (prior.state === "down") {
        const msg = formatRecovery(WORKER_DOWN.title, new Date(prior.since!), now);
        await sendAlert(msg.title, msg.lines);
      }
      delivered = true;
    } finally {
      // This single-statement transaction cannot overwrite a later process's claim.
      await sql`UPDATE settings SET value = ${delivered ? sql.json({ state, since: since.toISOString(), ...(state === "down" && { wakePending }) }) : sql`value - 'claim' - 'expires'`},
        updated_at = now() WHERE key = 'watchdog.worker' AND value->>'claim' = ${claim}`;
    }
    // A down transition just attempted this incident. Flush pending transport on a later tick.
    if (state === "down") return;
  }
  await flushAgentEvents();
}

export function startWorkerWatchdog(): NodeJS.Timeout {
  const timer = setInterval(() => void checkWorkerHeartbeat().catch((error) => {
    console.warn(JSON.stringify({ level: "warn", msg: "worker watchdog check failed", err: logError(error) }));
  }), 5 * 60_000);
  timer.unref();
  return timer;
}
