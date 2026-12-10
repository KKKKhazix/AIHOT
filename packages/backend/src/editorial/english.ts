// English for the English edition (publication/english.ts): every few minutes, what the high-value public
// surfaces show in Chinese and have no English for yet, translated from that Chinese (as editors and the
// compliance review left it), never from the originals, whose titles only lend names their spelling.
// Background pre-translation focuses on what readers and search engines reach most: source names, selected
// and indexable reports (full title + summary + reason), headlines only for the last 7 days of unselected
// 全部动态 (so /en/all, /en/feed/all.xml, v1 and MCP never leak Chinese titles without wasting tokens on unread
// long summaries), multi-source indexable events (plus events carrying a selected report), the hot ranking and
// its leading events, recent/latest issues, topics, changelog and site modules; historical selected/indexable
// items, high-value events and older issues advance once via cursors. Unselected long summaries, older
// unselected items and isolated single-source stories are translated on demand (translateEnglishDemand) with
// strict daily caps when an English reader opens them.
// Every source reads what readers see now, as they see it, so nothing hidden or withdrawn is sent.
// A text is its own key, so an edited one is translated again and an unchanged one never. A text the model leaves
// out or answers unusably goes alone the next time a source still shows it; one whose request may have been billed
// (its outcome unknown) waits until that request is released (operations/recover.ts), then goes alone once more and
// no more: a lost answer is paid for again at most once, as everywhere else. After three attempts it stays Chinese.
import { forEachConcurrent } from "../lib/http-fetch.ts";
import { z } from "zod";
import { ENGLISH } from "@aihot/contracts/english";
import { STORY_INDEX_MIN_SOURCES } from "@aihot/contracts/site";
import { beijingDate } from "@aihot/contracts/time";
import { modelCallsEnabled } from "../config.ts";
import { sql, type Db } from "../db.ts";
import { notifyPublicCache } from "../lib/cache-notify.ts";
import { chatJson } from "../providers/llm.ts";
import { completeReceipt, failedReceiptId, failureKind, stopsBatchRun } from "../providers/receipts.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import * as english from "../publication/english.ts";
import { clearEnglishCopyCache, copyKey, HAN, needsEnglish, originalShown, usableCopy, wantedIn, type Wanted, type WantedText } from "../publication/english.ts";
import { loadChangelog } from "../site/meta.ts";
import { emit, serverModules } from "../modules.ts";
import { latestHotRanking } from "../publication/hot.ts";
import { listReports, loadReport, type ReportKind } from "../publication/reports.ts";
import { publicSourceName } from "../publication/rules.ts";
import { browsedCondition, storyReportCondition } from "../publication/scope.ts";
import { loadHot, loadStoryDetail } from "../publication/stories.ts";
import { storyOriginSummaries, storyTexts } from "../publication/story-text.ts";
import { listTopicSummaries } from "../publication/topics.ts";
import { modelFor } from "./models.ts";
import { promptText, promptVersion } from "./prompts.ts";

export const ENGLISH_PROMPT_VERSION = promptVersion("translate-copy-en");
const GLOSSARY = Object.entries(ENGLISH?.glossary ?? {});
const SYSTEM = promptText("translate-copy-en", {
  glossary: GLOSSARY.length ? `- 这些名字照此写：${GLOSSARY.map(([zh, en]) => `${zh} → ${en}`).join("；")}。` : "",
});

const BATCH_CHARS = 3000;
const BATCH_TEXTS = 24;
const MAX_FAILURES = 3;
/** A request's longest wait: a run starts none it could not finish within its budget. */
const REQUEST_MS = 90_000;
/** High-value events changed in the last days are checked every active run. */
const RECENT_DAYS = 3;
/** High-value (selected / indexable) reports from the last week stay covered without full-table scans. */
const RECENT_ITEM_DAYS = 7;
/** 全部动态 lists reach back this far: edits to its items are translated again within it. */
const POOL_DAYS = 30;
/** Safety overlap when scanning publications by persisted updated_at watermark. */
const UPDATED_OVERLAP_MS = 2 * 60_000;
/** Initial updated_at lookback before a persisted watermark exists. */
const INITIAL_UPDATED_WINDOW_MS = 24 * 3600_000;
const UPDATED_ITEMS_STEP = 200;
/** The leading events of the hot ranking, whose pages readers open most. */
const HOT_STORIES = 10;
/** Recent daily issues (last week) plus latest weekly and monthly issues are always kept fresh. */
const RECENT_ISSUES: Record<ReportKind, number> = { daily: 7, weekly: 1, monthly: 1 };
/** On-demand cold page translation hard guardrails (persisted per Beijing day in settings). */
const DEMAND_BUDGET_KEY = "english.demand_budget";
export const ENGLISH_DEMAND_DAILY_CALL_LIMIT = 60;
const MAX_DEMAND_TEXTS = 16;

const Output = z.object({ t: z.array(z.object({ id: z.number().int(), en: z.string() })) });

/** A text to translate, with the article it belongs to (its original title and source lend names their spelling). */
interface Text extends WantedText {
  attempts?: number;
}

/**
 * A text's row (`c`) asks for no request now: its English is usable, it was tried three times, or the request it went
 * in may have been billed and is not released yet.
 */
const NOT_DUE: ReturnType<typeof sql> = sql`((c.en IS NOT NULL AND ${usableCopy}) OR c.failures >= ${MAX_FAILURES}
  OR EXISTS (SELECT 1 FROM receipts r WHERE r.id = c.held_by AND r.status = 'unknown'))`;

const fromWanted = (wanted: Map<string, Wanted>): Text[] => [...wanted].map(([zh, w]) => ({ zh, kind: w.kind, item: w.item }));

/**
 * The reason where readers see it, as the read layer shows it (publication/items.ts toItemSummary, detail.ts): a
 * selected report's. A summary-only page and an unselected report show none, so theirs is never sent.
 */
const SHOWN_REASON: ReturnType<typeof sql> = sql`CASE WHEN p.visibility = 'public' AND p.selected THEN p.reason END`;

const itemTexts = (r: { id: string; title: string; summary: string | null; reason: string | null }): Text[] => [
  { zh: r.title, kind: "headline", item: r.id },
  ...(r.summary ? [{ zh: r.summary, kind: "text" as const, item: r.id }] : []),
  ...(r.reason ? [{ zh: r.reason, kind: "text" as const, item: r.id }] : []),
];

/** A development (`f`) an event page lists: one with a public report as its evidence. */
const shownFact = () => sql`EXISTS (
  SELECT 1 FROM fact_articles fa JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
  WHERE fa.fact_id = f.id AND fa.role <> 'mention' AND ${storyReportCondition(new Date())})`;

/**
 * Recent reports: selected and editor-indexed items of the last 7 days (full title + summary + reason),
 * plus headline-only for unselected 全部动态 of the last 7 days (so /en/all, /en/feed/all.xml, v1 and MCP
 * never show Chinese titles while deferring long cold summaries to human `english-demand` visits),
 * queried strictly via partial timeline indexes (no full-table scan or SQL SHA-256).
 */
async function recentTimelineItems(): Promise<Text[]> {
  const rows = await sql<{ id: string; title: string; summary: string | null; reason: string | null; full: boolean }[]>`
    SELECT p.article_id AS id, p.title, p.summary, ${SHOWN_REASON} AS reason,
      (p.selected OR p.indexable) AS full
    FROM publications p JOIN sources s ON s.id = p.source_id
    WHERE s.participation_mode = 'editorial'
      AND (
        (p.visibility = 'public' AND p.selected AND p.timeline_at > now() - make_interval(days => ${RECENT_ITEM_DAYS}))
        OR (p.visibility = 'public' AND p.indexable AND p.timeline_at > now() - make_interval(days => ${RECENT_ITEM_DAYS}))
        OR (${browsedCondition(new Date())} AND p.timeline_at > now() - make_interval(days => ${RECENT_ITEM_DAYS}))
      )
    ORDER BY p.selected DESC, p.timeline_at DESC
    LIMIT 2000`;
  return rows.flatMap((r) => (r.full ? itemTexts(r) : [{ zh: r.title, kind: "headline" as const, item: r.id }]));
}

const ITEMS_UPDATED_CURSOR = "english.items_updated";

/**
 * One ascending page of updated reports (selected / indexable in full, including summary-only; unselected
 * 全部动态 of the last 30 days headline-only) starting from the persisted `english.items_updated` watermark via
 * `publications_updated_idx`. Because rows are ordered by `(updated_at ASC, article_id ASC)`, edits to
 * historical items are never evicted behind recent items and survive arbitrarily long worker downtime. When
 * paginating across >200 rows sharing a timestamp, keyset resumption (`cursor.id !== ""`) uses strict `>` so
 * pagination always terminates.
 */
async function nextUpdatedItemsPage(fallbackSince: Date): Promise<{
  texts: Text[];
  hasMore: boolean;
  nextCursor: { at: string; id: string };
  sawRows: boolean;
}> {
  const [cursor] = await sql<{ value: { at: string; id?: string } }[]>`SELECT value FROM settings WHERE key = ${ITEMS_UPDATED_CURSOR}`;
  const queryStarted = new Date();
  const savedAt = cursor?.value?.at ? Date.parse(cursor.value.at) : NaN;
  const hasSaved = Number.isFinite(savedAt);
  const resumeId = hasSaved && typeof cursor?.value?.id === "string" && cursor.value.id.length > 0 ? cursor.value.id : null;
  const since = new Date(hasSaved ? savedAt - UPDATED_OVERLAP_MS : fallbackSince.getTime());
  const rows = await sql<{ id: string; title: string; summary: string | null; reason: string | null; full: boolean; updated_at: Date }[]>`
    SELECT p.article_id AS id, p.title, p.summary, ${SHOWN_REASON} AS reason,
      (p.selected OR p.indexable) AS full, p.updated_at
    FROM publications p JOIN sources s ON s.id = p.source_id
    WHERE s.participation_mode = 'editorial'
      AND p.visibility IN ('public', 'summary-only')
      AND (p.selected OR p.indexable OR (${browsedCondition(new Date())} AND p.timeline_at > now() - make_interval(days => ${POOL_DAYS})))
      AND ${resumeId !== null
        ? sql`(p.updated_at, p.article_id) > (${cursor!.value.at}::timestamptz, ${resumeId})`
        : sql`p.updated_at >= ${since}`}
    ORDER BY p.updated_at ASC, p.article_id ASC
    LIMIT ${UPDATED_ITEMS_STEP}`;
  const hasMore = rows.length >= UPDATED_ITEMS_STEP;
  const last = rows.at(-1);
  const nextCursor = hasMore && last
    ? { at: last.updated_at.toISOString(), id: last.id }
    : { at: queryStarted.toISOString(), id: "" };
  return {
    texts: rows.flatMap((r) => (r.full ? itemTexts(r) : [{ zh: r.title, kind: "headline" as const, item: r.id }])),
    hasMore,
    nextCursor,
    sawRows: rows.length > 0,
  };
}

/** The hot ranking, the hot strip and search suggestions, and the leading events' pages. */
async function hot(): Promise<Text[]> {
  const ranking = await latestHotRanking();
  if (!ranking) return [];
  const out = fromWanted(await wantedIn(await loadHot((text) => text, ranking), english.hot));
  const now = new Date();
  for (const entry of ranking.entries.slice(0, HOT_STORIES)) {
    const story = await loadStoryDetail(entry.storyId, now, entry.rank);
    if (story) out.push(...fromWanted(await wantedIn(story, english.story)));
  }
  return out;
}

const KINDS: ReportKind[] = ["daily", "weekly", "monthly"];

/** Each kind's archive (every issue's headline), the last 7 daily issues, and the latest weekly/monthly issue. */
async function recentIssues(): Promise<Text[]> {
  const out: Text[] = [];
  for (const kind of KINDS) {
    const index = await listReports(kind);
    out.push(...fromWanted(await wantedIn({ kind, items: index }, english.reportIndex)));
    for (const entry of index.slice(0, RECENT_ISSUES[kind])) {
      const issue = await loadReport(kind, entry.key);
      if (issue) out.push(...fromWanted(await wantedIn(issue, english.report)));
    }
  }
  return out;
}

async function topics(): Promise<Text[]> {
  return fromWanted(await wantedIn(await listTopicSummaries(), english.topics));
}

/** What the site's modules show in Chinese on their English pages (modules.ts `english`). */
async function moduleTexts(): Promise<Text[]> {
  return (await Promise.all(serverModules().map((m) => m.english?.() ?? []))).flat();
}

/** Every source a page may name (the about page's river names the ones collected now), as readers see its name. */
async function sourceNames(): Promise<Text[]> {
  const rows = await sql<{ name: string }[]>`
    SELECT DISTINCT s.name FROM sources s
    WHERE s.enabled OR EXISTS (SELECT 1 FROM publications p WHERE p.source_id = s.id AND p.visibility <> 'withdrawn')`;
  return [...new Set(rows.map((r) => publicSourceName(r.name)))].filter(needsEnglish).map((zh) => ({ zh, kind: "name" as const, item: null }));
}

/**
 * What these event pages show of their own: the title, the digest and summary as the page shows them (a digest whose
 * reports changed since, or a summary no current report says, is not), the fallback origin excerpt when neither
 * digest nor summary is present (needed for atomic EN readiness in /en/stories and en-stories.xml), and the
 * developments they list.
 */
async function storyPages(ids: number[]): Promise<Text[]> {
  if (!ids.length) return [];
  const own = await sql<{ id: number; title: string }[]>`SELECT id, title FROM stories WHERE id = ANY(${ids}::bigint[]) AND merged_into IS NULL`;
  const ownIds = own.map((s) => Number(s.id));
  const shown = await storyTexts(ownIds);
  const needOrigin = ownIds.filter((id) => {
    const page = shown.get(id);
    return !page?.digest && !page?.summary;
  });
  const origins = needOrigin.length ? await storyOriginSummaries(needOrigin) : new Map<number, string>();
  const facts = await sql<{ title: string }[]>`
    SELECT f.title FROM facts f WHERE f.story_id = ANY(${ids}::bigint[]) AND ${shownFact()} ORDER BY f.id DESC`;
  return [
    ...own.flatMap((s) => {
      const id = Number(s.id);
      const page = shown.get(id);
      const excerpt = !page?.digest && !page?.summary ? origins.get(id) : undefined;
      return [
        { zh: s.title, kind: "headline" as const, item: null },
        ...(page?.digest ? [{ zh: page.digest, kind: "text" as const, item: null }] : []),
        ...(page?.summary ? [{ zh: page.summary, kind: "text" as const, item: null }] : []),
        ...(excerpt ? [{ zh: excerpt, kind: "text" as const, item: null }] : []),
      ];
    }),
    ...facts.map((f) => ({ zh: f.title, kind: "headline" as const, item: null })),
  ];
}

/**
 * A high-value event (`st`) pre-translated in background: either an indexable multi-source story matching
 * sitemap.ts / stories.ts (has at least one non-mention public report and `>= STORY_INDEX_MIN_SOURCES` distinct
 * public editorial sources including public mentions), or a story linked from a selected / indexable report.
 * Isolated single-source unselected stories wait for on-demand English visits.
 */
const highValueStory = (now: Date) => sql`st.merged_into IS NULL AND EXISTS (
  SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
  JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
  WHERE f.story_id = st.id AND fa.role <> 'mention'
    AND p.visibility IN ('public', 'summary-only') AND s.participation_mode = 'editorial'
) AND (
  (SELECT count(DISTINCT p.source_id)
   FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
   JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
   WHERE f.story_id = st.id AND ${storyReportCondition(now)}) >= ${STORY_INDEX_MIN_SOURCES}
  OR EXISTS (
    SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
    JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = st.id AND fa.role <> 'mention'
      AND p.visibility IN ('public', 'summary-only') AND s.participation_mode = 'editorial'
      AND (p.selected OR p.indexable)
  )
)`;

/** High-value event pages changed in the last days (single-pass CTE aggregation, skipping isolated single-source stories). */
async function recentStories(): Promise<Text[]> {
  const now = new Date();
  const since = sql`now() - make_interval(days => ${RECENT_DAYS})`;
  const rows = await sql<{ id: number }[]>`
    WITH cand AS (
      SELECT st.id FROM stories st
      WHERE st.merged_into IS NULL AND (st.latest_at > ${since} OR st.updated_at > ${since})
      UNION
      SELECT f.story_id FROM facts f
      JOIN stories st ON st.id = f.story_id AND st.merged_into IS NULL
      WHERE f.created_at > ${since} OR f.updated_at > ${since}
    )
    SELECT c.id
    FROM cand c
    JOIN facts f ON f.story_id = c.id
    JOIN fact_articles fa ON fa.fact_id = f.id
    JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id AND s.participation_mode = 'editorial'
    WHERE p.visibility IN ('public', 'summary-only')
    GROUP BY c.id
    HAVING bool_or(fa.role <> 'mention')
      AND (
        count(DISTINCT p.source_id) FILTER (WHERE ${storyReportCondition(now)}) >= ${STORY_INDEX_MIN_SOURCES}
        OR bool_or(fa.role <> 'mention' AND (p.selected OR p.indexable))
      )
    ORDER BY c.id DESC LIMIT 500`;
  return storyPages(rows.map((r) => Number(r.id)));
}

/** One step of a walk through older pages: what it shows, and the cursor's move past it. */
interface Older {
  texts: Text[];
  done: () => Promise<void>;
}

async function saveCursor(key: string, value: Record<string, unknown>) {
  await sql`INSERT INTO settings (key, value, updated_by) VALUES (${key}, ${sql.json(value as never)}, 'english')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

const ITEMS_CURSOR = "english.items";
const ITEM_STEP = 50;

/** Historical selected / indexable reports, newest first, each checked once via partial timeline indexes. */
async function olderItems(): Promise<Older | null> {
  const [cursor] = await sql<{ value: { at: string; id: string } }[]>`SELECT value FROM settings WHERE key = ${ITEMS_CURSOR}`;
  const after = cursor?.value;
  const rows = await sql<{ id: string; title: string; summary: string | null; reason: string | null; at: Date }[]>`
    SELECT p.article_id AS id, p.title, p.summary, ${SHOWN_REASON} AS reason, p.timeline_at AS at
    FROM publications p JOIN sources s ON s.id = p.source_id
    WHERE s.participation_mode = 'editorial' AND p.visibility = 'public' AND (p.selected OR p.indexable)
      ${after ? sql`AND (p.timeline_at, p.article_id) < (${after.at}::timestamptz, ${after.id})` : sql``}
    ORDER BY p.timeline_at DESC, p.article_id DESC
    LIMIT ${ITEM_STEP}`;
  if (!rows.length) return null;
  const last = rows.at(-1)!;
  return {
    texts: rows.flatMap(itemTexts),
    done: () => saveCursor(ITEMS_CURSOR, { at: last.at.toISOString(), id: last.id }),
  };
}

const STORIES_CURSOR = "english.stories";
/** Bumped when storyPages() coverage expands (v2 adds fallback storyOriginSummaries for multi-source stories). */
const STORIES_CURSOR_VERSION = 2;
const STORY_STEP = 50;

/** Older high-value event pages, newest first, a few at a time, each once; a page changed since is a recent one again. */
async function olderStories(): Promise<Older | null> {
  const [cursor] = await sql<{ value: { id: number; v?: number } }[]>`SELECT value FROM settings WHERE key = ${STORIES_CURSOR}`;
  const afterId = cursor?.value?.v === STORIES_CURSOR_VERSION ? cursor.value.id : null;
  const rows = await sql<{ id: number }[]>`
    SELECT st.id FROM stories st WHERE ${highValueStory(new Date())} ${afterId !== null ? sql`AND st.id < ${afterId}` : sql``}
    ORDER BY st.id DESC LIMIT ${STORY_STEP}`;
  if (!rows.length) return null;
  const last = Number(rows.at(-1)!.id);
  return { texts: await storyPages(rows.map((r) => Number(r.id))), done: () => saveCursor(STORIES_CURSOR, { id: last, v: STORIES_CURSOR_VERSION }) };
}

const REPORTS_CURSOR = "english.reports";

/**
 * Older issues, newest first, each once (an issue does not change once written): the cursor is the last one done.
 * New issues are the latest of their kind, which every run covers.
 */
async function olderIssues(): Promise<Older | null> {
  const [cursor] = await sql<{ value: { at: string; kind: string; key: string } }[]>`SELECT value FROM settings WHERE key = ${REPORTS_CURSOR}`;
  const after = cursor?.value;
  const [next] = await sql<{ kind: ReportKind; key: string; at: Date }[]>`
    SELECT kind, key, generated_at AS at FROM reports
    ${after ? sql`WHERE (generated_at, kind, key) < (${after.at}::timestamptz, ${after.kind}, ${after.key})` : sql``}
    ORDER BY generated_at DESC, kind DESC, key DESC LIMIT 1`;
  if (!next) return null;
  const issue = await loadReport(next.kind, next.key);
  return {
    texts: issue ? fromWanted(await wantedIn(issue, english.report)) : [],
    done: () => saveCursor(REPORTS_CURSOR, { at: next.at.toISOString(), kind: next.kind, key: next.key }),
  };
}

/**
 * Of these texts (what a source shows now), those due: never tried, sent together; or failed and due again, each alone
 * (`attempts`). One that waits for its request's release, has usable English or was given up is left.
 */
async function due(texts: Text[]): Promise<Text[]> {
  const unique = [...new Map(texts.filter((t) => needsEnglish(t.zh)).map((t) => [t.zh, t])).values()];
  if (!unique.length) return [];
  const rows = await sql<{ zh_hash: string; failures: number; not_due: boolean }[]>`
    SELECT c.zh_hash, c.failures, ${NOT_DUE} AS not_due FROM english_copy c WHERE c.zh_hash = ANY(${unique.map((t) => copyKey(t.zh))}::text[])`;
  const known = new Map(rows.map((r) => [r.zh_hash, r]));
  return unique.flatMap((t) => {
    const row = known.get(copyKey(t.zh));
    if (!row) return [t];
    if (row.not_due) return [];
    return [row.failures > 0 ? { ...t, attempts: row.failures } : t];
  });
}

/** Whether any of these texts may still be translated: no usable English yet, and fewer than three attempts. */
async function unfinished(texts: Text[]): Promise<boolean> {
  const keys = [...new Set(texts.filter((t) => needsEnglish(t.zh)).map((t) => copyKey(t.zh)))];
  if (!keys.length) return false;
  const [row] = await sql<{ finished: number }[]>`
    SELECT count(*)::int AS finished FROM english_copy c
    WHERE c.zh_hash = ANY(${keys}::text[]) AND ((c.en IS NOT NULL AND ${usableCopy}) OR c.failures >= ${MAX_FAILURES})`;
  return row!.finished < keys.length;
}

/** An answer kept: a name may stay as written; anything else must read as English. */
function accepted(text: Text, answer: string | undefined): string | null {
  const en = answer?.trim();
  if (!en || en.length > text.zh.length * 8 + 200) return null;
  if (text.kind === "name") return en;
  const han = (en.match(new RegExp(HAN, "g")) ?? []).length;
  const letters = (en.match(/\p{L}/gu) ?? []).length;
  return han === 0 || han / Math.max(letters, 1) < 0.1 ? en : null;
}

interface Totals {
  stored: number;
  failed: number;
  calls: number;
}

type NameGlossary = Array<[string, string]>;

interface NameCache {
  pending: Promise<NameGlossary> | null;
}

/**
 * The source names these texts mention that have English: a Chinese name the model would otherwise leave as written
 * goes with the texts, so it reads the same as on the source's own label. Loaded once per run via the partial
 * `english_copy_names_idx` index (~300 rows) with singleflight coalescing across concurrent batches.
 */
async function namesIn(texts: Text[], cache: NameCache): Promise<Array<[string, string]>> {
  const passages = texts.filter((t) => t.kind !== "name").map((t) => t.zh);
  if (!passages.length) return [];
  cache.pending ??= sql<{ zh: string; en: string }[]>`
    SELECT c.zh, c.en FROM english_copy c
    WHERE c.kind = 'name' AND c.en IS NOT NULL AND c.en !~ ${HAN}`
    .then((rows) => rows.map((r) => [r.zh, r.en] as [string, string]))
    .catch((err) => { cache.pending = null; throw err; });
  const entries = await cache.pending;
  return entries.filter(([zh]) => passages.some((p) => p.includes(zh)));
}

/**
 * Per-text in-flight locks shared across background (`translateEnglish`) and on-demand (`translateEnglishDemand`)
 * runs inside the worker process: two overlapping batches can never send the same `zh_hash` to the model in
 * parallel under different prompts/receipts, even when one fails with an unknown-outcome receipt.
 */
const inFlightTexts = new Map<string, Promise<void>>();

async function translateBatchExclusive(
  batch: Text[],
  totals: Totals,
  nameCache: NameCache,
  beforeCall?: () => Promise<boolean>,
): Promise<boolean> {
  let current = batch;
  while (true) {
    const keys = current.map((t) => copyKey(t.zh));
    const waits = [...new Set(keys.map((k) => inFlightTexts.get(k)).filter((p): p is Promise<void> => !!p))];
    if (waits.length === 0) {
      let release!: () => void;
      const done = new Promise<void>((resolve) => { release = resolve; });
      for (const k of keys) inFlightTexts.set(k, done);
      try {
        // Re-check once we hold the lock only if a concurrent run could have landed while we were scheduled.
        const fresh = await due(current);
        if (!fresh.length) return true;
        for (const sub of batches(fresh)) {
          if (beforeCall && !(await beforeCall())) return false;
          await translateBatch(sub, totals, nameCache);
        }
        return true;
      } finally {
        for (const k of keys) if (inFlightTexts.get(k) === done) inFlightTexts.delete(k);
        release();
      }
    }
    await Promise.all(waits);
    current = await due(current);
    if (!current.length) return true;
  }
}

/** One request: the texts that came back usable are stored, the others counted as failed; the receipt is closed with them. */
async function translateBatch(texts: Text[], totals: Totals, nameCache: NameCache): Promise<void> {
  const ids = [...new Set(texts.map((t) => t.item).filter((id): id is string => !!id))];
  const context = new Map((ids.length ? await sql<{ id: string; original_title: string | null; source_name: string }[]>`
    SELECT p.article_id AS id, CASE WHEN ${originalShown("p")} THEN p.original_title END AS original_title, s.name AS source_name
    FROM publications p JOIN sources s ON s.id = p.source_id WHERE p.article_id = ANY(${ids}::text[])` : []).map((r) => [r.id, r]));
  const input = texts.map((t, id) => {
    const c = t.item ? context.get(t.item) : undefined;
    const original = c?.original_title && !needsEnglish(c.original_title) ? c.original_title : undefined;
    return { id, kind: t.kind, zh: t.zh, ...(original ? { original } : {}), ...(c ? { source: publicSourceName(c.source_name) } : {}) };
  });
  const names = await namesIn(texts, nameCache);
  const chars = texts.reduce((n, t) => n + t.zh.length, 0);
  const retry = texts.find((t) => t.attempts)?.attempts;
  totals.calls += 1;
  let res;
  try {
    res = await chatJson({
      model: await modelFor("translate"),
      purpose: "translate_copy_en",
      subject: `english:${copyKey(texts[0]!.zh).slice(0, 16)}${texts.length > 1 ? `+${texts.length - 1}` : ""}`,
      promptVersion: ENGLISH_PROMPT_VERSION,
      system: SYSTEM,
      user: JSON.stringify({ texts: input, ...(names.length ? { names: Object.fromEntries(names) } : {}) }),
      schema: Output,
      temperature: 0.2,
      maxTokens: Math.min(8000, chars * 3 + 400),
      timeoutMs: REQUEST_MS,
      ...(retry ? { attemptTag: `retry${retry}` } : {}),
    });
  } catch (error) {
    if (shutdownSignal.signal.aborted || stopsBatchRun(error)) throw error;
    // An attempt, also one that may have been billed: its texts wait for that request's release (NOT_DUE).
    const held = failureKind(error) === "unknown" ? failedReceiptId(error) : null;
    await sql.begin(async (tx) => {
      await failed(tx, texts, held);
    });
    totals.failed += texts.length;
    return;
  }
  const answers = new Map(res.data.t.map((a) => [a.id, a.en]));
  let wroteName = false;
  await sql.begin(async (tx) => {
    const acceptedRows = texts.flatMap((t, i) => {
      const en = accepted(t, answers.get(i));
      return en ? [{ ...t, en, original: input[i]!.original ? t.item : null }] : [];
    });
    const saved = new Set(acceptedRows.map(r => r.zh));
    const rejected = texts.filter(t => !saved.has(t.zh));
    wroteName = acceptedRows.some((r) => r.kind === "name");
    if (acceptedRows.length) await tx`
      INSERT INTO english_copy (zh_hash, zh, kind, en, original_of, failures, held_by, updated_at)
      SELECT v.hash, v.zh, v.kind, v.en, nullif(v.original, ''), 0, NULL, now() FROM unnest(${acceptedRows.map(t => copyKey(t.zh))}::text[],
        ${acceptedRows.map(t => t.zh)}::text[], ${acceptedRows.map(t => t.kind)}::text[],
        ${acceptedRows.map(t => t.en)}::text[], ${acceptedRows.map(t => t.original ?? "")}::text[]) AS v(hash, zh, kind, en, original)
      ON CONFLICT (zh_hash) DO UPDATE SET kind = EXCLUDED.kind, en = EXCLUDED.en, original_of = EXCLUDED.original_of,
        failures = 0, held_by = NULL, updated_at = now()`;
    if (rejected.length) await failed(tx, rejected, null);
    totals.failed += rejected.length;
    totals.stored += acceptedRows.length;
    await completeReceipt(tx, res.receiptId);
  });
  if (wroteName) nameCache.pending = null;
}

/**
 * An attempt that failed. One whose request may have been billed (`held`) leaves the text a single try, after that
 * request's release: its retry is a request of its own, which ops.recover would release once more.
 */
function failed(tx: Db, texts: Text[], held: number | null) {
  const last = MAX_FAILURES - 1;
  return tx`
    INSERT INTO english_copy (zh_hash, zh, kind, failures, held_by, updated_at)
    SELECT v.*, ${held === null ? 1 : last}, ${held}, now() FROM unnest(${texts.map(t => copyKey(t.zh))}::text[], ${texts.map(t => t.zh)}::text[], ${texts.map(t => t.kind)}::text[]) v
    ON CONFLICT (zh_hash) DO UPDATE SET
      failures = ${held === null ? sql`english_copy.failures + 1` : sql`GREATEST(english_copy.failures + 1, ${last})`},
      held_by = EXCLUDED.held_by, updated_at = now()`;
}

/** Texts in requests of a few thousand characters; a failed text goes alone. */
function batches(texts: Text[]): Text[][] {
  const out: Text[][] = [];
  let current: Text[] = [];
  let chars = 0;
  for (const t of texts) {
    if (t.attempts) {
      out.push([t]);
      continue;
    }
    if (current.length && (chars + t.zh.length > BATCH_CHARS || current.length >= BATCH_TEXTS)) {
      out.push(current);
      current = [];
      chars = 0;
    }
    current.push(t);
    chars += t.zh.length;
  }
  if (current.length) out.push(current);
  return out;
}

/** Atomically claims one on-demand translation call against the persistent Beijing-day hard cap. */
async function claimDemandCall(): Promise<boolean> {
  const day = beijingDate(new Date());
  const rows = await sql<{ calls: number }[]>`
    INSERT INTO settings (key, value, updated_by)
    VALUES (${DEMAND_BUDGET_KEY}, ${sql.json({ day, calls: 1 })}, 'english')
    ON CONFLICT (key) DO UPDATE SET
      value = CASE
        WHEN settings.value->>'day' = ${day}
          THEN jsonb_build_object('day', ${day}::text, 'calls', coalesce((settings.value->>'calls')::int, 0) + 1)
        ELSE jsonb_build_object('day', ${day}::text, 'calls', 1)
      END,
      updated_by = 'english',
      updated_at = now()
    WHERE settings.value->>'day' IS DISTINCT FROM ${day}
       OR coalesce((settings.value->>'calls')::int, 0) < ${ENGLISH_DEMAND_DAILY_CALL_LIMIT}
    RETURNING (value->>'calls')::int AS calls`;
  return rows.length > 0;
}

export type EnglishDemandTarget = { kind: "item"; id: string } | { kind: "story"; storyId: number };

/**
 * On-demand translation for a cold English page opened by a human reader (unselected item or isolated/cold
 * story whose reports were skipped by background pre-translation). Runs strictly inside the worker through
 * `paidRequest` + per-text in-flight locks, capped per job and per Beijing day, re-throws on worker shutdown
 * so pg-boss retries after restart, and always invalidates public caches when any translation was stored.
 */
export async function translateEnglishDemand(target: EnglishDemandTarget): Promise<Totals> {
  const totals: Totals = { stored: 0, failed: 0, calls: 0 };
  if (!ENGLISH || !modelCallsEnabled()) return totals;
  let texts: Text[] = [];
  if (target.kind === "item") {
    const rows = await sql<{ id: string; title: string; summary: string | null; reason: string | null }[]>`
      SELECT p.article_id AS id, p.title, p.summary, ${SHOWN_REASON} AS reason
      FROM publications p JOIN sources s ON s.id = p.source_id
      WHERE p.article_id = ${target.id} AND p.visibility IN ('public', 'summary-only') AND s.participation_mode = 'editorial'`;
    texts = rows.flatMap(itemTexts);
  } else {
    const story = await loadStoryDetail(target.storyId);
    if (story) texts = fromWanted(await wantedIn(story, english.story));
  }
  const pending = (await due(texts)).slice(0, MAX_DEMAND_TEXTS);
  if (!pending.length) return totals;
  const nameCache: NameCache = { pending: null };
  try {
    for (const batch of batches(pending)) {
      if (shutdownSignal.signal.aborted) throw new Error("english demand interrupted by worker shutdown");
      const ok = await translateBatchExclusive(batch, totals, nameCache, claimDemandCall);
      if (!ok) break;
    }
  } catch (error) {
    if (shutdownSignal.signal.aborted) throw error;
    if (stopsBatchRun(error)) return totals;
    throw error;
  } finally {
    if (totals.stored > 0) {
      await notifyPublicCache(target.kind === "item" ? `article:${target.id}` : "stories").catch(() => {});
    }
  }
  return totals;
}

let idleMark: string | null = null;
let lastFullScan = 0;
let idleGeneration = 0;

export function invalidateEnglishIdleMark(): void {
  idleMark = null;
  // A scan already past the changed text cannot mark the next tick idle.
  idleGeneration++;
}

/**
 * One run (content.english, every five minutes on a site with an English edition): the high-value sources of
 * texts in order, each translated before the next is read, until the time budget is spent (no request starts
 * that could outlast it). Model calls switched off, a full budget or an outage end the run; the next one carries on.
 */
export async function translateEnglish(opts: { budgetMs?: number } = {}): Promise<Totals> {
  const totals: Totals = { stored: 0, failed: 0, calls: 0 };
  if (!ENGLISH) return totals;
  const generation = idleGeneration;
  const started = Date.now();
  const budgetMs = opts.budgetMs ?? 4 * 60_000;
  const left = () => budgetMs - (Date.now() - started) > REQUEST_MS && !shutdownSignal.signal.aborted;
  // Check indexed high-water marks and the two small tables between full scans.
  const mark = Object.keys(opts).length ? null : JSON.stringify((await sql`SELECT
    (SELECT max(updated_at)::text FROM publications) AS publications,
    (SELECT max(id) FROM stories) AS story_id,
    (SELECT max(latest_at)::text FROM stories WHERE merged_into IS NULL) AS latest_story,
    (SELECT max(id) FROM facts) AS fact_id,
    (SELECT max(id) FROM audit_log) AS audit_id,
    (SELECT array_agg(e->>'storyId' ORDER BY ord)
       FROM (SELECT entries FROM hot_rankings WHERE published ORDER BY computed_at DESC LIMIT 1) h,
            jsonb_array_elements(h.entries) WITH ORDINALITY AS entry(e, ord)) AS hot,
    (SELECT max(updated_at)::text || ':' || count(*) FROM reports) AS reports,
    (SELECT md5(coalesce(jsonb_agg(jsonb_build_array(id, name, enabled) ORDER BY id)::text, '')) FROM sources) AS sources`)[0]);
  // A text goes once a run, whichever sources show it: one that failed is tried again next run.
  const sent = new Set<string>();
  const nameCache: NameCache = { pending: null };
  const send = async (texts: Text[]) => {
    let exhausted = false;
    await forEachConcurrent(batches((await due(texts)).filter(t => !sent.has(t.zh))), 3, async batch => {
      if (!left()) { exhausted = true; return; }
      for (const t of batch) sent.add(t.zh);
      await translateBatchExclusive(batch, totals, nameCache);
    });
    if (exhausted) return false;
    return true;
  };
  const finish = async (): Promise<Totals> => {
    if (totals.stored > 0 && !shutdownSignal.signal.aborted) {
      clearEnglishCopyCache();
      await emit("englishStored", { stored: totals.stored });
    }
    return totals;
  };
  if (mark && idleMark === mark && started - lastFullScan < 60 * 60_000) {
    // Modules can update their own text independently of the engine's tables.
    try { await send(await moduleTexts()); }
    catch (error) { if (!shutdownSignal.signal.aborted && !stopsBatchRun(error)) throw error; }
    return finish();
  }
  idleMark = null;
  const fallbackUpdatedSince = new Date(started - INITIAL_UPDATED_WINDOW_MS);
  const runUpdatedItems = async () => {
    // Advance the persisted updated_at cursor page by page in ascending order so historical edits are never skipped.
    while (left()) {
      const page = await nextUpdatedItemsPage(fallbackUpdatedSince);
      const failedBefore = totals.failed;
      if (!(await send(page.texts))) return false;
      if (totals.failed > failedBefore || await unfinished(page.texts)) break;
      if (page.sawRows) await saveCursor(ITEMS_UPDATED_CURSOR, page.nextCursor);
      if (!page.hasMore) break;
    }
    return true;
  };
  // Source names first: a new source's English is there for the texts that mention it (namesIn).
  const sources: Array<() => Promise<Text[]>> = [
    sourceNames,
    recentTimelineItems,
    recentStories,
    hot,
    recentIssues,
    topics,
    () => english.textsIn(loadChangelog(), english.changelog),
    moduleTexts,
  ];
  try {
    if (!left() || !(await send(await sources[0]!()))) return finish();
    if (!left() || !(await send(await sources[1]!()))) return finish();
    if (!left() || !(await runUpdatedItems())) return finish();
    for (const read of sources.slice(2)) {
      if (!left() || !(await send(await read()))) return finish();
    }
    for (const older of [olderItems, olderStories, olderIssues]) {
      while (left()) {
        const step = await older();
        if (!step) break;
        if (!(await send(step.texts))) return finish();
        // A step with a text still to try stays the next one: a failed text is asked again only while a page shows it.
        if (await unfinished(step.texts)) break;
        await step.done();
      }
    }
  } catch (error) {
    if (shutdownSignal.signal.aborted || stopsBatchRun(error)) return finish();
    throw error;
  }
  if (mark && generation === idleGeneration && left() && !totals.calls) {
    idleMark = mark;
    lastFullScan = started;
  }
  return finish();
}
