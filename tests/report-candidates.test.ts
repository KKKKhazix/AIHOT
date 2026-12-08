import { pollFor } from "./poll.ts";
import { editionAt, gate, tag } from "./setup.ts";
// A selected item released across the daily edition time must appear in the next issue exactly once.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle, publishArticleTx } from "@aihot/backend/publication/publish";
import { composeDaily } from "@aihot/backend/reports/compose";
import { candidates } from "@aihot/backend/reports/edition";

const T = tag();
const SOURCE = `test-report-boundary-${T}`;

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
            VALUES (${SOURCE}, 'Report boundary test', 'rss', 'T1', 'editorial', '2100-01-01')`;
});
after(async () => {
  await stopBoss();
  await closeDb();
});

async function analyzed(label: string, timelineAt: Date): Promise<string> {
  const { articleId, backfill } = await upsertMaterial({
    sourceId: SOURCE,
    url: `https://example.com/report-boundary-${T}-${label}`,
    title: `Report boundary ${label}`,
    bodyText: `Report boundary ${label} body`,
    bodyStatus: "ok",
    publishedAt: timelineAt,
    discoveredAt: timelineAt,
    via: "fetch",
  });
  assert.equal(backfill, false);
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
            VALUES (${articleId}, 1, 'rule', 'pass', 'ai-models', ${`标题 ${label}`}, ${`摘要 ${label}`}, 90, true)`;
  return articleId;
}

async function selected(label: string, timelineAt: Date, releasedAt: Date): Promise<string> {
  const articleId = await analyzed(label, timelineAt);
  const published = await publishArticle(articleId, { now: releasedAt, releasedAt });
  assert.equal(published?.selected, true);
  return articleId;
}

test("reports assign delayed and boundary releases to the period readers first see them", async () => {
  const onTime = await selected("on-time", editionAt("daily", "2020-01-02", -120), editionAt("daily", "2020-01-02", -60));
  const delayed = await selected("delayed", editionAt("daily", "2020-01-02", -60), editionAt("daily", "2020-01-02", 120));
  const atBoundary = await selected("at-boundary", editionAt("daily", "2020-01-02", -60), editionAt("daily", "2020-01-02"));
  const groupedBefore = await analyzed("grouped-before", editionAt("daily", "2020-01-02", -120));
  await publishArticle(groupedBefore, { now: editionAt("daily", "2020-01-02", -120) });
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${editionAt("daily", "2020-01-02", -60)} WHERE id = ${groupedBefore}`;
  await publishArticle(groupedBefore, { now: editionAt("daily", "2020-01-02", -50) });
  const groupedLate = await analyzed("grouped-late", editionAt("daily", "2020-01-02", -120));
  await publishArticle(groupedLate, { now: editionAt("daily", "2020-01-02", -120) }); // waits for identity confirmation
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${editionAt("daily", "2020-01-02", -10)} WHERE id = ${groupedLate}`;
  const boundary = editionAt("daily", "2020-01-02");
  const previous = new Set((await candidates(editionAt("daily", "2020-01-01"), boundary)).map((c) => c.itemId));

  assert.equal(previous.has(onTime), true);
  assert.equal(previous.has(groupedBefore), true);
  for (const id of [delayed, atBoundary, groupedLate]) assert.equal(previous.has(id), false);

  await composeDaily("2020-01-02");
  await publishArticle(groupedLate, { now: editionAt("daily", "2020-01-02", 10) });
  const [release] = await sql<{ visible_after: Date }[]>`SELECT visible_after FROM publications WHERE article_id = ${groupedLate}`;
  assert.equal(release!.visible_after.toISOString(), editionAt("daily", "2020-01-02", 10).toISOString());
  const next = new Set((await candidates(boundary, editionAt("daily", "2020-01-03"))).map((c) => c.itemId));
  assert.equal(next.has(onTime), false);
  assert.equal(next.has(groupedBefore), false);
  for (const id of [delayed, atBoundary, groupedLate]) assert.equal(next.has(id), true);
  await composeDaily("2020-01-03");
  const reports = await sql<{ key: string; content: { sections: Array<{ items: Array<{ itemId: string }> }>; flashes: Array<{ itemId: string }> } }[]>`
    SELECT key, content FROM reports WHERE kind = 'daily' AND key IN ('2020-01-02', '2020-01-03')`;
  // An issue carries an item as an entry or as a flash (one source fills at most two entries).
  const items = (key: string) => {
    const content = reports.find((r) => r.key === key)!.content;
    return new Set([...content.sections.flatMap((s) => s.items), ...content.flashes].map((i) => i.itemId));
  };
  assert.equal(items("2020-01-02").has(onTime), true);
  assert.equal(items("2020-01-02").has(groupedBefore), true);
  assert.equal(items("2020-01-02").has(delayed), false);
  assert.equal(items("2020-01-02").has(atBoundary), false);
  assert.equal(items("2020-01-02").has(groupedLate), false);
  assert.equal(items("2020-01-03").has(onTime), false);
  assert.equal(items("2020-01-03").has(groupedBefore), false);
  assert.equal(items("2020-01-03").has(delayed), true);
  assert.equal(items("2020-01-03").has(atBoundary), true);
  assert.equal(items("2020-01-03").has(groupedLate), true);
});

/** Observe an actual PostgreSQL lock wait before advancing the clock or releasing the transaction. */
async function waitForBlocked(blocker: number, operation: Promise<unknown>) {
  await Promise.race([
    pollFor(async () => (await sql`SELECT 1 FROM pg_stat_activity WHERE ${blocker} = ANY(pg_blocking_pids(pid))`)[0], "held transaction to block the operation"),
    operation.then(() => assert.fail("operation finished before the held transaction committed")),
  ]);
}

for (const lock of ["article", "fact seat", "report snapshot"] as const) {
  test(`a release waiting for the ${lock} lock uses the time after the cutoff`, async (t) => {
    const id = await analyzed(`waiting-${lock}`, editionAt("daily", "2020-01-02", -120));
    await publishArticle(id, { now: editionAt("daily", "2020-01-02", -120) });
    await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${editionAt("daily", "2020-01-02", -60)} WHERE id = ${id}`;
    const [fact] = lock === "fact seat" ? await sql<{ id: number }[]>`INSERT INTO facts (public_id, title) VALUES (${`report-seat-${T}`}, 'fact') RETURNING id` : [];
    if (fact) await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact.id}, ${id}, 'report')`;
    const acquired = gate<number>();
    const release = gate();
    const holding = sql.begin(async (tx) => {
      if (lock === "article") await tx`SELECT 1 FROM articles WHERE id = ${id} FOR UPDATE`;
      else if (fact) await tx`SELECT pg_advisory_xact_lock(hashtext(${`seat:${fact.id}`}))`;
      else await tx`SELECT pg_advisory_xact_lock(hashtext('report_candidates'))`;
      const [row] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      acquired.open(row!.pid);
      await release.promise;
    });
    let publication: Promise<unknown> | undefined;
    try {
      const pid = await Promise.race([acquired.promise, holding.then(() => assert.fail("lock holder exited before acquiring its lock"))]);
      t.mock.timers.enable({ apis: ["Date"], now: editionAt("daily", "2020-01-02", -1) });
      publication = publishArticle(id);
      await waitForBlocked(pid, publication);
      t.mock.timers.setTime(editionAt("daily", "2020-01-02", 10).getTime());
      release.open();
      await holding;
      await publication;

      const [published] = await sql<{ visible_after: Date; changed_at: Date }[]>`
        SELECT p.visible_after, l.changed_at FROM publications p JOIN selected_ledger l ON l.article_id = p.article_id
        WHERE p.article_id = ${id} ORDER BY l.seq DESC LIMIT 1`;
      assert.equal(published!.visible_after.toISOString(), editionAt("daily", "2020-01-02", 10).toISOString());
      assert.equal(published!.changed_at.toISOString(), published!.visible_after.toISOString());
      const boundary = editionAt("daily", "2020-01-02");
      assert.equal((await candidates(editionAt("daily", "2020-01-01"), boundary)).some((c) => c.itemId === id), false);
      assert.equal((await candidates(boundary, editionAt("daily", "2020-01-03"))).some((c) => c.itemId === id), true);
    } finally {
      release.open();
      await Promise.allSettled([holding, publication]);
    }
  });
}

test("daily composition waits for a pre-cutoff release to commit instead of losing it between issues", async (t) => {
  const id = await analyzed("commit-after-cutoff", editionAt("daily", "2020-01-04", -120));
  await publishArticle(id, { now: editionAt("daily", "2020-01-04", -120) });
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${editionAt("daily", "2020-01-04", -60)} WHERE id = ${id}`;
  t.mock.timers.enable({ apis: ["Date"], now: editionAt("daily", "2020-01-04", -1) });
  const written = gate<number>();
  const commit = gate();
  const publication = sql.begin(async (tx) => {
    await publishArticleTx(tx, id);
    const [row] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    written.open(row!.pid);
    await commit.promise;
  });
  let report: ReturnType<typeof composeDaily> | undefined;
  try {
    const pid = await Promise.race([written.promise, publication.then(() => assert.fail("publication exited before the commit gate"))]);
    t.mock.timers.setTime(editionAt("daily", "2020-01-04", 10).getTime());
    report = composeDaily("2020-01-04");
    await waitForBlocked(pid, report);
    commit.open();
    await publication;
    await report;
    await assert.rejects(composeDaily("2020-01-05"), /nothing judged/);
    const reports = await sql<{ key: string; content: { sections: Array<{ items: Array<{ itemId: string }> }> } }[]>`
      SELECT key, content FROM reports WHERE kind = 'daily' AND key IN ('2020-01-04', '2020-01-05')`;
    const hasItem = (key: string) => reports.find((r) => r.key === key)!.content.sections.some((s) => s.items.some((item) => item.itemId === id));
    assert.equal(hasItem("2020-01-04"), true);
    assert.equal(reports.some((r) => r.key === "2020-01-05"), false);
    assert.equal((await candidates(editionAt("daily", "2020-01-04"), editionAt("daily", "2020-01-05"))).some((c) => c.itemId === id), false);
  } finally {
    commit.open();
    await Promise.allSettled([publication, report]);
  }
});

test("revising and re-grouping an already-selected article keeps its original visible_after across an edition cutoff", async () => {
  const firstRelease = editionAt("daily", "2020-01-06", -120);
  const articleId = await analyzed("revised-selected", editionAt("daily", "2020-01-06", -180));
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${firstRelease} WHERE id = ${articleId}`;
  const first = await publishArticle(articleId, { now: firstRelease });
  assert.equal(first?.selected, true);

  // A minor text edit revises the article past the daily cutoff, transiently clearing grouping_status and selected.
  const reviseAt = editionAt("daily", "2020-01-06", 120);
  const revised = await upsertMaterial({
    sourceId: SOURCE,
    url: `https://example.com/report-boundary-${T}-revised-selected`,
    title: "Report boundary revised-selected",
    bodyText: "Report boundary revised-selected body (typo fixed)",
    bodyStatus: "ok",
    publishedAt: editionAt("daily", "2020-01-06", -180),
    discoveredAt: reviseAt,
    via: "fetch",
  });
  assert.equal(revised.revised, true);
  const [duringRegroup] = await sql<{ selected: boolean; visible_after: Date | null }[]>`
    SELECT selected, visible_after FROM publications WHERE article_id = ${articleId}`;
  assert.equal(duringRegroup!.selected, false);
  assert.equal(duringRegroup!.visible_after, null);

  // Re-analysis and re-grouping complete after the cutoff; original visible_after must be preserved.
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
            VALUES (${articleId}, 2, 'rule', 'pass', 'ai-models', '标题 revised-selected', '摘要 revised-selected', 90, true)`;
  const regroupedAt = editionAt("daily", "2020-01-06", 180);
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${regroupedAt} WHERE id = ${articleId}`;
  const second = await publishArticle(articleId, { now: regroupedAt });
  assert.equal(second?.selected, true);

  const [after] = await sql<{ visible_after: Date }[]>`SELECT visible_after FROM publications WHERE article_id = ${articleId}`;
  assert.equal(after!.visible_after.toISOString(), firstRelease.toISOString());
  const boundary = editionAt("daily", "2020-01-06");
  assert.equal((await candidates(editionAt("daily", "2020-01-05"), boundary)).some((c) => c.itemId === articleId), true);
  assert.equal((await candidates(boundary, editionAt("daily", "2020-01-07"))).some((c) => c.itemId === articleId), false);
});

test("when a daily composes while a revised selected article is re-grouping, re-selection moves visible_after to now so the next issue carries it", async () => {
  const firstRelease = editionAt("daily", "2020-01-08", -120);
  // Keep another selected item in the window so composeDaily('2020-01-08') succeeds while our article is re-grouping.
  await selected("sibling-in-window", editionAt("daily", "2020-01-08", -150), editionAt("daily", "2020-01-08", -140));
  const articleId = await analyzed("revised-missed-daily", editionAt("daily", "2020-01-08", -180));
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${firstRelease} WHERE id = ${articleId}`;
  assert.equal((await publishArticle(articleId, { now: firstRelease }))?.selected, true);

  // Revised right before cutoff: transiently unselected while re-grouping.
  await upsertMaterial({
    sourceId: SOURCE,
    url: `https://example.com/report-boundary-${T}-revised-missed-daily`,
    title: "Report boundary revised-missed-daily",
    bodyText: "Report boundary revised-missed-daily body (edited right before cutoff)",
    bodyStatus: "ok",
    publishedAt: editionAt("daily", "2020-01-08", -180),
    discoveredAt: editionAt("daily", "2020-01-08", -1),
    via: "fetch",
  });
  // Daily 2020-01-08 composes at cutoff before re-grouping finishes, so it misses this article.
  await composeDaily("2020-01-08");

  // Re-analysis and re-grouping complete after cutoff: visible_after advances to now so 2020-01-09 carries it.
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
            VALUES (${articleId}, 2, 'rule', 'pass', 'ai-models', '标题 revised-missed-daily', '摘要 revised-missed-daily', 90, true)`;
  const regroupedAt = editionAt("daily", "2020-01-08", 60);
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${regroupedAt} WHERE id = ${articleId}`;
  assert.equal((await publishArticle(articleId, { now: regroupedAt }))?.selected, true);

  const [after] = await sql<{ visible_after: Date }[]>`SELECT visible_after FROM publications WHERE article_id = ${articleId}`;
  assert.equal(after!.visible_after.toISOString(), regroupedAt.toISOString());
  const boundary = editionAt("daily", "2020-01-08");
  assert.equal((await candidates(boundary, editionAt("daily", "2020-01-09"))).some((c) => c.itemId === articleId), true);
});
