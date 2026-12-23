// Content-group deliveries (Feishu and DingTalk custom-bot webhooks), such as the cards of selected items.
// One row per target and dedupe key, so nothing is pushed twice; an outcome we cannot know
// ("unknown") is never retried automatically; content older than a target's enabled_at is never
// back-filled. Each channel has its own safety valve (FEISHU_/DINGTALK_CONTENT_PUSH_ENABLED): off,
// deliveries are recorded as skipped and nothing leaves the process.
import { z } from "zod";
import { audit, Conflict } from "../audit.ts";
import { config, credential } from "../config.ts";
import { inBatches, sql } from "../db.ts";
import { postWebhook } from "./feishu.ts";
import { postDingtalk } from "./dingtalk.ts";
import { selectedContent } from "./selected-content.ts";

export const FEISHU_REPORT_TARGET = "feishu-reports";

export interface DeliveryRequest {
  /** "selected" for the engine's cards; a module's deliveries carry its own kind. */
  subjectKind: string;
  subjectId: string;
  dedupeKey: string;
  /** Other identities that stand for this one (an event's merged events that day): a target holding a delivery under one of them is not sent this one. */
  heldBy?: string[];
  /** The same on earlier days: only a card that reached the target, or may have, still counts; one that failed told it nothing. */
  toldBy?: string[];
  /** When the underlying content appeared; older than a target's enabled_at means skip. */
  contentAt: Date;
  card: unknown;
  /** The same content as DingTalk markdown; a dingtalk_webhook target without one records a skip. */
  dingtalk?: unknown;
  /** A follow-up may only belong to one of the content groups. */
  targetKey?: string;
  /**
   * Other subjects that stand for the same news (the other reports of the fact): a target that was
   * already sent one of them, may have been, or holds one that failed and may still be sent by hand,
   * is not sent this one.
   */
  siblings?: string[];
}

interface Target {
  key: string;
  kind: "feishu_webhook" | "dingtalk_webhook" | "feishu_chat" | "log";
  enabled_at: Date | null;
  config_ref: string | null;
}

/** Each channel has its own safety valve; a target of a channel whose valve is off records skips. */
export function pushEnabled(kind: string): boolean {
  return kind === "feishu_webhook" ? config.feishuContentPushEnabled
    : kind === "dingtalk_webhook" ? config.dingtalkContentPushEnabled : false;
}

/** Default content targets; they start disabled and are switched on in production only. */
export async function ensureContentTargets() {
  await sql`
    INSERT INTO notify_targets (key, purpose, kind, enabled, config_ref, note) VALUES
      ('feishu-content-main', 'content', 'feishu_webhook', false, 'FEISHU_PUSH_WEBHOOK_URL', '飞书内容主群'),
      ('feishu-content-mirror', 'content', 'feishu_webhook', false, 'FEISHU_PUSH_MIRROR_WEBHOOK_URL', '飞书内容镜像群'),
      (${FEISHU_REPORT_TARGET}, 'content', 'feishu_webhook', false, 'FEISHU_REPORT_WEBHOOK_URL', '飞书日报、周报、月报'),
      ('dingtalk-content-main', 'content', 'dingtalk_webhook', false, 'DINGTALK_PUSH_WEBHOOK_URL', '钉钉内容群')
    ON CONFLICT (key) DO NOTHING`;
}

/** The acknowledgement and stored outcome follow the same rules for first sends and recovery. */
async function sendDelivery(id: number, kind: string, url: string, message: unknown): Promise<{ status: string }> {
  let result: Awaited<ReturnType<typeof postWebhook>>;
  try {
    result = await (kind === "dingtalk_webhook" ? postDingtalk : postWebhook)(url, message);
  } catch (error) {
    // A timeout or lost connection may still have delivered. Never retry it automatically.
    result = { status: "unknown", body: String(error).slice(0, 500) };
  }
  await sql`UPDATE deliveries SET status = ${result.status}, response = ${result.body},
    sent_at = ${result.status === "sent" ? new Date() : null}, updated_at = now() WHERE id = ${id}`;
  return { status: result.status };
}

export async function deliverContent(req: DeliveryRequest): Promise<Array<{ target: string; status: string }>> {
  // A selected article may acquire a different fact after correction. Its own previous delivery
  // still counts, even when the dedupe key changes, whatever became of it: a drop is final too.
  // A sibling's counts while it was sent, may have been, or failed and may still be sent by hand.
  // Other kinds of push keep their own keys.
  const own = req.subjectKind === "selected" ? [req.subjectId] : [];
  const siblings = req.siblings ?? [];
  const targets = await sql<{ key: string; kind: string }[]>`SELECT key, kind FROM notify_targets WHERE purpose = 'content' AND enabled
    AND (key = ${FEISHU_REPORT_TARGET}) = ${req.subjectKind === "report"}
    AND (${req.targetKey ?? null}::text IS NULL OR key = ${req.targetKey ?? null}) ORDER BY key`;
  const results: Array<{ target: string; status: string }> = [];
  for (const target of targets) {
    // The preceding target can take seconds to answer. Re-read before each send so a withdrawal,
    // silence or correction reaches mirrors as well as the first group.
    const current = req.subjectKind === "selected" ? await selectedContent(req.subjectId) : null;
    if (current && current.status !== "ready") break;
    const card = current?.card ?? req.card;
    const dingtalk = current?.dingtalk ?? req.dingtalk;
    const message = target.kind === "dingtalk_webhook" ? dingtalk : card;
    const claim = await sql.begin(async (tx) => {
      // Reserve a target in a short transaction: concurrent siblings must see each other's pending
      // delivery, even before either network request starts. No lock is held while sending.
      const [t] = await tx<Target[]>`SELECT key, kind, enabled_at, config_ref FROM notify_targets
        WHERE key = ${target.key} AND purpose = 'content' AND enabled FOR UPDATE`;
      if (!t || (t.enabled_at && req.contentAt < t.enabled_at)) return null;
      if (own.length || siblings.length) {
        const [told] = await tx`SELECT 1 FROM deliveries WHERE target_key = ${t.key} AND subject_kind = ${req.subjectKind}
          AND (subject_id = ANY(${own}::text[])
            OR (subject_id = ANY(${siblings}::text[]) AND status IN ('pending', 'sent', 'unknown', 'sending', 'failed'))) LIMIT 1`;
        if (told) return null;
      }
      if (req.heldBy?.length || req.toldBy?.length) {
        const [held] = await tx`SELECT 1 FROM deliveries WHERE target_key = ${t.key} AND (dedupe_key = ANY(${req.heldBy ?? []}::text[])
          OR (dedupe_key = ANY(${req.toldBy ?? []}::text[]) AND status IN ('pending', 'sent', 'unknown', 'sending'))) LIMIT 1`;
        if (held) return null;
      }
      const [row] = await tx<{ id: number }[]>`
        INSERT INTO deliveries (target_key, subject_kind, subject_id, dedupe_key, status, payload)
        VALUES (${t.key}, ${req.subjectKind}, ${req.subjectId}, ${req.dedupeKey}, 'pending', ${message === undefined ? null : tx.json(message as never)})
        ON CONFLICT (target_key, dedupe_key) DO NOTHING RETURNING id`;
      return row ? { id: row.id, target: t } : null;
    });
    if (!claim) continue;
    const { id, target: t } = claim;
    if (!pushEnabled(t.kind)) {
      await sql`UPDATE deliveries SET status = 'skipped', response = 'content push disabled', updated_at = now() WHERE id = ${id}`;
      results.push({ target: t.key, status: "skipped" });
      continue;
    }
    if (!message) {
      await sql`UPDATE deliveries SET status = 'skipped', response = 'no message for this channel', updated_at = now() WHERE id = ${id}`;
      results.push({ target: t.key, status: "skipped" });
      continue;
    }
    const url = t.config_ref ? credential("integrations", t.config_ref) : undefined;
    if (!url) {
      await sql`UPDATE deliveries SET status = 'failed', response = 'webhook not configured', updated_at = now() WHERE id = ${id}`;
      results.push({ target: t.key, status: "failed" });
      continue;
    }
    await sql`UPDATE deliveries SET status = 'sending', attempts = attempts + 1, updated_at = now() WHERE id = ${id}`;
    results.push({ target: t.key, ...(await sendDelivery(id, t.kind, url, message)) });
  }
  return results;
}

/**
 * Sends a stored delivery again after an operator checked the group and found it missing. Only
 * for deliveries in doubt or definitely failed; the safety valve still applies.
 */
export async function resendDelivery(id: number, version?: string): Promise<{ status: string }> {
  const [d] = await sql<{ status: string; version: string; payload: unknown; target_key: string; config_ref: string | null; kind: string; enabled: boolean; enabled_at: Date | null; subject_kind: string; subject_id: string }[]>`
    SELECT d.status, d.updated_at::text AS version, d.payload, d.target_key, t.config_ref, t.kind, t.enabled, t.enabled_at, d.subject_kind, d.subject_id
    FROM deliveries d JOIN notify_targets t ON t.key = d.target_key WHERE d.id = ${id}`;
  if (!d) throw new Error(`delivery ${id} not found`);
  if (d.status !== "unknown" && d.status !== "failed") throw new Conflict("这条投递不需要处理");
  if (!pushEnabled(d.kind)) throw new Error("content push is disabled in this environment");
  if (!d.enabled) throw new Conflict("这个推送群已停用");
  if ((d.target_key === FEISHU_REPORT_TARGET) !== (d.subject_kind === "report")) throw new Conflict("内容和推送目的地不匹配");
  const current = d.subject_kind === "selected" ? await selectedContent(d.subject_id) : null;
  if (current && (current.status !== "ready" || (d.enabled_at && current.article.discovered_at < d.enabled_at))) {
    throw new Conflict("这条内容已不再符合推送条件");
  }
  const payload = current ? (d.kind === "dingtalk_webhook" ? current.dingtalk : current.card) : d.payload;
  const url = d.config_ref ? credential("integrations", d.config_ref) : undefined;
  if (!url) throw new Error("webhook not configured");
  // Keep PostgreSQL's timestamp precision: a retry may already have failed again by the time this
  // update runs. Only the request that claims the version the operator read may send the card.
  const claimed = await sql`UPDATE deliveries SET status = 'sending', attempts = attempts + 1, payload = ${sql.json(payload as never)}, updated_at = now()
    WHERE id = ${id} AND status IN ('unknown', 'failed') AND updated_at::text = ${version ?? d.version}`;
  if (!claimed.count) throw new Conflict("这条投递已被其他操作处理，请刷新后重试");
  return sendDelivery(id, d.kind, url, payload);
}

/**
 * Deliveries a stopped process left half way: "sending" may have reached the group, so it becomes
 * "unknown" (alerted, resolved in the admin); "pending" never left, so it becomes "failed" (the
 * admin can send it). Nothing is re-sent automatically.
 */
export async function markStaleDeliveries(): Promise<{ unknown: number; failed: number }> {
  const cutoff = new Date(Date.now() - 15 * 60_000);
  const unknown = await sql`UPDATE deliveries SET status = 'unknown', response = coalesce(response, '发送中进程中断，是否送达未知'), updated_at = now()
                            WHERE status = 'sending' AND updated_at < ${cutoff}`;
  const failed = await sql`UPDATE deliveries SET status = 'failed', response = coalesce(response, '发送前进程中断，没有发出'), updated_at = now()
                           WHERE status = 'pending' AND updated_at < ${cutoff}`;
  return { unknown: unknown.count, failed: failed.count };
}

/** An in-doubt delivery: confirmed as arrived, given up, or sent again after checking the group. */
export async function resolveDelivery(id: number, input: { outcome: "sent" | "drop" | "resend"; note: string }, actor: string) {
  input = z.object({ outcome: z.enum(["sent", "drop", "resend"]), note: z.string().trim().min(1) }).parse(input);
  const [before] = await sql<{ status: string; version: string }[]>`SELECT status, updated_at::text AS version FROM deliveries WHERE id = ${id}`;
  if (!before) return null;
  if (before.status !== "unknown" && before.status !== "failed") throw new Conflict("这条投递不需要处理");
  if (input.outcome !== "resend") {
    // An explicit drop is terminal, like other skips. Failed is still actionable; encoding a drop
    // in its audit alone left it in the recovery list and allowed it to be sent again.
    const status = input.outcome === "sent" ? "sent" : "skipped";
    return sql.begin(async tx => {
      const changed = await tx`UPDATE deliveries SET status = ${status},
        sent_at = CASE WHEN ${status} = 'sent' THEN coalesce(sent_at, now()) ELSE sent_at END,
        response = ${`${input.outcome === "sent" ? "人工确认已送达" : "人工放弃"}：${input.note}`}, updated_at = now()
        WHERE id = ${id} AND status IN ('unknown', 'failed') AND updated_at::text = ${before.version}`;
      if (!changed.count) throw new Conflict("这条投递已被其他操作处理，请刷新后重试");
      await audit(actor, `delivery.${input.outcome}`, `delivery:${id}`, input.note, { status: before.status }, { status }, { db: tx });
      return { id, status };
    });
  }
  const { status } = await resendDelivery(id, before.version);
  await audit(actor, `delivery.${input.outcome}`, `delivery:${id}`, input.note, { status: before.status }, { status });
  return { id, status };
}

export function compactSentDeliveryPayloads(before: Date): Promise<number> {
  return inBatches(2000, limit => sql`UPDATE deliveries SET payload = '{"_archived":true}'::jsonb WHERE id IN (
    SELECT id FROM deliveries WHERE status IN ('sent', 'skipped') AND coalesce(sent_at, updated_at) < ${before}
      AND payload IS NOT NULL AND NOT (payload @> '{"_archived":true}'::jsonb) LIMIT ${limit} FOR UPDATE)`);
}
