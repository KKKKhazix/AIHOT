// Operations alerts. The person reading them is the site owner, not an engineer: each
// message says what readers see, whether it heals by itself and what, if anything, the owner must do.
//   now   — readers are affected and it has not healed: sent at once, repeated hourly, recovery reported.
//   today — money at risk or only the owner can act: sent at once, repeated at most daily, recovery reported.
//   later — other follow-ups: one 09:00 list a day for the agent (the owner's only without one). A source's follow-up is
//           closed on its own: a fix removes it, and one judged not worth fixing is closed with a reason.
// A problem that turns more urgent is told at once; one with Finding.once is not repeated otherwise. One that comes
// and goes (Finding.settles) is over only after staying gone that long; back sooner, it is the same incident and
// nothing new is sent.
// What nobody here can act on (Finding.tellAfter, a provider's outage) is told once, when it has lasted that long,
// and its recovery only if it was told.
// A finding with agentOnly is still now or today, but it only wakes the agent: nothing is sent when it
// opens, nothing is sent when it clears, and it stays off the 09:00 digest.
// Non-owner incidents go to the agent. Before another handoff, check the actual result:
// active work, a pending decision, a booked follow-up and an explicit stop must never be replayed.
// A third occurrence in a day asks for root cause analysis in its ordinary wake. If the business
// check stays red after two finished rounds, one fresh handoff checks the work and takes over.
// Only a persistent problem after that, an unavailable channel or an owner matter reaches the owner.
// Delivery goes through sendAlert (alert webhook or ops chat, internal-chat fallback; off unless FEISHU_INTERNAL_ENABLED).
import { collectionEnabled, modelCallsEnabled } from "../config.ts";
import { randomUUID } from "node:crypto";
import { addDays, beijingAt, beijingDate, beijingDay, beijingStamp, isValidDate } from "@aihot/contracts/time";
import { ALERTS, EDITION_TIMES } from "@aihot/site";
import { audit } from "../audit.ts";
import { NOTHING_TO_JUDGE } from "../content/materials.ts";
import { sql } from "../db.ts";
import { alertProgress, agentConfigured, agentReceipt, agentTransportFindings, flushAgentEvents, handoffs, wakeAgent, wakeDigest } from "../notify/agent.ts";
import { duration, formatAlert, formatRecovery, type Finding, type FollowUp, type Level } from "../lib/alerts.ts";
import { sendAlert } from "../notify/feishu.ts";
import { wrongFigures } from "../editorial/figures.ts";
import { stepsOnService } from "../editorial/models.ts";
import { backupConfigured, lastBackupStatus } from "./backup.ts";
import { GROUPING_WARN_AFTER_MS, waitingSelectedNews } from "./grouping.ts";
import { currentSignals } from "../events/hot.ts";
import { upstreamFindings } from "../media/upstream.ts";
import { serverModules } from "../modules.ts";
import { ACCESS_RETRIES_EXHAUSTED, ACCESS_RETRY_INTERRUPTED, awaitingRelease, providerAccessRefused, settleInterruptedAccessRetries } from "../providers/receipts.ts";
import { evidenceCondition, listedCondition, selectedCondition } from "../publication/scope.ts";
import { SOURCE_PROBLEMS, sourceHealth } from "../sources/health.ts";

const REPEAT_MS: Record<Exclude<Level, "later">, number> = { now: 3600_000, today: 24 * 3600_000 };
/**
 * How long the agent has a problem before it is handed over once more: readers affected now, the first hourly
 * reminder; otherwise time to ship a fix and retry it once (10-19..10-21 the agent closed its alerts within 25 minutes).
 */
const HANDED_MS: Record<Exclude<Level, "later">, number> = { now: 3600_000, today: 3 * 3600_000 };
/** How long it has one handed over once more. On 12-25, of its last 120 rounds 95% began within 14 minutes and the longest took 25. */
const AGAIN_MS = 3600_000;
/** The first handoff requesting root cause analysis in a rolling day. */
const RETURNS = 3;
const DAY_MS = 86_400_000;
const LEVEL_RANK: Record<Level, number> = { later: 0, today: 1, now: 2 };
/** Something running out that is nearer its end than last told. */
const nearer = (open: AlertEntry | undefined, f: Finding) => f.stage !== undefined && open?.stage !== undefined && f.stage < open.stage;
/**
 * An open problem told at one level that now needs a more urgent one (a provider's fault turning into the site's own),
 * told as the agent's to end that is now the owner's (part of the site down, then all of it), or nearer its end.
 */
const escalated = (open: AlertEntry, f: Finding) =>
  (!!open.level && LEVEL_RANK[f.level] > LEVEL_RANK[open.level]) || (!!open.agentHas && !!f.owner) || nearer(open, f);

// Read at call time: only an explicit "true" enables model alerts.
const modelsOn = modelCallsEnabled;
/**
 * How long the site may go without a new article before it counts as stalled (ALERT_QUIET_MINUTES, else
 * the site's own setting; small source lists are quieter), and how long while editorial fetches keep
 * succeeding. At most a day: the check looks one day back.
 */
const QUIET_MINUTES = Math.min(Number(process.env.ALERT_QUIET_MINUTES || ALERTS.quietMinutes), 1440);
const QUIET_FETCHING_MINUTES = Math.min(Math.max(ALERTS.quietWhileFetchingMinutes, QUIET_MINUTES), 1440);

/** One check: the problems it finds now. `open` retains ongoing incidents, read once per round. */
type FindingWithCoverage = Finding & { coveredSourceFailures?: string[] };
type Check = (now: number, open: AlertState) => Promise<FindingWithCoverage[]>;

/** Checks that can open, downgrade or recover an incident during the ten-minute round. */
const INCIDENT_CHECKS: Check[] = [
  // Readers affected now
  contentCollection,
  editorialXEmpty,
  sourcesFailing,
  selectedGrouping,
  contentProcessing,
  dailyReportFindings,
  // Money, and things only the owner can do
  providerFindings,
  refusedDeliveries,
  backupAge,
  upstreamFindings,
  moduleAlerts,
  agentTransportFindings,
];

/** The full list also includes work only read by the digest and on-demand operations pages. */
const ALL_CHECKS: Check[] = [
  ...INCIDENT_CHECKS,
  sourceFollowUps,
  missedHotStories,
  wrongFigures,
  baiduPushFailing,
  unknownOutcomes,
  waitingQueues,
  moduleFollowUps,
];

/** Everything wrong right now, with its level. */
export async function collectFindings(now = Date.now(), open?: AlertState): Promise<Finding[]> {
  return withoutCoveredFindings(await readFindings(now, open));
}

async function readFindings(now: number, open?: AlertState, checks = ALL_CHECKS): Promise<FindingWithCoverage[]> {
  const announced = open ?? await alertState();
  const batches = await Promise.all(checks.map((check) => check(now, announced)));
  return batches.flat();
}

function withoutCoveredFindings(findings: FindingWithCoverage[]): Finding[] {
  const covered = new Set(findings.flatMap(finding => finding.coveredSourceFailures ?? []));
  return findings.filter(finding => !covered.has(finding.key));
}

// Content flow, judged by outcome: whatever broke (worker, egress proxy, models, queues), readers see
// a site that stops changing. Its persisted backlog survives worker restarts and paused valves.
async function contentCollection(now: number, open: AlertState): Promise<Finding[]> {
  if (!collectionEnabled() && !open["content.collect"]) return [];
  const [last] = await sql<{ at: Date | null }[]>`SELECT max(a.discovered_at) AS at FROM articles a
    JOIN sources s ON s.id = a.source_id WHERE s.participation_mode = 'editorial' AND a.discovered_at > now() - interval '1 day'`;
  const quietFor = last?.at ? now - last.at.getTime() : Infinity;
  if (quietFor <= QUIET_MINUTES * 60_000) return [];
  // Fetches still succeeding with nothing new (including unchanged 304 heartbeats on sources.last_ok_at) is the sources being quiet, not collection stopping.
  const quietSince = new Date(now - QUIET_MINUTES * 60_000);
  const [fetching] = quietFor <= QUIET_FETCHING_MINUTES * 60_000 ? await sql`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM fetch_runs f JOIN sources s ON s.id = f.source_id
      WHERE s.participation_mode = 'editorial' AND f.status = 'ok' AND f.started_at > ${quietSince})
    OR EXISTS (SELECT 1 FROM sources s
      WHERE s.enabled AND s.participation_mode = 'editorial' AND s.health = 'ok' AND s.last_ok_at > ${quietSince})` : [];
  if (fetching) return [];
  // A site without an enabled source has nothing to collect.
  const [anySource] = await sql`SELECT 1 FROM sources WHERE enabled AND participation_mode = 'editorial' LIMIT 1`;
  if (!anySource) return [];
  return [{
    key: "content.collect",
    level: "now",
    title: "网站停止收录新文章",
    impact: last?.at ? `读者看不到新文章：最后一篇收录于 ${beijingStamp(last.at)}` : "读者看不到新文章：一天内没有收录任何文章",
    heals: ALERTS.usualFlow ? `没有，${ALERTS.usualFlow}` : "没有",
    action: "把这条发给 AI 排查处理",
    agentFirst: true,
    detail: quietFor <= QUIET_FETCHING_MINUTES * 60_000
      ? `editorial articles.discovered_at 超过 ${QUIET_MINUTES} 分钟没有新值，期间没有一次成功的 editorial fetch_runs（热度信号单独评估）；查 worker、sources.schedule、出网代理与采集失败`
      : `editorial articles.discovered_at 超过 ${QUIET_FETCHING_MINUTES} 分钟没有新值（采集仍成功也算）；查采集结果为何一直是 new_count=0：解析、去重与入库`,
    since: last?.at ?? undefined,
  }];
}

/**
 * Editorial X fetching well and bringing in almost nothing. On 2026-12-05 X changed what its search returns:
 * every request still succeeded, original posts stopped coming in for a day, and no check noticed, because the
 * other channels kept the site moving (contentCollection). Articles are counted over half a day against the same
 * hours of the three weeks before, so the fetch interval and the day of the week do not matter. Replayed on
 * 2026-11-22..12-22 the count alone was this low twice: that day, and in SocialData's outage of 12-20, when the
 * fetches themselves failed and sourcesFailing already had it. X only: over a public holiday web pages and
 * feeds go this quiet by themselves.
 */
const X_EMPTY_WINDOW_MS = 12 * 3600_000;
const X_EMPTY_SHARE = 0.2;
/** Where half a day usually brings in fewer than this, an empty one can be chance. */
const X_EMPTY_MIN_USUAL = 10;
const X_EMPTY_PREFIX = "content.x-empty:";

async function editorialXEmpty(now: number, open: AlertState): Promise<Finding[]> {
  if (!collectionEnabled()) return [];
  const at = new Date(now);
  const from = new Date(now - X_EMPTY_WINDOW_MS);
  const editorialX = sql`s.kind = 'x_search' AND s.participation_mode = 'editorial'`;
  const [articles] = await sql<{ recent: number; usual: number }[]>`
    SELECT max(n) FILTER (WHERE week = 0) AS recent, percentile_disc(0.5) WITHIN GROUP (ORDER BY n) FILTER (WHERE week > 0) AS usual
    FROM (SELECT week, (SELECT count(*)::int FROM articles a JOIN sources s ON s.id = a.source_id
        WHERE ${editorialX} AND NOT a.backfill AND a.discovered_at > ${from}::timestamptz - week * interval '7 days'
          AND a.discovered_at <= ${at}::timestamptz - week * interval '7 days') AS n
      FROM generate_series(0, 3) AS week) counted`;
  const { recent, usual } = articles!;
  if (usual < X_EMPTY_MIN_USUAL || recent >= usual * X_EMPTY_SHARE) return [];
  const [fetches] = await sql<{ ok: number; total: number }[]>`
    SELECT count(*) FILTER (WHERE f.status = 'ok')::int AS ok, count(*)::int AS total
    FROM fetch_runs f JOIN sources s ON s.id = f.source_id
    WHERE ${editorialX} AND f.status IN ('ok', 'failed') AND f.started_at > ${from} AND f.started_at <= ${at}`;
  const { ok, total } = fetches!;
  if (ok * 2 <= total) return [];
  return [{
    // The wake's id is the key: one per incident, kept while it is open.
    key: Object.keys(open).find((key) => key.startsWith(X_EMPTY_PREFIX)) ?? `${X_EMPTY_PREFIX}${at.toISOString()}`,
    level: "today",
    agentOnly: true,
    agentType: "alert.today",
    title: "X 编辑信源抓取都成功，却几乎没有新内容",
    impact: "读者看不到这些账号的新内容",
    heals: "不会，多半是对方改了搜索返回的内容",
    action: "由运维排查",
    detail: `近 12 小时编辑类 X 信源只收进 ${recent} 篇，前三周同一时段的中位数是 ${usual} 篇；同期抓取 ${total} 次，成功 ${Math.round((ok / total) * 100)}%。先挑几个账号对照 X 网页，看搜索还返不返回原创帖；查询和解析在 packages/backend/src/sources/x.ts`,
    settles: X_EMPTY_WINDOW_MS,
  }];
}

/**
 * Many sources failing at once points at the site's way out, not at the sources: the site keeps changing
 * with what still works, so the stall above stays quiet. Each enabled source counts by its latest fetch,
 * however long ago: a failing one waits hours before it is fetched again, and collection may be paused or the
 * worker down meanwhile, so only a fetch that works again is recovery. Production, 30 days to 2026-10-28:
 * the egress proxy dropped on 10-05, 10-17 and 10-26 and 23–37% of the sources were failing at the worst;
 * at no other time more than 11.5%. Fewer than 50 failing sources are each one's own follow-up.
 * A provider's own server error (`<service> HTTP 5xx:`, receipts.ts assertAccepted) proved the way out works:
 * 2026-11-21 SocialData's search answered 500 for hours while every website fetched, and its X accounts alone
 * were half the sources. Such an outage is told once it has lasted a day. Apply the overall threshold to open the
 * incident, then attribute it: when the other failures are below the minimum for a group alert, they stay
 * individual follow-ups and a provider-sized group can explain the incident. On 2026-11-25, 138 SocialData
 * errors and one unrelated timeout out of 922 sources otherwise looked like an outage of our own connection.
 * A 4xx (a refused key, a used-up budget) stays in the non-provider count.
 */
const FAILING_SHARE = 0.15;
const FAILING_SOURCES = 50;
/**
 * A provider's outage comes and goes, and nobody here can end it: the owner hears once it has lasted a day, and
 * back within twelve hours it is the same outage. Replayed on 2026-11-22..12-22, when SocialData kept failing
 * and coming back, that is one message a long outage and one when it is over; settling after three hours would
 * have said "recovered" on 11-23 twenty minutes before it failed again.
 */
const PROVIDER_OUTAGE_SETTLES_MS = 12 * 3600_000;
const PROVIDER_OUTAGE_TOLD_AFTER_MS = DAY_MS;
const PROVIDER_ANSWER = "^([a-z_]+) HTTP 5[0-9]{2}:";

async function sourcesFailing(now: number, open: AlertState): Promise<FindingWithCoverage[]> {
  if (!collectionEnabled() && !open["content.fetch"] && !open["content.provider"]) return [];
  const latest = sql`SELECT s.id, r.status, r.error, r.started_at FROM sources s CROSS JOIN LATERAL (
      SELECT status, error, started_at FROM fetch_runs f
      WHERE f.source_id = s.id AND f.status IN ('ok', 'failed') AND f.started_at <= ${new Date(now)}
      ORDER BY started_at DESC LIMIT 1) r
    WHERE s.enabled`;
  const [r] = await sql<{ fetched: number; failing: number; answered: string[] | null }[]>`
    SELECT count(*)::int AS fetched, count(*) FILTER (WHERE status = 'failed')::int AS failing,
      array_agg(id) FILTER (WHERE status = 'failed' AND error ~ ${PROVIDER_ANSWER}) AS answered FROM (${latest}) l`;
  const many = (n: number) => n >= FAILING_SOURCES && n >= r!.fetched * FAILING_SHARE;
  if (!r || !many(r.failing)) return [];
  const answered = r.answered ?? [];
  const otherFailures = r.failing - answered.length;
  const providerOutage = many(answered.length) || (answered.length >= FAILING_SOURCES && otherFailures < FAILING_SOURCES);
  const errors = await sql<{ error: string; n: number; first: Date }[]>`
    SELECT left(coalesce(error, ''), 120) AS error, count(*)::int AS n, min(started_at) AS first FROM (${latest}) l
    WHERE status = 'failed' GROUP BY 1 ORDER BY 2 DESC`;
  const detail = `失败信源占 ${Math.round((r.failing / r.fetched) * 100)}%（门槛 ${FAILING_SHARE * 100}% 且至少 ${FAILING_SOURCES} 个），其中服务商回了错误的 ${answered.length} 个；常见错误：${errors.slice(0, 3).map((e) => `${e.error || "（无）"} ×${e.n}`).join("；")}`;
  const since = new Date(Math.min(...errors.map((e) => e.first.getTime())));
  if (many(otherFailures) || !providerOutage) return [{
    key: "content.fetch",
    level: "now",
    title: "大量信源抓取失败，这些信源的新文章进不来",
    impact: `最近抓取过的 ${r.fetched} 个信源里，${r.failing} 个最近一次抓取失败，读者暂时看不到它们的新文章`,
    heals: "服务器连外网的线路恢复后会按排程重新抓取，这段时间的新文章会晚到；线路不恢复就一直进不来",
    action: "转给 AI 检查出网代理和抓取错误",
    detail,
    since,
  }];
  const providerError = new RegExp(PROVIDER_ANSWER);
  const services = [...new Set(errors.map((e) => e.error.match(providerError)?.[1]).filter((s): s is string => !!s))];
  const names = services.map(providerName).join("、");
  const stops = services.map((s) => provider(s)?.stops).filter(Boolean).join("，");
  return [{
    // Not the key of our own connection failing: each has its own clock, and what was told of one says nothing of the other.
    key: "content.provider",
    level: "today",
    owner: "only",
    title: `${names} 出故障，${stops || "经它抓取的信源进不来"}`,
    impact: `最近抓取过的 ${r.fetched} 个信源里，${r.failing} 个最近一次抓取失败，其中 ${answered.length} 个是 ${names} 那边出错，受影响信源的新内容暂时进不来`,
    heals: `会，${names} 恢复后按排程重新抓取，这段时间的新内容会晚到`,
    action: "不用处理，是对方的故障；恢复后会再发一条通知",
    detail,
    // No `since`: a source still waiting out its backoff may have failed long before the outage.
    tellAfter: PROVIDER_OUTAGE_TOLD_AFTER_MS,
    settles: PROVIDER_OUTAGE_SETTLES_MS,
    // The provider alert already covers these failures. Other errors and other problems on the same
    // source still need their own follow-up (2026-11-23: 55 copies of a single SocialData outage).
    coveredSourceFailures: answered.map(id => `sources.failing.${id}`),
  }];
}

/** Processing is checked while collection and models run, and while either of its incidents is open. */
const watchingProcessing = (open: AlertState) => (collectionEnabled() && modelsOn()) || !!open["content.grouping"] || !!open["content.process"];

async function selectedGrouping(now: number, open: AlertState): Promise<Finding[]> {
  if (!watchingProcessing(open)) return [];
  const waiting = (await waitingSelectedNews()).filter((item) => open["content.grouping"] || now - item.since.getTime() >= GROUPING_WARN_AFTER_MS);
  if (!waiting.length) return [];
  const manual = waiting.filter((item) => item.recovery === "manual").length;
  const receipt = waiting.some((item) => item.recovery === "receipt");
  return [{
    key: "content.grouping",
    level: "now",
    title: "有精选新闻卡在去重确认，暂未发布",
    impact: `${waiting.length} 条已达到精选条件的新闻仍未完成去重确认，还没进入精选，读者可能晚看到这些更新`,
    heals: manual ? `${manual} 条需要人工处理后才能恢复${manual < waiting.length ? "；其余仍在自动恢复" : ""}`
      : receipt ? "仍在等待自动恢复；付费结果未知的请求会在 30 分钟后自动放行一次" : "还会自动重试，但等待已经超过正常范围",
    action: manual ? "转给 AI 处理；核对计费，或在已有恢复授权内如实记录计费未知后放行" : "转给 AI 检查等待原因，避免继续积压",
    detail: waiting.slice(0, 8).map((item) => `${item.articleId}${item.receiptId ? ` 回执 #${item.receiptId}` : ""}${item.error ? `：${item.error.slice(0, 120)}` : ""}`).join("；"),
    since: waiting[0]!.since,
  }];
}

async function contentProcessing(now: number, open: AlertState): Promise<Finding[]> {
  if (!watchingProcessing(open)) return [];
  // An article still new two hours after discovery is overdue, and one failed in the last three hours counts.
  // While an announced incident is open, the windows stay where its first detection put them: time passing
  // cannot remove unfinished articles from it. The alert's duration starts at detection, not article age.
  const incident = open["content.process"];
  const detectedAt = incident ? Math.min(now, Date.parse(incident.since)) : now;
  const overdueBefore = now - 2 * 3600_000;
  const waitingAfter = new Date(detectedAt - 2 * 86400_000);
  const waitingBefore = new Date(incident ? Math.max(overdueBefore, detectedAt) : overdueBefore);
  const failedAfter = new Date(detectedAt - 3 * 3600_000);
  const unfinished = sql`(processing_state = 'new' AND discovered_at > ${waitingAfter} AND discovered_at < ${waitingBefore})
    OR (processing_state = 'failed' AND discovered_at > ${failedAfter})`;
  const [p] = await sql<{ waiting: number; failed: number; unreadable: number; oldest: Date | null }[]>`
    SELECT count(*) FILTER (WHERE processing_state = 'new')::int AS waiting,
           count(*) FILTER (WHERE processing_state = 'failed')::int AS failed,
           count(*) FILTER (WHERE processing_state = 'failed' AND processing_error = ${NOTHING_TO_JUDGE})::int AS unreadable,
           min(discovered_at) FILTER (WHERE processing_state = 'new') AS oldest
    FROM articles WHERE ${unfinished}`;
  // Many pages unreadable at once are an outage; the odd one (a paywall) may never open, so on its own it
  // does not keep an incident from closing.
  if (p!.waiting < 10 && p!.failed < 20 && !(incident && p!.waiting + p!.failed > p!.unreadable)) return [];
  const errors = await sql<{ error: string; n: number }[]>`
    SELECT left(coalesce(processing_error, '（无）'), 120) AS error, count(*)::int AS n FROM articles
    WHERE (${unfinished}) AND processing_error IS NOT NULL
    GROUP BY 1 ORDER BY 2 DESC LIMIT 3`;
  return [{
    key: "content.process",
    level: "now",
    title: "新内容卡住了，进不了网站",
    impact: [p!.waiting > 0 && `${p!.waiting} 篇积压文章仍在等待处理`, p!.failed > 0 && `${p!.failed} 篇处理失败的文章仍未补齐`]
      .filter(Boolean)
      .join("；") + "，精选和热点会缺内容",
    heals: p!.failed > 0 ? "已失败的文章需要恢复处理；服务恢复不代表积压已经补齐" : "排队中的文章会继续处理，仍需核实是否完成",
    action: "转给 AI 处理",
    // Article age is useful detail; incident duration starts at first detection.
    detail: [p!.oldest && `最老的一篇 ${beijingStamp(p!.oldest)} 收进`, errors.map((e) => `${e.error}（${e.n}）`).join("；") || "没有记录错误"].filter(Boolean).join("；"),
  }];
}

// Content-group pushes the group's webhook refused (a removed bot, a changed address); nothing resends them.
async function refusedDeliveries(now: number, open: AlertState): Promise<Finding[]> {
  const incident = open["deliveries.failed"];
  const since = new Date((incident ? Date.parse(incident.since) : now) - 86400_000);
  const [refused] = await sql<{ n: number; target: string | null; response: string | null }[]>`
    SELECT count(*)::int AS n, max(t.note) AS target, left(max(d.response), 200) AS response FROM deliveries d JOIN notify_targets t ON t.key = d.target_key
    WHERE d.updated_at > ${since}
      AND (d.status = 'failed' OR (${!!incident} AND (d.status = 'unknown' OR (d.status IN ('pending','sending') AND d.attempts > 0))))
      AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'delivery.drop'
        AND a.subject = 'delivery:' || d.id AND a.created_at >= d.updated_at)`;
  if (!refused!.n) return [];
  return [{
    key: "deliveries.failed",
    level: "today",
    title: `${refused!.target ?? "内容群"}有推送没发出去`,
    impact: `${refused!.n} 条通知尚未确认送达${refused!.target ?? "内容群"}`,
    heals: "不会自动重发",
    action: "转给 AI 处理；如果推送机器人被移出了群，需要你把它加回去",
    detail: refused!.response ?? "",
  }];
}

async function backupAge(now: number): Promise<Finding[]> {
  if (!backupConfigured()) return [];
  const last = await lastBackupStatus();
  // A failed archive updates backup.last too. Reuse the run history so repeated failures cannot
  // reset the age; before the first success, count from the first attempt rather than from now.
  const [runs] = await sql<{ last_ok: Date | null; first_attempt: Date | null }[]>`
    SELECT max(finished_at) FILTER (WHERE status = 'ok') AS last_ok, min(started_at) AS first_attempt
    FROM job_runs WHERE job = 'ops.backup'`;
  const lastOk = Math.max(runs?.last_ok?.getTime() ?? 0, last?.uploaded ? Date.parse(last.at) : 0);
  const since = lastOk || runs?.first_attempt?.getTime() || now;
  const age = now - since;
  const state = last?.filesError ? `数据库已上传，附件打包失败：${last.filesError}` : last?.uploaded === false ? "未上传" : "";
  if (age > 50 * 3600_000) {
    return [{
      key: "backup.failed",
      level: "today",
      title: "数据库备份连续两天没成功",
      impact: lastOk ? `万一服务器出事，最近 ${duration(age)} 的数据可能无法完整恢复` : "还没有成功的完整备份，服务器出事时可能无法恢复数据",
      heals: "不会",
      action: "转给 AI 处理",
      detail: `${lastOk ? "最近一次成功" : "首次备份尝试"} ${beijingStamp(since)}${state ? `；${state}` : ""}；看 ops.backup 的运行记录`,
      since: new Date(since),
    }];
  }
  if (!last || !last.uploaded || age > 30 * 3600_000) {
    return [{ key: "backup.stale", level: "later", title: "数据库备份超过一天没成功", detail: last ? `最近一次 ${beijingStamp(last.at)}${state ? `（${state}）` : ""}；看 ops.backup` : "还没有成功的备份记录" }];
  }
  return [];
}

/**
 * Baidu's push (operations/baidu-push.ts) failing for a whole day: a revoked token or a site that lost its
 * verification does not heal, while Baidu answering "please retry later" for an hour does. Readers see
 * nothing; new pages reach Baidu later, so it is a follow-up.
 */
async function baiduPushFailing(now: number): Promise<FollowUp[]> {
  const [r] = await sql<{ since: Date | null; error: string | null }[]>`
    WITH last_ok AS (SELECT max(started_at) AS at FROM job_runs WHERE job = 'seo.baidu-push' AND status = 'ok')
    SELECT min(f.started_at) AS since, (array_agg(f.error ORDER BY f.started_at DESC))[1] AS error
    FROM job_runs f, last_ok
    WHERE f.job = 'seo.baidu-push' AND f.status = 'failed' AND f.started_at > coalesce(last_ok.at, '-infinity') AND f.started_at <= ${new Date(now)}`;
  if (!r?.since || now - r.since.getTime() < DAY_MS) return [];
  return [{
    key: "seo.baidu-push",
    level: "later",
    title: "百度主动推送一天没成功",
    detail: `从 ${beijingStamp(r.since)} 起 seo.baidu-push 一直失败，最近一次：${(r.error ?? "").slice(0, 200)}；401 是令牌失效（百度搜索资源平台 · 普通收录 · API提交 重新取，写进生产 backend.env 的 BAIDU_PUSH_TOKEN），400 site error 是站点掉了验证（首页的 baidu-site-verification 标签）`,
    since: r.since,
  }];
}

/** What the site's modules find. */
async function moduleAlerts(now: number, open: AlertState): Promise<Finding[]> {
  const keys = new Set(Object.keys(open));
  const batches = await Promise.all(serverModules().map((m) => (m.alerts ? m.alerts(now, keys) : Promise.resolve([]))));
  return batches.flat();
}

/**
 * One follow-up per source and problem, so fixing a source removes its own line. A quiet source is left to
 * the Monday patrol: being slow, or too new to have a rhythm, is nothing anyone can fix, and may never end.
 */
async function sourceFollowUps(now: number): Promise<FollowUp[]> {
  if (!collectionEnabled()) return [];
  return (await sourceHealth(now)).flatMap(group => SOURCE_PROBLEMS.flatMap(p => group[p.problem].map((s): FollowUp => ({
    key: `sources.${p.problem}.${s.id}`, level: "later", title: `${group.name}信源「${s.name}」${p.title}`,
    detail: `${s.id}：${p.describe(s)}；${p.action}`, observedAt: p.observedAt(s) ?? undefined,
  }))));
}

/**
 * Hot stories in the last 24 hours with broad independent participation (≥ 10), zero selected public
 * reports and at most one editorial source: usually a missing official account or editorial blind spot.
 * Stays agent-only in the 09:00 digest so the owner is never pinged while ops patrol can investigate.
 */
const HOT_BLIND_SPOT_PARTICIPANTS = 10;

async function missedHotStories(now: number): Promise<FollowUp[]> {
  if (!collectionEnabled() || !modelsOn()) return [];
  const at = new Date(now);
  const since = new Date(now - DAY_MS);
  const rows = await sql<{ story_id: number; title: string; parts: number; ed_sources: number }[]>`
    WITH hot AS (
      SELECT cs.story_id, count(DISTINCT cs.participant_key)::int AS parts
      FROM ${currentSignals()} cs
      WHERE cs.observed_at > ${since} AND cs.observed_at <= ${at}
      GROUP BY cs.story_id
      HAVING count(DISTINCT cs.participant_key) >= ${HOT_BLIND_SPOT_PARTICIPANTS}
    ),
    blind AS (
      SELECT h.story_id, st.title, h.parts,
             (SELECT count(DISTINCT p.source_id)::int
              FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
              JOIN publications p ON p.article_id = fa.article_id
              JOIN sources s ON s.id = p.source_id
              WHERE f.story_id = h.story_id AND ${evidenceCondition()}
                AND ${listedCondition(at)} AND NOT p.backfill
                AND s.participation_mode = 'editorial' AND s.tier <> 'EXCLUDE_MP'
                AND p.timeline_at <= ${at}) AS ed_sources
      FROM hot h
      JOIN stories st ON st.id = h.story_id AND st.merged_into IS NULL
      WHERE NOT EXISTS (
        SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
        JOIN publications p ON p.article_id = fa.article_id
        WHERE f.story_id = h.story_id AND ${evidenceCondition()} AND ${selectedCondition(at)}
      )
    )
    SELECT story_id, title, parts, ed_sources
    FROM blind
    WHERE ed_sources <= 1
    ORDER BY parts DESC, story_id ASC`;
  if (rows.length === 0) return [];
  const shown = rows.slice(0, 5).map((r) => `s=${r.story_id}「${r.title.slice(0, 40)}」（${r.parts} 家参与，编辑信源 ${r.ed_sources} 家）`).join("；");
  const extra = rows.length > 5 ? `；另 ${rows.length - 5} 条（${rows.slice(5).map((r) => `s=${r.story_id}`).join("、")}）` : "";
  return [{
    key: "hot.blind-spot",
    level: "later",
    agentOnly: true,
    agentType: "alert.hot-coverage",
    title: `${rows.length} 条高热事件缺少精选和足够编辑信源覆盖`,
    detail: `${shown}${extra}；排查是否缺少官方信源、信源未挂归属主体，或原文抓取受阻`,
  }];
}

/** Paid requests and content-group pushes whose outcome is not known yet. */
async function unknownOutcomes(): Promise<FollowUp[]> {
  const out: FollowUp[] = [];

  const [r] = await sql<{ receipts: number; services: string | null; deliveries: number; targets: string | null }[]>`
    SELECT (SELECT count(*)::int FROM receipts WHERE ${awaitingRelease()}) AS receipts,
           (SELECT string_agg(DISTINCT service || '/' || purpose, '、') FROM receipts WHERE ${awaitingRelease()}) AS services,
           (SELECT count(*)::int FROM deliveries WHERE status = 'unknown') AS deliveries,
           (SELECT string_agg(DISTINCT t.note, '、') FROM deliveries d JOIN notify_targets t ON t.key = d.target_key WHERE d.status = 'unknown') AS targets`;
  if (r!.receipts > 0) {
    out.push({ key: "receipts.unknown", level: "later", title: `${r!.receipts} 个付费请求的结果尚未确认`, detail: `${r!.services}；仍挡住内容发布的请求需核对计费或按已有授权放行` });
  }
  if (r!.deliveries > 0) out.push({ key: "deliveries.unknown", level: "later", title: `${r!.deliveries} 条内容群推送不确定是否送达`, detail: `核对${r!.targets ?? "内容群"}里有没有发出，再标记或补发` });
  return out;
}

/** Runnable jobs (deferred ones excluded) that have waited more than two hours. */
async function waitingQueues(now: number): Promise<FollowUp[]> {
  const queues = await sql<{ name: string; n: number; oldest: Date }[]>`
    SELECT name, count(*)::int AS n, min(start_after) AS oldest FROM pgboss.job
    WHERE state IN ('created', 'retry') AND start_after <= now() AND name NOT LIKE 'cron.%' GROUP BY 1`;
  return queues.filter((q) => now - q.oldest.getTime() > 2 * 3600_000).map((q): FollowUp => (
    { key: `queue.${q.name}`, level: "later", title: `后台任务排队超过 2 小时：${q.name}`, detail: `${q.n} 个等待，最早的等了 ${duration(now - q.oldest.getTime())}` }));
}

/** The site's modules' follow-ups. */
async function moduleFollowUps(now: number): Promise<FollowUp[]> {
  const batches = await Promise.all(serverModules().map((m) => (m.followUps ? m.followUps(now) : Promise.resolve([]))));
  return batches.flat();
}

/** Current routing describes possible impact; recent failed calls do not prove every step has stopped. */
async function modelStops(service: string, models?: ReadonlySet<string>): Promise<string> {
  const steps = await stepsOnService(service, models);
  return steps.length ? `${steps.join("、")}可能受影响` : "当前没有处理步骤使用这家模型服务";
}
/** `stops` is for the services that are not models; a model service's follows from the steps that use it. */
const PROVIDERS: Record<string, { name: string; where: string; stops?: string }> = {
  llm: { name: "默认模型服务", where: "模型服务商的控制台" },
  zhipu: { name: "智谱", where: "智谱开放平台" },
  dashscope: { name: "阿里云百炼", where: "阿里云百炼控制台" },
  deepseek: { name: "DeepSeek", where: "DeepSeek 开放平台" },
  mimo: { name: "小米 MiMo", where: "小米 MiMo 开放平台" },
  socialdata: { name: "SocialData", stops: "X（推特）上的新内容收不到", where: "SocialData 后台" },
  jina: { name: "Jina", stops: "部分文章取不到正文", where: "Jina 后台" },
};
const provider = (service: string) => serverModules().find((module) => module.providers?.[service])?.providers?.[service] ?? PROVIDERS[service];
export const providerName = (service: string) => provider(service)?.name ?? service;
export const providerStops = async (service: string, models?: ReadonlySet<string>): Promise<string> => {
  const p = provider(service);
  return p ? (p.stops ?? modelStops(service, models)) : "相关功能停了";
};
export const providerConsole = (service: string) => provider(service)?.where ?? `${service} 后台`;

const REFUSED_PREFIX = "provider.refused.";
const ACCESS_TITLE = "阿里云百炼提示模型未开通";

/** Paid services that refuse us (no balance, a dead key), and daily budgets used up. */
async function providerFindings(now: number, open: AlertState): Promise<Finding[]> {
  const out: Finding[] = [];
  const ongoing = Object.keys(open).filter(key => key.startsWith(REFUSED_PREFIX)).map(key => key.slice(REFUSED_PREFIX.length).split(":")[0]!);
  const failures = await sql<{ service: string; model: string | null; error: string; n: number; latest: Date }[]>`
    SELECT service, model, error, count(*)::int AS n, max(started_at) AS latest FROM receipt_attempts a
    WHERE status = 'failed' AND (started_at > ${new Date(now - 3600_000)} OR service = ANY(${ongoing})) AND error IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM receipt_attempts good WHERE good.service = a.service AND good.model IS NOT DISTINCT FROM a.model AND good.status = 'received' AND good.started_at > a.started_at)
    GROUP BY service, model, error ORDER BY latest DESC`;
  const models = new Map<string, { service: string; model: string | null; n: number; last: string; latest: number; accessOnly: boolean }>();
  for (const p of failures) {
    const accessOnly = p.error === ACCESS_RETRY_INTERRUPTED || p.error.startsWith(ACCESS_RETRIES_EXHAUSTED);
    if (!accessOnly && !providerAccessRefused(p.service, p.error)) continue;
    const key = `${REFUSED_PREFIX}${p.service}${p.model === null ? "" : `:${encodeURIComponent(p.model)}`}`;
    const summary = models.get(key) ?? { service: p.service, model: p.model, n: 0, last: p.error.slice(0, 200), latest: p.latest.getTime(), accessOnly };
    // A second request reporting a model denial cannot displace an unresolved account refusal.
    if (summary.accessOnly && !accessOnly) {
      summary.accessOnly = false;
      summary.last = p.error.slice(0, 200);
    }
    summary.n += p.n;
    models.set(key, summary);
  }
  for (const [key, p] of models) {
    if (!open[key] && p.latest <= now - 3600_000) continue;
    const service = p.service;
    const scope = p.model === null ? undefined : new Set([p.model]);
    const unused = scope && !provider(service)?.stops && !(await stepsOnService(service, scope)).length;
    const title = p.accessOnly ? ACCESS_TITLE : `${providerName(service)} 拒绝调用，需要核对账号或额度`;
    out.push({
      key,
      level: unused ? "later" : "today",
      ...(unused ? {} : { owner: true as const }),
      title: unused ? `${providerName(service)} 的旧模型限制尚未验证` : title,
      impact: unused ? "当前处理步骤未使用这些受限模型；旧限制仍未验证" : await providerStops(service, scope),
      heals: p.accessOnly
        ? (p.last === ACCESS_RETRY_INTERRUPTED ? "自动重试中断，尚未确认恢复" : "自动重试两次仍被拒绝，需核对访问权限")
        : "需先恢复访问，再确认失败任务已接续",
      action: p.accessOnly ? "去阿里云百炼控制台核对模型访问权限，恢复后让 AI 核实调用并补跑失败任务" : `去${providerConsole(service)}看余额、套餐和消费上限；充值或恢复后让 AI 核实调用并补跑刚才失败的任务（后台看着都正常的话，也把这条发给 AI 查原因）`,
      detail: `${p.model !== null ? `模型 ${p.model}；` : ""}最近一次成功后有 ${p.n} 个请求最终被拒，尚未取得后续成功调用：${p.last}`,
    });
  }
  const capped = await sql<{ service: string; per_day: number; used: number }[]>`
    SELECT b.service, b.per_day, count(a.id)::int AS used FROM budgets b
    JOIN receipt_attempts a ON a.service = b.service AND a.origin = 'live' AND a.started_at > now() - interval '1 day'
    WHERE b.per_day > 0 GROUP BY 1, 2 HAVING count(a.id) >= b.per_day`;
  for (const c of capped) {
    out.push({
      key: `budget.day.${c.service}`,
      level: "later",
      title: `${providerName(c.service)} 过去 24 小时的调用额度用完了`,
      impact: `${await providerStops(c.service)}，直到额度随时间腾出来`,
      heals: "会，额度按 24 小时滚动恢复",
      action: "这次不用处理；如果经常出现，再决定要不要调高额度",
      detail: `24 小时内 ${c.used} 次，上限 ${c.per_day}（budgets 表）`,
    });
  }
  return out;
}

type PrivateNotice = ReturnType<typeof formatAlert> & { id: string; recovery: boolean };

interface AlertEntry {
  title: string;
  since: string;
  sentAt?: string;
  /** The level last told: a problem that turns more urgent is told at once (escalated). */
  level?: Level;
  /** Finding.stage last told. */
  stage?: number;
  /** Finding.settles of the latest finding, and the first round that no longer found it. */
  settles?: number;
  goneAt?: string;
  privateOwner?: true;
  privateNotice?: PrivateNotice;
  handedAt?: string;
  /** When the hub took it once more, for not being ended in time (once per incident); null while it is yet to. */
  againAt?: string | null;
  /** Null means queued for durable dispatch, not accepted yet. */
  takeoverAt?: string | null;
  recurrence?: number;
  previousIncidents?: string;
  priorRuns?: number[];
  unreadableAt?: string;
  /** The owner was last told of it as the agent's to end. */
  agentHas?: boolean;
}
type AlertState = Record<string, AlertEntry>;

async function saveAlertEntry(key: string, entry: AlertEntry) {
  await sql`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.state', ${sql.json({ [key]: entry } as never)}, 'alerts')
            ON CONFLICT (key) DO UPDATE SET value = coalesce(settings.value, '{}'::jsonb) || EXCLUDED.value, updated_at = now()`;
}

const DAILY_PREFIX = "report.daily:";
const dailyDate = (key: string) => key.startsWith(DAILY_PREFIX) && isValidDate(key.slice(DAILY_PREFIX.length))
  ? key.slice(DAILY_PREFIX.length) : undefined;
/** Missing dailies are looked for, and announced ones followed, over the last seven Beijing calendar days. */
const dailyScanFrom = (now: number) => addDays(beijingDate(now), -6);

async function alertState(): Promise<AlertState> {
  const [row] = await sql<{ value: AlertState }[]>`SELECT value FROM settings WHERE key = 'alerts.state'`;
  return { ...(row?.value ?? {}) };
}

/** When recurrence analysis was last requested, by key, for the last day. */
async function returnsTold(now: number): Promise<Record<string, string>> {
  const [row] = await sql<{ value: Record<string, string> }[]>`SELECT value FROM settings WHERE key = 'alerts.returns'`;
  return Object.fromEntries(Object.entries(row?.value ?? {}).filter(([, at]) => now - Date.parse(at) < DAY_MS));
}

/** A handed-over incident the owner is not to hear of for now: until when and why. `since` ties it to that incident. */
export interface HeldAlert { since: string; until: string; reason: string; by: string; at: string }

async function savedHolds(): Promise<Record<string, HeldAlert>> {
  const [row] = await sql<{ value: Record<string, HeldAlert> }[]>`SELECT value FROM settings WHERE key = 'alerts.held'`;
  return row?.value ?? {};
}

/**
 * The agent looked at an incident it was handed and judged it not a fault (10-25: a quiet Saturday morning
 * escalated as "停止收录"), or has asked the owner or booked a recheck (12-07: the card went out in 3 minutes, and
 * the owner was still told the agent was stuck): the owner is not told of that incident before `until`, a day at
 * most, nor reminded when told already. Past it, or for a later incident, the handoff runs as before, and the
 * owner reads `reason` as what the agent found. Audited.
 */
export async function holdAlert(key: string, reason: string, until: Date, actor: string, now = Date.now()): Promise<HeldAlert> {
  if (!reason?.trim()) throw new Error("reason is required");
  if (!(until.getTime() > now && until.getTime() <= now + DAY_MS)) throw new Error("hold until a time within the next day");
  const state = await alertState();
  const open = state[key];
  if (!open?.handedAt || (open.sentAt && !open.agentHas)) throw new Error(`not an open incident the agent has: ${key}`);
  const before = (await savedHolds())[key] ?? null;
  const held: HeldAlert = { since: open.since, until: until.toISOString(), reason: reason.trim(), by: actor, at: new Date(now).toISOString() };
  await sql.begin(async (tx) => {
    // Merged by key in the row itself, so holds written at the same time all stand; those of closed
    // incidents are dropped here. An ended one stays while its incident is open: its reason is what the owner is told.
    await tx`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.held', ${tx.json({ [key]: held } as never)}, ${actor})
             ON CONFLICT (key) DO UPDATE SET value = coalesce((SELECT jsonb_object_agg(k, v) FROM jsonb_each(settings.value) AS e(k, v)
               WHERE k = ANY(${sql.array(Object.keys(state))}::text[])), '{}'::jsonb) || EXCLUDED.value,
               updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await audit(actor, "alert.hold", `alert:${key}`, held.reason, before, held, { db: tx });
  });
  return held;
}

async function dailyReportFindings(now: number, open: AlertState): Promise<Finding[]> {
  if (!collectionEnabled() || !modelsOn()) return [];
  const today = beijingDate(now);
  const [activity] = await sql<{ first_report: string | null; first_attempt: Date | null }[]>`
    SELECT (SELECT min(key) FROM reports WHERE kind = 'daily') AS first_report,
           (SELECT min(started_at) FROM job_runs WHERE job = 'reports.compose') AS first_attempt`;
  const starts = [activity?.first_report, activity?.first_attempt && beijingDate(activity.first_attempt)]
    .filter((date): date is string => !!date && isValidDate(date)).sort();
  const start = starts[0] ?? today;
  // New gaps and announced editions alike are followed for the scan window; settleDailies closes older ones.
  const from = dailyScanFrom(now);
  const dates = new Set(Object.keys(open).map(dailyDate).filter((date): date is string => !!date && date >= from));
  for (let date = from; date <= today; date = addDays(date, 1)) {
    if (date >= start) dates.add(date);
  }
  const overdue = [...dates].filter(date => now >= beijingAt(date, EDITION_TIMES.daily).getTime() + 2 * 3600_000).sort();
  if (!overdue.length) return [];
  const published = new Set((await sql<{ key: string }[]>`SELECT key FROM reports WHERE kind = 'daily' AND key IN ${sql(overdue)}`).map(r => r.key));
  return overdue.filter(date => !published.has(date)).map(date => ({
    key: `${DAILY_PREFIX}${date}`, level: "now",
    title: `${date} 的日报还没生成`, impact: `读者看不到 ${date} 的日报`,
    heals: "尚未补齐；需查看运行记录确认是否需要人工补做",
    action: "把这条发给 AI 排查补跑",
    detail: `reports daily ${date} 不存在；看 reports.compose 的运行记录`,
  }));
}

/**
 * Announced editions this round did not find, because generation is paused or they fell out of the scan
 * window. Only an edition that exists has recovered (checkAlerts says so); one still missing stays open
 * quietly within the window, and past it is closed with one message instead of being reminded about forever.
 */
async function settleDailies(open: AlertState, found: Set<string>, now: number): Promise<{ missing: Set<string>; sent: string[] }> {
  const missing = new Set<string>();
  const sent: string[] = [];
  const dates = Object.keys(open).filter((key) => !found.has(key)).map(dailyDate).filter((date): date is string => !!date);
  if (!dates.length) return { missing, sent };
  const published = new Set((await sql<{ key: string }[]>`SELECT key FROM reports WHERE kind = 'daily' AND key IN ${sql(dates)}`).map((r) => r.key));
  for (const date of dates.filter((date) => !published.has(date))) {
    const key = `${DAILY_PREFIX}${date}`;
    if (date >= dailyScanFrom(now)) {
      missing.add(key);
      continue;
    }
    await sendAlert(`${date} 的日报没能补出，停止提醒`, [`读者看不到 ${date} 的日报；缺期从 ${beijingStamp(new Date(open[key]!.since))} 起，已超出七天的检查范围`]);
    sent.push(`${key}:expired`);
    delete open[key];
  }
  return { missing, sent };
}

/**
 * Every 10 minutes: new problems and recoveries of the now/today levels go out; follow-ups wait for 09:00.
 */
export async function checkAlerts(now = Date.now()) {
  await settleInterruptedAccessRetries(now);
  const state = await alertState();
  const all = withoutCoveredFindings(await readFindings(now, state, INCIDENT_CHECKS));
  const handing = agentConfigured() && !all.some((f) => f.key === "webhook.transport");
  const returns = await returnsTold(now);
  const holds = await savedHolds();
  // A problem that comes back can carry the `since` it had (the last article's time): a hold placed before this one
  // was handed over is on the one before.
  const holdOn = (key: string, open?: AlertEntry) => {
    const last = holds[key];
    return last && open?.handedAt && last.since === open.since && last.at >= open.handedAt ? last : undefined;
  };
  const sent: string[] = [];
  async function tellPrivate(key: string, entry: AlertEntry, message: ReturnType<typeof formatAlert>, recovery = false) {
    const notice = entry.privateNotice ?? { ...message, id: `alert-private-${randomUUID()}`, recovery };
    if (!entry.privateNotice) {
      // The hub may accept a notice before its response is lost. Keep its exact key and text across runs.
      entry = { ...entry, privateNotice: notice };
      await saveAlertEntry(key, entry);
      state[key] = entry;
    }
    if (await sendAlert(notice.title, notice.lines, notice.id) === "pending") return;
    if (notice.recovery) delete state[key];
    else state[key] = { ...entry, sentAt: new Date(now).toISOString(), privateNotice: undefined };
    sent.push(notice.recovery ? `${key}:recovered` : key);
  }
  for (const [key, entry] of Object.entries(state)) {
    if (entry.privateNotice) await tellPrivate(key, entry, entry.privateNotice);
  }
  for (const f of all) {
    const open = state[f.key];
    if (open?.privateNotice) continue;
    if (f.level === "later") {
      // Switching before the first check changes the impact, not whether access has recovered.
      if (f.key.startsWith(REFUSED_PREFIX) && !open) state[f.key] = { title: f.title, since: new Date(now).toISOString() };
      continue;
    }
    if (f.agentOnly) {
      const since = open?.since ?? (f.since ?? new Date(now)).toISOString();
      state[f.key] = { title: f.title, since };
      continue;
    }
    if (f.tellAfter) {
      const entry = open ?? { title: f.title, since: new Date(now).toISOString() };
      if (entry.sentAt || now - Date.parse(entry.since) < f.tellAfter) {
        state[f.key] = entry;
        continue;
      }
    }
    const hold = holdOn(f.key, open);
    const held = handing && !f.owner && !!hold && now < Date.parse(hold.until);
    if (handing && !f.owner && !open?.sentAt) {
      const handedAt = open?.handedAt ?? new Date(now).toISOString();
      const againAt = open?.againAt;
      const at = open?.takeoverAt ?? againAt ?? handedAt;
      const late = !held && now - Date.parse(at) >= (againAt ? AGAIN_MS : HANDED_MS[f.level]);
      const entry: AlertEntry = { ...open, title: f.title, since: open?.since ?? (f.since ?? new Date(now)).toISOString(), handedAt };
      state[f.key] = entry;
      if (!open && !returns[f.key]) {
        const prior = await handoffs(f.key, new Date(now - DAY_MS));
        const count = 1 + prior.length;
        if (count >= RETURNS) {
          entry.recurrence = count;
          entry.previousIncidents = prior.slice(0,2).map(p => beijingStamp(p.at) + (p.hub ? " 中台事件 " + p.hub : "")).join("、");
          returns[f.key] = handedAt;
        }
      }
      if (!late || againAt === null || entry.takeoverAt === null) continue;
      const step = entry.takeoverAt ? "takeover" : againAt ? "again" : "initial";
      const progress = await alertProgress({ ...f, since: new Date(handedAt) }, step);
      if (progress.state === "unavailable") {
        // Allow a transient read failure, but never equate it to a stopped process.
        entry.unreadableAt ??= new Date(now).toISOString();
        if (now - Date.parse(entry.unreadableAt) < AGAIN_MS) continue;
      } else {
        delete entry.unreadableAt;
        if (progress.state !== "finished") continue;
        if (step !== "takeover") {
          entry.priorRuns = progress.runs;
          if (step === "initial") entry.againAt = null;
          else entry.takeoverAt = null;
          continue;
        }
      }
    }
    // A persistent incident already reported to the owner needs a recovery, not hourly repeats.
    if (open?.agentHas && !escalated(open, f)) continue;
    const accountRefusal = f.key.startsWith(REFUSED_PREFIX) && open?.title === ACCESS_TITLE && f.title !== ACCESS_TITLE;
    if (open?.sentAt && (held || f.once || now - Date.parse(open.sentAt) <= REPEAT_MS[f.level]) && !escalated(open, f) && !accountRefusal) continue;
    const since = open ? new Date(open.since) : (f.since ?? new Date(now));
    // Claim AI was notified only after the hub actually accepts this incident's wake; persist the occurrence
    // timestamp first so a failed owner send or crash after waking cannot mint a second incident ID on retry.
    let woken = false;
    if (handing && f.agentFirst) {
      if (!open) {
        const entry = { title: f.title, since: since.toISOString() };
        state[f.key] = entry;
        await saveAlertEntry(f.key, entry);
      }
      woken = await wakeAgent({ ...f, since: open?.handedAt ? new Date(open.handedAt) : since }, now);
    }
    // A problem the agent has had and not closed: the owner learns it is the agent's, and for how long.
    const agentHas = handing && !f.owner && !!open?.handedAt;
    const shown = agentHas
      ? { ...f, heals: `AI 接手 ${duration(now - Date.parse(open.handedAt!))}，${open.takeoverAt ? "独立复核后问题仍在" : "处理结果尚未确认"}${hold ? `；上次进展：${hold.reason}` : ""}`,
          action: "系统会继续监测，恢复后通知你。已有待决定的卡片时只需处理原卡片" }
      : woken
        ? { ...f, action: "已自动通知 AI 排查处理，修不好或要你拍板时会再找你；恢复后会再发一条通知" }
        : f;
    // Nearer its end is news, not the first notice repeated: used up just now has not lasted a week.
    const msg = nearer(open, f) ? formatAlert(shown, new Date(now), now) : formatAlert(shown, since, now, !!open?.sentAt);
    const entry = { ...open, title: f.title, since: since.toISOString(), stage: f.stage };
    if (f.owner === "private") {
      await tellPrivate(f.key, { ...entry, privateOwner: true, agentHas: false }, msg);
      continue;
    }
    await sendAlert(msg.title, msg.lines);
    state[f.key] = { ...entry, sentAt: new Date(now).toISOString(), level: f.level, agentHas };
    sent.push(f.key);
  }
  for (const f of all) {
    const open = state[f.key];
    if (!open) continue;
    const { settles: _settles, goneAt: _goneAt, ...entry } = open;
    // An incident told before levels were kept: from here on its level is the one found now.
    if (entry.sentAt && !entry.level) entry.level = f.level;
    state[f.key] = f.settles ? { ...entry, settles: f.settles } : entry;
  }
  const found = new Set(all.map((f) => f.key));
  const dailies = await settleDailies(state, found, now);
  sent.push(...dailies.sent);
  for (const [key, open] of Object.entries(state)) {
    if (found.has(key) || dailies.missing.has(key) || open.privateNotice) continue;
    // Gone for less than its settling time, counted from the first round that no longer found it: it may
    // come back as the same incident, told or not.
    const goneAt = open.settles ? Date.parse(open.goneAt ?? new Date(now).toISOString()) : null;
    if (goneAt !== null && now - goneAt < open.settles!) {
      state[key] = { ...open, goneAt: new Date(goneAt).toISOString() };
      continue;
    }
    // Only incidents previously announced to the owner get a recovery.
    if (!open.sentAt) {
      delete state[key];
      continue;
    }
    const msg = formatRecovery(open.title, new Date(open.since), goneAt ?? now);
    if (open.privateOwner) {
      await tellPrivate(key, open, msg, true);
      continue;
    }
    const [dropped] = key === "deliveries.failed" ? await sql`SELECT count(*)::int AS n FROM deliveries d
      WHERE d.status IN ('failed','skipped') AND d.updated_at>${new Date(Date.parse(open.since)-86400_000)}
        AND EXISTS(SELECT 1 FROM audit_log a WHERE a.action='delivery.drop' AND a.subject='delivery:' || d.id AND a.created_at>=d.updated_at)` : [];
    if (dropped?.n) await sendAlert(`已结束跟进：${open.title}`, [`${dropped.n} 条旧通知已决定不再补发，未确认送达`]);
    else await sendAlert(msg.title, msg.lines);
    sent.push(`${key}:${dropped?.n ? "closed" : "recovered"}`);
    delete state[key];
  }
  await sql`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.state', ${sql.json(state as never)}, 'alerts')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await sql`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.returns', ${sql.json(returns)}, 'alerts')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  // Revisit every open incident: a crash between saving the owner's alert and dispatching cannot lose it.
  // Transport receipts retain IDs across uncertain responses, independently from owner reminders.
  for (const f of all) if (f.level !== "later" && f.key !== "webhook.transport" && f.owner !== "only" && f.owner !== "private" && state[f.key]) {
    const entry = state[f.key]!;
    // The handoff tells incidents apart where `since` cannot: the hub takes an ID once.
    const incident = { ...f, since: new Date(entry.handedAt ?? entry.since) };
    const first = entry.recurrence ? {
      ...incident, title: `复发排查：${f.title}`,
      detail: `24 小时内第 ${entry.recurrence} 次出现。前两次为 ${entry.previousIncidents}。核对原因、改动和验证，复现根因后补回归并跟踪复发。\n${f.detail ?? ""}`,
    } : incident;
    if (!(await wakeAgent(first, now))) continue;
    const take = entry.takeoverAt === null;
    if (!take && entry.againAt !== null) continue;
    const hold = holdOn(f.key, entry);
    const left = hold ? `上次留的话（${beijingStamp(hold.at)}）：${hold.reason}` : "没有收到进展";
    const note = `${beijingStamp(entry.handedAt!)} 派过一次，到点还没好；${left}。上一轮 ${entry.priorRuns?.join("、")} 已结束，先核对处理结果和未完改动。`;
    // An accepted but unrouted wake has a durable id too. Reconcile that exact step
    // instead of leaving it in the pre-dispatch state forever.
    if (await wakeAgent(incident, now, note, take) || await agentReceipt(incident, take ? "takeover" : "again") === "unrouted") {
      const accepted = new Date(now).toISOString();
      await saveAlertEntry(f.key, take ? { ...entry, takeoverAt: accepted } : { ...entry, againAt: accepted });
    }
  }
  await flushAgentEvents();
  // A live worker can still have a broken alert task. Stamp only fully completed checks.
  await sql`INSERT INTO settings (key,value,updated_by) VALUES ('alerts.checked','{}','alerts')
            ON CONFLICT (key) DO UPDATE SET updated_at=now()`;
  return { open: Object.keys(state), sent };
}

/**
 * What a closure covers. "observed": the failures seen by its time (a fix whose old failures still sit in
 * the window): any new one reopens it, as on 10-17 when HN detail failures went on after "fixed". "ongoing":
 * the condition itself, judged acceptable (an upstream that fails a few times a day and recovers, dates
 * missing by rule): it holds through new failures for a week, then the condition is listed and judged again.
 * A source that stops working is another follow-up (`sources.failing.*`), never covered by either.
 */
export type ClosureScope = "observed" | "ongoing";
const ONGOING_CLOSURE_MS = 7 * 86_400_000;

/** A follow-up someone judged not worth fixing: who, when and why; `until` ends an ongoing closure. */
export interface DismissedFollowUp { title: string; reason: string; by: string; at: string; until?: string }

/** The follow-ups closed as not to be fixed, by key. */
async function savedDismissals(): Promise<Record<string, DismissedFollowUp>> {
  const [row] = await sql<{ value: Record<string, DismissedFollowUp> }[]>`SELECT value FROM settings WHERE key = 'alerts.dismissed'`;
  return row?.value ?? {};
}

/** The closures still covering a current follow-up (ClosureScope). */
export async function dismissedFollowUps(findings?: Finding[], now = Date.now()): Promise<Record<string, DismissedFollowUp>> {
  const current = findings ?? await sourceFollowUps(now);
  return Object.fromEntries(Object.entries(await savedDismissals()).filter(([key, closed]) => {
    const finding = current.find(f => f.key === key);
    if (!finding) return false;
    if (closed.until) return now < Date.parse(closed.until);
    return !finding.observedAt || finding.observedAt.getTime() <= Date.parse(closed.at);
  }));
}

/**
 * Closes a current source follow-up as not to be fixed, with the reason (audited): the digest stops listing
 * it. Only these name one source and one problem; a follow-up that counts many records would hide records
 * that arrive later. `scope` says what it covers (ClosureScope); disappearance also lapses the closure.
 */
export async function dismissFollowUp(key: string, reason: string, actor: string, now = Date.now(), scope: ClosureScope = "observed"): Promise<DismissedFollowUp> {
  if (!reason?.trim()) throw new Error("reason is required");
  const finding = (await sourceFollowUps(now)).find((f) => f.key === key);
  if (!finding) throw new Error(`not a current source follow-up: ${key}`);
  const before = (await savedDismissals())[key] ?? null;
  const dismissed: DismissedFollowUp = { title: finding.title, reason: reason.trim(), by: actor, at: new Date(now).toISOString(),
    ...(scope === "ongoing" ? { until: new Date(now + ONGOING_CLOSURE_MS).toISOString() } : {}) };
  await sql.begin(async (tx) => {
    await tx`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.dismissed', ${tx.json({ [key]: dismissed } as never)}, ${actor})
             ON CONFLICT (key) DO UPDATE SET value = settings.value || EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await audit(actor, "followup.dismiss", `followup:${key}`, dismissed.reason, before, dismissed, { db: tx });
  });
  return dismissed;
}

/** Undoes a closure (audited): the digest lists the follow-up again while it lasts. Null when it is not closed. */
export async function restoreFollowUp(key: string, reason: string, actor: string): Promise<DismissedFollowUp | null> {
  if (!reason?.trim()) throw new Error("reason is required");
  const before = (await savedDismissals())[key];
  if (!before) return null;
  await sql.begin(async (tx) => {
    await tx`UPDATE settings SET value = value - ${key}::text, updated_by = ${actor}, updated_at = now() WHERE key = 'alerts.dismissed'`;
    await audit(actor, "followup.restore", `followup:${key}`, reason.trim(), before, null, { db: tx });
  });
  return before;
}

/** 09:00: the open follow-ups, one list; nothing when there are none. Closures whose problem is gone lapse here.
 *  Agent-only handoffs stay on the ops list and are not part of the owner's message. */
export async function sendDigest(now = Date.now()) {
  const findings = await readFindings(now);
  // A source's closure remains in effect while a provider alert temporarily covers its failure.
  const dismissed = await dismissedFollowUps(findings, now);
  const lapsed = Object.keys(await savedDismissals()).filter((key) => !dismissed[key]);
  if (lapsed.length) await sql`UPDATE settings SET value = value - ${sql.array(lapsed)}::text[], updated_at = now() WHERE key = 'alerts.dismissed'`;
  const found = withoutCoveredFindings(findings).filter((f) => f.level === "later");
  const items = found.filter((f) => !dismissed[f.key] && !f.agentOnly);
  const lines = items.map((f, i) => `${i + 1}. ${f.title}${f.detail ? `\n   ${f.detail}` : ""}`);
  // Once the hub has the list, the agent works through it alone and passes on what is still the owner's. Without
  // an agent, or when the list did not get through, the owner gets it as before.
  const taken = found.some(f => !dismissed[f.key]) && await wakeDigest(beijingDate(now), lines.length || found.length);
  const toldOwner = lines.length > 0 && !taken;
  if (toldOwner) await sendAlert(`📋 系统日报 · ${beijingDay(now)}`, ["以下事项需要跟进，具体影响见各条说明；可把整条转给 AI 处理。", ...lines]);
  await flushAgentEvents();
  return { items: lines.length, toldOwner };
}
