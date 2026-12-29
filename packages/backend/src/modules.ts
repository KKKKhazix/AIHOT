// The backend's sockets for modules (modules/<name>/server.ts). The api and worker processes install the
// site's list when they start (site/modules/server.ts); the engine reads the sockets when it needs them and
// never imports a module, so it runs the same with none installed: the open-source edition, and the
// engine's own tests. Each socket names the engine file that reads it.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { WorkOptions } from "pg-boss";
import type { z } from "zod";
import type { Text } from "@aihot/contracts/i18n";
import type { MentionTarget } from "@aihot/contracts/mentions";
import type { Brand } from "@aihot/contracts/site";
import type { Db } from "./db.ts";
import { engineL0Routes, type L0SnapshotRoute, type PublicCacheScope } from "@aihot/contracts/http-cache";
import { notifyPublicCache } from "./lib/cache-notify.ts";
import type { EditorialPolicy } from "./editorial/policy.ts";
import type { QueueOptions } from "./jobs/queue.ts";
import type { Finding, FollowUp } from "./lib/alerts.ts";
import type { WantedText } from "./publication/english.ts";
import type { TopicHistory, TopicHistoryCard, TopicActivity } from "@aihot/contracts/site";
import type { Topic, TopicMember } from "./publication/topics.ts";

/** A cron schedule (Asia/Shanghai), recorded in job_runs like the engine's (apps/worker/src/schedules.ts). */
export interface Scheduled {
  name: string;
  cron: string;
  run: () => Promise<unknown>;
  missed?: "skip" | "once";
  /** Read when the worker starts, after the modules are installed: false removes the schedule; run history remains. */
  when?: () => boolean;
  /**
   * High-frequency schedules can omit idle `job_runs` rows between periodic heartbeats (ms).
   * Runs that throw, report work (`hasWork`), report an anomaly (`isAnomaly`), or recover always persist.
   */
  quietHeartbeatMs?: number;
  /** True when a successful run produced real work that should be logged immediately to `job_runs`. */
  hasWork?: (result: unknown) => boolean;
  /** True when a successful run observed an anomaly (e.g. probe failures); persists each anomalous tick and its recovery. */
  isAnomaly?: (result: unknown) => boolean;
}

/** A model step (editorial/models.ts); its default model comes from site/models.ts, else `default`. */
export interface ModelStep {
  label: string;
  env: string;
  /** Receipt purposes it produces (for the admin statistics). */
  purposes: string[];
  /** The step needs a model that reads images. */
  vision?: boolean;
}

/**
 * Something Agents can ask: an address under /api/v1/agent (routes/agent.ts) and an MCP tool with the
 * same answer (routes/mcp.ts), named in the guide (publication/agent.ts) and in llms.txt.
 */
export interface AgentAbility {
  /** Address under /api/v1/agent: "/status". */
  path: string;
  /** Named in the guide's first sentence, after the engine's abilities: "服务状态". */
  title: string;
  /** The guide's table row: what the user wants to know. */
  ask: string;
  /** The Markdown answer. */
  answer: () => Promise<string>;
  etagPrefix: string;
  cacheControl: string;
  mcp: {
    /** The tool name after the site's prefix: "get_status". */
    tool: string;
    /** What the server's instructions say it is for: "for service status". */
    use: string;
    description: string;
    input: z.ZodObject;
    /** The text (the same answer) and the structured content. */
    run: (args: Record<string, unknown>) => Promise<{ text: string; structured: Record<string, unknown> }>;
  };
}

/** Lines of /llms.txt (publication/llms.ts), each placed in its section. */
export interface LlmsLines {
  /** The public API list, after the engine's news endpoints. */
  api?: string[];
  /** Polling rhythm, a clause each, before the RSS one ("X 每 10 分钟读一次 …；"). */
  pace?: string[];
  /** The site's main pages, after the topics. */
  pages?: string[];
  /** What the topics section's opening sentence goes on to say about the topic pages, a clause each after "；". */
  topics?: string[];
  /** Sentences after the access section's opening one. */
  access?: Text[];
  /** Its clients built on the Agent guide, by name: the guide's line says Agents without them read it, and that they read it too. */
  guideClients?: string[];
  /** Ways in of its own beside MCP, RSS and the API, a line each after the guide's. */
  ways?: string[];
  /** Registered canonical paths currently returning 404 on Chinese (e.g. below minimum live item thresholds), omitted from /llms.txt. */
  inactiveZhPaths?: string[];
  /** Registered canonical paths currently returning 404 on English (e.g. below minimum live item thresholds), omitted from /en/llms.txt. */
  inactiveEnPaths?: string[];
}

/**
 * A job queue of its own, beside the engine's (jobs/queue.ts): created with its options on first use, worked
 * by the worker (workModuleQueues), and filled with `enqueueOn`, which types the data by the queue.
 */
export interface ModuleQueue<T = never> {
  /** "<module>.<what>". */
  name: string;
  /** Policy, retries and expiry (pg-boss createQueue). */
  options: QueueOptions;
  /** How the worker takes its jobs (pg-boss work). */
  worker: WorkOptions;
  /** All jobs taken together (batchSize); a failure retries the whole batch. */
  run: (data: T[]) => Promise<unknown>;
}

export function defineQueue<T>(queue: ModuleQueue<T>): ModuleQueue<T> {
  return queue;
}

export interface SitemapEntry {
  loc: string;
  /** Stable public-content identity for update notifications; never rendered into the sitemap. */
  revision?: string;
  lastmod?: Date | null;
  changefreq?: string;
  priority?: number;
  /** Set false while content needs translation. Only registered English pages are listed. */
  english?: boolean;
}

/**
 * What happened in the engine, for modules that act on it (`emit` below). A handler runs in the process
 * that made the change and, given one, inside its transaction.
 */
export interface EngineHooks {
  /**
   * An article's public content changed; a former event is included when its membership moved.
   * `reduced`: something public is now shown less, as publication judged it (`PublishResult`).
   */
  articleChanged: (change: { id: string; kind: "detail" | "body" | "content"; reduced?: boolean; materialRevision?: true; reason: string; previousStoryIds?: number[]; previousTopicSlugs?: string[]; extraMediaUrls?: string[] }, tx: Db) => Promise<void>;
  /** A source's articles were published again after changing its public metadata or permissions. */
  sourceRepublished: (change: { sourceId: string }) => Promise<void>;
  /**
   * Upstream media newly revoked at origin (media_revocations rows inserted, not just extended): their signed
   * /api/img-proxy copies must leave the edge. Committed with the revocation, so a retried job never loses one.
   */
  mediaRevoked: (change: { urls: string[] }, tx: Db) => Promise<void>;
  /** A source left `editorial` participation mode inside the admin edit transaction (before async republish finishes). */
  sourceLeftEditorial: (change: { sourceId: string }, tx: Db) => Promise<void>;
  /** A report was published, or what one shows changed. */
  reportsChanged: (change: { reason: string }, tx: Db) => Promise<void>;
  /** One or more stories changed outside an article publication (digest updated/cleared, or stories merged). */
  storyChanged: (change: { publicIds: string[]; reason: string; digestOnly?: true }, tx: Db) => Promise<void>;
  /** A module's public data changed and its cached surfaces need invalidation. */
  moduleChanged: (change: { module: string; target?: string; urls?: string[]; prefixes?: string[]; reason: string; secondPass?: boolean }, tx: Db) => Promise<void>;
  /** The English worker stored one or more newly translated texts in english_copy. */
  englishStored: (change: { stored: number }) => Promise<void>;
  /** The api answered a request. Never awaited and must not throw. */
  requestAnswered: (req: FastifyRequest, reply: FastifyReply, path: string) => void;
  /**
   * A public exit took a client's request: "rss" (routes/feeds.ts, a feed is sent), "mcp" (routes/mcp.ts,
   * past its host and origin checks) or a module's own. Never awaited and must not throw.
   */
  exitServed: (exit: string, req: FastifyRequest) => void;
  /** An unhandled server or worker failure was logged. Never awaited and must not throw. */
  serverError: (event: ServerErrorEvent) => void;
}

export interface ServerErrorEvent {
  source: "api" | "media" | "worker" | "web";
  phase: "request" | "job";
  msg: string;
  error: unknown;
  reqId?: string;
  method?: string;
  path?: string;
  route?: string;
  status?: number;
  ms?: number;
  job?: string;
  ua?: string;
}

/** Lightweight article summary available before remote body extraction runs (sources/uses.ts, jobs/content.ts). */
export interface SourceBodyCheck {
  title: string;
  excerpt: string | null;
  bodyText: string | null;
  url: string;
}

/** A use of sources a module declares (ServerModule.sourceUses). */
export interface SourceUse {
  /** Its name in the admin's source list. */
  label: string;
  /** The longest it lets its sources wait between reads, in minutes; a faster pace of their own stays. */
  minutes?: number;
  /**
   * Whether hot_signal X accounts serving this use need unfiltered, real-time reads (`min_faves:0`,
   * no maturity delay) rather than keeping hot_signal's engagement-filtered delayed shards.
   * Omit or false: T2 hot_signal X accounts keep filtered 120m shards while T1/T1_5 official accounts stay unfiltered.
   */
  unfilteredX?: boolean;
  /**
   * When a non-editorial source only extracts full bodies for this use, decide from what the listing
   * already gave whether fetching the article page or X Article is worth the cost. Omit to read every post whole.
   */
  needsBody?: (post: SourceBodyCheck) => boolean;
  /** Optional source config keys owned by this module (validated in `sources/config-keys.ts` across all source kinds). */
  configKeys?: Record<string, (value: unknown) => boolean>;
}

/** Input for a module's deterministic pre-model feedback guard (operations/feedback.ts). */
export interface FeedbackCheck {
  content: string;
  hasScreenshot: boolean;
  pagePath: string | null;
}

/** Decision from a module's deterministic feedback guard: protect from auto-drop, auto-settle as spam, or defer to the model. */
export type FeedbackGuardVerdict =
  | { action: "keep" }
  | { action: "spam"; reason: string };

/** What a topic page asks a module's part of it (publication/topics.ts loadTopicPage). */
export interface TopicPageAsk {
  topic: Topic;
  page: number;
  /** The topic's members, newest first, as the topic index read them (it is kept a minute). */
  members: readonly TopicMember[];
  /** What its `index` computed with that index. */
  index: unknown;
  /** The page's time. */
  now: Date;
}

/** A reminder in a JSON answer, as its top-level `notice`. */
export interface JsonNotice {
  notice: object;
  /** It depends on what shared caches do not tell apart (the User-Agent): the answer is then kept in none. */
  private?: boolean;
}

export interface Previewer {
  name: string;
  actor: string;
}

/**
 * Retention and storage class of each PostgreSQL table owned by the engine or a module:
 * - `"bounded"`: pruned or payload-compacted automatically by daily retention (`operations/retention.ts` or module `retention`).
 * - `"core"`: bounded core business truth, configuration, or primary entity ledger.
 * - `"pending_removal"`: write-stopped legacy table awaiting blue/green drop in a follow-up migration.
 */
export type TableRetentionClass = "bounded" | "core" | "pending_removal";

export interface WatchdogWindow { eventId: string; from: number; until: number; postedAt?: number; historyOnly?: boolean; historyFrom?: number }

/** Older probes read the primary window directly. Other schedules are independent. */
type WatchdogSchedule = (WatchdogWindow & { additional?: Record<string, WatchdogWindow> })
  | { eventId?: never; additional: Record<string, WatchdogWindow> };

export interface ServerModule {
  /** Its folder under modules/. */
  name: string;
  /** Who besides the engine's admin may open gray pages (ModulePage.gray) and read their data (admin/preview.ts). */
  preview?: (cookieHeader: string | undefined) => Promise<Previewer | null>;
  /** Admits only ModulePage.admin pages and their read-only data, not other /api/admin permissions. */
  admin?: (cookieHeader: string | undefined) => Promise<Previewer | null>;
  /** Sources whose selected articles keep independent cards/seats without changing admission or event identity (publication/rules.ts, scope.ts). */
  independentSelectedSources?: readonly string[];
  /** Another account of an independent source's author, by source id: its post gives way to the article on the same news (events/cards.ts). */
  independentSelectedEchoes?: Readonly<Record<string, string>>;
  /** Its HTTP routes, and hooks on the app such as what to flush when it closes, registered before the engine's v1 fallbacks (apps/api/src/app.ts). */
  http?: (app: FastifyInstance) => void;
  /** Optional public schedule for the existing external health probe (apps/api/src/http/server.ts). */
  watchdog?: (now: number) => Promise<WatchdogSchedule | null>;
  /** Worker startup hook (runs after queues, schedules and heartbeat are live). */
  start?: () => Promise<void>;
  /** Flushes any in-memory buffers on non-HTTP process shutdown (worker, media). */
  stop?: () => Promise<void>;
  agent?: {
    abilities?: AgentAbility[];
    /** Questions answered by a web page's Markdown representation, without an MCP tool. */
    pages?: Array<{ ask: string; where: string }>;
    /** The guide's "请求" list (how to ask), after the engine's first entry. */
    requests?: Text[];
  };
  llms?: () => Promise<LlmsLines> | LlmsLines;
  sitemap?: {
    /** The XML lists URLs and dates. Change notifications also need content revisions. */
    entries?: (withRevisions: boolean) => Promise<SitemapEntry[]>;
  };
  models?: Record<string, ModelStep>;
  /** Paid services it supplies, named in provider-access and budget alerts (operations/alerts.ts). */
  providers?: Record<string, { name: string; where: string; stops: string }>;
  /** Cron schedules (the worker). */
  schedules?: Scheduled[];
  /** What is wrong now, for the owner's alerts (operations/alerts.ts), after the engine's problems. `open`: the keys still open. */
  alerts?: (now: number, open?: ReadonlySet<string>) => Promise<Finding[]>;
  /** Its share of the daily retention run (operations/retention.ts): what it deleted or aggregated. */
  retention?: (now: Date) => Promise<Record<string, unknown>>;
  /** PostgreSQL tables owned by this module, classified for retention governance (tests/architecture.test.ts). */
  tables?: Readonly<Record<string, TableRetentionClass>>;
  /** Write-stopped legacy columns (`table.column`) awaiting blue/green drop after offloading to disk. */
  pendingRemovalColumns?: readonly string[];
  on?: Partial<EngineHooks>;
  /**
   * The Chinese its English answers show, for the worker to translate (editorial/english.ts; publication/english.ts
   * textsIn gathers them through the answers' own overlays). Called every few minutes: keep it cheap when nothing changed.
   */
  english?: () => Promise<WantedText[]>;
  /** Topic pages (publication/topics.ts). */
  topics?: {
    /** Dated public histories are independent of selected report counts. */
    history?: {
      cards: ReadonlyMap<string, TopicHistoryCard>;
      /** Current end of the timeline, in one read for the whole directory. */
      latest?: (now: Date) => Promise<ReadonlyMap<string, TopicHistoryCard["last"]>>;
      /** Topic pages that explicitly cite an article even when it is outside their feed. */
      references: ReadonlyMap<string, string[]>;
      additional?: (row: { title: string; url: string; timeline_at: Date }) => string[];
      revisions?: (now: Date) => Promise<ReadonlyMap<string, string>>;
      read: (topic: Topic, now: Date) => Promise<TopicHistory | undefined>;
      activity: (topic: Topic, now: Date) => Promise<TopicActivity>;
    };
    /**
     * Its part of a topic page, under its name in TopicPage.modules; its web module draws it. The page names
     * reports only as they are now, so withdrawals and corrections apply although the index is a minute old.
     */
    page?: {
      /** Computed from every member of the topic index when the index is read, and kept with it. */
      index?: (members: readonly TopicMember[], now: Date) => Promise<unknown>;
      /**
       * The members it may name, read again with the page, and its part from them as they are now: one no
       * longer selected is missing, `topics` is its current membership. Null when it has no part on the page.
       * Work the part out inside `part`, from `current`: what `read` works out from `ask.members` is up to a
       * minute old, so a withdrawn or corrected report would stay on the page until the index is read again.
       */
      read: (ask: TopicPageAsk) => { recheck: string[]; part: (current: ReadonlyMap<string, TopicMember>) => unknown } | null;
    };
    /** Company marks by topic slug, drawn over the engine's monograms. */
    marks?: () => Promise<Record<string, Brand>>;
  };
  /**
   * Source kinds it collects in its own way (admin/sources.ts), by kind: `resumed` runs in the transaction
   * that enables a paused source of that kind, before its row is written; `fetchNow` takes over the admin's
   * manual fetch, and what it returns is recorded in the audit trail.
   */
  sourceKinds?: Record<string, {
    /** Preserve a collector's existing binding while the previous address is still available. */
    beforeConfigChange?: (sourceId: string, next: Record<string, unknown>, tx: Db) => Promise<void>;
    resumed?: (sourceId: string, tx: Db) => Promise<void>;
    fetchNow?: (source: { id: string; config: Record<string, unknown> }) => Promise<Record<string, unknown>>;
  }>;
  /**
   * Uses of sources besides the news pipeline, by name (sources.uses, sources/uses.ts): the module reads the
   * articles of the sources that name one itself, so nothing is collected twice.
   */
  sourceUses?: Record<string, SourceUse>;
  /** Its lines of the Monday message (operations/reports.ts): what changed this week, none when nothing did. */
  weekly?: (now: number) => Promise<string[]>;
  /** Its pages that names in the site's own text link to, such as a model's page by the model's name (publication/mentions.ts). */
  mentions?: () => Promise<MentionTarget[]>;
  /** Job queues of its own (jobs/queue.ts). */
  queues?: ModuleQueue[];
  /** Follow-ups (level later), after the engine's (operations/alerts.ts). */
  followUps?: (now: number) => Promise<FollowUp[]>;
  /** Reminder for the person behind a JSON request; the first module returning one supplies it. */
  jsonNotice?: (req: FastifyRequest) => JsonNotice | null;
  /** More keys a feedback sender is known by; a ban under any of them holds (operations/feedback.ts). */
  feedbackKeys?: (ip: string) => string[];
  /**
   * Its pages, by path ("/free-tokens"), whose reports it handles itself (operations/feedback.ts): they stay out
   * of the internal chat, and only their screenshots go to Feishu. It wakes whoever handles them (`alerts`).
   */
  feedbackPages?: readonly string[];
  /**
   * Deterministic pre-model guard for reports from its `feedbackPages` (operations/feedback.ts):
   * `"keep"` protects valid reports from model auto-drops (skipping the model call), `"spam"` settles
   * unambiguous spam with the given audit reason at zero model cost, and `null` defers to the noise model.
   */
  feedbackGuard?: (fb: FeedbackCheck) => FeedbackGuardVerdict | null;
  /** Publication suitability review before analysis, translation or event digests are stored (editorial/analyze.ts, editorial/translate.ts, events/digest.ts). */
  editorial?: EditorialPolicy;
  /** Canonical queryless public routes eligible for L0 pre-compressed disk snapshots. */
  l0Routes?: readonly L0SnapshotRoute[];
}

export function editorialPolicy(): EditorialPolicy {
  for (const m of installed) if (m.editorial) return m.editorial;
  return {};
}

export function defineServerModule(module: ServerModule): ServerModule {
  return module;
}

let installed: readonly ServerModule[] = [];

function assertUniqueKeys(kind: string, entries: Iterable<readonly [string, string]>) {
  const owners = new Map<string, string>();
  for (const [key, mod] of entries) {
    const prev = owners.get(key);
    if (prev !== undefined) throw new Error(`Duplicate module ${kind} "${key}" in "${prev}" and "${mod}"`);
    owners.set(key, mod);
  }
}

/** Called once by each process's entry point, and by a module's tests for that module. */
export function installModules(modules: readonly ServerModule[]): void {
  if (modules.filter((m) => m.preview).length > 1) throw new Error("Only one module may provide preview identity");
  if (modules.filter((m) => m.admin).length > 1) throw new Error("Only one module may provide admin identity");
  if (modules.filter((m) => m.editorial).length > 1) throw new Error("Only one module may provide editorial policy");
  assertUniqueKeys("name", modules.map((m) => [m.name, m.name] as const));
  assertUniqueKeys("agent path", modules.flatMap((m) => (m.agent?.abilities ?? []).map((a) => [a.path, m.name] as const)));
  assertUniqueKeys("MCP tool", modules.flatMap((m) => (m.agent?.abilities ?? []).map((a) => [a.mcp.tool, m.name] as const)));
  assertUniqueKeys("model step", modules.flatMap((m) => Object.keys(m.models ?? {}).map((k) => [k, m.name] as const)));
  assertUniqueKeys("provider", modules.flatMap((m) => Object.keys(m.providers ?? {}).map((k) => [k, m.name] as const)));
  assertUniqueKeys("source use", modules.flatMap((m) => Object.keys(m.sourceUses ?? {}).map((k) => [k, m.name] as const)));
  assertUniqueKeys("source config key", modules.flatMap((m) => Object.values(m.sourceUses ?? {}).flatMap((u) => Object.keys(u.configKeys ?? {}).map((k) => [k, m.name] as const))));
  assertUniqueKeys("source kind", modules.flatMap((m) => Object.keys(m.sourceKinds ?? {}).map((k) => [k, m.name] as const)));
  assertUniqueKeys("schedule", modules.flatMap((m) => (m.schedules ?? []).map((s) => [s.name, m.name] as const)));
  assertUniqueKeys("queue", modules.flatMap((m) => (m.queues ?? []).map((q) => [q.name, m.name] as const)));
  assertUniqueKeys("table", modules.flatMap((m) => Object.keys(m.tables ?? {}).map((k) => [k, m.name] as const)));
  installed = modules;
}

export function serverModules(): readonly ServerModule[] {
  return installed;
}

/** Canonical L0 snapshot routes: engine defaults plus every installed module's declarations. */
export function allL0Routes(hasEnglish: boolean): L0SnapshotRoute[] {
  const out = [...engineL0Routes(hasEnglish)];
  const seen = new Set(out.map((r) => r.path));
  for (const m of installed) {
    for (const r of m.l0Routes ?? []) {
      if (seen.has(r.path)) continue;
      seen.add(r.path);
      out.push(r);
    }
  }
  return out;
}

/** The first installed module's reminder for the person behind a JSON request. */
export function requestJsonNotice(req: FastifyRequest): JsonNotice | null {
  for (const m of installed) {
    const notice = m.jsonNotice?.(req);
    if (notice) return notice;
  }
  return null;
}

/** Tells every installed module about a server/worker error without blocking or throwing. */
export function notifyServerError(event: ServerErrorEvent): void {
  for (const m of installed) {
    try {
      m.on?.serverError?.(event);
    } catch {
      // error hooks must never break error handling
    }
  }
}

export async function startModules(): Promise<void> {
  for (const m of installed) {
    if (!m.start) continue;
    try {
      await m.start();
    } catch (error) {
      notifyServerError({ source: "worker", phase: "job", msg: `module ${m.name} start failed`, error, job: `${m.name}.start` });
    }
  }
}

export async function stopModules(): Promise<void> {
  for (const m of installed) {
    await m.stop?.().catch(() => {});
  }
}

/** Tells every installed module that handles it, one after another, and notifies origin caches. */
export async function emit<K extends Exclude<keyof EngineHooks, "requestAnswered" | "exitServed" | "serverError">>(hook: K, ...args: Parameters<EngineHooks[K]>): Promise<void> {
  if (hook === "articleChanged") {
    const [change, tx] = args as Parameters<EngineHooks["articleChanged"]>;
    const scope: PublicCacheScope = change.reduced ? "all" : change.kind === "content" ? `content-wide:${change.id}` : `article:${change.id}`;
    await notifyPublicCache(scope, tx);
  } else if (hook === "sourceRepublished") {
    await notifyPublicCache("all");
  } else if (hook === "reportsChanged") {
    const [, tx] = args as Parameters<EngineHooks["reportsChanged"]>;
    await notifyPublicCache("reports", tx);
  } else if (hook === "storyChanged") {
    const [change, tx] = args as Parameters<EngineHooks["storyChanged"]>;
    await notifyPublicCache(change.digestOnly ? "story-digest" : "lists", tx);
  }
  for (const m of installed) {
    const handler = m.on?.[hook] as ((...a: Parameters<EngineHooks[K]>) => Promise<void>) | undefined;
    if (handler) await handler(...args);
  }
}
