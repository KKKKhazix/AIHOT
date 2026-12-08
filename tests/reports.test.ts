// Reports: a scheduled run that starts late still writes the issue it was due for, never one whose
// window is still open; a daily whose window nothing was judged in is refused rather than published as a
// quiet day; and an older weekly that froze no summaries shows the cited articles' public summaries.
import { editionAt, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle } from "@aihot/backend/publication/publish";
import { loadReport } from "@aihot/backend/publication/reports";
import { composeDaily, dueDaily, dueMonthly, dueWeekly } from "@aihot/backend/reports/compose";
import { dailyEdition } from "@aihot/backend/reports/edition";
import { SELECTION } from "@aihot/industry/selection";
import { SITE } from "@aihot/site";

const T = tag();
const SOURCE = `test-reports-${T}`;
const WEEK = "2098-W20";
after(async () => {
  await stopBoss();
  await closeDb();
});

test("a late run writes the issue that was due, not today's", () => {
  assert.equal(dueDaily(editionAt("daily", "2026-09-29", 6)), "2026-09-29");
  assert.equal(dueDaily(editionAt("daily", "2026-09-30", -60)), "2026-09-29", "the 29th's run delayed until just before the next issue");
  assert.equal(dueWeekly(editionAt("weekly", "2026-09-28")), "2026-W39");
  assert.equal(dueWeekly(editionAt("weekly", "2026-10-05", -60)), "2026-W39", "Monday before its edition time: the next week is not due yet");
  assert.equal(dueWeekly(editionAt("weekly", "2026-10-05", 60)), "2026-W40");
  assert.equal(dueMonthly(editionAt("monthly", "2026-10-01")), "2026-09");
  assert.equal(dueMonthly(editionAt("monthly", "2026-10-01", -60)), "2026-08");
  assert.equal(dueMonthly(editionAt("monthly", "2027-01-15")), "2026-12");
});

test("a daily with nothing judged in its window is refused, not published as a quiet day", async () => {
  const date = "2098-01-15";
  await assert.rejects(composeDaily(date), /nothing judged/);
  const [row] = await sql`SELECT 1 FROM reports WHERE kind = 'daily' AND key = ${date}`;
  assert.equal(row, undefined);
});

test("a weekly that froze no summaries shows the articles' public summaries", async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES (${SOURCE}, 'Reports', 'rss', 'T1', 'editorial', '2100-01-01')`;
  // Found, published and released a minute ago: a rolling window that ends at the reader's clock holds it.
  const minuteAgo = new Date(Date.now() - 60_000);
  const { articleId } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/${T}`, title: `R ${T}`, bodyText: "b", bodyHtml: "<p>b</p>", bodyStatus: "ok", via: "fetch", publishedAt: minuteAgo, discoveredAt: minuteAgo });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
            VALUES (${articleId}, 1, 'rule', 'pass', 'industry', ${`标题-${T}`}, ${`公开摘要-${T}`}, 80, true)`;
  await publishArticle(articleId, { releasedAt: minuteAgo });
  const content = { kind: "weekly", title: `${SITE.name} 周报 · ${WEEK}`, overview: "o", themes: [{ heading: "h", summary: "s", storyRefs: [{ itemId: articleId, title: `标题-${T}`, sourceName: "Old aggregator", sourceId: "old-source", firstParty: false, sourceUrl: "https://example.com" }] }] };
  await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at)
            VALUES ('weekly', ${WEEK}, now(), now(), ${sql.json(content as never)}, now())`;
  const report = await loadReport("weekly", WEEK);
  assert.equal(report?.sections[0]?.items[0]?.summary, `公开摘要-${T}`);
  assert.equal(report?.sections[0]?.items[0]?.sourceName, "Reports");
  assert.equal(report?.sections[0]?.items[0]?.firstParty, true, "a frozen citation cannot override verified current provenance");
  await sql`UPDATE sources SET tier = 'T1_5' WHERE id = ${SOURCE}`;
  await publishArticle(articleId);
  assert.equal((await loadReport("weekly", WEEK))?.sections[0]?.items[0]?.firstParty, false);
});

test("a daily carries an uncovered hot story with an official post even when selection missed it, without pulling low-score or covered follow-ups", async () => {
  const day = "2098-06-12";
  const prevDay = "2098-06-11";
  const start = editionAt("daily", prevDay);
  const end = editionAt("daily", day);
  const inside = editionAt("daily", day, -60);
  const officialSrc = `test-reports-off-${T}`;
  const mediaSrc = `test-reports-med-${T}`;
  const mediaSrc2 = `test-reports-med2-${T}`;
  const signalSrcs = Array.from({ length: 5 }, (_, i) => `test-reports-sig-${i}-${T}`);

  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, owner_entity_id, config, next_fetch_at)
            VALUES (${officialSrc}, '公众号：千问APP（阿里）', 'mp_account', 'T1_5', 'editorial', 'qwen', ${sql.json({ publisherRole: "organization" })}, '2100-01-01'),
                   (${mediaSrc}, 'Media Outlet', 'rss', 'T2', 'editorial', null, '{}'::jsonb, '2100-01-01'),
                   (${mediaSrc2}, 'Media Outlet 2', 'rss', 'T2', 'editorial', null, '{}'::jsonb, '2100-01-01')`;
  for (const sid of signalSrcs) {
    await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
              VALUES (${sid}, ${sid}, 'x_search', 'T2', 'hot_signal', '2100-01-01')`;
  }

  let seq = 0;
  async function createStory(label: string) {
    const [st] = await sql<{ id: number; public_id: string }[]>`
      INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${`${label}-${T}`}, ${inside}, ${inside}) RETURNING id, public_id::text`;
    return st!;
  }
  async function addEditorial(sourceId: string, storyId: number, factId: number, opts: { score: number; selected?: boolean; at?: Date }) {
    const at = opts.at ?? inside;
    const n = ++seq;
    const { articleId } = await upsertMaterial({
      sourceId, url: `https://example.com/${T}/ed-${n}`, title: `Ed ${n}`, bodyText: "body", bodyStatus: "ok",
      via: "fetch", publishedAt: at, discoveredAt: at,
    });
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
              VALUES (${articleId}, 1, 'rule', 'pass', 'ai-products', ${`标题 ${n}`}, ${`摘要 ${n}`}, ${opts.score}, ${Boolean(opts.selected)})`;
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${factId}, ${articleId}, 'report')`;
    await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
              VALUES (${storyId}, ${articleId}, ${`p:${sourceId}`}, ${sourceId}, 'editorial', ${at})`;
    await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${at} WHERE id = ${articleId}`;
    await publishArticle(articleId, { now: at, releasedAt: at });
    return articleId;
  }
  async function addHotSignals(storyId: number, count: number, at = inside) {
    for (let i = 0; i < count; i++) {
      const sid = signalSrcs[i]!;
      const n = ++seq;
      const { articleId } = await upsertMaterial({
        sourceId: sid, url: `https://example.com/${T}/sig-${n}`, title: `Sig ${n}`, bodyText: "body", bodyStatus: "ok",
        via: "fetch", publishedAt: at, discoveredAt: at,
      });
      await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
                VALUES (${storyId}, ${articleId}, ${`source:${sid}`}, ${sid}, 'signal', ${at})`;
    }
  }
  async function createFact(storyId: number, subject: string) {
    const n = ++seq;
    const [f] = await sql<{ id: number }[]>`
      INSERT INTO facts (public_id, story_id, title, subject, action, object)
      VALUES (${`tf${T}${n}`}, ${storyId}, ${`Fact ${n}`}, ${subject}, 'launch', 'Model') RETURNING id`;
    return f!.id;
  }

  // 1. Uncovered hot story (1 official + 5 hot signals = 6 participants, score >= understandFloor): rescued as fillIn.
  const hotStory = await createStory("hot-launch");
  const hotFact = await createFact(hotStory.id, "千问创作");
  const hotItem = await addEditorial(officialSrc, hotStory.id, hotFact, { score: SELECTION.understandFloor + 11 });
  await addHotSignals(hotStory.id, 5);

  // 2. Low-score official post on a 6-participant story, even paired with a higher-scoring media report:
  // pickRepresentative still chooses the official post, so the fact must NOT be rescued by story heat.
  const lowStory = await createStory("low-score");
  const lowFact = await createFact(lowStory.id, "千问创作");
  const lowItem = await addEditorial(officialSrc, lowStory.id, lowFact, { score: SELECTION.understandFloor - 15 });
  const lowMediaItem = await addEditorial(mediaSrc, lowStory.id, lowFact, { score: SELECTION.understandFloor + 10 });
  await addHotSignals(lowStory.id, 5);

  // 2b. Official post right on the understandFloor boundary (analyze.ts requires strictly >): must NOT be rescued.
  const boundaryStory = await createStory("boundary-score");
  const boundaryFact = await createFact(boundaryStory.id, "千问创作");
  const boundaryItem = await addEditorial(officialSrc, boundaryStory.id, boundaryFact, { score: SELECTION.understandFloor });
  await addHotSignals(boundaryStory.id, 5);

  // 3. Non-official media report on a 6-participant story: must NOT be rescued.
  const mediaStory = await createStory("media-only");
  const mediaFact = await createFact(mediaStory.id, "千问创作");
  const mediaItem = await addEditorial(mediaSrc, mediaStory.id, mediaFact, { score: 71 });
  await addHotSignals(mediaStory.id, 5);

  // 4. Story already covered in yesterday's daily: a new unselected 1-source official follow-up must NOT ride on story heat.
  const coveredStory = await createStory("already-covered");
  const prevFact = await createFact(coveredStory.id, "千问创作");
  const prevAt = editionAt("daily", prevDay, -60);
  const prevItem = await addEditorial(officialSrc, coveredStory.id, prevFact, { score: 75, selected: true, at: prevAt });
  await composeDaily(prevDay);
  const followUpFact = await createFact(coveredStory.id, "千问创作");
  const followUpItem = await addEditorial(officialSrc, coveredStory.id, followUpFact, { score: SELECTION.understandFloor + 5 });
  await addHotSignals(coveredStory.id, 5);

  // 5. Story already selected in today's window: an unselected sibling official fact must NOT be bolted on via story heat.
  const selectedStory = await createStory("already-selected");
  const mainFact = await createFact(selectedStory.id, "千问创作");
  const selectedItem = await addEditorial(officialSrc, selectedStory.id, mainFact, { score: 80, selected: true });
  const sideFact = await createFact(selectedStory.id, "千问创作");
  const sideItem = await addEditorial(officialSrc, selectedStory.id, sideFact, { score: SELECTION.understandFloor + 5 });
  await addHotSignals(selectedStory.id, 5);

  // 6. Fact-level editorial consensus (3 editorial participants on the fact, even below understandFloor): still rescued.
  const consensusStory = await createStory("fact-consensus");
  const consensusFact = await createFact(consensusStory.id, "千问创作");
  const consensusItem = await addEditorial(officialSrc, consensusStory.id, consensusFact, { score: SELECTION.understandFloor - 15 });
  await addEditorial(mediaSrc, consensusStory.id, consensusFact, { score: SELECTION.understandFloor - 10 });
  await addEditorial(mediaSrc2, consensusStory.id, consensusFact, { score: SELECTION.understandFloor - 10 });

  const edition = await dailyEdition(day, start, end);
  const items = new Set(edition.entries.flatMap((e) => [e.entry.itemId, ...(e.entry.related ?? []).map((r) => r.itemId)]));
  const hotEntry = edition.entries.find((e) => e.entry.itemId === hotItem);
  const consensusEntry = edition.entries.find((e) => e.entry.itemId === consensusItem);

  assert.ok(hotEntry, "uncovered hot story with official post above understandFloor is rescued");
  assert.equal(hotEntry.entry.fillIn, true);
  assert.ok(consensusEntry, "fact-level editorial consensus (3+ participants) still rescues below understandFloor");
  assert.equal(consensusEntry.entry.fillIn, true);
  assert.equal(items.has(lowItem), false, "low-score official representative is not rescued by story heat even alongside higher media");
  assert.equal(items.has(lowMediaItem), false, "paired media report does not bypass the official representative's score floor");
  assert.equal(items.has(boundaryItem), false, "exact understandFloor score is not rescued by story heat (strictly > matches analyze.ts)");
  assert.equal(items.has(mediaItem), false, "non-official story is not rescued");
  assert.equal(items.has(prevItem), false, "yesterday's covered item stays suppressed");
  assert.equal(items.has(followUpItem), false, "already-covered story does not pull a 1-source unselected follow-up via story heat");
  assert.equal(items.has(selectedItem), true, "selected story is present");
  assert.equal(items.has(sideItem), false, "already-selected story does not pull an unselected sibling fact via story heat");
});
