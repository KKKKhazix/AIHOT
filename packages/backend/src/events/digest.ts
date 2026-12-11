// Story digest: rewritten incrementally as reports arrive; contradictions with earlier reporting are
// stated explicitly. Latest progress is bound to a current public report, not generated independently.
import { z } from "zod";
import { modelRoute } from "../editorial/models.ts";
import { invalidateEnglishIdleMark } from "../editorial/english.ts";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { editorialPolicy, emit } from "../modules.ts";
import { chatJson } from "../providers/llm.ts";
import { completeReceipt } from "../providers/receipts.ts";
import { publicSourceName } from "../publication/rules.ts";
import { digestFactEvidence, digestInputsHash, digestInputsHashMatches, digestReports, type DigestReport } from "../publication/story-evidence.ts";
import { promptText, promptVersion } from "../editorial/prompts.ts";

export const DIGEST_PROMPT_VERSION = promptVersion("story-digest");

export const DIGEST_SYSTEM = promptText("story-digest");

export const DigestSchema = z.object({
  title: z.string().max(120).catch(""),
  digest: z.string().min(10).max(2000),
});

/** Sampling of every digest request. */
export const DIGEST_SAMPLING = { temperature: 0.3, maxTokens: 1200 };

/** Maximum representative reports fed into a story digest (and recorded in story_digests.article_ids). */
export const DIGEST_MAX_REPORTS = 12;

/** Minimum distinct editorial sources before automatic digest generation triggers. */
export const DIGEST_MIN_SOURCES = 2;

export const DIGEST_DEBOUNCE_SECONDS = 600;
const DIGEST_MILESTONES = [4, 8, 16, 32] as const;
const NEW_FACT_COOLDOWN_MS = 3 * 3_600_000;
const HOT_NEW_FACT_COOLDOWN_MS = 3_600_000;

/** Oldest first; reports from the same moment keep the order digestReports returned them in. */
export const byReportTime = (a: { at: Date }, b: { at: Date }) => a.at.getTime() - b.at.getTime();

function hasGroundedEvidence(r: Pick<DigestReport, "fact_conditions" | "evidence" | "structured_fact">): boolean {
  if (r.fact_conditions || r.evidence) return true;
  if (r.structured_fact && typeof r.structured_fact === "object") {
    const sf = r.structured_fact as Record<string, unknown>;
    if (typeof sf.evidence === "string" && sf.evidence.trim().length > 0) return true;
    if (Array.isArray(sf.conditions) && sf.conditions.length > 0) return true;
  }
  return false;
}

function compareDigestPriority(a: DigestReport, b: DigestReport): number {
  if (a.first_party !== b.first_party) return a.first_party ? -1 : 1;
  const evA = hasGroundedEvidence(a);
  const evB = hasGroundedEvidence(b);
  if (evA !== evB) return evA ? -1 : 1;
  const timeDiff = b.at.getTime() - a.at.getTime();
  if (timeDiff !== 0) return timeDiff;
  return a.id.localeCompare(b.id);
}

/**
 * Deterministic Top-N representative selector for story digests.
 * When reports.length <= limit, keeps every report in byReportTime order (byte-for-byte compatible
 * with eval-story-digests.ts). Above limit, guarantees coverage across facts (origin fact + newest
 * developments, preferring T1 first-party + grounded conditions/evidence + latest reports) and
 * returns them sorted chronologically by byReportTime.
 *
 * Used identically BEFORE the LLM call and inside the FOR UPDATE commit recheck so editing or
 * adding a non-selected report beyond Top-12 never invalidates the saved digest hash.
 */
export function selectTopDigestReports(reports: readonly DigestReport[], limit = DIGEST_MAX_REPORTS): DigestReport[] {
  if (reports.length <= limit) return [...reports].sort(byReportTime);

  const byFact = new Map<number, DigestReport[]>();
  for (const r of reports) {
    const list = byFact.get(r.fact_id);
    if (list) list.push(r);
    else byFact.set(r.fact_id, [r]);
  }
  for (const list of byFact.values()) list.sort(compareDigestPriority);

  const factEntries = [...byFact.entries()].map(([factId, list]) => ({
    factId,
    list,
    earliestMs: Math.min(...list.map((r) => r.at.getTime())),
    latestMs: Math.max(...list.map((r) => r.at.getTime())),
  }));

  // Anchor with the origin fact first, then newest developments descending.
  const originFact = [...factEntries].sort((a, b) => a.earliestMs - b.earliestMs || a.factId - b.factId)[0]!;
  const orderedFacts = [
    originFact,
    ...factEntries
      .filter((f) => f.factId !== originFact.factId)
      .sort((a, b) => b.latestMs - a.latestMs || a.factId - b.factId),
  ];

  const picked: DigestReport[] = [];
  const pickedIds = new Set<string>();
  const pickedSources = new Set<string>();

  // Pass 1: best representative from each fact (origin + newest developments).
  for (const f of orderedFacts) {
    if (picked.length >= limit) break;
    const rep = f.list[0]!;
    picked.push(rep);
    pickedIds.add(rep.id);
    pickedSources.add(rep.source_id);
  }

  // Pass 2: remaining reports, preferring unseen sources first, then priority order.
  if (picked.length < limit) {
    const remaining = reports.filter((r) => !pickedIds.has(r.id)).sort(compareDigestPriority);
    for (const r of remaining) {
      if (picked.length >= limit) break;
      if (pickedSources.has(r.source_id)) continue;
      picked.push(r);
      pickedIds.add(r.id);
      pickedSources.add(r.source_id);
    }
    if (picked.length < limit) {
      for (const r of remaining) {
        if (picked.length >= limit) break;
        if (pickedIds.has(r.id)) continue;
        picked.push(r);
        pickedIds.add(r.id);
      }
    }
  }

  return picked.sort((a, b) => byReportTime(a, b) || a.id.localeCompare(b.id));
}

function milestoneOf(sourceCount: number): number {
  let reached = 0;
  for (const m of DIGEST_MILESTONES) if (sourceCount >= m) reached = m;
  return reached;
}

export interface DigestGateDecision {
  enqueue: boolean;
  delaySeconds: number;
  reason: string;
}

/**
 * Gated story_digest trigger:
 * - Only multi-source stories (sourceCount >= 2) earn a generated digest; single-source stories
 *   rely on representative excerpts (loadHot 10-row PK fallback + story detail excerpt).
 * - First multi-source arrival debounces 10 minutes (600s) to batch initial coverage bursts.
 * - Subsequent rewrites trigger immediately on corrections / evidence drops / first T1 report,
 *   or with 10-minute debounce on logarithmic source milestones (4 / 8 / 16 / 32) or a new
 *   independent fact after cooldown (1h for /hot Top-10, 3h otherwise).
 */
export async function shouldEnqueueDigest(storyId: number, opts: { corrected?: boolean; now?: Date } = {}): Promise<DigestGateDecision> {
  const now = opts.now ?? new Date();
  const [story] = await sql<{ id: number; digest: string | null; digest_updated_at: Date | null }[]>`
    SELECT id, digest, digest_updated_at FROM stories WHERE id = ${storyId} AND merged_into IS NULL`;
  if (!story) return { enqueue: false, delaySeconds: 0, reason: "missing" };

  if (opts.corrected && story.digest !== null) {
    return { enqueue: true, delaySeconds: 0, reason: "corrected" };
  }

  const reports = await digestReports(sql, [storyId], now);
  if (reports.length === 0) {
    return story.digest !== null
      ? { enqueue: true, delaySeconds: 0, reason: "empty" }
      : { enqueue: false, delaySeconds: 0, reason: "empty" };
  }

  const sourceCount = new Set(reports.map((r) => r.source_id)).size;
  if (sourceCount < DIGEST_MIN_SOURCES) {
    return { enqueue: false, delaySeconds: 0, reason: "single-source" };
  }

  if (story.digest === null) {
    return { enqueue: true, delaySeconds: opts.corrected ? 0 : DIGEST_DEBOUNCE_SECONDS, reason: "first-multi-source" };
  }

  const [last] = await sql<{ article_ids: string[] | null; created_at: Date }[]>`
    SELECT article_ids, created_at FROM story_digests WHERE story_id = ${storyId} ORDER BY version DESC LIMIT 1`;
  const known = new Set(last?.article_ids ?? []);
  const liveIds = new Set(reports.map((r) => r.id));

  // If any article that backed the saved digest was withdrawn or moved, rewrite immediately.
  if (last?.article_ids?.some((id) => !liveIds.has(id))) {
    return { enqueue: true, delaySeconds: 0, reason: "evidence-dropped" };
  }

  // First official/first-party report arriving after an earlier non-T1 digest rewrites immediately.
  const hasFirstParty = reports.some((r) => r.first_party);
  const hadFirstParty = reports.some((r) => r.first_party && known.has(r.id));
  if (hasFirstParty && !hadFirstParty) {
    return { enqueue: true, delaySeconds: 0, reason: "first-party-arrived" };
  }

  // Reconstruct which reports were already grouped into the story before the last digest ran.
  const prevUpdatedAt = story.digest_updated_at ?? last?.created_at ?? new Date(0);
  const groupedRows = await sql<{ id: string; grouped_at: Date | null }[]>`
    SELECT id, grouped_at FROM articles WHERE id = ANY(${reports.map((r) => r.id)}::text[])`;
  const groupedAtById = new Map(groupedRows.map((r) => [r.id, r.grouped_at]));

  const prevSources = new Set<string>();
  const prevFacts = new Set<number>();
  for (const r of reports) {
    const groupedAt = groupedAtById.get(r.id);
    if (known.has(r.id) || (groupedAt !== null && groupedAt !== undefined && groupedAt <= prevUpdatedAt)) {
      prevSources.add(r.source_id);
      prevFacts.add(r.fact_id);
    }
  }

  if (milestoneOf(sourceCount) > milestoneOf(prevSources.size)) {
    return { enqueue: true, delaySeconds: DIGEST_DEBOUNCE_SECONDS, reason: `milestone-${milestoneOf(sourceCount)}` };
  }

  const hasNewFact = reports.some((r) => !prevFacts.has(r.fact_id));
  if (hasNewFact) {
    const [hot] = await sql<{ hit: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM hot_rankings hr, jsonb_array_elements(hr.entries) e
        WHERE hr.id = (SELECT max(id) FROM hot_rankings)
          AND (e->>'storyId')::bigint = ${storyId}
      ) AS hit`;
    const cooldownMs = hot?.hit ? HOT_NEW_FACT_COOLDOWN_MS : NEW_FACT_COOLDOWN_MS;
    const elapsedMs = now.getTime() - prevUpdatedAt.getTime();
    if (elapsedMs >= cooldownMs) {
      return { enqueue: true, delaySeconds: DIGEST_DEBOUNCE_SECONDS, reason: hot?.hit ? "new-fact-hot" : "new-fact" };
    }
    // Defer until cooldown expires (singletonKey coalesces multiple arrivals into one digest rewrite so new facts are never starved).
    const delaySeconds = Math.max(DIGEST_DEBOUNCE_SECONDS, Math.ceil((cooldownMs - elapsedMs) / 1000));
    return { enqueue: true, delaySeconds, reason: hot?.hit ? "new-fact-hot-deferred" : "new-fact-deferred" };
  }

  return { enqueue: false, delaySeconds: 0, reason: "throttled" };
}

/**
 * The digest request's input, from one story's reports in byReportTime order. The evaluation
 * (scripts/eval-story-digests.ts) sends this, the system prompt and the sampling above as they are.
 */
export function buildStoryDigestInput(story: { title: string; digest: string | null }, reports: Array<Omit<DigestReport, "story_id" | "source_id">>, opts: { corrected: boolean; knownArticleIds?: string[] }) {
  const known = new Set(opts.knownArticleIds ?? []);
  const lines = reports.slice(-40).map((r) => `${opts.corrected || known.has(r.id) ? "" : "【新】"}报道 ${r.id}｜事实 ${r.fact_id}｜${beijingDate(r.at)} ${beijingTime(r.at)}｜${publicSourceName(r.source_name)}${r.first_party ? "（一手）" : ""}｜${r.title}｜${r.summary ?? ""}\n事实条件与来源证据：${JSON.stringify(digestFactEvidence(r))}`);
  return opts.corrected
    ? `事件当前标题：${story.title}\n\n报道内容或事实证据经过更正。请只依据下面这些报道的当前内容重写综述，不要沿用以前版本的说法。\n报道（按时间）：\n${lines.join("\n")}`
    : `事件当前标题：${story.title}\n${story.digest ? `上一版综述：${story.digest}\n` : ""}\n报道（按时间，标【新】的是上一版之后的新报道）：\n${lines.join("\n")}`;
}

/**
 * A story's digest from its current reports. `rewrite` (rewriteStoryDigest) writes it again from the reports
 * as they are now with the current prompt, as after a correction: a new wording otherwise reaches a story
 * only when its reports change.
 */
export async function composeStoryDigest(storyId: number, opts: { rewrite?: boolean } = {}): Promise<{ updated: boolean; version?: number }> {
  const [story] = await sql<{ id: number; public_id: string; title: string; digest: string | null; digest_version: number | null; version: number; origin: string }[]>`
    SELECT id, public_id::text, title, digest, digest_version, version, origin FROM stories WHERE id = ${storyId} AND merged_into IS NULL`;
  if (!story) return { updated: false };
  const allReports = await digestReports(sql, [storyId]);
  if (allReports.length === 0) {
    const cleared = await sql.begin(async (tx) => {
      const res = await tx`UPDATE stories SET digest = NULL, digest_updated_at = NULL, digest_version = NULL, updated_at = now()
        WHERE id = ${storyId} AND version = ${story.version} AND merged_into IS NULL AND digest IS NOT NULL`;
      if (res.count) await emit("storyChanged", { publicIds: [story.public_id], digestOnly: true, reason: `story digest cleared: ${story.public_id}` }, tx);
      return res;
    });
    if (cleared.count) invalidateEnglishIdleMark();
    return { updated: cleared.count > 0 };
  }
  const reports = selectTopDigestReports(allReports, DIGEST_MAX_REPORTS);
  const ids = reports.map((r) => r.id).sort();
  // What this version is written from: the selected Top-12 reports and what they currently say.
  const inputsHash = digestInputsHash(reports);
  const [last] = await sql<{ article_ids: string[]; inputs_hash: string | null; digest: string; receipt_id: number | null }[]>`
    SELECT article_ids, inputs_hash, digest, receipt_id FROM story_digests WHERE story_id = ${storyId} ORDER BY version DESC LIMIT 1`;
  const sameReports = !!last && JSON.stringify([...last.article_ids].sort()) === JSON.stringify(ids);
  const sameInputs = !!last && digestInputsHashMatches(reports, last.inputs_hash, story.digest_version);
  if (!opts.rewrite && story.digest !== null && sameReports && sameInputs) return { updated: false };
  // Same reports, different content: an editor corrected one. A report gone from the story (withdrawn,
  // or regrouped elsewhere) likewise. Rewrite from the reports as they are now, without the previous
  // digest, so a corrected or withdrawn fact does not survive as "earlier reports said".
  const dropped = !!last && last.article_ids.some((id) => !ids.includes(id));
  const corrected = opts.rewrite === true || sameReports || dropped;
  const user = buildStoryDigestInput(story, reports, { corrected, knownArticleIds: last?.article_ids });
  const latest = reports[reports.length - 1]!.title;
  const fallbackDigest = reports
    .slice(-5)
    .map((r) => r.summary?.trim() || r.title.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 2000) || latest;
  // A withdrawal clears the public projection but retains its history. Restoring exactly the same
  // evidence reuses that digest through the normal version/input checks, without another model call.
  const res = !opts.rewrite && sameInputs ? { data: { title: "", digest: last!.digest }, receiptId: last!.receipt_id } : await chatJson({
    ...(await modelRoute("digest")), purpose: "story_digest", subject: `story:${storyId}@${ids.length}`, promptVersion: DIGEST_PROMPT_VERSION,
    system: DIGEST_SYSTEM, user, schema: DigestSchema, ...DIGEST_SAMPLING,
  });
  const reviewed = editorialPolicy().reviewStoryDigest
    ? await editorialPolicy().reviewStoryDigest!({
        storyId,
        title: res.data.title || story.title,
        digest: res.data.digest,
        fallbackTitle: latest,
        fallbackDigest,
      })
    : null;
  const nextTitle = reviewed ? (res.data.title ? reviewed.title : (reviewed.title !== story.title ? reviewed.title : "")) : res.data.title;
  const nextDigest = reviewed ? reviewed.digest : res.data.digest;
  const allReceipts = [
    ...(res.receiptId !== null ? [res.receiptId] : []),
    ...(reviewed?.receiptIds ?? []),
  ];
  const version = story.version + 1;
  const updated = await sql.begin(async (tx) => {
    const [current] = await tx<{ version: number; merged_into: number | null }[]>`
      SELECT version, merged_into FROM stories WHERE id = ${storyId} FOR UPDATE`;
    // Report corrections, withdrawals and membership changes do not necessarily bump the story
    // version. Compare the same Top-12 input identity again after the model returns.
    const currentReports = selectTopDigestReports(await digestReports(tx, [storyId]), DIGEST_MAX_REPORTS);
    if (!current || current.version !== story.version || current.merged_into !== null || digestInputsHash(currentReports) !== inputsHash) {
      // A paid response remains reusable even when an editor or another digest won the race.
      for (const rid of new Set(allReceipts)) await completeReceipt(tx, rid);
      return false;
    }
    await tx`INSERT INTO story_digests (story_id, version, digest, receipt_id, article_ids, inputs_hash)
             VALUES (${storyId}, ${version}, ${nextDigest}, ${res.receiptId}, ${ids}, ${inputsHash})`;
    await tx`UPDATE stories SET digest = ${nextDigest}, digest_updated_at = now(), digest_version = ${version},
               title = CASE WHEN origin = 'manual' OR ${nextTitle} = '' THEN title ELSE ${nextTitle} END,
               version = ${version}, updated_at = now()
             WHERE id = ${storyId}`;
    for (const rid of new Set(allReceipts)) await completeReceipt(tx, rid);
    await emit("storyChanged", { publicIds: [story.public_id], digestOnly: true, reason: `story digest updated: ${story.public_id}` }, tx);
    return true;
  });
  if (updated) invalidateEnglishIdleMark();
  return updated ? { updated: true, version } : { updated: false };
}
