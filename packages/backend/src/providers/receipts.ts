// Paid requests (models, SocialData, Jina; historical Dajiala records retained) go through here.
//
// 1. A logical request has a stable key bound to task, input revision, provider, model, prompt and config.
// 2. Before calling, a placeholder row and an attempt row are persisted; budgets count attempts.
// 3. The raw response is saved before any business write; recovery reuses a received response.
// 4. A request whose outcome is unknown (timeout after sending, crash mid-flight) is not re-sent by the
//    caller. ops.recover releases it once after 30 minutes (operations/recover.ts), so a lost answer
//    costs at most one repeat; after that it waits for the admin. A primary handed to a backup stays
//    unknown for billing and is not automatically released or sent again.
import { newContentSince } from "../operations/new-content.ts";
import { parseRecoveryJob, recoveryGroup, RecoveryGroupRejected, type RecoveryGroupJob } from "../operations/recovery-group.ts";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { inBatches, sql, type Db } from "../db.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { shutdownSignal } from "../lib/shutdown.ts";

export const AUTO_RELEASE_NOTE = "自动放行：结果未知超过 30 分钟，未核对是否计费";

/** Whether receipt r has used its automatic release, including attempts recorded before the flag. */
export const alreadyAutoReleased = sql`EXISTS (SELECT 1 FROM receipt_attempts a WHERE a.receipt_id = r.id
  AND (a.auto_released OR a.error LIKE ${AUTO_RELEASE_NOTE + "%"}))`;

/** The text of a spent budget's error; with `%` for both parts it is the LIKE pattern that finds every saved one. */
export const budgetMessage = (service: string, window: string) => `Budget for ${service} exhausted (${window})`;

export class BudgetExceededError extends Error {
  readonly service: string;
  readonly retryAfterSeconds: number;
  constructor(service: string, window: string, retryAfterSeconds: number) {
    super(budgetMessage(service, window));
    this.service = service;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class ReceiptBusyError extends Error {}

export class ReceiptUnknownError extends Error {
  readonly receiptId: number;
  constructor(receiptId: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.receiptId = receiptId;
  }
}

/** Raised by a call when the provider clearly did not accept (and will not bill) the request. */
export class ProviderRejectedError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  readonly accessRefused: boolean;
  constructor(message: string, status: number | null, retryable: boolean, accessRefused = false) {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.accessRefused = accessRefused;
  }
}

// 2026-12-14: DashScope denied an active model once, then accepted the same input unchanged.
// Only this explicit rejection is safe to resend here. Keep the final failure a refusal, not an outage.
class DashScopeAccessDenied extends ProviderRejectedError {}
const ACCESS_RETRY_MS = [3_000, 10_000];
// An earlier worker during deploy must not parse the intermediate record as a terminal HTTP 403.
const ACCESS_RETRY_PENDING = "dashscope 403 AccessDenied.Unpurchased (retry scheduled)";
export const ACCESS_RETRIES_EXHAUSTED = "after access retries: ";
export const ACCESS_RETRY_INTERRUPTED = 'interrupted access retry: dashscope HTTP 403: {"code":"AccessDenied.Unpurchased"}';

/** Before announcing an interrupted retry, make the rejection visible to older workers too.
 * The next attempt may still be running, or carry the next denial itself. A transport error
 * does not settle access. One minute allows both backoffs and a normal receipt reservation. */
export async function settleInterruptedAccessRetries(now: number) {
  await sql`UPDATE receipt_attempts a SET error = ${ACCESS_RETRY_INTERRUPTED}
    WHERE service = 'dashscope' AND origin = 'live' AND status = 'failed' AND error = ${ACCESS_RETRY_PENDING}
      AND started_at > ${new Date(now - 3600_000)} AND finished_at < ${new Date(now - 60_000)}
      AND NOT EXISTS (SELECT 1 FROM receipt_attempts n WHERE n.receipt_id = a.receipt_id AND n.attempt = a.attempt + 1
        AND (n.status IN ('pending', 'received') OR n.error IN (${ACCESS_RETRY_PENDING}, ${ACCESS_RETRY_INTERRUPTED})
             OR n.error LIKE ${ACCESS_RETRIES_EXHAUSTED + "%"}))`;
}

/** Model calls are switched off (MODEL_CALLS_ENABLED=false), or the model has no address or key: nothing was sent. */
export class ModelUnavailableError extends Error {}

/** A received answer that cannot be used; rejectReceivedResponse lets a later attempt pay for a fresh one. */
export class ModelOutputError extends Error {
  readonly receiptId: number | null;
  constructor(message: string, receiptId: number | null = null) {
    super(message);
    this.receiptId = receiptId;
  }
}

/**
 * What a failed paid call says about the work that made it. Each caller keeps its own policy per kind:
 * - off: model calls are switched off or the model is not configured
 * - budget: the service's budget window is full (or set to 0); nothing was sent
 * - busy: the same request is in flight elsewhere; nothing was sent
 * - outage: the provider turned the request away for now (rate limit, server error, no connection), unbilled
 * - unknown: it may have been billed and is not sent again until released (operations/recover.ts)
 * - refused: the provider refused it; the same request would be refused again
 * - unusable: an answer came back that cannot be used
 * - other: anything else (the database, a bug)
 * A worker that is stopping is the worker's state, not the error's: callers that stop on it check shutdownSignal.
 */
export type FailureKind = "off" | "budget" | "busy" | "outage" | "unknown" | "refused" | "unusable" | "other";

export function failureKind(error: unknown): FailureKind {
  if (error instanceof ModelUnavailableError) return "off";
  if (error instanceof BudgetExceededError) return "budget";
  if (error instanceof ReceiptBusyError) return "busy";
  if (error instanceof ProviderRejectedError) return error.retryable ? "outage" : "refused";
  if (error instanceof ReceiptUnknownError) return "unknown";
  if (error instanceof ModelOutputError) return "unusable";
  return "other";
}

/** The receipt a failed call leaves to look at: its unusable answer, or the request whose outcome is unknown. */
export function failedReceiptId(error: unknown): number | null {
  return error instanceof ModelOutputError || error instanceof ReceiptUnknownError ? error.receiptId : null;
}

/**
 * A failure that ends a batch run without counting against its items: model calls switched off, a full
 * budget, an account refusal, the same request in flight, or the provider down for now.
 */
export function stopsBatchRun(error: unknown): boolean {
  return ["off", "budget", "busy", "outage"].includes(failureKind(error))
    || (error instanceof ProviderRejectedError && error.accessRefused);
}

/** The provider boundary accepts both OpenAI-compatible nested errors and flat provider errors. */
function rejectionDetail(body: string): { code: string; message: string } {
  let data: unknown;
  try { data = JSON.parse(body); } catch { return { code: "", message: body }; }
  if (!data || typeof data !== "object") return { code: "", message: body };
  const root = data as Record<string, unknown>;
  const error = root.error && typeof root.error === "object" ? root.error as Record<string, unknown> : root;
  return {
    code: typeof error.code === "string" || typeof error.code === "number" ? String(error.code) : typeof error.type === "string" ? error.type : "",
    message: typeof error.message === "string" ? error.message : typeof root.error === "string" ? root.error : body,
  };
}

// Codes from the vendors' references: https://help.aliyun.com/en/model-studio/error-code,
// https://docs.bigmodel.cn/cn/api/api-code, https://help.openai.com/en/articles/5955604-troubleshooting-api-rate-limits-and-429-errors,
// https://github.com/anomalyco/opencode/blob/8c173a8f3805d8e749d44311054b07e37a1b2ce1/packages/ai/src/provider-error.ts (GoUsageLimitError).
/** Account or spending refusals, shared by live requests and their saved alert evidence. */
export function providerAccessRefused(service: string, error: string): boolean {
  const http = /(?:^| )HTTP (\d{3})(?:: ?| )([\s\S]*)$/.exec(error);
  if (!http) return false;
  const status = Number(http[1]);
  if ([401, 402, 403].includes(status)) return true;
  if (status !== 429) return false;
  const { code, message } = rejectionDetail(http[2]!);
  if (["GoUsageLimitError", "FreeUsageLimitError", "CreditLimitExceeded", "credit_balance_exhausted", "organization_usage_limit_exceeded", "organization_spend_limit_exceeded", "project_spend_limit_exceeded"].includes(code)) return true;
  if (service === "zhipu" && ["1113", "1308", "1309", "1310", "1311", "1314", "1315", "1316", "1317", "1318", "1319", "1320", "1321"].includes(code)) return true;
  if (service === "dashscope") {
    if (["CommodityNotPurchased", "PrepaidBillOverdue", "PostpaidBillOverdue", "BudgetLimitExceeded"].includes(code)) return true;
    // AllocationQuota / insufficient_quota usually means TPM throttling here, not spent money.
    if (["Throttling.AllocationQuota", "insufficient_quota"].includes(code) && message.trim() === "Free allocated quota exceeded.") return true;
  }
  // A bare quota/limit/insufficient word is not evidence that buying capacity is required.
  return /\binsufficient (?:account |credit )?balance\b|\b(?:credit )?balance (?:is )?(?:exhausted|insufficient)\b|账户.*欠费|余额不足/i.test(message);
}

/**
 * A refusal that every later request would meet too: the account cannot pay or the plan is spent.
 * A 401/403 can be about one resource (a private post), and a 429 can be a TPM/RPM throttle, so neither
 * stops anything; the alert layer still reports them.
 */
export function providerSpendingRefused(service: string, error: string): boolean {
  const http = /(?:^| )HTTP (\d{3})(?:: ?| )([\s\S]*)$/.exec(error);
  if (!http) return false;
  const status = Number(http[1]);
  if (status === 402) return true;
  if (status !== 429) return false;
  return providerAccessRefused(service, error);
}

/**
 * A provider's safety or content-inspection filter declined this input or output (Zhipu 1301,
 * DashScope DataInspectionFailed, DeepSeek Content Exists Risk, OpenAI-compatible content_filter).
 */
export function providerContentRefused(error: unknown): boolean {
  return failureKind(error) === "refused"
    && /contentFilter|"1301"|DataInspectionFailed|data_inspection_failed|content_filter|Content Exists Risk/i.test((error as Error).message);
}

/** A temporary rate limit can pass; account/spending refusals need access restored first. */
export function assertAccepted(service: string, status: number, body: string): void {
  if (status >= 200 && status < 300) return;
  const { code, message } = rejectionDetail(body);
  // Keep the structured code before truncating verbose text, so saved evidence classifies the same way.
  const detail = code ? JSON.stringify({ code, message: message.slice(0, 500) }) : body.slice(0, 500);
  const error = `${service} HTTP ${status}: ${detail}`;
  if (service === "dashscope" && status === 403 && code === "AccessDenied.Unpurchased") {
    throw new DashScopeAccessDenied(error, status, false, true);
  }
  const accessRefused = providerAccessRefused(service, error);
  throw new ProviderRejectedError(error, status, status >= 500 || (status === 429 && !accessRefused), accessRefused);
}

export interface CallOutcome {
  response: unknown;
  requestId?: string | null;
  usage?: Record<string, unknown> | null;
  cost?: { amount: number; currency: string; basis: "actual" | "estimated" } | null;
}

export interface ReceiptRequest {
  recovery?: RecoveryGroupJob;
  service: string;
  model?: string | null;
  purpose: string;
  subject?: string | null;
  /** Everything that determines the output. Hashed into the logical key; only a redacted summary is stored. */
  identity: unknown;
  /** Stored for diagnosis; must not contain secrets. */
  requestSummary?: Record<string, unknown>;
  /** Distinguishes an explicit re-run (e.g. admin "re-evaluate") from recovery of the same request. */
  attemptTag?: string;
  /** A backup request continues this logical request without resending its unknown primary (marked on the primary). */
  fallbackFor?: string;
  /** An overall caller deadline also bounds the wait between rejected attempts. */
  deadline?: AbortSignal;
}

export interface ReceiptResult {
  receiptId: number;
  response: unknown;
  reused: boolean;
}

const PENDING_STALE_MS = 10 * 60 * 1000;
const ARCHIVED_COLLECTION_RESPONSE = { _archived: true } as const;

export class ReceiptArchivedError extends Error {
  readonly receiptId: number;
  constructor(receiptId: number) {
    super(`Receipt ${receiptId} is settled and its time-windowed collection payload was archived; pass a fresh attemptTag to pay again`);
    this.receiptId = receiptId;
  }
}

export function isArchivedReceiptResponse(value: unknown): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && (value as { _archived?: unknown })._archived === true;
}

export function logicalKeyFor(req: ReceiptRequest): string {
  const identity = sha256(stableJson(req.identity));
  return [req.service, req.purpose, req.model ?? "-", identity, req.attemptTag ?? "0"].join(":");
}

export async function receiptState(req: ReceiptRequest): Promise<string | null> {
  const [row] = await sql<{ status: string }[]>`SELECT status FROM receipts WHERE logical_key = ${logicalKeyFor(req)}`;
  return row?.status ?? null;
}

interface ReceiptRow {
  id: number;
  status: string;
  response: unknown;
  created_at: Date;
  updated_at: Date;
}

const GROUPING_PURPOSES = ["group_gray", "selection_value", "independent_echo"];

/** Check all grouping purposes for this input, including older logical keys and subjects with suffixes. */
export async function checkRecoveryReceipts(db: Db, job: RecoveryGroupJob) {
  const subject = `article:${job.articleId}`;
  const [conflict] = await db`
    SELECT FROM receipts WHERE purpose = ANY(${GROUPING_PURPOSES}::text[])
      AND (receipts.subject = ${subject} OR starts_with(receipts.subject, ${subject + ":"}))
      AND (created_at >= ${recoveryGroup!.startedAt}::timestamptz
        AND request->'recovery' = ${db.json(job)} AND status IN ('received', 'completed')) IS NOT TRUE
    LIMIT 1`;
  if (conflict) throw new RecoveryGroupRejected("prior or unsettled grouping receipt");
}

async function admitRecoveryRequest(tx: Db, req: ReceiptRequest, key: string) {
  const job = parseRecoveryJob(req.recovery);
  const batch = recoveryGroup!;
  const subject = `article:${job.articleId}`;
  if (!GROUPING_PURPOSES.includes(req.purpose) || req.fallbackFor
    || !(req.subject === subject || req.subject?.startsWith(subject + ":"))) {
    throw new RecoveryGroupRejected("unexpected grouping request");
  }
  await tx`SELECT pg_advisory_xact_lock(hashtext(${batch.key}))`;
  await checkRecoveryReceipts(tx, job);
  const [conflict] = await tx`
    SELECT FROM receipts WHERE
      (logical_key = ${key} AND (request->'recovery' = ${tx.json(job)}
        AND created_at >= ${batch.startedAt}::timestamptz AND subject = ${req.subject}) IS NOT TRUE)
      OR (subject = ${req.subject} AND purpose = ${req.purpose} AND logical_key <> ${key})
    LIMIT 1`;
  if (conflict) throw new RecoveryGroupRejected("grouping request key conflict");
}

async function recoveryRequestBudget(tx: Db, service: string) {
  const batch = recoveryGroup!;
  const [allowed] = await tx`
    SELECT FROM budgets WHERE service = ${service}
      AND (SELECT count(*) FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
        WHERE r.request->'recovery'->>'batch' = ${batch.batch}) < ${batch.maxModelCalls}`;
  if (!allowed) throw new RecoveryGroupRejected("grouping call budget unavailable");
}

/** How long a provider's access/billing refusal stops new calls to it. */
export const PROVIDER_STOP_SECONDS = 900;
/** The stop is a state, not a finding: the refused-provider alert (operations/alerts.ts) stays open until a
 * newer successful call, so the stop expiring never reads as a recovery. Like that alert it is per model:
 * a quota can be one model's (dashscope's free quota), and the service's other models stay callable. */
export const providerStopKey = (service: string, model?: string | null) => `provider.stop.${service}${model == null ? "" : `:${encodeURIComponent(model)}`}`;

const NON_CHAT_SERVICES = new Set(["jina", "socialdata", "dajiala"]);

/**
 * Compacts non-eval chat-completion payloads in memory before Tx 2 writes receipts.response,
 * stripping reasoning traces and redundant envelope fields so TOAST chunks are never written
 * only to be overwritten on completeReceipt().
 */
function slimChatResponseForStorage(req: Pick<ReceiptRequest, "service" | "purpose">, response: unknown): unknown {
  if (req.purpose.startsWith("eval_") || req.purpose === "embedding" || NON_CHAT_SERVICES.has(req.service)) return response;
  if (!response || typeof response !== "object" || Array.isArray(response)) return response;
  const obj = response as Record<string, unknown>;
  if (obj._slimmed === true || !Array.isArray(obj.choices)) return response;
  const first = obj.choices[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return response;
  const firstObj = first as Record<string, unknown>;
  const msg = firstObj.message;
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return response;
  const content = (msg as Record<string, unknown>).content;
  if (typeof content !== "string") return response;
  const choice: Record<string, unknown> = { message: { content } };
  if (typeof firstObj.finish_reason === "string") choice.finish_reason = firstObj.finish_reason;
  const slimmed: Record<string, unknown> = { choices: [choice] };
  if (obj.usage !== undefined && obj.usage !== null) slimmed.usage = obj.usage;
  slimmed._slimmed = true;
  return slimmed;
}

/** Record the stop an access refusal implies; refusedAt is on the database's clock, like the attempts' started_at. */
async function stopForRefusal(tx: Db, key: string): Promise<void> {
  const until = new Date(Date.now() + PROVIDER_STOP_SECONDS * 1000).toISOString();
  await tx`INSERT INTO settings (key, value, updated_by) VALUES (${key}, jsonb_build_object('until', ${until}::text, 'refusedAt', now()), 'receipts')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

/** An answer to a call sent after the refusal proves access is back; one already in flight may have had the last of the quota. */
async function clearStop(tx: Db, key: string, attemptId: number): Promise<void> {
  await tx`DELETE FROM settings WHERE key = ${key}
           AND coalesce((value->>'refusedAt')::timestamptz, 'epoch') < (SELECT started_at FROM receipt_attempts WHERE id = ${attemptId})`;
}

/** Checks provider stop cooldown and rolling budgets in one round-trip; returns whether a stop row exists in settings. */
async function checkBudget(tx: Db, service: string, model?: string | null): Promise<boolean> {
  // A model that refused on access or billing is not called again until its stop runs out: one refused
  // request per cooldown, not one per article. Requests already in flight cannot be stopped.
  const stopKey = providerStopKey(service, model);
  const [state] = await tx<{
    stop: { until?: string } | null;
    budget: { per_minute: number; per_hour: number; per_day: number } | null;
  }[]>`
    SELECT
      (SELECT value FROM settings WHERE key = ${stopKey}) AS stop,
      (SELECT jsonb_build_object('per_minute', per_minute, 'per_hour', per_hour, 'per_day', per_day)
       FROM budgets WHERE service = ${service}) AS budget`;
  const stop = state?.stop ?? null;
  const until = Date.parse(stop?.until ?? "");
  if (Number.isFinite(until) && until > Date.now()) {
    throw new BudgetExceededError(service, "provider", Math.ceil((until - Date.now()) / 1000));
  }
  const budget = state?.budget ?? null;
  if (!budget) return stop !== null; // default rows come with the migrations; a service an operator removed is unlimited
  if (budget.per_minute <= 0 || budget.per_hour <= 0 || budget.per_day <= 0) {
    throw new BudgetExceededError(service, "stopped", 3600);
  }
  // Every request sent counts, retries of the same logical request included.
  // Bound the backward index-only scan on (service, origin, started_at) by per_day.
  const [counts] = await tx<{ minute: number; hour: number; day: number }[]>`
    SELECT
      count(*) FILTER (WHERE started_at > now() - interval '1 minute') AS minute,
      count(*) FILTER (WHERE started_at > now() - interval '1 hour') AS hour,
      count(*) AS day
    FROM (
      SELECT started_at FROM receipt_attempts
      WHERE service = ${service} AND origin = 'live' AND started_at > now() - interval '1 day'
      ORDER BY started_at DESC
      LIMIT ${budget.per_day}
    ) recent`;
  const c = counts!;
  if (c.minute >= budget.per_minute) throw new BudgetExceededError(service, "minute", 60);
  if (c.hour >= budget.per_hour) throw new BudgetExceededError(service, "hour", 600);
  if (c.day >= budget.per_day) throw new BudgetExceededError(service, "day", 3600);
  return stop !== null;
}

/**
 * Runs a paid request at most once per logical key and returns its raw response.
 * A caller persisting business results completes the receipt in the same transaction.
 */
export async function paidRequest(req: ReceiptRequest, call: () => Promise<CallOutcome>, beforeRequest?: (tx: Db) => Promise<void>): Promise<ReceiptResult> {
  return paidAttempt(req, call, beforeRequest, 0);
}

async function paidAttempt(
  req: ReceiptRequest, call: () => Promise<CallOutcome>, beforeRequest: ((tx: Db) => Promise<void>) | undefined, retry: number,
): Promise<ReceiptResult> {
  const logicalKey = logicalKeyFor(req);

  const [saved] = req.recovery ? [] : await sql<Pick<ReceiptRow, "id" | "response">[]>`SELECT id, response FROM receipts
    WHERE logical_key = ${logicalKey} AND status IN ('received', 'completed')`;
  if (saved) {
    const payload = saved.response;
    const isObject = payload !== null && typeof payload === "object";
    // completeReceipt removes data after storing the vectors. Coordinate their re-read under the service lock.
    const missingVectors = req.purpose === "embedding" && !(isObject && "data" in payload);
    const pruned = isObject && "pruned" in payload;
    if (!missingVectors && !pruned && !isArchivedReceiptResponse(payload)) {
      return { receiptId: saved.id, response: payload, reused: true };
    }
  }

  const claimed = await sql.begin(async (tx) => {
    if (req.recovery) await admitRecoveryRequest(tx, req, logicalKey);
    if (newContentSince && req.subject) {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`recovery:${req.purpose}:${req.subject}`}))`;
      const [possibleDuplicate] = await tx<ReceiptRow[]>`
        SELECT id, status FROM receipts WHERE subject = ${req.subject} AND purpose = ${req.purpose}
          AND logical_key <> ${logicalKey} AND status IN ('pending', 'unknown') ORDER BY id LIMIT 1`;
      if (possibleDuplicate?.status === "unknown") return { kind: "unknown" as const, row: possibleDuplicate };
      if (possibleDuplicate) return { kind: "busy" as const, row: possibleDuplicate };
    }
    // Serialise budget checks per service so concurrent workers cannot overshoot.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"budget:" + req.service}))`;
    const [existing] = await tx<ReceiptRow[]>`
      SELECT id, status, response, created_at, updated_at FROM receipts WHERE logical_key = ${logicalKey} FOR UPDATE`;
    if (existing?.status === "completed" && isArchivedReceiptResponse(existing.response)) {
      return { kind: "archived" as const, row: existing };
    }
    if (existing?.status === "received" || existing?.status === "completed") return { kind: "reuse" as const, row: existing };
    // Finish business writes from saved answers during shutdown, but never reserve or send the
    // next paid page/batch. An answer already in flight still saves below, without this check.
    shutdownSignal.signal.throwIfAborted();
    if (existing) {
      if (existing.status === "pending") {
        if (Date.now() - existing.updated_at.getTime() < PENDING_STALE_MS) return { kind: "busy" as const, row: existing };
        if (!newContentSince || existing.created_at >= newContentSince) {
          await markUnknown(tx, existing.id, "placeholder went stale without a recorded result");
        }
        return { kind: "unknown" as const, row: existing };
      }
      if (existing.status === "unknown") return { kind: "unknown" as const, row: existing };
      if (newContentSince) {
        throw new ModelUnavailableError(`Repeat paid attempts for receipt ${existing.id} are paused during new-content recovery`);
      }
      // failed: the provider did not take the request, or its answer was unusable; a new attempt is allowed.
      const hasStopRow = await checkBudget(tx, req.service, req.model);
      await beforeRequest?.(tx);
      const [r] = await tx<{ attempts: number }[]>`
        UPDATE receipts SET status = 'pending', attempts = attempts + 1, error = NULL, updated_at = now() WHERE id = ${existing.id} RETURNING attempts`;
      const attemptId = await startAttempt(tx, existing.id, r!.attempts, req);
      req.deadline?.throwIfAborted(); // rolls back the reservation if admission outlasted the wait
      return { kind: "call" as const, id: existing.id, attemptId, hasStopRow };
    }
    if (req.recovery) await recoveryRequestBudget(tx, req.service);
    const hasStopRow = await checkBudget(tx, req.service, req.model);
    await beforeRequest?.(tx);
    const [row] = await tx<{ id: number }[]>`
      INSERT INTO receipts (logical_key, service, model, purpose, subject, status, request, attempts)
      VALUES (${logicalKey}, ${req.service}, ${req.model ?? null}, ${req.purpose}, ${req.subject ?? null}, 'pending',
              ${tx.json({ ...req.requestSummary, ...(req.recovery ? { recovery: req.recovery } : {}) } as never)}, 1)
      RETURNING id`;
    if (req.fallbackFor) {
      await tx`UPDATE receipts SET request = request || ${tx.json({ fallbackReceiptId: row!.id })}
               WHERE logical_key = ${req.fallbackFor}`;
    }
    const attemptId = await startAttempt(tx, row!.id, 1, req);
    return { kind: "call" as const, id: row!.id, attemptId, hasStopRow };
  });

  if (claimed.kind === "archived") throw new ReceiptArchivedError(claimed.row.id);
  if (claimed.kind === "reuse") return { receiptId: claimed.row.id, response: claimed.row.response, reused: true };
  if (claimed.kind === "busy") throw new ReceiptBusyError(`Receipt ${claimed.row.id} is in flight`);
  if (claimed.kind === "unknown") {
    throw new ReceiptUnknownError(claimed.row.id, `Receipt ${claimed.row.id} has an unknown outcome${newContentSince ? "; automatic release is disabled" : "; it is released once automatically, then from the admin"}`);
  }

  const { id: receiptId, attemptId, hasStopRow } = claimed;
  if (retry && req.deadline?.aborted) {
    // The deadline expired during COMMIT. No dispatch occurred, so return only our unused reservation.
    await sql.begin(async tx => {
      const [row] = await tx`UPDATE receipts SET status='failed', attempts=attempts-1, error=${ACCESS_RETRY_INTERRUPTED}, updated_at=now()
        WHERE id=${receiptId} AND status='pending' AND attempts=(SELECT attempt FROM receipt_attempts WHERE id=${attemptId} AND status='pending')
        RETURNING id`;
      if (row) await tx`DELETE FROM receipt_attempts WHERE id=${attemptId}`;
    });
    req.deadline.throwIfAborted();
  }
  const started = performance.now();
  let outcome: CallOutcome;
  try {
    outcome = await call();
  } catch (error) {
    // The same classification the alert layer uses, narrowed to what no later request can avoid: an
    // account/spending refusal (not a throttle or a private resource) also stops new calls to the service.
    const delay = !newContentSince && error instanceof DashScopeAccessDenied ? ACCESS_RETRY_MS[retry] : undefined;
    const spendingRefused = error instanceof ProviderRejectedError && providerSpendingRefused(req.service, error.message);
    const rejected = error instanceof ProviderRejectedError && !(newContentSince && (error.status ?? 0) >= 500);
    const status = rejected ? "failed" : "unknown";
    // "unknown": the request may have reached the provider (timeout, reset): do not re-send automatically.
    const message = (error instanceof ProviderRejectedError ? error.message : String(error)).slice(0, 2000);
    const attemptError = error instanceof DashScopeAccessDenied
      ? (delay === undefined ? ACCESS_RETRIES_EXHAUSTED + message : ACCESS_RETRY_PENDING) : message;
    await sql.begin(async (tx) => {
      await tx`UPDATE receipts SET status = ${status}, error = ${message}, updated_at = now() WHERE id = ${receiptId}`;
      await tx`UPDATE receipt_attempts SET status = ${status}, error = ${attemptError}, latency_ms = ${Math.round(performance.now() - started)}, finished_at = now() WHERE id = ${attemptId}`;
      if (spendingRefused) await stopForRefusal(tx, providerStopKey(req.service, req.model));
    });
    if (delay !== undefined) {
      // Release the transaction before sleeping. Reclaim the same key, checking reuse and budget again.
      const signal = req.deadline ? AbortSignal.any([shutdownSignal.signal, req.deadline]) : shutdownSignal.signal;
      await sleep(delay, undefined, { signal });
      // The feedback caller can forward on time even if admission waits behind another transaction.
      // The same deadline above prevents the waiting retry from ever dispatching after expiry.
      const next = paidAttempt(req, call, beforeRequest, retry + 1);
      if (!req.deadline) return next;
      const deadline = req.deadline;
      return Promise.race([next, once(deadline, "abort").then(() => { throw deadline.reason; })]);
    }
    // The first transport failure needs the same durable identity as a later unknown-result retry.
    if (status === "unknown") throw new ReceiptUnknownError(receiptId, message, { cause: error });
    throw error;
  }

  const storedResponse = slimChatResponseForStorage(req, outcome.response ?? null);
  await sql.begin(async (tx) => {
    await tx`
      UPDATE receipts SET
        status = 'received',
        response = ${tx.json(storedResponse as never)},
        request_id = ${outcome.requestId ?? null},
        usage = ${outcome.usage ? tx.json(outcome.usage as never) : null},
        cost = ${outcome.cost?.amount ?? null},
        currency = ${outcome.cost?.currency ?? null},
        cost_basis = ${outcome.cost?.basis ?? null},
        received_at = now(),
        updated_at = now()
      WHERE id = ${receiptId}`;
    await tx`
      UPDATE receipt_attempts SET
        status = 'received', request_id = ${outcome.requestId ?? null}, usage = ${outcome.usage ? tx.json(outcome.usage as never) : null},
        cost = ${outcome.cost?.amount ?? null}, currency = ${outcome.cost?.currency ?? null}, cost_basis = ${outcome.cost?.basis ?? null},
        latency_ms = ${Math.round(performance.now() - started)}, finished_at = now()
      WHERE id = ${attemptId}`;
    // A real answer is the only proof that access is back; only touch settings when Tx 1 observed a stop row.
    if (hasStopRow) await clearStop(tx, providerStopKey(req.service, req.model), attemptId);
  });
  return { receiptId, response: storedResponse, reused: false };
}

async function startAttempt(tx: Db, receiptId: number, attempt: number, req: ReceiptRequest): Promise<number> {
  const [row] = await tx<{ id: number }[]>`
    INSERT INTO receipt_attempts (receipt_id, attempt, service, model, status) VALUES (${receiptId}, ${attempt}, ${req.service}, ${req.model ?? null}, 'pending')
    RETURNING id`;
  return row!.id;
}

async function markUnknown(tx: Db, receiptId: number, reason: string) {
  await tx`UPDATE receipts SET status = 'unknown', error = ${reason}, updated_at = now() WHERE id = ${receiptId}`;
  await tx`UPDATE receipt_attempts SET status = 'unknown', error = ${reason}, finished_at = now() WHERE receipt_id = ${receiptId} AND status = 'pending'`;
}

/**
 * Placeholders left behind by a process that stopped mid-request (crash, kill) become "unknown", so
 * they are released like any other unknown outcome even when nothing retries them.
 */
export async function markStalePendingReceipts(): Promise<number> {
  const reason = "placeholder went stale without a recorded result";
  return sql.begin(async (tx) => {
    // Recheck status and age when the row lock is acquired: a response may commit while we wait.
    const stale = await tx<{ id: number }[]>`
      UPDATE receipts SET status = 'unknown', error = ${reason}, updated_at = now()
      WHERE status = 'pending' AND updated_at < ${new Date(Date.now() - PENDING_STALE_MS)}
        AND (${newContentSince}::timestamptz IS NULL OR created_at >= ${newContentSince}) RETURNING id`;
    if (stale.length) {
      await tx`UPDATE receipt_attempts SET status = 'unknown', error = ${reason}, finished_at = now()
               WHERE receipt_id IN ${tx(stale.map((r) => r.id))} AND status = 'pending'`;
    }
    return stale.length;
  });
}

/**
 * An unknown receipt that still has to be released (by ops.recover once, then by an operator:
 * operations/recover.ts). A primary its backup continued stays unknown for billing only.
 */
export function awaitingRelease(receipt: ReturnType<typeof sql> = sql`receipts`) {
  return sql`(${receipt}.status = 'unknown' AND ${receipt}.request->>'fallbackReceiptId' IS NULL)`;
}

/**
 * Releases an unknown receipt: marked failed, so the next attempt of its request calls again (who
 * releases and when: operations/recover.ts). Null when the receipt is not, or no longer, unknown.
 */
export async function releaseUnknownReceipt(db: Db, id: number, error: string, opts: { autoReleased?: boolean } = {}): Promise<{ subject: string | null; purpose: string } | null> {
  const [released] = await db<{ subject: string | null; purpose: string }[]>`
    UPDATE receipts SET status = 'failed', error = ${error}, updated_at = now() WHERE id = ${id} AND status = 'unknown' RETURNING subject, purpose`;
  if (released) {
    await db`UPDATE receipt_attempts SET status = 'failed', error = ${error}, auto_released = ${opts.autoReleased === true}
             WHERE receipt_id = ${id} AND status = 'unknown'`;
  }
  return released ?? null;
}

/** Compact chat-completion response keeping only what zero-cost replay needs: content, finish_reason, usage. */
function slimChatResponseSql(db: Db) {
  return db`jsonb_strip_nulls(jsonb_build_object(
    'choices', jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'message', jsonb_build_object('content', response #>> '{choices,0,message,content}'),
      'finish_reason', response #>> '{choices,0,finish_reason}'
    ))),
    'usage', response -> 'usage',
    '_slimmed', true
  ))`;
}

/** Non-eval chat completions whose response carries a choices[0].message.content payload not yet slimmed. */
function slimmableChatWhere(db: Db) {
  return db`NOT starts_with(purpose, 'eval_') AND purpose <> 'embedding'
    AND service NOT IN ('jina', 'socialdata', 'dajiala')
    AND jsonb_typeof(response -> 'choices') = 'array'
    AND response #>> '{choices,0,message,content}' IS NOT NULL
    AND NOT (response @> '{"_slimmed":true}'::jsonb)`;
}

/**
 * Marks a receipt completed after its business write succeeds.
 * - `storedElsewhere`: drops a top-level field now persisted in business tables (embeddings: `data`).
 * - Non-eval chat completions immediately strip reasoning traces and redundant provider envelope metadata,
 *   keeping `choices[0].message.content`, `finish_reason`, `usage` and all billing/attempt ledger columns
 *   intact so zero-cost reruns continue to work without accumulating TOAST bloat.
 */
export async function completeReceipt(db: Db, receiptId: number, storedElsewhere?: string): Promise<void> {
  if (storedElsewhere) {
    await db`UPDATE receipts SET status = 'completed', completed_at = coalesce(completed_at, now()), updated_at = now(),
      response = response - ${storedElsewhere}::text WHERE id = ${receiptId}
        AND (${newContentSince}::timestamptz IS NULL OR created_at >= ${newContentSince})`;
    return;
  }
  await db`UPDATE receipts SET status = 'completed', completed_at = coalesce(completed_at, now()), updated_at = now(),
    response = CASE WHEN ${slimmableChatWhere(db)} THEN ${slimChatResponseSql(db)} ELSE response END
    WHERE id = ${receiptId} AND (${newContentSince}::timestamptz IS NULL OR created_at >= ${newContentSince})`;
}

/** Marks a received response that could not be used (e.g. unparsable) so a fresh attempt can be made. */
export async function rejectReceivedResponse(receiptId: number, reason: string): Promise<void> {
  await sql`UPDATE receipts SET status = 'failed', error = ${reason.slice(0, 2000)}, updated_at = now()
    WHERE id = ${receiptId} AND (${newContentSince}::timestamptz IS NULL OR created_at >= ${newContentSince})`;
}

/**
 * Compacts bulky provider responses on settled receipts without ever causing a historical rerun to pay twice:
 * 1. Archive completed Jina reads and time-windowed collection feeds older than `collectionBefore` (defaults
 *    to `before`). Only known collection purposes can be settled while still received, so other consumers
 *    can pick up their original response.
 * 2. Settled chat-completion receipts older than `before` (legacy rows not slimmed at `completeReceipt`)
 *    strip reasoning traces and provider envelope fields while keeping `choices[0].message.content`,
 *    `finish_reason` and `usage` intact, so un-tagged reruns continue to reuse the paid answer at zero cost.
 */
export async function pruneCompletedReceiptResponses(
  before: Date,
  opts: { collectionBefore?: Date } = {},
): Promise<number> {
  const collectionBefore = opts.collectionBefore ?? before;
  const archivedCollections = await inBatches(1000, limit => sql`
    UPDATE receipts SET response = ${sql.json(ARCHIVED_COLLECTION_RESPONSE)},
      status = 'completed', completed_at = coalesce(completed_at, received_at, updated_at)
    WHERE id IN (
      SELECT id FROM receipts WHERE (
        (status = 'completed' AND coalesce(completed_at, created_at) < ${collectionBefore})
        OR (status = 'received' AND coalesce(received_at, updated_at) < ${collectionBefore}
          AND (service <> 'jina' OR purpose IN ('source_listing', 'source_detail', 'body_fallback')))
      ) AND (service = 'jina'
        OR (service = 'socialdata' AND purpose IN ('source_fetch', 'x_rename_check', 'monitor.scan', 'monitor.lookback'))
        OR (service = 'dajiala' AND purpose = 'mp_history'))
        AND NOT starts_with(purpose, 'eval_')
        AND response IS NOT NULL AND NOT (response @> '{"_archived":true}'::jsonb)
      LIMIT ${limit} FOR UPDATE)`);
  const slimmedChats = await inBatches(1000, limit => sql`
    UPDATE receipts
    SET response = ${slimChatResponseSql(sql)}
    WHERE id IN (SELECT id FROM receipts
      WHERE status = 'completed' AND coalesce(completed_at, created_at) < ${before}
        AND ${slimmableChatWhere(sql)}
      LIMIT ${limit} FOR UPDATE)`);
  return archivedCollections + slimmedChats;
}
