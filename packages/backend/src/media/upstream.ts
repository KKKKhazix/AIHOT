// The upstream budget of image fetches. The image proxy is the one path where the origin fetches
// third-party bytes on a reader's behalf (vision analysis shares it), so a site may cap them per minute
// and per Beijing day (site.ts DEPLOYMENT.imageUpstreamBudget; IMGPROXY_UPSTREAM_MB_PER_MINUTE and
// IMGPROXY_UPSTREAM_GB_PER_DAY win). Past it, uncached images get 503 until the window resets (cached ones
// are still served); a spent day goes into the alerts' digest.
import { beijingDate } from "@aihot/contracts/time";
import { DEPLOYMENT } from "@aihot/site";
import { sql } from "../db.ts";
import { WindowBudgetCircuit } from "../lib/circuit.ts";
import { logError } from "../lib/log-error.ts";
import type { Finding } from "../lib/alerts.ts";

function budget(env: string | undefined, site: number | undefined, unit: number): number {
  const value = env ?? site;
  return value === undefined ? Infinity : Number(value) * unit;
}
const MINUTE_BUDGET = budget(process.env.IMGPROXY_UPSTREAM_MB_PER_MINUTE, DEPLOYMENT.imageUpstreamBudget?.mbPerMinute, 1e6);
const DAY_BUDGET = budget(process.env.IMGPROXY_UPSTREAM_GB_PER_DAY, DEPLOYMENT.imageUpstreamBudget?.gbPerDay, 1e9);

const upstreamCircuit = new WindowBudgetCircuit({
  minuteLimit: MINUTE_BUDGET,
  dayLimit: DAY_BUDGET,
  dayKey: beijingDate,
  formatReason: (window) =>
    window === "minute" ? `图片代理上游流量超过每分钟 ${MINUTE_BUDGET / 1e6} MB` : `图片代理上游流量超过当日 ${DAY_BUDGET / 1e9} GB`,
  onTrip: (window, { reason, at, dayBytes }) => {
    void sql`INSERT INTO settings (key, value, updated_by) VALUES ('egress.imgproxy', ${sql.json({ window, reason, at: new Date(at).toISOString(), dayBytes })}, 'api')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`.catch((error) => {
      console.warn(JSON.stringify({ level: "warn", msg: "imgproxy upstream trip persist failed", window, err: logError(error) }));
    });
  },
});

/** Whether another upstream image may be fetched now; the reason when it may not. */
export function upstreamAllowed(now = Date.now()): { ok: true } | { ok: false; reason: string } {
  return upstreamCircuit.allowed(now);
}

/** Counts fetched upstream bytes against both windows. */
export function recordUpstream(bytes: number, now = Date.now()): void {
  upstreamCircuit.record(bytes, now);
}

/** A follow-up: a minute window heals within the minute; only a day window leaves uncached images failing until midnight. */
export async function upstreamFindings(now = Date.now()): Promise<Finding[]> {
  const [img] = await sql<{ value: { window: string; reason: string }; updated_at: Date }[]>`SELECT value, updated_at FROM settings WHERE key = 'egress.imgproxy'`;
  if (!img || img.value.window !== "day" || now - img.updated_at.getTime() >= 86400_000) return [];
  return [{ key: "egress.imgproxy", level: "later", title: "图片代理今天的流量额度用完了，未缓存的图片到零点前显示不出来", detail: String(img.value.reason) }];
}
