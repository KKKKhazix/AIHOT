// Collection run for one source: fetch listing → filter → store material → enqueue processing.
// A failed fetch never advances the success cursor; the source's health reflects consecutive failures.
import { ALERTS } from "@aihot/site";
import { forEachConcurrent, HttpStatusError } from "../lib/http-fetch.ts";
import { sql, type Db } from "../db.ts";
import { fillScheduledPublications, FUTURE_TOLERANCE_MS, resolveMaterialIdentity, reuseExternalMaterialIdentities, STALE_ON_DISCOVERY_MS, upsertMaterial } from "../content/materials.ts";
import { PresentationMismatch } from "../content/presentation.ts";
import { refreshShownMedia } from "../publication/publish.ts";
import { identityKeyForUrl } from "../lib/url.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { enqueue, QUEUES } from "../jobs/queue.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import { runOwner } from "../jobs/runs.ts";
import { queueProcessing } from "../jobs/content.ts";
import { newContentSince, withinNewContentWindow, OutsideNewContentWindow } from "../operations/new-content.ts";
import { JINA_URL_PATTERN } from "../providers/jina.ts";
import { BudgetExceededError, completeReceipt } from "../providers/receipts.ts";
import { socialdataServerError } from "../providers/socialdata.ts";
import { fetchRss } from "./rss.ts";
import { fetchDetail, isCallToActionTitle, jinaDetailFields, needsTitle, readWebList, type DetailNeed } from "./web-list.ts";
import { unsupportedConfig } from "./config-keys.ts";
import { admitListing, filterPublicationWindow } from "./filters.ts";
import { readJsonList } from "./json-list.ts";
import { fetchXSearch, HOT_SIGNAL_DELAY_MS, HOT_SIGNAL_MIN_FAVES, planXShards, readXSearch, receiptWindowStart, shardHandle, shardQuery, selfThreadHandle, SHARDABLE_SQL, signalFilteredX, tweetToCandidate, xIdAt, type XBacklog } from "./x.ts";
import { xHandle } from "./account.ts";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";
import { readsWhole, usePace } from "./uses.ts";
import { pageFetchable } from "../content/extract.ts";
import { fetchArticleCover, hasPicture, type Cover } from "../content/cover.ts";

export interface CollectResult {
  sourceId: string;
  status: "ok" | "failed" | "skipped";
  found: number;
  created: number;
  revised: number;
  error?: string;
}

export async function loadSource(id: string): Promise<SourceRow | null> {
  const [s] = await sql<SourceRow[]>`
    SELECT id, name, kind, config, tier, participation_mode, uses, interval_minutes, enabled, cursor, fail_count, health, last_error, last_ok_at, next_fetch_at
    FROM sources WHERE id = ${id}`;
  return s ?? null;
}

export interface StoredDetail {
  identity_key: string;
  source_id: string;
  discovered_at?: Date;
  title: string;
  published_at: Date | null;
  publication_time?: string | null;
  excerpt: string | null;
  body_status: string;
  rules: string | null;
}

/** What material under these identities already has, whichever source stored it. */
export async function storedDetails(identities: string[]): Promise<Map<string, StoredDetail>> {
  if (identities.length === 0) return new Map();
  // One array parameter: a long listing would exceed the query's parameter limit.
  const rows = await sql<StoredDetail[]>`SELECT identity_key, source_id, discovered_at, title, published_at, publication_time, excerpt, body_status,
    raw->'collectionDetail'->>'rules' AS rules
    FROM articles WHERE identity_key = ANY(${identities}::text[])`;
  return new Map(rows.map((r) => [r.identity_key, r]));
}

const DAY_MS = 86_400_000;

/** `cover`: what the entry's detail page declared (null: none), when its body came from that page. */
export type CollectionCandidate = Candidate & { detailRules?: string; cover?: Cover | null };

/** The detail rules in force; a page read under other rules is read again. */
const detailRulesOf = (source: SourceRow) => (source.config.detail ? sha256(JSON.stringify(source.config.detail)) : null);

/**
 * A listing as every run reads it: the source's URL, category and noise rules, its order, and one entry
 * per stored identity. Deduplication comes before detail reads and limits: URL aliases must neither buy
 * duplicate reads nor crowd other articles out of the window. The identity is exactly the one the
 * material will store; a source whose entries are sections of one page (#september-24-2026 …) keeps
 * their fragments in it. Listing dates marked unreliable give way to the detail page's rule.
 */
export async function listingEntries(source: SourceRow, found: Candidate[]): Promise<CollectionCandidate[]> {
  let candidates = admitListing(found, source);
  if (source.kind === "json_list" && source.config.externalIdPath) candidates = await reuseExternalMaterialIdentities(source.id, candidates);
  if (source.config.sortByPublishedAt) candidates.sort((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0));
  const unreliableDates = source.config.detail?.publishedAtAuthoritative === true;
  const unique = new Map<string, CollectionCandidate>();
  for (const c of candidates) {
    const explicitKey = c.identityKey ?? (source.config.preserveUrlFragment === true ? identityKeyForUrl(c.url, { keepFragment: true }) : null);
    const identityKey = await resolveMaterialIdentity({ ...c, sourceId: source.id, via: "fetch", identityKey: explicitKey ?? undefined });
    if (!unique.has(identityKey)) unique.set(identityKey, { ...c, identityKey, ...(unreliableDates && !c.listingDatesOriginal ? { publishedAt: null, publicationTime: null } : {}) });
  }
  return [...unique.values()];
}

/**
 * Which entries a run stores. A first import takes the configured months of archive (and a bounded
 * number, applied by the caller). Later runs take new identities only when published since the source
 * was added, less the stale-on-discovery window, so a long listing's archive comes in through the first
 * import alone; stored identities still accept corrections. An X search is bounded by its watermark
 * instead. A fixed publication boundary applies on every run. `byListing` judges the listing's dates
 * and passes an undated entry; `admits` judges again after detail pages may have dated it.
 */
function admission(source: SourceRow, known: Map<string, StoredDetail>, firstImport: boolean) {
  const months = Number(source.config._aihot?.initialBackfillMonths ?? 12);
  const floor = firstImport ? Date.now() - months * 30 * DAY_MS
    : source.kind === "x_search" ? null : Date.parse(String(source.cursor!.initializedAt)) - STALE_ON_DISCOVERY_MS;
  const byListing = (c: Candidate) => {
    const prior = known.get(c.identityKey!);
    if (prior && !withinNewContentWindow(prior.published_at, prior.discovered_at)) return false;
    if (c.publishedAt && !withinNewContentWindow(c.publishedAt)) return false;
    return floor === null || !firstImport && !!prior || !(c.publishedAt && c.publishedAt.getTime() < floor);
  };
  return { byListing, admits: (c: Candidate) => byListing(c) && withinNewContentWindow(c.publishedAt)
    && filterPublicationWindow([c], source.config.publishedAfter).length > 0 };
}

/** Excluded detail dates expire: an undated listing cannot reveal a corrected date on the page. */
type DatedOut = Record<string, [listed: string | null, found: string | null, checkedAt: number | null]>;
// No date, or an explicit access refusal (null checkedAt), keeps the existing read-once rule.
const currentDateRead = (read: DatedOut[string]) => read[1] === null || read[2] === null || read[2] > Date.now() - DAY_MS;
/** Entries whose page keeps failing with a recoverable error, by identity: straight failures and the last one's time. */
type Retries = Record<string, [failures: number, at: string]>;

const HOUR_MS = 3_600_000;
/**
 * How long a page waits after its latest straight failure. Production, 30 days to 2026-10-19: one-off
 * timeouts and TLS drops were gone by the next run, but pages also came back after a day (a Qoder post
 * online 25 hours late) while others failed on every run for days (a challenge page, HN buzzing 47
 * times in two days). Two quick retries, then an hour doubling to a day: never given up.
 */
const retryWait = (failures: number) => failures < 3 ? 0 : Math.min(24 * HOUR_MS, HOUR_MS * 2 ** (failures - 3));

export interface DetailReads {
  attempts: number;
  /** Last attempted identity: the next run starts after it, even when it failed. */
  after?: string;
  /** Entries whose page is still to be read: over the budget, after a spent provider budget, or failed. */
  pending: number;
  failures: Array<{ url: string; error: string }>;
  /** Pages the site refused: its answer, read once and recorded, not a failure of ours. */
  refused: Array<{ url: string; error: string }>;
  /** The listing date of each entry a page dated under the rules in force, this run or remembered. */
  listed: Map<string, DatedOut[string]>;
  /** Listed entries whose page still fails with a recoverable error. */
  retries: Retries;
}

/**
 * This source's stored material lends a listing entry its date where the listing has none (unless an
 * authoritative rule reads it again) and its detail-page title, which the listing's own rendering must
 * not revise back. Returns whether its page was read under the rules in force.
 */
function fromStored(c: CollectionCandidate, stored: StoredDetail, source: SourceRow, rules: string | null): boolean {
  const d = source.config.detail;
  if (d?.titleSelector || d?.titleRegex) c.title = stored.title;
  const current = stored.rules === rules;
  if ((current || d?.publishedAtAuthoritative !== true) && !c.publishedAt) {
    c.publishedAt = stored.published_at;
    c.publicationTime = stored.publication_time ?? null;
  }
  return current;
}

/** What a detail page should add to an entry, or null when it would add nothing. */
function detailNeed(c: CollectionCandidate, stored: StoredDetail | undefined, source: SourceRow, listingTitle: string): DetailNeed | null {
  const d = source.config.detail!;
  const storedHeadline = !!stored && isCallToActionTitle(listingTitle) && !isCallToActionTitle(stored.title);
  const need: DetailNeed = {
    date: !c.listingDatesOriginal && (d.publishedAtAuthoritative === true || !(stored?.published_at || c.publishedAt) || d.upgradeDatePrecision === true),
    title: !!(d.titleSelector || d.titleRegex) && (d.titleAuthoritative === true || (!storedHeadline && needsTitle(c.title))),
    summary: !!d.summarySelector && !(stored?.excerpt || c.excerpt),
    body: readsWhole(source) && stored?.body_status !== "ok" && !c.bodyText && (!c.bodyStatus || c.bodyStatus === "pending"),
  };
  return need.date || need.title || need.summary ? need : null;
}

/** A detail page's findings. A body comes from the same Readability path as extraction, using bytes already fetched. */
function applyDetail(c: CollectionCandidate, got: Awaited<ReturnType<typeof fetchDetail>>, rules: string): void {
  c.detailRules = rules;
  if (got.title) c.title = got.title;
  if (got.summary) c.excerpt = got.summary;
  // A confirmed body enters through normal material revisions and skips the redundant fetch job.
  if (got.body) {
    c.bodyHtml = got.body.html;
    c.bodyText = got.body.text;
    c.bodyStatus = "ok";
    if (!c.media?.length) c.media = got.body.images;
    c.cover = got.body.cover ?? null;
  }
  // The page's date (its source's rule first, fetchDetail); a date-only listing value gives way to its time on the same day.
  if (got.publishedAt && (!c.publishedAt || Math.abs(got.publishedAt.getTime() - c.publishedAt.getTime()) < DAY_MS)) {
    c.publishedAt = got.publishedAt;
    c.publicationTime = got.publicationTime;
  }
}

/**
 * Detail pages (config.detail) fill what a listing lacks, reading at most `budget` pages; material
 * stored before that budget ran out, or during a failed read, finishes on a later run. A page read
 * under the rules in force is not read again, and another source's material takes nothing from this
 * listing (materials.ts): its page is not worth a read. An entry its page dated out of admission is
 * remembered (`datedOut`): while listed with the same date and still not admitted, it keeps that date
 * for a day, so an archive does not use up every run's budget and corrected dates can recover. A
 * spent provider budget defers the remaining pages; other failures are reported, not thrown, and a page
 * the site refuses is not read again under the same rules; one that keeps failing otherwise waits longer
 * between tries (`retries`, retryWait). Each run continues after the last attempted identity, so a
 * recoverable failure cannot keep taking the budget from all later entries.
 */
export async function enrichDetails(candidates: CollectionCandidate[], source: SourceRow, known: Map<string, StoredDetail>,
  opts: { budget: number; after?: string; datedOut: DatedOut; retries: Retries; admits: (c: Candidate) => boolean }): Promise<DetailReads> {
  const rules = detailRulesOf(source);
  const reads: DetailReads = { attempts: 0, pending: 0, failures: [], refused: [], listed: new Map(), retries: {} };
  let providerBudgetSpent = false;
  const start = candidates.findIndex(c => c.identityKey === opts.after) + 1;
  const ordered = [...candidates.slice(start), ...candidates.slice(0, start)];
  // The first refusal exhausts this run's paid detail budget before another attempt starts.
  const jina = jinaDetailFields(source);
  await forEachConcurrent(ordered, jina.date || jina.title ? 1 : 4, async c => {
    const stored = known.get(c.identityKey!);
    if (stored && stored.source_id !== source.id) return;
    const listingTitle = c.title;
    if (stored && fromStored(c, stored, source, rules)) return;
    const need = rules === null ? null : detailNeed(c, stored, source, listingTitle);
    if (!need) return;
    const listed = c.publishedAt?.toISOString() ?? null;
    const seen = opts.datedOut[c.identityKey!];
    const remembered = seen?.[1] ? new Date(seen[1]) : null;
    const retry = opts.retries[c.identityKey!];
    if (seen && seen[0] === listed && !opts.admits({ ...c, publishedAt: remembered })) {
      c.publishedAt = remembered;
      reads.listed.set(c.identityKey!, seen);
      if (currentDateRead(seen)) return;
    }
    if (providerBudgetSpent || reads.attempts >= opts.budget || retry && Date.now() < Date.parse(retry[1]) + retryWait(retry[0])) {
      reads.pending += 1;
      if (retry) reads.retries[c.identityKey!] = retry;
    } else {
      reads.attempts += 1;
      reads.after = c.identityKey;
      try {
        const got = await fetchDetail(c.url, source, need);
        if (got.publishedAt) c.publishedAt = listed ? new Date(listed) : null;
        applyDetail(c, got, rules!);
        reads.listed.set(c.identityKey!, [listed, c.publishedAt?.toISOString() ?? null, Date.now()]);
      } catch (error) {
        if (shutdownSignal.signal.aborted) throw error;
        // A spent provider budget is not the source's failure.
        const failed = !(error instanceof BudgetExceededError);
        // A page the site refuses (paywall, captcha, blocked address) is read under these rules once, like
        // a page without the fields: read again on every run it took the budget from the entries behind
        // it. A missing page, a timeout, rate limiting and server errors have recovered, so they are retried.
        const refused = error instanceof HttpStatusError && error.status < 500 && ![404, 408, 425, 429].includes(error.status);
        if (!failed) providerBudgetSpent = true;
        else (refused ? reads.refused : reads.failures).push({ url: c.url, error: String(error instanceof Error ? error.message : error).slice(0, 300) });
        if (refused) {
          c.detailRules = rules!;
          reads.listed.set(c.identityKey!, [listed, c.publishedAt?.toISOString() ?? null, null]);
        } else {
          reads.pending += 1;
          if (failed) reads.retries[c.identityKey!] = [(retry?.[0] ?? 0) + 1, new Date().toISOString()];
          else if (retry) reads.retries[c.identityKey!] = retry;
        }
      }
    }
  });
  return reads;
}

/**
 * The cover of an article whose body came with its entry (cover.ts). What its detail page declared is kept,
 * also for an article stored before that page was read; for a new article whose body came without the page (a
 * feed's text), the page's head is read once. An article without a body yet takes its cover when the body is
 * extracted from its page.
 */
async function storeCover(articleId: string, sourceId: string, created: boolean, c: CollectionCandidate, kind: string): Promise<void> {
  if (c.bodyStatus !== "ok" || !c.bodyHtml || hasPicture(c.bodyHtml) || !pageFetchable(c.url, kind)) return;
  const cover = c.cover !== undefined ? c.cover : created ? await fetchArticleCover(c.url, sourceId) : null;
  if (!cover) return;
  await sql.begin(async (tx) => {
    const set = await tx`UPDATE articles SET cover = ${tx.json(cover as never)} WHERE id = ${articleId} AND cover IS NULL RETURNING id`;
    if (set.length) await refreshShownMedia(tx, articleId);
  });
}

async function store(source: Pick<SourceRow, "id" | "kind" | "participation_mode">, candidates: CollectionCandidate[], backfill: string | null) {
  let created = 0;
  let revised = 0;
  for (const c of candidates) {
    const material = { ...c, sourceId: source.id, via: "fetch" as const, backfill };
    let res;
    try { res = await upsertMaterial(material); }
    catch (error) {
      if (error instanceof OutsideNewContentWindow) continue;
      if (!(error instanceof PresentationMismatch)) throw error;
      // Same wording, a layout the translation cannot follow: the article's transaction retained the
      // consistent original and translation, which is the outcome; later articles are still stored.
      continue;
    }
    // A successful page with no matching field is complete too. Otherwise an undated article at
    // the front of a listing would consume the detail budget forever and strand the remaining ones.
    if (c.detailRules) await sql`UPDATE articles SET raw = jsonb_set(
      CASE WHEN jsonb_typeof(raw) = 'object' THEN raw ELSE '{}'::jsonb END,
      '{collectionDetail}', ${sql.json({ rules: c.detailRules })}) WHERE id = ${res.articleId} AND source_id = ${source.id}`;
    // Only editorial articles are shown on public pages with covers; skip cover page fetches for non-editorial feeds.
    if (source.participation_mode === "editorial") await storeCover(res.articleId, source.id, res.created, c, source.kind);
    if (res.created) created += 1;
    if (res.revised) revised += 1;
    // Extraction first when the source wants full text and none came with the listing, else analysis.
    if (res.processingNeeded) await queueProcessing(res.articleId);
  }
  return { created, revised };
}

/**
 * Why a run failed. "budget": a full budget, not the source's failure. "provider": SocialData could not
 * get the data from X (socialdataServerError); it counts, but the wait does not grow with each failure,
 * because waiting longer bought nothing: 2026-11-21..26, in 455 of the 456 waits over 90 minutes after such a
 * failure, other searches already worked meanwhile, and one shard went 21 hours unread. "source": anything else.
 */
type FailureCause = "budget" | "provider" | "source";

/**
 * The shortest wait after a "provider" failure, also one that only cut a run short. The run already asked several times over; replayed on the
 * 2026-12-20..22 outage, going again after ten minutes took the service to the edge of its daily budget,
 * and running out stops every other use of it as well.
 */
const PROVIDER_RETRY_MINUTES = 30;
const BUDGET_RETRY_MINUTES = 15;

function failureCause(error: unknown): FailureCause {
  if (error instanceof BudgetExceededError) return "budget";
  return socialdataServerError(error) ? "provider" : "source";
}

/** Strips volatile liveness timestamps so unchanged HTTP cursors compare equal. */
function stableCursorState(cursor: Record<string, unknown> | null | undefined): string {
  if (!cursor) return "{}";
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cursor)) {
    if (key === "lastOkAt" || key === "lastOkMature" || value === undefined) continue;
    kept[key] = value;
  }
  return stableJson(kept);
}

const HEARTBEAT_JITTER_MS = 5 * 60_000;

/**
 * In-process count of unchanged HTTP 304/empty polls skipped since each source's last fetch_runs row.
 * Flushed into `fetch_runs.detail.skippedOk` on the next heartbeat or settled run so 7-day sourceHealth()
 * failure ratios keep the exact poll denominator without per-poll fetch_runs inserts.
 */
const skippedOkCounts = new Map<string, number>();

function recordSkippedOk(sourceId: string): void {
  skippedOkCounts.set(sourceId, (skippedOkCounts.get(sourceId) ?? 0) + 1);
}

function consumeSkippedOk(sourceId: string, flushed: number): void {
  if (flushed <= 0) return;
  const remaining = (skippedOkCounts.get(sourceId) ?? 0) - flushed;
  if (remaining > 0) skippedOkCounts.set(sourceId, remaining);
  else skippedOkCounts.delete(sourceId);
}

/**
 * Maximum age of `sources.last_ok_at` before an unchanged HTTP poll refreshes it via a pure HOT
 * update (still skipping `fetch_runs` inserts and `sources.cursor` JSONB rewrites).
 * Leaves one full `interval_minutes` plus jitter margin inside both hot-ranking grace
 * (`max(3 * interval, 90m)`) and, for editorial sources, the quiet-collection alert window
 * (`ALERT_QUIET_MINUTES || ALERTS.quietMinutes`).
 */
function unchangedHeartbeatMs(source: Pick<SourceRow, "interval_minutes" | "participation_mode">): number {
  const intervalMs = Math.max(1, source.interval_minutes) * 60_000;
  const hotGraceMs = Math.max(intervalMs * 3, 90 * 60_000);
  const hotLimitMs = Math.min(6 * HOUR_MS, Math.max(0, hotGraceMs - intervalMs - HEARTBEAT_JITTER_MS));
  if (source.participation_mode !== "editorial") return hotLimitMs;
  const quietMin = Math.min(Number(process.env.ALERT_QUIET_MINUTES || ALERTS.quietMinutes), 1440);
  const quietMs = (Number.isFinite(quietMin) && quietMin > 0 ? quietMin : ALERTS.quietMinutes) * 60_000;
  const editorialLimitMs = Math.max(0, quietMs - intervalMs - HEARTBEAT_JITTER_MS);
  return Math.min(hotLimitMs, editorialLimitMs);
}

/**
 * The end of a fetch run, on the run and on its source. Success marks the source healthy and due again
 * one interval later, or as long as a failure would wait when one cut the run short (`stoppedBy`). A failure counts toward "failing" (5 in a row); the source's own failure waits longer
 * after each one, up to six hours, the provider's waits one interval, PROVIDER_RETRY_MINUTES at least; a
 * full budget waits 15 minutes and counts nothing. When `runId` is null (a deferred HTTP run), the settled
 * row is inserted once directly.
 */
async function recordFetch(
  db: Db,
  sourceId: string,
  runId: number | null,
  run: { found: number; created: number; detail: object | null; startedAt?: Date; owner?: unknown }
    & ({ cursor: Record<string, unknown>; stoppedBy?: unknown } | { error: string; cause: FailureCause }),
): Promise<void> {
  const detail = run.detail ? db.json(run.detail as never) : null;
  if ("cursor" in run) {
    if (runId === null) {
      const fullDetail = run.owner ? { ...(run.detail ?? {}), owner: run.owner } : run.detail;
      await db`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, found_count, new_count, detail)
        VALUES (${sourceId}, ${run.startedAt ?? new Date()}, now(), 'ok', ${run.found}, ${run.created},
          ${fullDetail ? db.json(fullDetail as never) : null})`;
    } else {
      const changed = await db`UPDATE fetch_runs SET status = 'ok', finished_at = now(), found_count = ${run.found}, new_count = ${run.created},
        detail = nullif(coalesce(detail,'{}'::jsonb) || coalesce(${detail}::jsonb,'{}'::jsonb),'{}'::jsonb) WHERE id = ${runId} AND status = 'running'`;
      if (!changed.count) return;
    }
    const cause = run.stoppedBy ? failureCause(run.stoppedBy) : null;
    const wait = cause === "budget" ? BUDGET_RETRY_MINUTES : cause === "provider" ? PROVIDER_RETRY_MINUTES : 0;
    await db`
      UPDATE sources SET last_fetch_at = now(), last_ok_at = now(), fail_count = 0, last_error = NULL,
        health = CASE WHEN enabled THEN 'ok' ELSE 'paused' END, cursor = ${db.json(run.cursor as never)}, updated_at = now(),
        next_fetch_at = now() + make_interval(mins => GREATEST(interval_minutes, ${wait}::int))
      WHERE id = ${sourceId}`;
    return;
  }
  if (runId === null) {
    const fullDetail = run.owner ? { ...(run.detail ?? {}), owner: run.owner } : run.detail;
    await db`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, found_count, new_count, error, detail)
      VALUES (${sourceId}, ${run.startedAt ?? new Date()}, now(), 'failed', ${run.found}, ${run.created}, ${run.error},
        ${fullDetail ? db.json(fullDetail as never) : null})`;
  } else {
    const changed = await db`UPDATE fetch_runs SET status = 'failed', finished_at = now(), found_count = ${run.found}, new_count = ${run.created},
      error = ${run.error}, detail = nullif(coalesce(detail,'{}'::jsonb) || coalesce(${detail}::jsonb,'{}'::jsonb),'{}'::jsonb) WHERE id = ${runId} AND status = 'running'`;
    if (!changed.count) return;
  }
  const budget = run.cause === "budget";
  await db`
    UPDATE sources SET last_fetch_at = now(),
      fail_count = CASE WHEN ${budget} THEN fail_count ELSE fail_count + 1 END,
      last_error = ${run.error},
      health = CASE WHEN NOT enabled THEN 'paused' WHEN ${budget} THEN health WHEN fail_count + 1 >= 5 THEN 'failing' ELSE 'degraded' END,
      next_fetch_at = now() + make_interval(mins => CASE WHEN ${budget} THEN ${BUDGET_RETRY_MINUTES}::int WHEN ${run.cause === "provider"} THEN GREATEST(interval_minutes, ${PROVIDER_RETRY_MINUTES})
        ELSE GREATEST(interval_minutes, LEAST(interval_minutes * (fail_count + 2), 360)) END),
      updated_at = now()
    WHERE id = ${sourceId}`;
}

/** `xSince` reads an X account again from that post, without moving its watermark back. */
export async function collectSource(sourceId: string, opts: { force?: boolean; xSince?: string } = {}): Promise<CollectResult> {
  const source = await loadSource(sourceId);
  if (!source) return { sourceId, status: "skipped", found: 0, created: 0, revised: 0, error: "missing" };
  if (!source.enabled && !opts.force) return { sourceId, status: "skipped", found: 0, created: 0, revised: 0, error: "paused" };
  if (source.kind === "mp_account" || source.kind === "external") {
    // WeChat accounts and external sources are reported rather than polled here.
    return { sourceId, status: "skipped", found: 0, created: 0, revised: 0 };
  }

  const startedAt = new Date();
  const isHttp = source.kind === "rss" || source.kind === "web_list" || source.kind === "json_list";
  if (newContentSince && !isHttp) return { sourceId, status: "skipped", found: 0, created: 0, revised: 0 };
  const firstImport = !source.cursor?.initializedAt;
  // Already-healthy recurring HTTP polls defer writing fetch_runs until we know whether anything changed or failed,
  // avoiding per-poll INSERT+UPDATE churn and cursor rewrites on HTTP 304 / empty checks.
  // Sources carrying a prior last_error (including spent-budget errors that keep health='ok' and fail_count=0)
  // always record an ok run to clear last_error and supersede the failed fetch_runs row.
  const deferRun = isHttp && !firstImport && !opts.force
    && source.health === "ok" && source.fail_count === 0 && source.last_error == null && source.last_ok_at != null;
  let runId: number | null = null;
  if (!deferRun) {
    const [run] = await sql<{ id: number }[]>`INSERT INTO fetch_runs (source_id, detail) VALUES (${sourceId}, ${sql.json({ owner: await runOwner() })}) RETURNING id`;
    runId = run!.id;
  }
  let created = 0;
  let revised = 0;
  let found = 0;
  let notModified = false;
  try {
    // A config entry this kind does not implement fails the run, visibly, instead of being ignored.
    const unsupported = unsupportedConfig(source.kind, source.config);
    if (unsupported.length) throw new FetchError(`unsupported config: ${unsupported.join(", ")}`);
    let candidates: CollectionCandidate[];
    let paidReceiptIds: number[] = [];
    let readAt: number | null = null;
    let stoppedBy: unknown = null;
    let learnedXUserId: string | null = null;
    let nextCursor: Record<string, unknown> = { ...(source.cursor ?? {}) };
    let detail: Record<string, unknown> | null = null;
    const d = source.config.detail;
    const rules = detailRulesOf(source);
    const vKey = source.kind === "rss" ? "rss" : "listing";
    if (isHttp) {
      // Changed detail rules require the listing again even when its bytes did not change.
      const expiredDates = Object.values(source.cursor?.detailDatedOut ?? {}).some(read => !currentDateRead(read as DatedOut[string]));
      const force = Boolean(opts.force || expiredDates || !!rules && source.cursor?.detailRules !== rules);
      const read = source.kind === "rss" ? await fetchRss(source, { force })
        : source.kind === "web_list" ? await readWebList(source, { force })
        : await readJsonList(source, { force });
      candidates = read.candidates;
      // The first import keeps only part of the listing: the next run reads all of it once before
      // accepting 304s, for the recent entries the import left out. Persist validators only after store succeeds.
      if (!firstImport && read.validator) nextCursor[vKey] = read.validator;
      else delete nextCursor[vKey];
      if (read.notModified) {
        notModified = true;
        detail = { notModified: true, httpStatus: 304 };
      }
    }
    else {
      const x = await fetchXSearch(source, opts.xSince);
      candidates = x.candidates;
      paidReceiptIds = x.receiptIds;
      if (!source.config.xUserId) {
        const expectedHandle = xHandle(source.config)?.toLowerCase();
        if (expectedHandle) {
          learnedXUserId = candidates.find((c) => c.xPost?.authorUserId && c.xPost.handle.toLowerCase() === expectedHandle)?.xPost?.authorUserId ?? null;
        }
      }
      if (x.lastId && !(nextCursor.lastTweetId && BigInt(String(nextCursor.lastTweetId)) > BigInt(x.lastId))) nextCursor.lastTweetId = x.lastId;
      // A search longer than one run keeps its position for the next runs (shown in the admin).
      if (x.backlog.length) nextCursor.xBacklog = x.backlog;
      else delete nextCursor.xBacklog;
      readAt = x.readAt;
      stoppedBy = x.stoppedBy;
      detail = { pages: x.pages, truncated: x.truncated, backlog: x.backlog.length, backlogPages: x.backlogPages, dropped: x.dropped };
    }
    found = candidates.length;
    candidates = await listingEntries(source, candidates);
    // Admission of old archive entries and detail recovery both need the same stored identities.
    // A later date correction must still reach material that was already admitted without a date.
    const known = newContentSince || d || (!firstImport && source.kind !== "x_search")
      ? await storedDetails(candidates.map((c) => c.identityKey!)) : new Map<string, StoredDetail>();
    const { byListing, admits } = admission(source, known, firstImport);
    candidates = candidates.filter(byListing);
    // First import of a new source: bounded, and archived by source time (never "today", never pushed).
    if (firstImport) candidates = candidates.slice(0, Number(source.config._aihot?.initialBackfillLimit ?? 30));
    const reads = await enrichDetails(candidates, source, known, {
      budget: Number(d?.maxFetches ?? 0), admits,
      after: source.cursor?.detailRules === rules ? source.cursor?.detailAfter : undefined,
      datedOut: source.cursor?.detailRules === rules ? source.cursor?.detailDatedOut ?? {} : {},
      retries: source.cursor?.detailRules === rules ? source.cursor?.detailRetries ?? {} : {},
    });
    if (d) {
      detail = { ...detail, detailAttempts: reads.attempts, detailFailures: reads.failures.length, detailPending: reads.pending, detailErrors: [...reads.failures, ...reads.refused] };
      nextCursor.detailRules = rules;
      if (reads.after) nextCursor.detailAfter = reads.after;
      // A validator covers the whole listing: accept 304 only after its detail work is complete.
      if (source.kind !== "x_search" && reads.pending > 0) delete nextCursor[vKey];
    } else { delete nextCursor.detailRules; delete nextCursor.detailAfter; }

    // Detail pages can establish a date the listing did not have, including an old archive date: such an
    // entry is not stored, and the cursor remembers what its page said (enrichDetails).
    const datedOut: DatedOut = {};
    candidates = candidates.filter((c) => {
      if (admits(c)) return true;
      // A future entry can become admissible without changing the feed's bytes or validator.
      if (source.kind !== "x_search" && c.publishedAt && c.publishedAt.getTime() > Date.now() + FUTURE_TOLERANCE_MS) delete nextCursor[vKey];
      const listed = reads.listed.get(c.identityKey!);
      if (listed !== undefined) datedOut[c.identityKey!] = listed;
      return false;
    });
    // Kept while the listing offers them; a 304 offers no entries and keeps the last ones.
    if (found) { nextCursor.detailDatedOut = datedOut; nextCursor.detailRetries = reads.retries; }
    if (!d || !Object.keys(nextCursor.detailDatedOut ?? {}).length) delete nextCursor.detailDatedOut;
    if (!d || !Object.keys(nextCursor.detailRetries ?? {}).length) delete nextCursor.detailRetries;
    const stored = await store(source, candidates, firstImport && !newContentSince ? "first-import" : null);
    ({ created, revised } = stored);
    const scheduled = await fillScheduledPublications(sourceId);
    for (const id of scheduled) await queueProcessing(id);

    const cursorChanged = stableCursorState(nextCursor) !== stableCursorState(source.cursor);
    const unchangedNoOp = deferRun && (notModified || found === 0) && created === 0 && revised === 0 && scheduled.length === 0
      && reads.attempts === 0 && reads.failures.length === 0 && reads.pending === 0 && !cursorChanged;
    if (unchangedNoOp) {
      const nowMs = Date.now();
      const intervalMs = Math.max(1, source.interval_minutes) * 60_000;
      const marginMs = Math.min(60_000, intervalMs / 2);
      const needsHeartbeat = nowMs - source.last_ok_at!.getTime() >= unchangedHeartbeatMs(source);
      const needsNextFetch = !source.next_fetch_at
        || source.next_fetch_at.getTime() < nowMs + intervalMs - marginMs
        || source.next_fetch_at.getTime() > nowMs + intervalMs + marginMs;
      if (needsHeartbeat) {
        const flushedSkipped = skippedOkCounts.get(sourceId) ?? 0;
        const heartbeatDetail = flushedSkipped > 0 ? { skippedOk: flushedSkipped } : null;
        await sql.begin(async (tx) => {
          await tx`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, found_count, new_count, detail)
            VALUES (${sourceId}, ${startedAt}, now(), 'ok', ${found}, 0, ${heartbeatDetail ? tx.json(heartbeatDetail as never) : null})`;
          if (needsNextFetch) {
            await tx`UPDATE sources SET last_fetch_at = now(), last_ok_at = now(),
              next_fetch_at = now() + make_interval(mins => interval_minutes) WHERE id = ${sourceId}`;
          } else {
            // Pure HOT update: leaves both indexed next_fetch_at and cursor JSONB untouched.
            await tx`UPDATE sources SET last_fetch_at = now(), last_ok_at = now() WHERE id = ${sourceId}`;
          }
        });
        consumeSkippedOk(sourceId, flushedSkipped);
      } else {
        if (needsNextFetch) {
          await sql`UPDATE sources SET next_fetch_at = now() + make_interval(mins => interval_minutes) WHERE id = ${sourceId}`;
        }
        recordSkippedOk(sourceId);
      }
      return { sourceId, status: "ok", found, created, revised };
    }

    if (firstImport) nextCursor.initializedAt = new Date().toISOString();
    nextCursor.lastOkAt = new Date(readAt ?? Date.now()).toISOString();
    delete nextCursor.lastOkMature;
    const owner = runId === null ? await runOwner() : undefined;
    const flushedSkipped = skippedOkCounts.get(sourceId) ?? 0;
    const runDetail = flushedSkipped > 0 ? { ...(detail ?? {}), skippedOk: flushedSkipped } : detail;
    await sql.begin(async (tx) => {
      await recordFetch(tx, sourceId, runId, { found, created, detail: runDetail, cursor: nextCursor, stoppedBy, startedAt, owner });
      if (learnedXUserId) {
        await tx`UPDATE sources SET config = jsonb_set(config, '{xUserId}', to_jsonb(${learnedXUserId}::text)) WHERE id = ${sourceId} AND config->>'xUserId' IS NULL`;
      }
      for (const receiptId of paidReceiptIds) await completeReceipt(tx, receiptId);
    });
    consumeSkippedOk(sourceId, flushedSkipped);
    return { sourceId, status: "ok", found, created, revised };
  } catch (error) {
    if (shutdownSignal.signal.aborted) {
      if (runId !== null) {
        await sql`UPDATE fetch_runs SET status = 'skipped', finished_at = now(), found_count = ${found}, new_count = ${created},
          error = 'worker stopped before collection completed' WHERE id = ${runId} AND status = 'running'`;
      }
      // Pull next_fetch_at back so the next worker retries promptly (fetchSource has retryLimit: 0).
      await sql`UPDATE sources SET next_fetch_at = least(coalesce(next_fetch_at, now()), now() + interval '2 minutes') WHERE id = ${sourceId}`;
      throw error;
    }
    const message = String(error instanceof Error ? error.message : error).slice(0, 1000);
    const owner = runId === null ? await runOwner() : undefined;
    const flushedSkipped = skippedOkCounts.get(sourceId) ?? 0;
    const failDetail = flushedSkipped > 0 ? { skippedOk: flushedSkipped } : null;
    await sql.begin(tx => recordFetch(tx, sourceId, runId, { found, created, detail: failDetail, error: message, cause: failureCause(error), startedAt, owner }));
    consumeSkippedOk(sourceId, flushedSkipped);
    return { sourceId, status: "failed", found, created, revised, error: message };
  }
}

/**
 * Where an account's posts are known to be read up to. A quiet account's newest post can be months
 * old, but its last successful check read everything up to then; bounding a shard's search by the
 * post alone would re-read months of the other accounts' posts. Real-time checks step back ten
 * minutes for posts that reach X's search index late (production 2026-11-10..20: 17 editorial posts
 * arrived 5–10 minutes after publish); a delayed hot-signal shard narrows to a one-second cushion
 * only when the member's `lastOkAt` was itself produced by a delayed mature window (`lastOkMature`),
 * so transitioning from real-time coverage still recovers posts left in the old ten-minute window.
 */
function coveredTo(m: SourceRow, allowNarrowLookback = false): bigint {
  const own = BigInt(m.cursor!.lastTweetId);
  const checked = Date.parse(String(m.cursor?.lastOkAt ?? ""));
  if (!Number.isFinite(checked)) return own;
  const lookbackMs = allowNarrowLookback && m.cursor?.lastOkMature === true ? 1_000 : 10 * 60_000;
  const byTime = xIdAt(checked - lookbackMs);
  // A post caught within the lookback window before `lastOkAt` must not push `since` past slightly
  // older posts that reached X's search index late; only a watermark strictly newer than `lastOkAt`
  // itself advances beyond `byTime`.
  return own > xIdAt(checked) ? own : byTime;
}

/**
 * One search for a shard of X accounts (planXShards). Each post goes to the source whose handle wrote
 * it, and every account keeps its own fetch run, health and cursor. The oldest watermark bounds the
 * search, so no account misses a post (the others only see posts they already have again); afterwards
 * each account's watermark moves to its own newest post the search saw (another account's would hide
 * its late posts and, read on its own, the posts below it), and the stretches still unread are kept on
 * one account of the shard, so they survive a change of shards without every later shard buying them.
 */
export async function collectXShard(key: string, sourceIds: string[]): Promise<{ key: string; status: "ok" | "failed" | "skipped"; accounts: number; found: number; created: number; error?: string }> {
  const members = (
    await sql<SourceRow[]>`
      SELECT id, name, kind, config, tier, participation_mode, uses, interval_minutes, enabled, cursor, fail_count
      FROM sources WHERE id IN ${sql(sourceIds)} ORDER BY id`
  ).filter((m) => m.enabled && shardHandle(m));
  if (members.length === 0) return { key, status: "skipped", accounts: 0, found: 0, created: 0 };
  const owner = await runOwner();
  const runs = new Map((await sql<{ id: number; source_id: string }[]>`
    INSERT INTO fetch_runs ${sql(members.map(m => ({ source_id: m.id, detail: sql.json({ owner }) })), "source_id", "detail")} RETURNING id, source_id`
  ).map(r => [r.source_id, r.id]));
  let found = 0;
  let created = 0;
  try {
    // Apply maturity delay and server-side engagement filtering only when every member qualifies
    // (so a transition job after a member becomes official or gains an unfiltered use reads unfiltered).
    // Align the ceiling to the half-hour receipt window so retries in the same window keep an
    // identical max_id query and reuse the paid receipt instead of paying twice.
    const signalFiltered = members.every(signalFilteredX);
    const windowEnd = signalFiltered ? receiptWindowStart() - HOT_SIGNAL_DELAY_MS : null;
    const since = members.map((m) => coveredTo(m, signalFiltered)).reduce((a, b) => (b < a ? b : a));
    const maxId = windowEnd !== null ? String(xIdAt(windowEnd)) : null;
    // readXSearch keeps one copy per query and gives up stretches left over for days.
    const backlog: XBacklog[] = members.flatMap((m) => (Array.isArray(m.cursor?.xBacklog) ? m.cursor.xBacklog as XBacklog[] : []));
    const includeSelfThreads = members.some((m) => !!selfThreadHandle(m));
    const minFaves = signalFiltered ? HOT_SIGNAL_MIN_FAVES : 0;
    const read = await readXSearch(shardQuery(members.map((m) => shardHandle(m)!), includeSelfThreads, minFaves), {
      lastId: String(since), maxId, backlog, subject: `x-shard:${key}`,
    });
    const detail = { shard: key, accounts: members.length, pages: read.pages, truncated: read.truncated, backlog: read.backlog.length, backlogPages: read.backlogPages, dropped: read.dropped };
    const counts = new Map<string, { found: number; created: number; newest: string; learnedXUserId: string | null }>();
    const matchesAccount = (m: SourceRow, t: { in_reply_to_status_id_str?: string | null; user: { id_str?: string; screen_name: string } }) =>
      (!!selfThreadHandle(m) || !t.in_reply_to_status_id_str)
      && (m.config.xUserId && t.user.id_str
        ? t.user.id_str === String(m.config.xUserId)
        : t.user.screen_name.toLowerCase() === shardHandle(m)?.toLowerCase());
    for (const m of members) {
      const mine = read.tweets.filter((t) => matchesAccount(m, t));
      const stored = await store(m, admitListing(mine.map(tweetToCandidate), m), null);
      found += mine.length;
      created += stored.created;
      const newest = mine.reduce((a, t) => (BigInt(t.id_str) > BigInt(a) ? t.id_str : a), String(m.cursor!.lastTweetId));
      const learnedXUserId = !m.config.xUserId ? (mine.find((t) => t.user.id_str)?.user.id_str ?? null) : null;
      counts.set(m.id, { found: mine.length, created: stored.created, newest, learnedXUserId });
    }
    // A stretch left over before a regrouping still names accounts now in other shards, which hold no copy
    // of it and whose coverage has moved on: their posts go to them from here.
    const strays = read.tweets.filter((t) => !members.some((m) => matchesAccount(m, t)));
    if (strays.length) {
      const accounts = await sql<SourceRow[]>`
        SELECT id, name, kind, config, tier, participation_mode, uses, interval_minutes, enabled, cursor, fail_count
        FROM sources WHERE enabled AND ${sharded()}`;
      for (const account of accounts) {
        const mine = strays.filter((t) => matchesAccount(account, t));
        if (mine.length) created += (await store(account, admitListing(mine.map(tweetToCandidate), account), null)).created;
      }
    }
    // Only a fully stored search advances coverage. A failed write can replay every paid page;
    // material already committed is idempotent, and no member is left half-finished. The unread stretch
    // is written once, on the shard's first account: on every member it travelled with them when shards
    // were regrouped, and each shard then bought its own copy of the same pages.
    // Prefer an active (non-dormant) member to hold unread shard backlog so daily dormancy never stalls active siblings.
    const keeper = members.find((m) => m.interval_minutes < 1440)?.id ?? members[0]!.id;
    await sql.begin(async tx => {
      for (const m of members) {
        const { newest, learnedXUserId, ...count } = counts.get(m.id)!;
        const prevOk = Date.parse(String(m.cursor?.lastOkAt ?? ""));
        const keptAhead = windowEnd !== null && Number.isFinite(prevOk) && prevOk > windowEnd;
        const coveredAt = windowEnd !== null ? (keptAhead ? prevOk : windowEnd) : read.readAt;
        const cursor: Record<string, unknown> = { ...m.cursor, lastTweetId: newest, lastOkAt: new Date(coveredAt).toISOString() };
        if (windowEnd !== null) {
          if (!keptAhead) cursor.lastOkMature = true;
        } else {
          delete cursor.lastOkMature;
        }
        if (read.backlog.length && m.id === keeper) cursor.xBacklog = read.backlog;
        else delete cursor.xBacklog;
        await recordFetch(tx, m.id, runs.get(m.id)!, { ...count, detail, cursor, stoppedBy: read.stoppedBy });
        if (learnedXUserId) {
          await tx`UPDATE sources SET config = jsonb_set(config, '{xUserId}', to_jsonb(${learnedXUserId}::text)) WHERE id = ${m.id} AND config->>'xUserId' IS NULL`;
        }
      }
      for (const receiptId of read.receiptIds) await completeReceipt(tx, receiptId);
    });
    return { key, status: "ok", accounts: members.length, found, created };
  } catch (error) {
    if (shutdownSignal.signal.aborted) {
      await sql`UPDATE fetch_runs SET status = 'skipped', finished_at = now(), error = 'worker stopped before collection completed'
        WHERE id IN ${sql([...runs.values()])} AND status = 'running'`;
      throw error;
    }
    const message = String(error instanceof Error ? error.message : error).slice(0, 1000);
    const cause = failureCause(error);
    await sql.begin(async tx => {
      for (const m of members) {
        await recordFetch(tx, m.id, runs.get(m.id)!, { found: 0, created: 0, detail: { shard: key, accounts: members.length }, error: message, cause });
      }
    });
    return { key, status: "failed", accounts: members.length, found, created, error: message };
  }
}

/** X accounts read by shard: a plain query and a watermark (the first fetch of an account is its own). */
const sharded = () => sql`kind = 'x_search' AND config->>'query' ~* ${SHARDABLE_SQL} AND coalesce(config->>'searchType', 'Latest') = 'Latest' AND cursor->>'lastTweetId' IS NOT NULL`;

/** Every minute: a shard is read when any of its accounts is due, all of them at once. */
async function scheduleXShards(): Promise<number> {
  const rows = await sql<Array<Pick<SourceRow, "id" | "kind" | "config" | "cursor" | "tier" | "participation_mode" | "uses" | "interval_minutes"> & { due: boolean }>>`
    SELECT id, kind, config, cursor, tier, participation_mode, uses, interval_minutes, (next_fetch_at IS NULL OR next_fetch_at <= now()) AS due
    FROM sources WHERE enabled AND ${sharded()}`;
  const due = new Set(rows.filter((r) => r.due).map((r) => r.id));
  let enqueued = 0;
  for (const shard of planXShards(rows)) {
    if (!shard.sourceIds.some((id) => due.has(id))) continue;
    if (await enqueue(QUEUES.fetchXShard, { key: shard.key, sourceIds: shard.sourceIds }, { singletonKey: shard.key })) enqueued += 1;
    await sql`UPDATE sources SET next_fetch_at = now() + interval '10 minutes' WHERE id IN ${sql(shard.sourceIds)}`;
  }
  return enqueued;
}

/** Every minute: enqueue due sources (enabled, not WeChat/external), oldest due first; X accounts by shard. */
export async function scheduleDueSources(): Promise<{ enqueued: number; shards: number }> {
  const enqueued = await sql.begin(async tx => {
    const rows = await tx<{ id: string }[]>`
      SELECT id FROM sources
      WHERE enabled AND kind IN ('rss', 'web_list', 'json_list', 'x_search') AND (next_fetch_at IS NULL OR next_fetch_at <= now()) AND NOT (${sharded()})
        AND (${newContentSince}::timestamptz IS NULL OR kind <> 'x_search')
      ORDER BY next_fetch_at NULLS FIRST LIMIT 80 FOR UPDATE SKIP LOCKED`;
    let enqueued = 0;
    for (const r of rows) {
      if (await enqueue(QUEUES.fetchSource, { sourceId: r.id }, { singletonKey: r.id }, tx)) enqueued += 1;
    }
    // Lease at most 10 minutes so a hard crash (SIGKILL/OOM) recovers promptly while <=10m sources keep exact cadence with zero follow-up writes on 304.
    if (rows.length) await tx`UPDATE sources SET next_fetch_at = now() + make_interval(mins => least(greatest(interval_minutes, 1), 10)) WHERE id = ANY(${rows.map(r => r.id)}::text[])`;
    return enqueued;
  });
  return { enqueued, shards: newContentSince ? 0 : await scheduleXShards() };
}

/**
 * Minutes between reads of a shard: editorial every ten minutes (scoring takes about a minute, so this wait
 * decides how soon a post is up), unfiltered hot-signal hourly, filtered hot-signal every two hours.
 */
const X_SHARD_MINUTES: Record<string, number> = { editorial: 10, hot_signal: 60 };
const FILTERED_HOT_SIGNAL_SHARD_MINUTES = 120;
/** An account outside the news is read as often as its uses ask, hourly when none says. */
const shardMinutes = (s: Pick<SourceRow, "participation_mode" | "uses"> & { tier?: string | null }) =>
  signalFilteredX(s)
    ? FILTERED_HOT_SIGNAL_SHARD_MINUTES
    : (X_SHARD_MINUTES[s.participation_mode] ?? (Number.isFinite(usePace(s.uses)) ? usePace(s.uses) : 60));

/** Listings read through Jina, paid per read. */
const paidListing = sql`coalesce(config->>'url', '') LIKE ${JINA_URL_PATTERN}`;
/** They are not looked at more than hourly: busy ones would outrun Jina's daily budget. */
export const PAID_LISTING_FLOOR = 60;
/** Daily polling for sources eligible for inactivity backoff. */
export const DORMANT_30D_MINUTES = 1440;

/** Official publishers keep their channel's normal pace even between launches. Some official
 * X accounts tracked by modules have no publisher role because they don't publish to the news. */
function keepsReleasePace(s: Pick<SourceRow, "tier" | "kind" | "config" | "uses">): boolean {
  if (s.tier === "T1") return true;
  if (s.tier !== "T1_5") return false;
  return s.config.publisherRole === "organization"
    || (s.kind === "x_search" && s.config.publisherRole == null && s.uses.length > 0);
}

/** Daily: adapt to recent output. Eligible sources slow after 14 silent days and go daily after 30. */
export async function adaptIntervals(): Promise<{ updated: number }> {
  const rows = await sql<Array<Pick<SourceRow, "id" | "tier" | "participation_mode" | "uses" | "kind" | "config" | "cursor"> & { paid_listing: boolean; per_day: number; dormant_14d: boolean; dormant_30d: boolean }>>`
    SELECT s.id, s.tier, s.participation_mode, s.uses, s.kind, s.config, s.cursor, ${paidListing} AS paid_listing,
      (SELECT count(*) FROM articles a WHERE a.source_id = s.id AND a.discovered_at > now() - interval '7 days' AND NOT a.backfill) / 7.0 AS per_day,
      (s.created_at < now() - interval '14 days'
        AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.source_id = s.id AND a.discovered_at > now() - interval '14 days' AND NOT a.backfill)
        AND NOT EXISTS (SELECT 1 FROM article_discoveries d JOIN articles a ON a.id = d.article_id
          WHERE d.source_id = s.id AND d.discovered_at > now() - interval '14 days' AND NOT a.backfill)) AS dormant_14d,
      (s.created_at < now() - interval '30 days'
        AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.source_id = s.id AND a.discovered_at > now() - interval '30 days' AND NOT a.backfill)
        AND NOT EXISTS (SELECT 1 FROM article_discoveries d JOIN articles a ON a.id = d.article_id
          WHERE d.source_id = s.id AND d.discovered_at > now() - interval '30 days' AND NOT a.backfill)) AS dormant_30d
    FROM sources s WHERE s.enabled AND s.kind IN ('rss', 'web_list', 'json_list', 'x_search')`;
  let updated = 0;
  for (const r of rows) {
    const perDay = Number(r.per_day);
    // Only direct first-party editorial feeds and listings use the fast HTTP cadence.
    // X keeps its normal group pace and paid listings retain their cost floor.
    const firstPartyFast = r.tier === "T1" && r.participation_mode === "editorial" && r.kind !== "x_search" && !r.paid_listing;
    const canBackOff = !keepsReleasePace(r);
    const dormant = canBackOff && r.dormant_14d;
    const max = firstPartyFast
      ? 10
      : r.participation_mode === "hot_signal"
        ? (dormant ? 360 : 180)
        : r.kind === "x_search" || r.paid_listing
          ? (dormant ? 240 : 120)
          : (dormant ? 180 : 60);
    const min = r.paid_listing ? PAID_LISTING_FLOOR : firstPartyFast ? 10 : 15;
    // X accounts read by shard follow the shard's pace, whatever their own volume.
    const own = shardHandle(r) ? shardMinutes(r) : perDay <= 0.15 ? max : Math.round(Math.min(max, Math.max(min, (24 * 60) / (perDay * 3))));
    // Another use may want the source sooner, never later, and a paid listing still waits its hour.
    const target = canBackOff && r.dormant_30d
      ? DORMANT_30D_MINUTES
      : Math.max(r.paid_listing ? PAID_LISTING_FLOOR : 1, Math.min(own, usePace(r.uses)));
    const res = await sql`UPDATE sources SET interval_minutes = ${target},
      next_fetch_at = CASE WHEN ${target} < interval_minutes AND next_fetch_at IS NOT NULL
        THEN LEAST(next_fetch_at, now() + make_interval(mins => ${target})) ELSE next_fetch_at END
      WHERE id = ${r.id} AND interval_minutes <> ${target}`;
    updated += res.count;
  }
  return { updated };
}

/**
 * A source's uses just changed: from now it waits no longer than they allow, and no longer than that for its next
 * read. A faster pace it already has stays, and a paid listing still waits its hour; the next daily adaptation
 * weighs its output as usual. Kinds read on another trigger (WeChat accounts, outside reports) keep theirs.
 */
export async function applyUsePace(id: string): Promise<void> {
  const [s] = await sql<{ uses: string[]; interval_minutes: number; paid_listing: boolean }[]>`
    SELECT uses, interval_minutes, ${paidListing} AS paid_listing FROM sources WHERE id = ${id} AND kind IN ('rss', 'web_list', 'json_list', 'x_search')`;
  if (!s) return;
  const capped = Math.min(s.interval_minutes, usePace(s.uses));
  const target = s.paid_listing ? Math.max(PAID_LISTING_FLOOR, capped) : capped;
  await sql`UPDATE sources SET interval_minutes = ${target}, next_fetch_at = LEAST(coalesce(next_fetch_at, now()), now() + make_interval(mins => ${target}))
    WHERE id = ${id}`;
}
