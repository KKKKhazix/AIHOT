// The worker watchdog, run from the api process (the worker cannot report its own death). It keeps its
// state in settings and sends its own alerts.
import { randomUUID } from "node:crypto";
import { sql } from "../db.ts";
import { formatAlert, formatRecovery, type Finding } from "../lib/alerts.ts";
import { logError } from "../lib/log-error.ts";
import { agentConfigured, wakeAgent, flushAgentEvents, agentReceipt, checkAgentReceipts } from "../notify/agent.ts";
import { sendAlert } from "../notify/feishu.ts";
import { readHeartbeat } from "./heartbeat.ts";

// The process manager restarts a crashed worker within seconds and a deploy restarts it on purpose;
// half an hour without a heartbeat means those did not help.
const WORKER_STALE_MS = 30 * 60_000;
const WATCH_INTERVAL_MS = 5 * 60_000;
const ALERTS_STALE_MS = 30 * 60_000;
const ALERTS_TELL_MS = 60 * 60_000;

const WORKER_DOWN: Finding = {
  key: "worker",
  level: "now",
  title: "后台处理服务停了，网站不会出现新内容",
  impact: "新内容的采集、处理、推送和日报全部暂停，网站停在旧内容上",
  heals: "系统自动重启没有成功",
  action: "把这条发给 AI 排查重启",
};

const ALERTS_STALLED: Finding = {
  key: "watchdog.alerts", level: "now",
  title: "网站自动巡检没有按时完成",
  impact: "后台仍在运行，但新故障可能没有及时发现和处理",
  detail: "检查 ops.alerts 的调度、失败记录和卡住的步骤。确认 alerts.checked 时间已推进后再结案。",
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
      ${tx.json({ ...prior, claim, expires: now + WATCH_INTERVAL_MS })}, 'api')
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
        const dispatch = await wakeWatchdog(WORKER_DOWN, since, now);
        wakePending = !dispatch;
        if (prior.state !== "down") {
          const msg = formatAlert(dispatch === "accepted" ? { ...WORKER_DOWN, action: "已自动通知 AI 排查重启；如果半小时还没收到“已恢复”再问 AI" } : WORKER_DOWN, since, now);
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

// The hub transport stores a receipt before sending. Only missing credentials need a new
// dispatch here. The existing pending-event flush takes care of uncertain responses.
async function wakeWatchdog(problem: Finding, since: Date, now: number) {
  if (await wakeAgent({ ...problem, since }, now)) return "accepted";
  return agentConfigured() ? "pending" : undefined;
}

type AlertWatch = {
  since: number;
  graceUntil?: number;
  dispatch?: "accepted" | "pending" | "managed" | "unrouted";
  told?: boolean;
};

/** The worker can keep beating while every alert check fails. Observe the completion marker
 * from the API, independent of the failing checks. Only the first observation may use the old
 * state timestamp: a partial check can still update alerts.state before dispatch fails. */
export async function checkAlertHeartbeat(now = Date.now()): Promise<void> {
  const transition = await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('watchdog.alerts'))`;
    const hb = await readHeartbeat("worker", tx);
    // The worker beats every minute. A silent or stopped worker has its own watchdog.
    if (!hb || hb.value.stoppedAt || now - hb.updated_at.getTime() >= WATCH_INTERVAL_MS) return null;
    const [row] = await tx<{ value: (AlertWatch & { expires?: number }) | null; checked: Date | null; legacy: Date | null }[]>`
      SELECT (SELECT value FROM settings WHERE key = 'watchdog.alerts') AS value,
             (SELECT updated_at FROM settings WHERE key = 'alerts.checked') AS checked,
             (SELECT updated_at FROM settings WHERE key = 'alerts.state') AS legacy`;
    const saved = row!.value;
    if ((saved?.expires ?? 0) > now) return null;
    const checked = row!.checked?.getTime();
    const since = checked ?? saved?.since ?? row!.legacy?.getTime() ?? now;
    const healthy = now - since < ALERTS_STALE_MS;
    // Grant startup time only to the first worker seen after the last completed scan.
    // Repeated restarts without a completion cannot move this deadline.
    const started = Date.parse(hb.value.startedAt);
    const graceUntil = started > since ? started + ALERTS_STALE_MS : 0;
    if (saved?.since === since && now < (saved.graceUntil ?? 0)) return null;
    if (!saved && (now < graceUntil || (healthy && checked === undefined))) {
      await tx`INSERT INTO settings(key,value,updated_by) VALUES ('watchdog.alerts',${tx.json({ since, graceUntil })},'api')`;
      return null;
    }
    if (healthy && checked === undefined) return null;
    if (healthy && !saved?.told) {
      if (saved) await tx`DELETE FROM settings WHERE key = 'watchdog.alerts'`;
      return null;
    }
    // The API may have missed an entire recovery. A later overdue scan needs a fresh wake
    // but there is no current evidence for sending a recovery/alert pair to the owner.
    const prior = !healthy && saved && since > saved.since ? { since, told: saved.told } : saved;
    if (!healthy) {
      if (prior?.dispatch === "managed" || (prior?.dispatch && prior.dispatch !== "pending" && (prior.told || now - since < ALERTS_TELL_MS))) return null;
    }
    const state: AlertWatch = { since: prior?.since ?? since, dispatch: prior?.dispatch, told: prior?.told };
    const claim = randomUUID();
    await tx`INSERT INTO settings(key,value,updated_by) VALUES ('watchdog.alerts',
      ${tx.json({ ...state, claim, expires: now + WATCH_INTERVAL_MS })},'api')
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now(),updated_by='api'`;
    return { state, claim, healthy };
  });
  if (!transition) return;
  const { state, claim, healthy } = transition;
  const since = new Date(state.since);
  let recovered = false;
  try {
    if (healthy) {
      const msg = formatRecovery(ALERTS_STALLED.title, since, now);
      recovered = await sendAlert(msg.title, msg.lines) === "sent";
      return;
    }
    state.dispatch ??= await wakeWatchdog(ALERTS_STALLED, since, now);
    let refused = !state.dispatch;
    if (state.dispatch === "pending") {
      const receipt = await agentReceipt({ ...ALERTS_STALLED, since });
      // A pause is deliberate. An unmatched event still needs escalation if scans stay down.
      if (receipt === "managed") {
        state.dispatch = "managed";
        return;
      }
      if (receipt === "accepted" || receipt === "unrouted") state.dispatch = receipt;
      else refused = receipt === "refused";
    }
    if (!state.told && (refused || now - state.since >= ALERTS_TELL_MS)) {
      const action = state.dispatch === "accepted" ? "已派给 AI 排查，恢复后会通知你" : "尚未确认 AI 收到任务，请检查自动派单服务";
      const msg = formatAlert({ ...ALERTS_STALLED, action }, since, now);
      state.told = await sendAlert(msg.title, msg.lines) === "sent";
    }
  } finally {
    if (recovered) await sql`DELETE FROM settings WHERE key='watchdog.alerts' AND value->>'claim'=${claim}`;
    else await sql`UPDATE settings SET value=${sql.json(state)},updated_at=now() WHERE key='watchdog.alerts' AND value->>'claim'=${claim}`;
  }
}

export function startWorkerWatchdog(): NodeJS.Timeout {
  const timer = setInterval(async () => {
    // Let the old transport flush finish before either checker can insert a new receipt.
    await checkWorkerHeartbeat().catch((error) => {
      console.warn(JSON.stringify({ level: "warn", msg: "worker watchdog check failed", err: logError(error) }));
    });
    void checkAlertHeartbeat().catch((error) => {
      console.warn(JSON.stringify({ level: "warn", msg: "alert watchdog check failed", err: logError(error) }));
    });
    void checkAgentReceipts().catch((error) => {
      console.warn(JSON.stringify({ level: "warn", msg: "agent receipt check failed", err: logError(error) }));
    });
  }, WATCH_INTERVAL_MS);
  timer.unref();
  return timer;
}
