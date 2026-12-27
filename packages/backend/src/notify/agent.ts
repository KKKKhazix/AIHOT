// Publish durable, source-owned events to the shared hub. Its documented idempotency contract makes
// uncertain HTTP results safe to retry with the same ID. Execution/claim/retry state belongs to the hub.
import { createHash } from "node:crypto";
import { config, credential, feishuInternalEnabled } from "../config.ts";
import { sql } from "../db.ts";
import type { Finding } from "../lib/alerts.ts";

interface Event { id: string; type: string; subject: string; summary: string; detail: string; link: string }
interface Receipt { event: Event; accepted: boolean; queuedAt: string; lastError?: string; hubEvent?: number; unreadableAt?: number; unrouted?: boolean; paused?: boolean }
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const subject = (key: string) => /^[A-Za-z0-9#._:/@-]{1,100}$/.test(key) ? key : `finding:${hash(key)}`;
const clip = (text: string, n: number) => text.slice(0, n);
/** Where an alert points: the public health check. */
const runsLink = () => new URL("/api/health", config.siteUrl).href;
/** Whether an agent takes the alerts: events go to the hub, which wakes it. */
export const agentConfigured = () => feishuInternalEnabled() && !!credential("integrations", "WEBHOOK_HUB_URL") && !!credential("integrations", "WEBHOOK_HUB_KEY");

/** Whether the hub has the event. */
async function deliver(key: string, receipt: Receipt): Promise<boolean> {
  // A paused digest must not spill the entire daily list to the owner.
  const taken = (r: Pick<Receipt, "paused" | "unrouted">) =>
    (!r.paused && !r.unrouted) || receipt.event.type === "alert.digest";
  if (receipt.accepted) return taken(receipt);
  if (!agentConfigured()) return false;
  let failure = "网络连接失败或超时";
  try {
    const res = await fetch(credential("integrations", "WEBHOOK_HUB_URL")!, {
      method: "POST", redirect: "error", headers: { authorization: `Bearer ${credential("integrations", "WEBHOOK_HUB_KEY")!}`, "content-type": "application/json" },
      body: JSON.stringify(receipt.event), signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 200) {
      const result = await res.json() as {event:number; paused?:string[]; routed?:string[]};
      // A paused rule is a deliberate stop. A 200 with no route at all needs independent attention.
      const paused = Array.isArray(result.paused) && result.paused.length > 0;
      const unrouted = !paused && Array.isArray(result.routed) && !result.routed.length;
      if (!Number.isSafeInteger(result.event) || result.event <= 0 || !Array.isArray(result.routed)) {
        await sql`UPDATE settings SET value=value || ${sql.json({lastError:"缺少有效的派单回执"})},updated_at=now() WHERE key=${key}`;
        return false;
      }
      const hubEvent = result.event;
      const ack = { accepted: true, hubEvent, ...(unrouted && { unrouted }), ...(paused && { paused }) };
      await sql`UPDATE settings SET value=value || ${sql.json(ack)},updated_at=now() WHERE key=${key}`;
      return taken(ack);
    }
    failure = `HTTP ${res.status}`;
  } catch {
    // Timeout may mean accepted: keep the exact persisted ID for the next attempt. Never block owner alerts.
  }
  await sql`UPDATE settings SET value=value || ${sql.json({lastError:failure})},updated_at=now() WHERE key=${key}`;
  return false;
}

/** Transport diagnosis only; execution and claims still belong exclusively to the hub. */
export async function agentTransportFindings(now: number): Promise<Finding[]> {
  const rows = await sql<{value:Receipt}[]>`SELECT value FROM settings WHERE key LIKE 'webhook.event.%' AND value->>'accepted'='false'`;
  const stuck = rows.filter(r => now-Date.parse(r.value.queuedAt) >= 30*60_000);
  return stuck.length ? [{key:'webhook.transport',level:'today',owner:true,title:'AI 自动处理暂时收不到新任务',
    impact:'交给 AI 处理的告警送不到它那里；恢复之前，这些告警直接发给你',heals:'尚未确认恢复',action:'把这条发给 AI，检查网站服务器到自动化中台的连接',
    detail:`${stuck.length} 项未送达；${[...new Set(stuck.map(r=>r.value.lastError ?? '尚未投递'))].join('、')}`}]:[];
}

/** Ends the ID of the event that hands an incident over once more (operations/alerts.ts). */
const AGAIN = ":again";
const TAKEOVER = ":takeover";

function incidentId(f: Finding, end: string) {
  const identity = f.agentOnly ? f.key : `${f.key}:${f.since!.toISOString()}`;
  return (identity.length + end.length <= 200 ? identity : `alert:${hash(identity)}`) + end;
}

type Progress = "finished" | "pending" | "stopped" | "unknown" | "unavailable" | "unrouted";
interface Outcome { state: Progress; runs?: number[] }

/** Only the source may read its receipts. Never trust an event link or follow a redirect with credentials. */
async function readOutcome(receipt: Receipt): Promise<Outcome> {
  if (receipt.paused) return { state: "stopped" };
  if (receipt.unrouted) return { state: "unrouted" };
  if (!receipt.hubEvent || !agentConfigured()) return { state: "unavailable" };
  try {
    const url = new URL(`/v1/events/${receipt.hubEvent}?followUp=1`, credential("integrations", "WEBHOOK_HUB_URL")!);
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(4000),
      headers: { authorization: `Bearer ${credential("integrations", "WEBHOOK_HUB_KEY")!}` } });
    if (!response.ok) return { state: "unavailable" };
    const data = await response.json() as {event:number; runs:{run:number;state:string}[]; paused?:string[]; followUp?:boolean};
    if (data.event !== receipt.hubEvent || !Array.isArray(data.runs)) return { state: "unavailable" };
    if (data.paused?.length) return { state: "stopped" };
    if (!data.runs.length) return { state: "unrouted" };
    const records: {run:number;state:string}[] = data.runs;
    if (records.some(r => !Number.isSafeInteger(r.run) || r.run < 1)) return { state: "unavailable" };
    const runs = records.map(r => r.run);
    if (records.some(r => r.state === "cancelled")) return { state: "stopped", runs };
    if (data.followUp === true || records.some(r => r.state === "claimed" || r.state === "queued")) return { state: "pending", runs };
    if (records.some(r => r.state === "unknown")) return { state: "unknown", runs };
    if (data.followUp === false && records.every(r => r.state === "done" || r.state === "nothing")) return { state: "finished", runs };
  } catch { /* An unreadable result cannot authorize another execution. */ }
  return { state: "unavailable" };
}

type Step = "initial" | "again" | "takeover";
function stepId(f: Finding, step: Step) {
  return incidentId(f, step === "initial" ? "" : step === "again" ? AGAIN : TAKEOVER);
}
async function receiptFor(id: string) {
  const [row] = await sql<{value:Receipt}[]>`SELECT value FROM settings WHERE key=${"webhook.event." + hash(id)}`;
  return row?.value;
}

/** Transport acceptance and actual routing are different. Only a deliberate pause is a stop. */
export async function agentReceipt(f: Finding, step: Step = "initial") {
  const receipt = await receiptFor(stepId(f, step));
  if (receipt?.paused) return "managed";
  if (receipt?.unrouted) return "unrouted";
  if (receipt?.accepted) return "accepted";
  if (/^HTTP (401|403)$/.test(receipt?.lastError ?? "")) return "refused";
  return "pending";
}

/** A separate investigation may have taken over, even if the original is readable again. */
export async function alertProgress(f: Finding, step: Step): Promise<Outcome> {
  const id = stepId(f, step);
  const receipt = await receiptFor(id);
  if (!receipt?.accepted) return { state: "pending" };
  const original = await readOutcome(receipt);
  if (original.state === "stopped" || original.state === "pending") return original;
  const check = await receiptFor("receipt-check:" + hash(id));
  if (!check) return original;
  if (!check.accepted) return {state:"pending"};
  const outcome = await readOutcome(check);
  if (outcome.state !== "finished") return {state:"pending"};
  // The investigation ending does not prove that an ambiguous operation can be replayed.
  return original.state === "finished" ? original : {state:"unavailable"};
}

/** API-side reconciliation runs even if the worker's alert scan has stopped. One check per closed
 * receipt. Only a missing or uncertain execution requests a separate investigation, never a replay. */
export async function checkAgentReceipts(now = Date.now()) {
  if (!agentConfigured()) return;
  const due = await sql<{key:string;value:Receipt}[]>`SELECT key,value FROM settings
    WHERE key LIKE 'webhook.event.%' AND value->>'accepted'='true' AND NOT (value ? 'checked')
      AND (value ? 'hubEvent' OR value ? 'unrouted') AND NOT (value ? 'paused')
      AND (value->>'queuedAt')::timestamptz <= ${new Date(now - 30 * 60_000)}
    ORDER BY updated_at LIMIT 10`;
  for (const row of due) {
    const { state, runs } = await readOutcome(row.value);
    const {event} = row.value;
    // Investigate persistent read failures, but never grant permission to repeat an operation.
    const unreadableAt = row.value.unreadableAt ?? now;
    const unavailable = state === "unavailable" && now - unreadableAt >= 60 * 60_000;
    if (state === "unknown" || state === "unrouted" || unavailable) {
      if (event.id.startsWith("receipt-check:")) {
        // Only an unsuccessful independent check reaches the owner. Concurrent API processes
        // and multiple gaps in the same day share the same notice (no event contents).
        const {sendAlert} = await import("./feishu.ts");
        const notice = "receipt-check-" + row.value.queuedAt.slice(0,10);
        if (await sendAlert("自动巡检发现任务无人接手或结果不明", ["独立核实也未能确认，请检查值班机和中台派单。"], notice) !== "sent") continue;
      } else {
        // publish durably queues a failed delivery. flushAgentEvents owns transport retry.
        await publish({id:`receipt-check:${hash(event.id)}`, type:"alert.now", subject:"watchdog.receipt", summary:"核实未接手或结果不明的运维任务",
          detail:`原事件 ${event.id}，对象 ${event.subject}，中台事件 ${row.value.hubEvent}，轮次 ${runs?.join("、") || "未确认"}。先查执行进程与结果，确认中断且无副作用才可接续。禁止重启叫停任务。`,
          link:runsLink()},now);
      }
    }
    const checked = state === "pending" ? {} : state === "unavailable" && !unavailable ? {unreadableAt} : {checked:state};
    await sql`UPDATE settings SET value=(value - 'unreadableAt') || ${sql.json(checked)},updated_at=now()
      WHERE key=${row.key} AND NOT (value ? 'checked')`;
  }
}

/** Prior incidents with timestamps and receipt ids, excluding second attempts and takeovers. */
export async function handoffs(key: string, since: Date) {
  const rows = await sql<{at:string; hub:string|null}[]>`SELECT value->>'queuedAt' AS at, value->>'hubEvent' AS hub
    FROM settings WHERE key LIKE 'webhook.event.%'
    AND value->'event'->>'subject'=${subject(key)} AND value->'event'->>'type' IN ('alert.now','alert.today')
    AND value->'event'->>'id' NOT LIKE ${`%${AGAIN}`} AND value->'event'->>'id' NOT LIKE ${`%${TAKEOVER}`}
    AND (value->>'queuedAt')::timestamptz>=${since} ORDER BY at DESC`;
  return rows;
}

async function publish(event: Event, now = Date.now()): Promise<boolean> {
  if (!agentConfigured()) return false;
  const key = `webhook.event.${hash(event.id)}`;
  await sql`INSERT INTO settings(key,value,updated_by) VALUES(${key},${sql.json({event:{...event},accepted:false,queuedAt:new Date(now).toISOString()})},'alerts') ON CONFLICT(key) DO NOTHING`;
  const [row] = await sql<{value:Receipt}[]>`SELECT value FROM settings WHERE key=${key}`;
  return deliver(key, row!.value);
}

/** Retry only pending transport receipts, never re-dispatch an accepted event. */
export async function flushAgentEvents(): Promise<void> {
  if (!agentConfigured()) return;
  const rows = await sql<{key:string;value:Receipt}[]>`SELECT key,value FROM settings WHERE key LIKE 'webhook.event.%' AND value->>'accepted'='false' ORDER BY updated_at LIMIT 20`;
  for (const row of rows) await deliver(row.key,row.value);
}

/** A recurrence analysis replaces the ordinary wake, keeping its id. A takeover is a fresh
 * investigation after both earlier rounds ended; it never counts as another incident. */
export async function wakeAgent(f: Finding, now = Date.now(), again?: string, takeover = false): Promise<boolean> {
  const end = takeover ? TAKEOVER : again ? AGAIN : "";
  const prefix = takeover ? "独立接续：" : again ? "再派一次：" : "";
  return publish({
    id: incidentId(f, end),
    type: f.agentOnly ? f.agentType : f.level === "today" ? "alert.today" : "alert.now",
    subject: subject(f.key), summary: clip(prefix + f.title,200),
    detail: clip([again,f.impact,f.detail].filter(Boolean).join("\n"),4000),
    link: runsLink(),
  }, now);
}

/** Called after the daily follow-up message was generated. No model or separate scheduler here. */
/** Whether the hub took the day's list. */
export async function wakeDigest(date: string, count: number): Promise<boolean> {
  return publish({id:`digest:${date}`,type:"alert.digest",subject:`digest:${date}`,summary:`系统日报 ${date}`,detail:`${count} 项待跟进`,link:runsLink()});
}

/** Deletes hub-accepted agent event receipts queued before `before` (daily retention). */
export async function pruneAcceptedAgentEvents(before: Date): Promise<number> {
  const deleted = await sql`DELETE FROM settings WHERE key LIKE 'webhook.event.%' AND value->>'accepted' = 'true'
    AND (value->>'queuedAt')::timestamptz < ${before}`;
  return deleted.count;
}

/** Lists hub-accepted agent event receipts matching a subject prefix within [since, until). */
export async function listAcceptedAgentEvents(subjectPrefix: string, since: Date, until: Date): Promise<Array<{ event: { detail?: string }; queuedAt: string }>> {
  const rows = await sql<Array<{ value: { event: { detail?: string }; queuedAt: string } }>>`SELECT value FROM settings
    WHERE key LIKE 'webhook.event.%' AND value->>'accepted' = 'true'
      AND value->'event'->>'subject' LIKE ${`${subjectPrefix}%`}
      AND (value->>'queuedAt')::timestamptz >= ${since} AND (value->>'queuedAt')::timestamptz < ${until}`;
  return rows.map((r) => r.value);
}
