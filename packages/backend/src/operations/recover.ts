// In-doubt work. A stopped process leaves "pending" receipts and deliveries: they become
// "unknown" and are never re-sent on their own. An unknown receipt is released once automatically after
// half an hour without checking the provider's bill, so a lost answer costs at most one repeat; one that
// turns unknown again waits for an authorized manual release with the actual billing state and a note. A released
// receipt lets its request call again, and an article that stopped on it goes back to processing.
// A primary already handed to a backup is retained for billing; only the backup may need recovery.
import { audit, Conflict } from "../audit.ts";
import { newContentSince } from "./new-content.ts";
import { sql } from "../db.ts";
import { invalidateEnglishIdleMark } from "../editorial/english.ts";
import { resumeAfterRelease } from "../jobs/content.ts";
import { sweepUngrouped } from "../jobs/events.ts";
import { retryReleasedReceiptJobs } from "../jobs/queue.ts";
import { closeInterruptedRuns } from "../jobs/runs.ts";
import { markStaleDeliveries } from "../notify/deliver.ts";
import { AUTO_RELEASE_NOTE, alreadyAutoReleased, awaitingRelease, markStalePendingReceipts, releaseUnknownReceipt } from "../providers/receipts.ts";

const AUTO_RELEASE_AFTER_MS = 30 * 60_000;

async function release(id: number, error: string, actor: string, note: string, billed: boolean | null, autoReleased = false) {
  const released = await sql.begin(async (tx) => {
    const receipt = await releaseUnknownReceipt(tx, id, error, { autoReleased });
    if (!receipt) return null;
    const requeued = await resumeAfterRelease(receipt, tx);
    await audit(actor, "receipt.release", `receipt:${id}`, note, { status: "unknown" }, { status: "failed", billed, requeued }, { db: tx });
    return { id, status: "failed", subject: receipt.subject, purpose: receipt.purpose, requeued };
  });
  if (released) invalidateEnglishIdleMark();
  return released;
}

/** Record verified billing, or explicitly unknown billing for an authorized manual recovery. */
export async function releaseReceipt(id: number, input: { billed: boolean | null; note: string }, actor: string) {
  if (!input.note?.trim()) throw new Error("note is required");
  if (input.billed !== null && typeof input.billed !== "boolean") throw new Error("billed must be true, false or null");
  const [row] = await sql<{ status: string }[]>`SELECT status FROM receipts WHERE id = ${id}`;
  if (!row) return null;
  if (row.status !== "unknown") throw new Conflict("只有结果未知的回执需要人工核对");
  const error = input.billed === null ? `人工放行：计费未知，按授权恢复。${input.note}`
    : `人工核对：${input.billed ? "供应商已计费但结果未取回" : "供应商未计费"}。${input.note}`;
  return release(id, error, actor, input.note, input.billed);
}

/**
 * Unknown receipts older than half an hour, released without checking the provider's bill. A request
 * released this way once and unknown again stays for the admin (the alerts' follow-ups list it).
 * Primaries continued by a backup are not awaiting release: that would revive their old request.
 */
export async function autoReleaseUnknownReceipts(now = Date.now()) {
  if (newContentSince) return { released: 0, requeued: 0 };
  const rows = await sql<{ id: number }[]>`
    SELECT r.id FROM receipts r
    WHERE ${awaitingRelease(sql`r`)} AND r.updated_at < ${new Date(now - AUTO_RELEASE_AFTER_MS)}
      AND NOT ${alreadyAutoReleased}
    ORDER BY r.id LIMIT 200`;
  let released = 0;
  let requeued = 0;
  for (const r of rows) {
    const done = await release(r.id, AUTO_RELEASE_NOTE, "ops.recover", "结果未知，自动放行一次", null, true);
    if (done) released += 1;
    if (done?.requeued) requeued += 1;
  }
  return { released, requeued };
}

/** ops.recover, every 10 minutes. */
export async function recoverStaleWork() {
  if (newContentSince) return { receipts: await markStalePendingReceipts() };
  return { runs: await closeInterruptedRuns(), receipts: await markStalePendingReceipts(), released: await autoReleaseUnknownReceipts(), jobs: await retryReleasedReceiptJobs(), grouping: await sweepUngrouped(), deliveries: await markStaleDeliveries() };
}
