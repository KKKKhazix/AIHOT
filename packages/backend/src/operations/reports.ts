// The Monday message to the ops chat: what changed in the week and what the agents did on their own. It goes
// through the same gated channel as the alerts (off unless FEISHU_INTERNAL_ENABLED).
import { beijingDay } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { sendAlert } from "../notify/feishu.ts";
import { serverModules } from "../modules.ts";
import { useLabels } from "../sources/uses.ts";

/** Sources that serve modules only (out of the news, with uses): their items are not the news collected. */
const moduleOnly = sql`(participation_mode = 'isolated' AND uses <> '{}')`;
const usesText = (uses: string[]) => uses.map((u) => useLabels()[u] ?? u).join("、");

/** An ordinary week's figures stay within a tenth of the week before; only a larger move is worth a line. */
const CHANGED_SHARE = 0.1;

/** A week's figure against the week before, as a line of the Monday message; none while it hardly moved. */
export function weekChange(label: string, unit: string, week: number, prev: number): string[] {
  if (Math.abs(week - prev) <= prev * CHANGED_SHARE) return [];
  const n = (v: number) => v.toLocaleString("en-US");
  const pct = prev ? `（${week > prev ? "+" : ""}${(((week - prev) / prev) * 100).toFixed(0)}%）` : "";
  return [`${label} ${n(week)} ${unit}，上周 ${n(prev)} ${unit}${pct}`];
}

/** Who changed a source, as the owner reads it: the admin pages, or the AI's scripts. */
const by = (actor: string) => actor.startsWith("admin:") ? "后台" : /^(ops-script|codex)/.test(actor) ? "AI" : actor;
const brief = (reason: string | null) => !reason ? "没写原因" : [...reason].length > 60 ? `${[...reason].slice(0, 60).join("")}…` : reason;
const excluded = (config: unknown) => {
  const c = (config ?? {}) as { denyUrlPrefixes?: string[]; denyCategories?: string[] };
  return [...(c.denyUrlPrefixes ?? []), ...(c.denyCategories ?? [])];
};

/**
 * What was done to the sources this week, with who and why: the ones added, the pauses still in force, the
 * exclusions, and the problems closed as not to be fixed. Agents do these on their own, and nothing else shows a
 * wrong one (10-21 a flaky feed paused at noon, noticed only that evening).
 */
async function sourceChanges(since: Date): Promise<string[]> {
  const [rows, closures] = await Promise.all([
    sql<{ id: string; name: string; enabled: boolean; module_only: boolean; uses: string[]; action: string; actor: string; reason: string | null; at: Date; before: { enabled?: boolean; config?: unknown } | null; after: { enabled?: boolean; config?: unknown } | null }[]>`
      SELECT s.id, s.name, s.enabled, ${moduleOnly} AS module_only, s.uses, a.action, a.actor, a.reason, a.created_at AS at, a.before, a.after
      FROM audit_log a JOIN sources s ON a.subject = 'source:' || s.id
      WHERE a.action IN ('source.create', 'source.update') AND a.created_at >= ${since} ORDER BY a.created_at, a.id`,
    sql<{ subject: string; action: string; title: string }[]>`
      SELECT subject, action, coalesce(after->>'title', subject) AS title FROM audit_log
      WHERE action IN ('followup.dismiss', 'followup.restore') AND created_at >= ${since} ORDER BY created_at, id`,
  ]);
  const added = new Map<string, string>();
  const paused = new Map<string, { name: string; note: string }>();
  const fenced: string[] = [];
  const fencedIds = new Set<string>();
  for (const r of rows) {
    if (r.action === "source.create") {
      added.set(r.id, r.name);
      continue;
    }
    const who = `${by(r.actor)}，${beijingDay(r.at)}${r.module_only ? `，只给${usesText(r.uses)}用` : ""}`;
    // The audit keeps the fields a save sent; a form saved again on a paused source repeats enabled=false.
    if (r.after?.enabled === false && r.before?.enabled !== false && !r.enabled) paused.set(r.id, { name: r.name, note: `（${who}）：${brief(r.reason)}` });
    const rules = excluded(r.after?.config).filter((rule) => !excluded(r.before?.config).includes(rule));
    if (rules.length) {
      fenced.push(`· ${r.name}（${who}，排除 ${rules.join("、")}）：${brief(r.reason)}`);
      fencedIds.add(r.id);
    }
  }
  const closed = new Map<string, string>();
  for (const c of closures) {
    if (c.action === "followup.dismiss") closed.set(c.subject, c.title);
    else closed.delete(c.subject);
  }
  return [
    ...(added.size ? [`本周新增信源 ${added.size} 个：${[...added.values()].join("、")}`] : []),
    ...(paused.size ? [`本周停用、现在仍停着的信源 ${paused.size} 个：`,
      // A review that pauses dozens gives them a few reasons between them.
      ...[...Map.groupBy(paused.values(), (p) => p.note)].map(([note, sources]) => `· ${sources.map((s) => s.name).join("、")}${note}`)] : []),
    ...(fenced.length ? [`本周排除了部分入口的信源 ${fencedIds.size} 个：`, ...fenced] : []),
    ...(closed.size ? [`本周看过、决定先不修的信源问题 ${closed.size} 个：${[...closed.values()].join("；")}`] : []),
  ];
}

/**
 * Monday 09:00, nothing when the week had neither. Present state stays out: failing sources are the daily
 * follow-ups', and nobody can act on a list of quiet ones in a chat message; the Monday patrol checks them from
 * sourceHealth().
 */
export async function sendWeekly(now = Date.now()) {
  const since = new Date(now - 7 * 86400_000);
  const before = new Date(now - 14 * 86400_000);
  const [[collected], [selected], modules, actions] = await Promise.all([
    sql<{ week: number; prev: number }[]>`
      SELECT count(*) FILTER (WHERE discovered_at >= ${since})::int AS week, count(*) FILTER (WHERE discovered_at < ${since})::int AS prev
      FROM articles WHERE discovered_at >= ${before} AND source_id NOT IN (SELECT id FROM sources WHERE ${moduleOnly})`,
    sql<{ week: number; prev: number }[]>`
      SELECT count(*) FILTER (WHERE discovered_at >= ${since})::int AS week, count(*) FILTER (WHERE discovered_at < ${since})::int AS prev
      FROM publications WHERE selected AND visibility <> 'withdrawn' AND discovered_at >= ${before}`,
    Promise.all(serverModules().map((m) => m.weekly?.(now) ?? [])),
    sourceChanges(since),
  ]);
  const changes = [
    ...weekChange("收录文章", "篇", collected!.week, collected!.prev),
    ...weekChange("入选精选", "篇", selected!.week, selected!.prev),
    ...modules.flat(),
  ];
  const lines = [...changes, ...(changes.length && actions.length ? [""] : []), ...actions];
  if (lines.length) await sendAlert("📊 这周的变化", lines);
  return { changes: changes.length, actions: actions.length };
}
