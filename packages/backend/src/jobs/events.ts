// Event jobs: concurrent I/O editorial grouping (short commit critical section), micro-batched signal grouping, gated debounced digests.
import type { PgBoss } from "pg-boss";
import { groupArticle, groupRecoveryArticle } from "../events/group.ts";
import { recoveryGroup, RecoveryGroupRejected } from "../operations/recovery-group.ts";
import { failureKind } from "../providers/receipts.ts";
import { finishRematch, groupSignal } from "../events/signals.ts";
import { composeStoryDigest, DIGEST_DEBOUNCE_SECONDS, shouldEnqueueDigest } from "../events/digest.ts";
import { publishArticle } from "../publication/publish.ts";
import { settleNonEditorial } from "./content.ts";
import { articlePriority, enqueue, ensureQueue, QUEUES, work } from "./queue.ts";
import { sql } from "../db.ts";
import { isHistorical, newsCondition } from "../content/materials.ts";

export async function registerRecoveryGroupJob(boss: PgBoss) {
  if (!recoveryGroup) return;
  await work(boss, recoveryGroup.queue, { localConcurrency: 1, pollingIntervalSeconds: 1 }, async (data) => {
    try {
      return await groupRecoveryArticle(data);
    } catch (error) {
      // Provider failures can embed response text. Record a reason without the request or response.
      if (error instanceof RecoveryGroupRejected) throw error;
      throw new RecoveryGroupRejected(`evaluation or commit failed (${failureKind(error)})`);
    }
  });
}

export async function registerEventJobs(boss: PgBoss) {
  // Concurrent I/O (embeddings + gray/selection LLM) with a short global commit critical section in group.ts.
  await work(boss, QUEUES.group, { localConcurrency: 4, pollingIntervalSeconds: 1 }, async (data) => {
    const { articleId, signalOnly, regroup } = data;
    // Legacy discussion jobs still queued on events.group during deploy drain safely.
    if (signalOnly) {
      if (!(await settleNonEditorial(articleId)).group) return { verdict: "skipped" };
      return groupSignal(articleId, { regroup, deferRematch: true, embedWaitMs: 5_000, llmWaitMs: 30_000 });
    }
    const result = await groupArticle(articleId, { regroup, deferRematch: true });
    if (result.storyId && !result.verdict.startsWith("signal")) {
      const gate = await shouldEnqueueDigest(result.storyId);
      if (gate.enqueue) {
        // Keep long cooldown deferrals on a separate singletonKey so urgent editorial withdrawal/correction
        // digests (`story:${storyId}`) are never blocked behind a 3h delayed job.
        const singletonKey = gate.delaySeconds > DIGEST_DEBOUNCE_SECONDS
          ? `story-cooldown:${result.storyId}`
          : `story:${result.storyId}`;
        await enqueue(QUEUES.digest, { storyId: result.storyId }, {
          singletonKey,
          ...(gate.delaySeconds > 0 ? { startAfter: gate.delaySeconds } : {}),
        });
      }
    }
    return result;
  });
  // High-volume hot_signal posts run on their own queue with 10-way concurrency matching the 10-post
  // embedding & LLM micro-batch flush threshold in events/signals.ts so backlogs flush immediately without
  // waiting on the 5s/30s timers or delaying editorial report selection.
  await work(boss, QUEUES.groupSignal, { localConcurrency: 10, pollingIntervalSeconds: 1 }, async (data) => {
    const { articleId, regroup } = data;
    if (!(await settleNonEditorial(articleId)).group) return { verdict: "skipped" };
    return groupSignal(articleId, { regroup, deferRematch: true, embedWaitMs: 5_000, llmWaitMs: 30_000 });
  });
  await work(boss, QUEUES.rematch, { localConcurrency: 1 }, async (task) => {
    const res = await finishRematch(task);
    if (res.reclaimError || res.rematchError) {
      throw new Error(`Rematch failed: ${[res.reclaimError, res.rematchError].filter(Boolean).join("; ")}`);
    }
    return res;
  });
  await work(boss, QUEUES.digest, { localConcurrency: 2, pollingIntervalSeconds: 5 }, ({ storyId }) => composeStoryDigest(storyId));
}

let inFlightFallbackPublish: Promise<number> | null = null;

/**
 * Fallback publish for analyzed editorial reports still awaiting grouping past `delayMinutes` without
 * a publication row (e.g. during a grouping backlog), so `/all` and `waitingSelectedNews()` stay live
 * with original `analysis.created_at` timestamps. Called by both `content.sweep` (every 5m) and `ops.recover`
 * (guarded single-flight so coincident minute-0/10 ticks never duplicate work).
 */
export function publishDelayedUngrouped(delayMinutes = 2, maxTotal = 1000): Promise<number> {
  if (inFlightFallbackPublish) return inFlightFallbackPublish;
  const run = (async () => {
    const BATCH = 100;
    let published = 0;
    let scanned = 0;
    const skippedIds: string[] = [];
    while (scanned < maxTotal) {
      const limit = Math.min(BATCH, maxTotal - scanned);
      const unpublished: { id: string }[] = await sql<{ id: string }[]>`
        SELECT a.id FROM articles a
        JOIN sources s ON s.id = a.source_id
        JOIN LATERAL (
          SELECT relevance, selected FROM analyses x
          WHERE x.article_id = a.id AND x.input_revision = a.revision ORDER BY id DESC LIMIT 1
        ) an ON true
        WHERE a.grouping_status = 'pending' AND a.processing_state = 'analyzed'
          AND s.participation_mode = 'editorial'
          AND an.relevance = 'pass'
          AND a.updated_at < now() - make_interval(mins => ${delayMinutes})
          AND (${skippedIds.length === 0} OR NOT (a.id = ANY(${skippedIds}::text[])))
          AND NOT EXISTS (SELECT 1 FROM publications p WHERE p.article_id = a.id)
        ORDER BY an.selected DESC, a.updated_at, a.id LIMIT ${limit}`;
      if (unpublished.length === 0) break;
      scanned += unpublished.length;
      for (const row of unpublished) {
        if (await publishArticle(row.id)) published += 1;
        else skippedIds.push(row.id);
      }
      if (unpublished.length < limit) break;
    }
    return published;
  })().finally(() => {
    if (inFlightFallbackPublish === run) inFlightFallbackPublish = null;
  });
  inFlightFallbackPublish = run;
  return run;
}

/**
 * Material that needs grouping (needsGrouping: a passed report, a discussion post while it is news)
 * left pending without a job: a lost job, or a wait groupArticle leaves pending (budget, provider
 * outage, shutdown) that outlasted the job's retries. Also fallback-publishes any analyzed editorial
 * report waiting >2 minutes without a publication row (e.g. during a grouping backlog) so /all and
 * waitingSelectedNews() never go blind.
 */
export async function sweepUngrouped(): Promise<{ enqueued: number; published: number }> {
  await ensureQueue(QUEUES.group);
  await ensureQueue(QUEUES.groupSignal);
  const { enqueued } = await sql.begin(async (tx) => {
    const candidates = (exclude: string[], limit: number) => tx<{ id: string; participation_mode: string; backfill: boolean; published_at: Date | null; discovered_at: Date }[]>`
      SELECT a.id, s.participation_mode, a.backfill, a.published_at, a.discovered_at FROM articles a JOIN sources s ON s.id = a.source_id
      WHERE a.grouping_status = 'pending' AND a.created_at < now() - interval '3 minutes'
        AND (s.participation_mode = 'editorial' AND a.processing_state = 'analyzed' AND EXISTS (
              SELECT 1 FROM analyses an WHERE an.article_id = a.id AND an.input_revision = a.revision AND an.relevance = 'pass')
          OR s.participation_mode = 'hot_signal' AND a.processing_state = 'skipped' AND ${newsCondition})
      AND NOT a.id = ANY(${exclude}::text[])
      ORDER BY a.created_at, a.id LIMIT ${limit} FOR UPDATE OF a SKIP LOCKED`;
    const rows = await candidates([], 100);
    if (!rows.length) return { enqueued: 0 };
    const jobs = await tx<{ id: string }[]>`SELECT DISTINCT data->>'articleId' AS id FROM pgboss.job
      WHERE name IN (${QUEUES.group}, ${QUEUES.groupSignal}) AND state IN ('created','retry','active')`;
    const pending = new Set(jobs.map(job => job.id));
    const ready = rows.filter(row => !pending.has(row.id));
    if (rows.length === 100 && ready.length < 100) {
      ready.push(...await candidates([...pending, ...ready.map(r => r.id)], 100 - ready.length));
    }
    let enqueued = 0;
    for (const row of ready) {
      const signal = row.participation_mode !== "editorial";
      const priority = articlePriority({ signal, historical: isHistorical(row) });
      const ok = signal
        ? await enqueue(QUEUES.groupSignal, { articleId: row.id, signalOnly: true }, { singletonKey: row.id, priority }, tx)
        : await enqueue(QUEUES.group, { articleId: row.id }, { singletonKey: row.id, priority }, tx);
      if (ok) enqueued += 1;
    }
    return { enqueued };
  });

  const published = await publishDelayedUngrouped(2);
  return { enqueued, published };
}
