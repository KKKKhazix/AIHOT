import { readFileSync } from "node:fs";
import { z } from "zod";
import { newContentSince } from "./new-content.ts";

const instant = z.string().refine((value) => {
  const time = new Date(value);
  return Number.isFinite(+time) && time.toISOString() === value;
});
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const approvedArticle = z.strictObject({ articleId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), revision: id, analysisId: id });
const payload = approvedArticle.extend({ since: instant, batch: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/) });
const manifest = z.strictObject({
  since: payload.shape.since,
  batch: payload.shape.batch,
  startedAt: instant,
  highWater: z.strictObject({ stories: id.or(z.literal(0)), facts: id.or(z.literal(0)), decisions: id.or(z.literal(0)) }),
  articles: z.array(approvedArticle).min(1).max(100),
  maxModelCalls: z.number().int().min(0).max(100),
});

export type RecoveryGroupJob = z.infer<typeof payload>;
export type RecoveryGroupQueue = `events.group.recovery.${string}`;

export class RecoveryGroupRejected extends Error {
  constructor(reason: string) { super(`Recovery grouping held: ${reason}`); }
}

function readManifest() {
  const enabled = process.env.AIHOT_RECOVERY_GROUP_ENABLED;
  const path = process.env.AIHOT_RECOVERY_GROUP_MANIFEST;
  if (enabled !== undefined && enabled !== "false" && enabled !== "true") {
    throw new Error("AIHOT_RECOVERY_GROUP_ENABLED must be true or false");
  }
  if ((enabled === "true" || path) && !newContentSince) throw new Error("Recovery grouping requires AIHOT_NEW_CONTENT_SINCE");
  if (enabled !== "true") return null;
  if (!path) throw new Error("Recovery grouping requires AIHOT_RECOVERY_GROUP_MANIFEST");
  if (["FEISHU_CONTENT_PUSH_ENABLED", "FEISHU_INTERNAL_ENABLED", "DINGTALK_CONTENT_PUSH_ENABLED", "INDEXNOW_SUBMIT_ENABLED", "BAIDU_PUSH_ENABLED"]
    .some((key) => process.env[key] === "true")) throw new Error("Recovery grouping requires all external delivery switches off");
  let parsed: z.infer<typeof manifest>;
  try { parsed = manifest.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch { throw new Error("Invalid recovery grouping manifest"); }
  if (parsed.since !== newContentSince!.toISOString() || Date.parse(parsed.startedAt) < +newContentSince!
    || new Set(parsed.articles.map((a) => a.articleId)).size !== parsed.articles.length) {
    throw new Error("Invalid recovery grouping manifest boundaries or duplicate article IDs");
  }
  return { ...parsed, queue: `events.group.recovery.${parsed.batch}` as RecoveryGroupQueue, key: `recovery.group.${parsed.batch}` };
}

export const recoveryGroup = readManifest();

export function approvedRecoveryJob(articleId: string): RecoveryGroupJob | null {
  const article = recoveryGroup?.articles.find((a) => a.articleId === articleId);
  return article && recoveryGroup ? { ...article, since: recoveryGroup.since, batch: recoveryGroup.batch } : null;
}

export function parseRecoveryJob(data: unknown): RecoveryGroupJob {
  const parsed = payload.safeParse(data);
  const approved = parsed.success && approvedRecoveryJob(parsed.data.articleId);
  if (!approved || !parsed.success || Object.keys(approved).some((key) => {
    const field = key as keyof RecoveryGroupJob;
    return approved[field] !== parsed.data[field];
  })) throw new RecoveryGroupRejected("invalid or unapproved job version");
  return approved;
}
