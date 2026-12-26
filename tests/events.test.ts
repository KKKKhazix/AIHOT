import { pollFor } from "./poll.ts";
// Event grouping invariants: an editor's decision made while the model is deciding stands; a
// revision keeps its membership without asking the model; an explicit regroup drops the automatic
// membership at once and decides again; a story's root is its earliest fact that still holds reports;
// a development joins through the root or the fact most sources report; stories repeatedly tied
// together link as related; loadHot falls back to representative summary when digest is absent;
// backdated imports ingested together remain mutually visible in the 60d index (Case 18).
import { embeddingsStub, gate, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { detachFromFact, requestRegroup } from "@aihot/backend/events/corrections";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { linkRelatedStories } from "@aihot/backend/events/related";
import { survivingStory } from "@aihot/backend/events/identity";
import { groupArticle } from "@aihot/backend/events/group";
import { activeEditorialIndex } from "@aihot/backend/events/index";
import { mergeFactInto, mergeStoryInto } from "@aihot/backend/events/merge";
import { candidateViews, recallSelectedBackground } from "@aihot/backend/events/recall";
import { publishDelayedUngrouped, sweepUngrouped } from "@aihot/backend/jobs/events";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { installModules } from "@aihot/backend/modules";
import { waitingSelectedNews } from "@aihot/backend/operations/grouping";
import { publishArticle } from "@aihot/backend/publication/publish";
import { loadHot, loadStoryDetail, resolveStory } from "@aihot/backend/publication/stories";

const T = tag();
const SOURCE = `test-events-${T}`;
const FACT_TITLE = `测试事件${T}发布新模型`;

let hold = gate();
let asked = gate();
type Rel = "SAME_OCCURRENCE" | "SAME_STORY" | "UNRELATED" | "ROUNDUP";
let relation: Rel = "SAME_OCCURRENCE";
let pairRelation: Rel | null = null;
let answerAll = false;
const grayBatchSizes: number[] = [];
let selectionValueFn: ((user: string) => boolean) | null = null;

const provider = await stub(async (_hit, req) => {
  asked.open();
  await hold.promise;
  const body = JSON.parse(req.body) as { messages: Array<{ content: string }> };
  const user = body.messages[1]!.content;
  let answer: unknown;
  if (user.includes("【待判断讨论帖】")) {
    const postLines = user.split("【待判断讨论帖】")[1]!.trim().split("\n").filter((line) => /^P\d+\b/.test(line));
    answer = {
      items: postLines.map((line) => {
        const post = /^(P\d+)/.exec(line)?.[1] ?? "P1";
        const firstCand = /\[候选:(C\d+)/.exec(line)?.[1] ?? null;
        return { post, target: relation === "UNRELATED" ? null : firstCand, relation, confidence: 0.95 };
      }),
    };
  } else if (user.includes("已公开精选参考 R")) {
    const addsValue = selectionValueFn ? selectionValueFn(user) : true;
    answer = { addsValue, reason: addsValue ? "fixture news" : "duplicate coverage" };
  } else if (user.includes("报道 A")) {
    answer = { a: "发布", b: "发布", relation: pairRelation ?? relation, difference: "", confidence: 0.95 };
  } else {
    const ids = [...user.matchAll(/【候选 (C\d+)】/g)].map((m) => m[1]!);
    grayBatchSizes.push(ids.length);
    answer = {
      decisions: ids.map((id, index) => ({
        id,
        relation: answerAll || index === 0 ? relation : "UNRELATED",
        confidence: 0.95,
      })),
    };
  }
  return { id: "stub", choices: [{ message: { content: JSON.stringify(answer) } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
});
process.env.DEEPSEEK_BASE_URL = `${provider.url}/v1`;
process.env.DEEPSEEK_API_KEY = "test-key";
const embeddings = await embeddingsStub();

let storyId: number;
let factId: number;

const drawn = new Set<number>();
function randomText() {
  const chars: number[] = [];
  while (chars.length < 16) {
    const c = 0x3400 + Math.floor(Math.random() * 0x19c0);
    if (drawn.has(c)) continue;
    drawn.add(c);
    chars.push(c);
  }
  return String.fromCharCode(...chars);
}

/** Ages an existing root back `hours` (non-backfill) so fresh queries at `now` land in the 72h..96h gray window without triggering `isHistorical`. */
async function ageRoot(articleId: string, hours = 80) {
  await sql`UPDATE articles SET published_at = now() - make_interval(hours => ${hours}),
    discovered_at = now() - make_interval(hours => ${hours}),
    timeline_at = now() - make_interval(hours => ${hours}), backfill = false WHERE id = ${articleId}`;
  await sql`UPDATE publications SET published_at = now() - make_interval(hours => ${hours}),
    discovered_at = now() - make_interval(hours => ${hours}),
    timeline_at = now() - make_interval(hours => ${hours}), backfill = false WHERE article_id = ${articleId}`;
  activeEditorialIndex.clear();
}

async function report(suffix: string, title = FACT_TITLE, summary = "摘要", publishedAt = new Date(), sourceId = SOURCE, rawTitle?: string) {
  const { articleId } = await upsertMaterial({
    sourceId, url: `https://example.com/events-${T}-${suffix}`, title: rawTitle ?? (title === FACT_TITLE ? `Model launch ${T} ${suffix}` : title), bodyText: "A new model.", bodyStatus: "ok", via: "fetch", publishedAt,
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
            VALUES (${articleId}, 1, 'rule', 'pass', 'ai-models', ${title}, ${summary}, 80, false, ${sql.json({ fact: { title, subject: "测试", action: "发布", object: "模型" } })})`;
  await publishArticle(articleId);
  return articleId;
}

async function setScope(articleId: string, scope: "single" | "composite", fact: Record<string, unknown> | null = null) {
  await sql`UPDATE analyses SET output = output || ${sql.json({ scope, ...(fact ? { fact } : {}) } as never)} WHERE article_id = ${articleId}`;
}

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES (${SOURCE}, 'Test events', 'rss', 'T1', 'editorial', '2100-01-01')`;
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${FACT_TITLE}, now(), now()) RETURNING id`;
  storyId = story!.id;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`f-${T}`}, ${storyId}, ${FACT_TITLE}) RETURNING id`;
  factId = fact!.id;
  const first = await report("first");
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${factId}, ${first}, 'report')`;
  await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
            VALUES (${storyId}, ${first}, ${`source:${SOURCE}`}, ${SOURCE}, 'editorial', now() - interval '1 minute')`;
  await ageRoot(first, 80);
});
after(async () => {
  await provider.close();
  await embeddings.close();
  await stopBoss();
  await closeDb();
});

const newFact = async (story?: number) => {
  const storyOf = story ?? (await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, ${T}) RETURNING id`)[0]!.id;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${randomUUID()}, ${storyOf}, ${T}) RETURNING id`;
  return { fact: fact!.id, story: storyOf };
};
const member = async (fact: number, role = "report", manual = false) => {
  const id = await report(randomText(), randomText());
  await sql`INSERT INTO fact_articles (fact_id, article_id, role, manual) VALUES (${fact}, ${id}, ${role}, ${manual})`;
  return id;
};
const signalIn = (story: number, id: string) =>
  sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at) VALUES (${story}, ${id}, ${`source:${SOURCE}`}, ${SOURCE}, 'editorial', now() - interval '1 minute')`;

test("merging facts moves reports, roles, heat and attached posts, and an emptied story's address follows", async () => {
  const into = await newFact();
  const from = await newFact();
  const stay = await member(into.fact, "primary");
  const moved = await member(from.fact, "primary");
  await signalIn(from.story, moved);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${into.fact}, ${moved}, 'mention')`;
  const post = await report(randomText(), randomText());
  await signalIn(from.story, post);
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${post}, ${from.fact}, ${from.story}, 'signal')`;

  assert.deepEqual(await mergeFactInto(from.fact, into.fact, "test", "grouping"), { moved: 1 });

  const roles = await sql<{ article_id: string; role: string }[]>`SELECT article_id, role FROM fact_articles WHERE fact_id = ${into.fact} ORDER BY role`;
  assert.deepEqual(roles.map((r) => [r.article_id, r.role]).sort(), [[moved, "report"], [stay, "primary"]].sort(), "one primary per fact; a moved report is no longer a mere mention");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE fact_id = ${from.fact}`).length, 0);
  const [published] = await sql<{ fact_id: number; story_id: number }[]>`SELECT fact_id, story_id FROM publications WHERE article_id = ${moved}`;
  assert.deepEqual([Number(published!.fact_id), Number(published!.story_id)], [into.fact, into.story]);
  const [emptied] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${from.story}`;
  assert.equal(Number(emptied!.merged_into), into.story);
  const [alias] = await sql`SELECT a.story_id FROM stories old JOIN story_aliases a ON a.public_id = old.public_id WHERE old.id = ${from.story}`;
  assert.equal(Number(alias?.story_id), into.story, "合并后将旧公开编号指向存续事件，保留读者原链接");
  for (const id of [moved, post]) assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${into.story} AND article_id = ${id}`).length, 1, "heat follows");
  const [decision] = await sql<{ fact_id: number; story_id: number }[]>`SELECT fact_id, story_id FROM grouping_decisions WHERE article_id = ${post}`;
  assert.deepEqual([Number(decision!.fact_id), Number(decision!.story_id)], [into.fact, into.story], "recall finds the post's fact through its decision");
});

test("a post regrouped elsewhere stays where it went when its old fact merges", async () => {
  const into = await newFact();
  const from = await newFact();
  const sibling = await newFact(from.story);
  await signalIn(from.story, await member(sibling.fact));
  const post = await report(randomText(), randomText());
  await signalIn(from.story, post);
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${post}, ${from.fact}, ${from.story}, 'signal')`;
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${post}, ${sibling.fact}, ${from.story}, 'signal')`;
  await signalIn(from.story, await member(from.fact));
  await mergeFactInto(from.fact, into.fact, "test", "grouping");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${from.story} AND article_id = ${post}`).length, 1, "its heat stays with the fact it belongs to now");
  const decisions = await sql<{ fact_id: number }[]>`SELECT fact_id FROM grouping_decisions WHERE article_id = ${post} ORDER BY id`;
  assert.deepEqual(decisions.map((d) => Number(d.fact_id)), [from.fact, sibling.fact], "only a current attachment moves");

  const again = await newFact(from.story);
  await signalIn(from.story, await member(again.fact));
  const placed = await report(randomText(), randomText());
  await signalIn(from.story, placed);
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${placed}, ${again.fact}, ${from.story}, 'signal')`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role, manual) VALUES (${sibling.fact}, ${placed}, 'report', true)`;
  await mergeFactInto(again.fact, into.fact, "test", "grouping");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${from.story} AND article_id = ${placed}`).length, 1, "a post an editor placed keeps its heat where they put it");
});

test("a merged fact's story keeps its address and its other facts when other reports remain", async () => {
  const into = await newFact();
  const from = await newFact();
  const sibling = await newFact(from.story);
  const left = await member(sibling.fact);
  await signalIn(from.story, left);
  const moved = await member(from.fact);
  await signalIn(from.story, moved);
  await mergeFactInto(from.fact, into.fact, "test", "grouping");
  const [story] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${from.story}`;
  assert.equal(story!.merged_into, null);
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${from.story} AND article_id = ${left}`).length, 1);
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${from.story} AND article_id = ${moved}`).length, 0);
});

test("grouping merges no fact holding an editor's placement, nor one being corrected at that moment", async () => {
  const into = await newFact();
  const placed = await newFact();
  await member(placed.fact, "report", true);
  assert.equal(await mergeFactInto(placed.fact, into.fact, "test", "grouping"), null);
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE fact_id = ${placed.fact}`).length, 1);

  const from = await newFact();
  const elsewhere = await newFact();
  const contested = await member(from.fact);
  let merging: Promise<unknown>;
  await sql.begin(async (tx) => {
    await tx`SELECT 1 FROM articles WHERE id = ${contested} FOR UPDATE`;
    await tx`DELETE FROM fact_articles WHERE article_id = ${contested}`;
    await tx`INSERT INTO fact_articles (fact_id, article_id, role, manual) VALUES (${elsewhere.fact}, ${contested}, 'report', true)`;
    merging = mergeFactInto(from.fact, into.fact, "test", "grouping");
    await pollFor(async () => (await sql`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`).length > 0, "the concurrent operation to reach the database lock");
  });
  await merging!;
  const memberships = await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${contested}`;
  assert.deepEqual(memberships.map((m) => Number(m.fact_id)), [elsewhere.fact], "the correction stands, and the report sits in one fact");
});

test("a merge that fails part-way leaves everything where it was, and can run again", async () => {
  const into = await newFact();
  const from = await newFact();
  const moved = await member(from.fact);
  await sql.unsafe(`CREATE FUNCTION test_fail_publication() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'publication failed'; END $$ LANGUAGE plpgsql`);
  await sql.unsafe(`CREATE TRIGGER test_fail_publication BEFORE UPDATE ON publications FOR EACH ROW WHEN (OLD.article_id = '${moved}') EXECUTE FUNCTION test_fail_publication()`);
  try {
    await assert.rejects(mergeFactInto(from.fact, into.fact, "test", "grouping"), /publication failed/);
    assert.equal((await sql`SELECT 1 FROM fact_articles WHERE fact_id = ${from.fact} AND article_id = ${moved}`).length, 1);
    assert.equal((await sql`SELECT 1 FROM fact_articles WHERE fact_id = ${into.fact}`).length, 0);
    const [story] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${from.story}`;
    assert.equal(story!.merged_into, null);
  } finally {
    await sql.unsafe(`DROP TRIGGER test_fail_publication ON publications`);
    await sql.unsafe(`DROP FUNCTION test_fail_publication`);
  }
  assert.deepEqual(await mergeFactInto(from.fact, into.fact, "test", "grouping"), { moved: 1 });
  const [published] = await sql<{ fact_id: number }[]>`SELECT fact_id FROM publications WHERE article_id = ${moved}`;
  assert.equal(Number(published!.fact_id), into.fact);
});

test("a story merge rolls back membership, heat and public projections when republication fails, then can retry", async () => {
  const from = await newFact();
  const into = await newFact();
  const moved = await member(from.fact);
  await signalIn(from.story, moved);
  await publishArticle(moved);
  await sql.unsafe(`CREATE FUNCTION test_fail_story_publication() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'publication failed'; END $$ LANGUAGE plpgsql`);
  await sql.unsafe(`CREATE TRIGGER test_fail_story_publication BEFORE UPDATE ON publications FOR EACH ROW WHEN (OLD.article_id = '${moved}') EXECUTE FUNCTION test_fail_story_publication()`);
  const location = async () => {
    const [row] = await sql`SELECT f.story_id AS membership, p.story_id AS publication, s.merged_into,
      (SELECT story_id FROM story_signals WHERE article_id = ${moved}) AS heat
      FROM facts f JOIN publications p ON p.article_id = ${moved} JOIN stories s ON s.id = ${from.story} WHERE f.id = ${from.fact}`;
    return { ...row };
  };
  try {
    await assert.rejects(mergeStoryInto(from.story, into.story, "test", "grouping"), /publication failed/);
    assert.deepEqual(await location(), { membership: from.story, publication: from.story, merged_into: null, heat: from.story });
    assert.equal((await sql`SELECT 1 FROM story_aliases WHERE story_id = ${into.story}`).length, 0);
  } finally {
    await sql.unsafe(`DROP TRIGGER test_fail_story_publication ON publications`);
    await sql.unsafe(`DROP FUNCTION test_fail_story_publication`);
  }
  assert.deepEqual(await mergeStoryInto(from.story, into.story, "test", "grouping"), { moved: 1 });
  assert.deepEqual(await location(), { membership: into.story, publication: into.story, merged_into: into.story, heat: into.story });
});

test("old story addresses and grouping targets reach the survivor after a long sequence of merges", async () => {
  const first = await newFact();
  const moved = await member(first.fact);
  await publishArticle(moved);
  const [original] = await sql<{ public_id: string }[]>`SELECT public_id FROM stories WHERE id = ${first.story}`;
  const alias = randomUUID();
  await sql`INSERT INTO story_aliases (public_id, story_id) VALUES (${alias}, ${first.story})`;
  let last = first;
  for (let i = 0; i < 24; i++) {
    const next = await newFact();
    assert.deepEqual(await mergeStoryInto(last.story, next.story, "test", "test-editor"), { moved: 1 });
    last = next;
  }
  const [survivor] = await sql<{ public_id: string }[]>`SELECT public_id FROM stories WHERE id = ${last.story}`;
  for (const publicId of [original!.public_id, alias]) assert.deepEqual(await resolveStory(publicId), { kind: "merged", storyId: last.story, target: survivor!.public_id });
  assert.deepEqual(await resolveStory(survivor!.public_id), { kind: "found", storyId: last.story, publicId: survivor!.public_id });
  assert.equal((await survivingStory(first.story))[0]?.id, last.story);
  const [flattened] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${first.story}`;
  assert.equal(Number(flattened!.merged_into), last.story);
  const [flattenedAlias] = await sql<{ story_id: number }[]>`SELECT story_id FROM story_aliases WHERE public_id = ${alias}`;
  assert.equal(Number(flattenedAlias!.story_id), last.story);
  const [publication] = await sql`SELECT story_id FROM publications WHERE article_id = ${moved}`;
  assert.equal(publication!.story_id, last.story);
});

test("explicitly insufficient original material cannot found an event or retain an automatic fact", async () => {
  const id = await report("title-only");
  await sql`UPDATE articles SET body_text = NULL, excerpt = NULL WHERE id = ${id}`;
  await sql`UPDATE analyses SET output = ${sql.json({ scope: "unknown", fact: null })} WHERE article_id = ${id}`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${factId}, ${id}, 'report')`;
  await publishArticle(id);
  const hits = provider.hits();
  assert.equal((await groupArticle(id)).verdict, "standalone");
  assert.equal(provider.hits(), hits, "known missing material needs no paid identity judgement");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${id}`).length, 0);
  const [publication] = await sql`SELECT fact_id, story_id FROM publications WHERE article_id = ${id}`;
  assert.deepEqual({ ...publication }, { fact_id: null, story_id: null });
});

test("a detach made while the model is deciding the report's fact stands", async () => {
  hold = gate();
  asked = gate();
  const id = await report("race");
  const grouping = groupArticle(id);
  await Promise.race([asked.promise, grouping.then(() => assert.fail("grouping ended without asking the model"))]);
  await detachFromFact(id, "wrong fact", "test");
  hold.open();
  const result = await grouping;

  assert.equal(result.verdict, "manual");
  const memberships = await sql`SELECT fact_id FROM fact_articles WHERE article_id = ${id}`;
  assert.equal(memberships.length, 0, "the report is not attached again");
  const signals = await sql`SELECT story_id FROM story_signals WHERE article_id = ${id}`;
  assert.equal(signals.length, 0, "no heat evidence is written back to the story");
  const [publication] = await sql<{ fact_id: number | null; story_id: number | null }[]>`SELECT fact_id, story_id FROM publications WHERE article_id = ${id}`;
  assert.deepEqual({ ...publication }, { fact_id: null, story_id: null }, "it is shown on its own");
});

test("a report joins the matching fact, and a revision keeps that membership without asking again", async () => {
  hold = gate();
  hold.open();
  const id = await report("second");
  const first = await groupArticle(id);
  assert.equal(first.verdict, "same-fact");
  assert.equal(first.factId, factId);
  const hits = provider.hits();

  const again = await groupArticle(id);
  assert.equal(again.verdict, "kept");
  assert.equal(again.factId, factId);
  assert.equal(provider.hits(), hits, "the model is not asked about a report that already has its fact");
  const memberships = await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${id}`;
  assert.deepEqual(memberships.map((m) => Number(m.fact_id)), [factId]);
  const [publication] = await sql<{ fact_id: number | null; story_id: number | null }[]>`SELECT fact_id, story_id FROM publications WHERE article_id = ${id}`;
  assert.deepEqual({ fact_id: Number(publication!.fact_id), story_id: Number(publication!.story_id) }, { fact_id: factId, story_id: storyId });
});

test("an explicit regroup drops the automatic membership and decides again", async () => {
  hold = gate();
  hold.open();
  const id = await report("third");
  assert.equal((await groupArticle(id)).verdict, "same-fact");

  await requestRegroup(id, `third-${T}`);
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${id}`).length, 0, "until it is decided again it is evidence for no fact");
  const regrouped = await groupArticle(id);
  assert.equal(regrouped.verdict, "same-fact");
  assert.equal(regrouped.factId, factId);
  const decisions = await sql<{ verdict: string }[]>`SELECT verdict FROM grouping_decisions WHERE article_id = ${id} ORDER BY id`;
  assert.deepEqual(decisions.map((d) => d.verdict), ["same-fact", "same-fact"], "an explicit regroup decides again");
  const memberships = await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${id}`;
  assert.equal(memberships.length, 1, "the report has exactly one membership after the regroup");
  const signals = await sql<{ story_id: number }[]>`SELECT story_id FROM story_signals WHERE article_id = ${id}`;
  assert.deepEqual(signals.map((s) => Number(s.story_id)), [storyId]);
});

test("a development attaches to the story's earliest fact that still holds reports", async () => {
  hold = gate();
  hold.open();
  const text = randomText();
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${text}, now(), now()) RETURNING id`;
  await sql`INSERT INTO facts (public_id, story_id, title) VALUES (${`fe-${T}`}, ${story!.id}, 'emptied')`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`fr-${T}`}, ${story!.id}, ${text}) RETURNING id`;
  const first = await report("root", text, text);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${first}, 'report')`;
  await ageRoot(first, 80);

  relation = "SAME_STORY";
  try {
    const development = await report("development", text, text);
    const result = await groupArticle(development);
    assert.equal(result.verdict, "new-fact-in-story");
    assert.equal(result.storyId, Number(story!.id));
  } finally {
    relation = "SAME_OCCURRENCE";
  }
});

/** A story whose only fact holds one report with the given text, optionally aged back `ageHours` to put fresh queries into the gray window. */
async function storyWithRoot(text: string, suffix: string, opts: { ageHours?: number; rawTitle?: string } = {}) {
  const [story] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${text}, now(), now()) RETURNING id, public_id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`fs-${suffix}-${T}`}, ${story!.id}, ${text}) RETURNING id`;
  const article = await report(suffix, text, text, new Date(), SOURCE, opts.rawTitle);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${article}, 'report')`;
  if (opts.ageHours) await ageRoot(article, opts.ageHours);
  else activeEditorialIndex.clear();
  return { storyId: Number(story!.id), publicId: String(story!.public_id), factId: Number(fact!.id), articleId: article };
}

for (const relationToRoot of ["SAME_OCCURRENCE", "SAME_STORY"] as const) {
  test(`a ${relationToRoot} decision made before a merge is retried without writing into the retired story`, async () => {
    const text = randomText();
    const from = await storyWithRoot(text, `merge-race-${relationToRoot}`, { ageHours: 80 });
    const into = await storyWithRoot(randomText(), `merge-target-${relationToRoot}`);
    const id = await report(`merge-query-${relationToRoot}`, text, text);
    relation = relationToRoot;
    hold = gate(); asked = gate();
    const pending = groupArticle(id);
    await Promise.race([asked.promise, pending.then(() => assert.fail("expected a model decision"))]);
    try {
      await mergeStoryInto(from.storyId, into.storyId, "editor merge during grouping", "test-editor");
    } finally { hold.open(); }
    try {
      await assert.rejects(pending, /changed.*retry/i);
      assert.equal((await sql`SELECT 1 FROM facts WHERE story_id = ${from.storyId}`).length, 0);
      assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${from.storyId}`).length, 0);
      const retried = await groupArticle(id);
      assert.equal(retried.storyId, into.storyId);
      assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${id} AND story_id = ${into.storyId}`).length, 1);
    } finally { relation = "SAME_OCCURRENCE"; }
  });
}

test("detaching a discussion post removes its signal even though it has no fact membership", async () => {
  const root = await storyWithRoot(randomText(), "signal-detach-root");
  await sql`UPDATE articles SET identity_key = 'x:999000111' WHERE id = ${root.articleId}`;
  const source = `${SOURCE}-discussion`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode) VALUES (${source},'Discussion','x_search','T2','hot_signal')`;
  const { articleId } = await upsertMaterial({ sourceId: source, url: "https://x.com/example/status/999000112", title: "Reaction",
    publishedAt: new Date(Date.now() - 60_000), bodyText: "Reaction", bodyStatus: "ok", via: "fetch",
    xPost: { tweetId: "999000112", handle: "example", authorName: "Example", text: "Reaction", replyTo: "999000111" } });
  assert.equal((await groupArticle(articleId, { signalOnly: true })).storyId, root.storyId);
  await detachFromFact(articleId, "unrelated reaction", "test-editor");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${articleId}`).length, 0);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).verdict, "manual");
});

test("a manual detach during a discussion judgement wins just as it does for an editorial report", async () => {
  // Two competing Story Cores sharing marker+shared keep top-1/top-2 margin < 0.06, deterministically routing to GRAY_SIGNAL.
  const marker = `SigRace${T.replace(/\d/g, (d) => String.fromCharCode(97 + Number(d)))}`;
  const shared = randomText() + randomText();
  await storyWithRoot(`${marker}${shared}甲`, "signal-race-root-a", { rawTitle: `${marker}${shared}甲` });
  await storyWithRoot(`${marker}${shared}乙`, "signal-race-root-b", { rawTitle: `${marker}${shared}乙` });
  const reaction = `${marker}${shared}`;
  const source = `${SOURCE}-discussion-race`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode) VALUES (${source},'Discussion race','rss','T2','hot_signal')`;
  const { articleId } = await upsertMaterial({ sourceId: source, url: `https://example.org/${source}`, title: reaction,
    publishedAt: new Date(Date.now() - 60_000), bodyText: reaction, bodyStatus: "ok", via: "fetch" });
  hold = gate(); asked = gate();
  const pending = groupArticle(articleId, { signalOnly: true });
  await Promise.race([asked.promise, pending.then(() => assert.fail("expected a signal judgement"))]);
  try {
    await detachFromFact(articleId, "unrelated reaction", "test-editor");
  } finally { hold.open(); }
  assert.equal((await pending).verdict, "manual");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${articleId}`).length, 0);
});

test("fact dates survive candidate recall without a timezone shift and invalid dates stay unknown", async () => {
  hold = gate(); hold.open();
  for (const date of ["2026-09-30", "2026-13-01", "2026-02-30"]) {
    const text = randomText();
    const id = await report(`fact-date-${date}`, text, text);
    await sql`UPDATE analyses SET output = jsonb_set(output, '{fact,occurredAt}', ${sql.json(date)}) WHERE article_id = ${id}`;
    const grouped = await groupArticle(id);
    const [candidate] = await candidateViews([{ factId: grouped.factId!, storyId: grouped.storyId!, factTitle: text, score: 1 }]);
    assert.equal(candidate!.report.frame!.occurredAt, date === "2026-09-30" ? date : null);
  }
});

test("a composite first, with no candidates, stays standalone and cannot become the later single report's root", async () => {
  hold = gate(); hold.open();
  const text = randomText();
  const composite = await report("composite-first", text, text);
  await setScope(composite, "composite");
  const hits = provider.hits();
  const first = await groupArticle(composite);
  assert.deepEqual(first, { verdict: "roundup" });
  assert.equal(provider.hits(), hits, "without candidates no identity call is needed");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${composite}`).length, 0);

  const single = await report("single-after-composite", text, text);
  await setScope(single, "single");
  const second = await groupArticle(single);
  assert.equal(second.verdict, "new-story");
  assert.equal(provider.hits(), hits, "the composite is not recalled as a fact");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${composite}`).length, 0);
});

test("a composite arriving after independent products only mentions them even when the model calls both the same occurrence", async () => {
  hold = gate(); hold.open();
  const text = randomText();
  const one = await storyWithRoot(`${text}甲`, "composite-product-a");
  const two = await storyWithRoot(`${text}乙`, "composite-product-b");
  const id = await report("composite-last", text, text);
  await setScope(id, "composite");
  answerAll = true;
  try {
    const hits = provider.hits();
    assert.deepEqual(await groupArticle(id), { verdict: "roundup" });
    assert.equal(provider.hits() - hits, 1, "one gray call, no pair review or consolidation");
    const memberships = await sql<{ fact_id: number; role: string }[]>`SELECT fact_id, role FROM fact_articles WHERE article_id = ${id} ORDER BY fact_id`;
    assert.deepEqual(memberships.map((r) => [Number(r.fact_id), r.role]), [[one.factId, "mention"], [two.factId, "mention"]]);
    assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${id}`).length, 0);
    assert.equal((await sql`SELECT 1 FROM stories WHERE id IN (${one.storyId}, ${two.storyId}) AND merged_into IS NOT NULL`).length, 0);
    const [p] = await sql`SELECT fact_id, story_id FROM publications WHERE article_id = ${id}`;
    assert.deepEqual({ ...p }, { fact_id: null, story_id: null });
  } finally { answerAll = false; }
});

test("a newly identified composite loses automatic membership and cannot redirect its empty story", async () => {
  hold = gate(); hold.open();
  const text = randomText();
  const old = await storyWithRoot(text, "old-composite-root");
  await setScope(old.articleId, "composite");
  const actual = await storyWithRoot(text, "actual-product-root");
  const result = await groupArticle(old.articleId);
  assert.equal(result.verdict, "roundup", "a normal grouping pass does not keep a newly identified composite");
  const memberships = await sql<{ fact_id: number; role: string }[]>`SELECT fact_id, role FROM fact_articles WHERE article_id = ${old.articleId}`;
  assert.deepEqual(memberships.map((r) => [Number(r.fact_id), r.role]), [[actual.factId, "mention"]]);
  const [story] = await sql`SELECT merged_into FROM stories WHERE id = ${old.storyId}`;
  assert.equal(story!.merged_into, null, "removing a composite does not redirect its empty story into one mentioned product");
});

test("composite classification never deletes an editor's explicit membership", async () => {
  const kept = await storyWithRoot(randomText(), "manual-composite");
  await sql`UPDATE fact_articles SET manual = true WHERE article_id = ${kept.articleId}`;
  await setScope(kept.articleId, "composite");
  const hits = provider.hits();
  await requestRegroup(kept.articleId, `manual-composite-${T}`);
  assert.deepEqual(await groupArticle(kept.articleId), { verdict: "manual", factId: kept.factId });
  assert.equal(provider.hits(), hits);
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${kept.articleId} AND manual`).length, 1);
});

test("ROUNDUP answers describe a pair, not the single query's identity; grounded conditions reach its new fact", async () => {
  hold = gate(); hold.open();
  const text = randomText();
  await storyWithRoot(text, "roundup-pair-candidate", { ageHours: 80 });
  const id = await report("single-roundup-pair", text, text);
  await setScope(id, "single", { title: text, subject: "测试", action: "发布", object: "模型", evidence: "A new model.", conditions: [{ text: "仅预览用户", quote: "Preview users only." }] });
  relation = "ROUNDUP";
  try {
    const result = await groupArticle(id);
    assert.equal(result.verdict, "new-story", "candidate roundup relation cannot reclassify the query");
    const [fact] = await sql`SELECT conditions FROM facts WHERE id = ${result.factId!}`;
    assert.equal(fact!.conditions, "仅预览用户");
    const [membership] = await sql`SELECT role, evidence FROM fact_articles WHERE article_id = ${id}`;
    assert.equal(membership!.role, "primary", "T1 comes from tier");
    assert.equal(membership!.evidence, "A new model.\nPreview users only.");
  } finally { relation = "SAME_OCCURRENCE"; }
});

test("a story's root is the fact reported first, not the one with the lowest number", async () => {
  hold = gate();
  hold.open();
  const early = randomText(), late = randomText();
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${early}, now(), now()) RETURNING id`;
  const [later] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`ft-late-${T}`}, ${story!.id}, ${late}) RETURNING id`;
  const [first] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`ft-early-${T}`}, ${story!.id}, ${early}) RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${later!.id}, ${await report("late-fact", late, late)}, 'report')`;
  const earlyArt = await report("early-fact", early, early);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${first!.id}, ${earlyArt}, 'report')`;
  await ageRoot(earlyArt, 80);

  relation = "SAME_STORY";
  try {
    const result = await groupArticle(await report("follow-up", early, early));
    assert.equal(result.verdict, "new-fact-in-story");
    assert.equal(result.storyId, Number(story!.id));
  } finally {
    relation = "SAME_OCCURRENCE";
  }
});

test("a development of the fact most sources report joins its story, though an earlier leak started it", async () => {
  hold = gate();
  hold.open();
  const other = `${SOURCE}-other`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES (${other}, 'Test events other', 'rss', 'T1', 'editorial', '2100-01-01')`;
  const leak = randomText(), launch = randomText();
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${leak}, now(), now()) RETURNING id`;
  const [first] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`ft-leak-${T}`}, ${story!.id}, ${leak}) RETURNING id`;
  const [main] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`ft-launch-${T}`}, ${story!.id}, ${launch}) RETURNING id`;
  for (const n of [1, 2, 3]) {
    const leakArt = await report(`leak-${n}`, leak, leak);
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${first!.id}, ${leakArt}, 'report')`;
    await ageRoot(leakArt, 82 + n);
  }
  for (const source of [SOURCE, other]) {
    const launchArt = await report(`launch-${source}`, launch, launch, new Date(), source);
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${main!.id}, ${launchArt}, 'report')`;
    await ageRoot(launchArt, 80);
  }
  const [view] = await candidateViews([{ factId: Number(main!.id), storyId: Number(story!.id), factTitle: launch, score: 1 }]);
  assert.deepEqual([view!.storyRoot, view!.storyMain], [false, true], "the leak started the story; the launch is what most sources report");

  relation = "SAME_STORY";
  try {
    const result = await groupArticle(await report("listing", launch, launch));
    assert.equal(result.verdict, "new-fact-in-story", "a listing of the launch joins the launch's story");
    assert.equal(result.storyId, Number(story!.id));
  } finally {
    relation = "SAME_OCCURRENCE";
  }
});

test("editor-confirmed identities skip automatic merging, while explicit editor merges work", async () => {
  const one = await storyWithRoot(randomText(), "manual-one");
  const two = await storyWithRoot(randomText(), "manual-two");
  await sql`UPDATE stories SET origin = 'manual' WHERE id = ${one.storyId}`;
  assert.equal(await mergeStoryInto(one.storyId, two.storyId, "automatic", "grouping"), null);
  assert.equal(await mergeStoryInto(two.storyId, one.storyId, "automatic", "grouping"), null);
  assert.ok(await mergeStoryInto(two.storyId, one.storyId, "editor explicitly confirmed", "test-editor"));
  const [merged] = await sql`SELECT merged_into FROM stories WHERE id = ${two.storyId}`;
  assert.equal(Number(merged!.merged_into), one.storyId);
});

test("a story whose reports all moved away keeps its address: it redirects to where the last one went", async () => {
  hold = gate();
  hold.open();
  const text = randomText();
  const old = await storyWithRoot(text, "moving");
  const other = randomText();
  const staying = await report("staying", other, other);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${old.factId}, ${staying}, 'report')`;
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${staying}, ${old.factId}, ${old.storyId}, 'same-fact')`;
  const target = await storyWithRoot(text, "target");

  await requestRegroup(old.articleId, `moving-${T}`);
  const moved = await groupArticle(old.articleId);
  assert.equal(moved.verdict, "same-fact");
  assert.equal(moved.storyId, target.storyId);
  assert.equal(moved.redirected, undefined);

  await requestRegroup(staying, `staying-${T}`);
  const last = await groupArticle(staying);
  assert.equal(last.verdict, "new-story");
  assert.deepEqual(last.redirected, [old.storyId]);
  const [alias] = await sql<{ story_id: number }[]>`SELECT story_id FROM story_aliases WHERE public_id = ${old.publicId}`;
  assert.equal(Number(alias!.story_id), last.storyId, "the old public id answers with the story its last report went to");
});

test("stories that reports keep tying together without merging list each other as related", async () => {
  hold = gate();
  hold.open();
  const text = randomText();
  const one = await storyWithRoot(`${text}甲`, "related-one", { ageHours: 80, rawTitle: `${text}甲` });
  const two = await storyWithRoot(`${text}乙`, "related-two", { ageHours: 80, rawTitle: `${text}乙` });
  const links = async () =>
    (await sql<{ story_id: number; other_id: number; relation: string }[]>`
      SELECT story_id, other_id, relation FROM story_links WHERE story_id IN (${one.storyId}, ${two.storyId}) ORDER BY story_id`)
      .map((l) => [Number(l.story_id), Number(l.other_id), l.relation]);
  relation = "SAME_STORY";
  answerAll = true;
  try {
    const tieOne = await report("tie-one", text, text, new Date(), SOURCE, text);
    await groupArticle(tieOne);
    await ageRoot(tieOne, 80);
    await linkRelatedStories();
    assert.deepEqual(await links(), [], "one report is not enough");

    await groupArticle(await report("tie-two", text, text, new Date(), SOURCE, text));
    await linkRelatedStories();
    assert.deepEqual(await links(), [[one.storyId, two.storyId, "related"], [two.storyId, one.storyId, "related"]]);
  } finally {
    relation = "SAME_OCCURRENCE";
    answerAll = false;
  }
});

test("long report and fact titles stay complete on stories and story developments instead of slicing at 60 characters", async () => {
  hold = gate();
  hold.open();
  const anchor = randomText();
  const rootTitle = `${anchor}：研究机构公开完整技术评估报告指出大型推理模型虽在形式化证明取得重要突破但目前仍难以泛化到新领域`;
  const devTitle = `${anchor}：Gary Marcus 评 Levent Alpöge 借助 Claude 证明黎曼猜想：不是 AI 独立完成，也难以泛化`;
  const frameTitle = `${randomText()}：研究团队正式公布最新可验证数学推理基准并同步开放全部代码权重与详细评测复现文档供社区独立核验`;
  assert.ok(rootTitle.length > 60 && devTitle.length > 60 && frameTitle.length > 60);

  const sharedSummary = Array.from({ length: 12 }, randomText).join("");
  const rootId = await report("long-root", rootTitle, `${sharedSummary} 根报道摘要`);
  await sql`UPDATE analyses SET output = ${sql.json({ scope: "single", fact: null })} WHERE article_id = ${rootId}`;
  await publishArticle(rootId);
  const root = await groupArticle(rootId);
  assert.equal(root.verdict, "new-story");

  const [rootRow] = await sql<{ story_title: string; fact_title: string }[]>`
    SELECT st.title AS story_title, f.title AS fact_title FROM facts f JOIN stories st ON st.id = f.story_id WHERE f.id = ${root.factId!}`;
  assert.equal(rootRow!.story_title, rootTitle);
  assert.equal(rootRow!.fact_title, rootTitle);

  await ageRoot(rootId, 80);
  const devId = await report("long-dev", devTitle, `${sharedSummary} 后续评论摘要`);
  await sql`UPDATE analyses SET output = ${sql.json({ scope: "single", fact: null })} WHERE article_id = ${devId}`;
  await publishArticle(devId);
  relation = "SAME_STORY";
  try {
    const dev = await groupArticle(devId);
    assert.equal(dev.verdict, "new-fact-in-story");
    assert.equal(dev.storyId, root.storyId);
    const [devFact] = await sql<{ title: string }[]>`SELECT title FROM facts WHERE id = ${dev.factId!}`;
    assert.equal(devFact!.title, devTitle);

    const detail = await loadStoryDetail(root.storyId!);
    assert.ok(detail !== null);
    assert.deepEqual(new Set(detail.developments.map((d) => d.title)), new Set([rootTitle, devTitle]));
  } finally {
    relation = "SAME_OCCURRENCE";
  }

  const frameId = await report("long-frame", frameTitle, "带长事实标题的报道");
  await setScope(frameId, "single", { title: frameTitle, subject: "研究团队", action: "公布", object: "基准" });
  const framed = await groupArticle(frameId);
  assert.equal(framed.verdict, "new-story");
  const [framedRow] = await sql<{ story_title: string; fact_title: string }[]>`
    SELECT st.title AS story_title, f.title AS fact_title FROM facts f JOIN stories st ON st.id = f.story_id WHERE f.id = ${framed.factId!}`;
  assert.equal(framedRow!.story_title, frameTitle);
  assert.equal(framedRow!.fact_title, frameTitle);
});

test("concurrent editorial reports of the same new occurrence serialize without duplicate facts or double billing", async () => {
  hold = gate();
  hold.open();
  const sharedTopic = `${randomText()} 联合发布全新一代多模态推理架构`;
  const firstId = await report("conc-first", `${sharedTopic} 官方正式开源公告`, `${sharedTopic} 完整参数与开源协议细节`);
  const secondId = await report("conc-second", `${sharedTopic} 官方正式开源公告`, `${sharedTopic} 完整参数与开源协议细节`);

  const beforeHits = provider.hits();
  const beforeEmbedHits = embeddings.hits();
  const [r1, r2] = await Promise.all([groupArticle(firstId), groupArticle(secondId)]);
  assert.deepEqual([r1.verdict, r2.verdict].sort(), ["new-story", "same-fact"]);
  assert.equal(r1.storyId, r2.storyId);
  assert.equal(r1.factId, r2.factId);
  assert.equal(provider.hits(), beforeHits, "deterministic CG-UF merges identical concurrent launch reports at ¥0 LLM cost");
  assert.equal(embeddings.hits() - beforeEmbedHits, 1, "single-flight embedding dedup purchases identical concurrent text once");
});

test("unrelated editorial reports execute remote I/O concurrently while another report waits on LLM HTTP, and land at revision 1 via single publish", async () => {
  const grayText = randomText();
  await storyWithRoot(grayText, "par-gray-root", { ageHours: 80 });
  const grayQuery = await report("par-gray-q", grayText, grayText);

  const makeUnpublished = async (suffix: string, title: string, summary: string) => {
    const { articleId } = await upsertMaterial({
      sourceId: SOURCE, url: `https://example.com/events-${T}-${suffix}`, title, bodyText: summary, bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 60_000),
    });
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
              VALUES (${articleId}, 1, 'rule', 'pass', 'ai-models', ${title}, ${summary}, 80, false, ${sql.json({ fact: { title, subject: "测试", action: "发布", object: "模型" } })})`;
    return articleId;
  };
  const a = await makeUnpublished("par-a", `${randomText()} 量子芯片低温封装工艺突破`, "独立硬件研究团队公布新型量子芯片封装技术");
  const b = await makeUnpublished("par-b", `${randomText()} 农业无人机自主避障导航系统`, "农田植保无人机发布新一代多光谱自主避障算法");

  assert.equal((await sql`SELECT 1 FROM publications WHERE article_id IN (${a}, ${b})`).length, 0);

  // Hold the gray-zone LLM call open for `grayQuery`, then prove `a` and `b` run and commit concurrently
  // without ever blocking behind `grayQuery`'s remote HTTP call.
  hold = gate();
  asked = gate();
  const grayPending = groupArticle(grayQuery);
  await Promise.race([asked.promise, grayPending.then(() => assert.fail("expected gray LLM call"))]);
  let rGray: Awaited<ReturnType<typeof groupArticle>>;
  try {
    const [ra, rb] = await Promise.all([groupArticle(a), groupArticle(b)]);
    assert.equal(ra.verdict, "new-story");
    assert.equal(rb.verdict, "new-story");
    assert.notEqual(ra.factId, rb.factId);
    assert.notEqual(ra.storyId, rb.storyId);
    const pubs = await sql<{ article_id: string; revision: number; fact_id: number }[]>`
      SELECT article_id, revision, fact_id FROM publications WHERE article_id IN (${a}, ${b}) ORDER BY article_id`;
    assert.equal(pubs.length, 2);
    for (const p of pubs) {
      assert.equal(p.revision, 1, "brand-new grouped report lands at revision 1 via single publish");
      assert.ok(p.fact_id !== null);
    }
  } finally {
    hold.open();
  }
  rGray = await grayPending;
  assert.ok(rGray.factId !== undefined && rGray.storyId !== undefined);
});

test("recallSelectedBackground serves 60d selected coverage via ActiveEditorialIndex and evicts withdrawals", async () => {
  hold = gate();
  hold.open();
  const topic = `${randomText()} 内存精选池召回验证`;
  const { articleId: selId } = await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/events-${T}-sel-mem`, title: `${topic} 官方发布`, bodyText: "详细技术报告正文内容", bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 60_000),
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
            VALUES (${selId}, 1, 'rule', 'pass', 'ai-models', ${`${topic} 官方发布`}, ${`${topic} 关键进展`}, 92, true, ${sql.json({ fact: { title: `${topic} 官方发布`, subject: "机构", action: "发布", object: "方案" } })})`;
  const grouped = await groupArticle(selId);
  assert.equal(grouped.verdict, "new-story");
  assert.ok(activeEditorialIndex.getSelectedEntry(selId), "newly committed selected report is cached in RAM immediately");

  const hits = await recallSelectedBackground(`${T}-probe`, `${topic} 官方发布\n${topic} 关键进展`, 0.72);
  assert.ok(hits.some((h) => h.articleId === selId), "recallSelectedBackground hits the in-memory selected entry");

  await sql`UPDATE publications SET visibility = 'withdrawn', updated_at = now() WHERE article_id = ${selId}`;
  const afterWithdraw = await recallSelectedBackground(`${T}-probe`, `${topic} 官方发布\n${topic} 关键进展`, 0.72);
  assert.ok(!afterWithdraw.some((h) => h.articleId === selId), "withdrawn report leaves recallSelectedBackground immediately");
});

test("recallSelectedBackground treats visible_after IS NULL as unreleased and never permanently evicts future-scheduled cards", async () => {
  hold = gate();
  hold.open();
  const baseMs = Date.now();
  const futureRelease = new Date(baseMs + 10 * 60_000);
  const nullTopic = `${randomText()} 空释放时间精选卡`;
  const futureTopic = `${randomText()} 未来定时释放精选卡`;

  const makeSelected = async (suffix: string, topic: string, visibleAfter: Date | null) => {
    const { articleId } = await upsertMaterial({
      sourceId: SOURCE, url: `https://example.com/events-${T}-${suffix}`, title: `${topic} 公告`, bodyText: `${topic} 正文`, bodyStatus: "ok", via: "fetch", publishedAt: new Date(baseMs - 60_000),
    });
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
              VALUES (${articleId}, 1, 'rule', 'pass', 'ai-models', ${`${topic} 公告`}, ${`${topic} 摘要`}, 92, true, ${sql.json({ fact: { title: `${topic} 公告` } })})`;
    await sql`INSERT INTO publications (article_id, source_id, channel, url, title, summary, discovered_at, timeline_at, sort_at, visible_after, selected, seat, eligible, visibility)
              VALUES (${articleId}, ${SOURCE}, 'news', ${`https://example.com/events-${T}-${suffix}`}, ${`${topic} 公告`}, ${`${topic} 摘要`},
                      ${new Date(baseMs - 60_000)}, ${new Date(baseMs - 60_000)}, ${new Date(baseMs - 60_000)}, ${visibleAfter}, true, true, true, 'public')`;
    return articleId;
  };

  const nullId = await makeSelected("sel-null-va", nullTopic, null);
  const futureId = await makeSelected("sel-future-va", futureTopic, futureRelease);
  activeEditorialIndex.clear();
  await activeEditorialIndex.ensureLoaded(new Date(baseMs));

  assert.equal(activeEditorialIndex.getSelectedEntry(nullId)?.visibleAfterMs, Number.POSITIVE_INFINITY, "NULL visible_after maps to Infinity (unreleased)");
  assert.equal(activeEditorialIndex.getSelectedEntry(futureId)?.visibleAfterMs, futureRelease.getTime());

  // Neither NULL nor future visible_after may be recalled at baseMs.
  const beforeNull = await recallSelectedBackground(`${T}-null-q`, `${nullTopic} 公告\n${nullTopic} 摘要`, 0.72, [], 3, null, [], new Date(baseMs));
  assert.ok(!beforeNull.some((h) => h.articleId === nullId), "NULL visible_after is never recalled");
  const beforeFuture = await recallSelectedBackground(`${T}-fut-q`, `${futureTopic} 公告\n${futureTopic} 摘要`, 0.72, [], 3, null, [], new Date(baseMs));
  assert.ok(!beforeFuture.some((h) => h.articleId === futureId), "future visible_after is withheld prior to release");

  // Even if cached visibleAfterMs were momentarily stale, hydration must refresh it instead of evicting the card.
  activeEditorialIndex.getSelectedEntry(futureId)!.visibleAfterMs = baseMs - 1_000;
  const staleCheck = await recallSelectedBackground(`${T}-fut-q2`, `${futureTopic} 公告\n${futureTopic} 摘要`, 0.72, [], 3, null, [], new Date(baseMs));
  assert.ok(!staleCheck.some((h) => h.articleId === futureId), "future card stays withheld on stale cache");
  assert.equal(activeEditorialIndex.getSelectedEntry(futureId)?.visibleAfterMs, futureRelease.getTime(), "future card is refreshed, not evicted");

  // Once wall-clock passes visible_after (with ZERO updates to publications.updated_at!), recall hits it immediately.
  const afterRelease = await recallSelectedBackground(`${T}-fut-q3`, `${futureTopic} 公告\n${futureTopic} 摘要`, 0.72, [], 3, null, [], new Date(futureRelease.getTime() + 60_000));
  assert.ok(afterRelease.some((h) => h.articleId === futureId), "future card activates automatically at release time without updated_at bump");
});

test("syncIfStale catches out-of-order cross-process analyses.id and facts.id commits without watermark skips", async () => {
  hold = gate();
  hold.open();
  const topicA = `${randomText()} 乱序提交分析验证`;
  const a1 = await report("ooo-an-1", `${topicA} 报道`, `${topicA} 详情`);
  const a2 = await report("ooo-an-2", `${randomText()} 并发更高序列报道`, "无关报道");
  const g1 = await groupArticle(a1);
  assert.ok(activeEditorialIndex.getFact(g1.factId!));

  // Simulate an out-of-order analyses.id commit: txEarly allocates a lower id, txLate commits a higher id first,
  // syncIfStale runs and advances lastAnalysisId, THEN txEarly commits a composite analysis for a1.
  const txEarly = await sql.reserve();
  let committedEarlyAn = false;
  try {
    await txEarly`BEGIN`;
    const [earlyAn] = await txEarly<{ id: number }[]>`
      INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
      VALUES (${a1}, 2, 'rule', 'pass', 'ai-models', ${`${topicA} 汇总`}, '多主题汇总', 80, false, ${sql.json({ scope: "composite" })})
      RETURNING id`;
    const [lateAn] = await sql<{ id: number }[]>`
      INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
      VALUES (${a2}, 2, 'rule', 'pass', 'ai-models', '另一篇', '摘要', 80, false, ${sql.json({ scope: "single" })})
      RETURNING id`;
    assert.ok(Number(earlyAn!.id) < Number(lateAn!.id), "early transaction holds smaller analyses.id");

    // First sync advances past lateAn.id while earlyAn is still uncommitted.
    await activeEditorialIndex.syncIfStale(true);
    assert.ok(activeEditorialIndex.getFact(g1.factId!), "uncommitted composite analysis has not evicted fact yet");

    await txEarly`COMMIT`;
    committedEarlyAn = true;
  } finally {
    if (!committedEarlyAn) await txEarly`ROLLBACK`.catch(() => {});
    txEarly.release();
  }

  // Next sync must catch the lower-ID out-of-order composite analysis and evict g1.factId!
  await activeEditorialIndex.syncIfStale(true);
  assert.equal(activeEditorialIndex.getFact(g1.factId!), undefined, "out-of-order lower analyses.id commit is synced via ID lookback");

  // Same out-of-order proof for facts.id: txEarlyFact allocates a lower fact id, a higher fact id commits first,
  // syncIfStale runs, THEN txEarlyFact commits — next sync must load the lower-ID fact!
  const aEarly = await report("ooo-fact-early", `${randomText()} 低序号后提交事实`, "详情");
  const aLate = await report("ooo-fact-late", `${randomText()} 高序号先提交事实`, "详情");
  const txEarlyFact = await sql.reserve();
  let committedEarlyFact = false;
  let earlyFactId = 0;
  try {
    await txEarlyFact`BEGIN`;
    const [sEarly] = await txEarlyFact<{ id: number }[]>`
      INSERT INTO stories (public_id, title, first_report_at, latest_at, origin)
      VALUES (${randomUUID()}, '低序号事件', now(), now(), 'model') RETURNING id`;
    const [fEarly] = await txEarlyFact<{ id: number }[]>`
      INSERT INTO facts (public_id, story_id, title) VALUES (${`foe-${randomUUID().slice(0, 8)}`}, ${sEarly!.id}, '低序号事实') RETURNING id`;
    earlyFactId = Number(fEarly!.id);
    await txEarlyFact`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${earlyFactId}, ${aEarly}, 'primary')`;

    const [sLate] = await sql<{ id: number }[]>`
      INSERT INTO stories (public_id, title, first_report_at, latest_at, origin)
      VALUES (${randomUUID()}, '高序号事件', now(), now(), 'model') RETURNING id`;
    const [fLate] = await sql<{ id: number }[]>`
      INSERT INTO facts (public_id, story_id, title) VALUES (${`fol-${randomUUID().slice(0, 8)}`}, ${sLate!.id}, '高序号事实') RETURNING id`;
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fLate!.id}, ${aLate}, 'primary')`;
    assert.ok(earlyFactId < Number(fLate!.id), "early transaction holds smaller facts.id");

    await activeEditorialIndex.syncIfStale(true);
    assert.ok(activeEditorialIndex.getFact(Number(fLate!.id)), "higher committed fact is loaded");
    assert.equal(activeEditorialIndex.getFact(earlyFactId), undefined, "uncommitted lower fact not visible yet");

    await txEarlyFact`COMMIT`;
    committedEarlyFact = true;
  } finally {
    if (!committedEarlyFact) await txEarlyFact`ROLLBACK`.catch(() => {});
    txEarlyFact.release();
  }

  await activeEditorialIndex.syncIfStale(true);
  assert.ok(activeEditorialIndex.getFact(earlyFactId), "out-of-order lower facts.id commit is loaded via ID lookback");
});

test("sweepUngrouped and publishDelayedUngrouped fallback-publish waiting editorial reports preserving analysis.created_at", async () => {
  const title = `${randomText()} 积压兜底发布验证`;
  const analysisCreatedAt = new Date(Date.now() - 8 * 60_000);
  const { articleId } = await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/events-${T}-fallback-pub`, title, bodyText: "积压文章正文", bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 10 * 60_000),
  });
  await sql`UPDATE articles SET processing_state = 'analyzed', created_at = now() - interval '10 minutes', updated_at = now() - interval '10 minutes' WHERE id = ${articleId}`;
  await sql`UPDATE article_revisions SET created_at = now() - interval '10 minutes' WHERE article_id = ${articleId}`;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output, created_at)
            VALUES (${articleId}, 1, 'rule', 'pass', 'ai-models', ${title}, '摘要', 90, true, ${sql.json({ fact: { title } })}, ${analysisCreatedAt})`;
  assert.equal((await sql`SELECT 1 FROM publications WHERE article_id = ${articleId}`).length, 0);
  // Even BEFORE fallback publish creates a publications row, waitingSelectedNews() must see the candidate with analysis.created_at!
  const waitingBefore = await waitingSelectedNews();
  const pendingItem = waitingBefore.find((w) => w.articleId === articleId);
  assert.ok(pendingItem, "waitingSelectedNews sees analyzed unpublished selection candidate immediately");
  assert.equal(pendingItem!.since.getTime(), analysisCreatedAt.getTime(), "waitingSelectedNews uses analysis.created_at prior to fallback publish");
  const published = await publishDelayedUngrouped(2);
  assert.ok(published >= 1);
  const [pub] = await sql<{ selected: boolean; selection_candidate: boolean; eligible: boolean; selected_ready_at: Date | null }[]>`
    SELECT selected, selection_candidate, eligible, selected_ready_at FROM publications WHERE article_id = ${articleId}`;
  assert.deepEqual({ selected: pub!.selected, selection_candidate: pub!.selection_candidate, eligible: pub!.eligible }, { selected: false, selection_candidate: true, eligible: true });
  assert.ok(pub!.selected_ready_at, "fallback publish stamps selected_ready_at");
  assert.equal(pub!.selected_ready_at!.getTime(), analysisCreatedAt.getTime(), "selected_ready_at preserves original analysis.created_at instead of resetting alert clock");

  // Also ensure sweepUngrouped invokes the 2-minute fallback publish.
  const title2 = `${randomText()} 巡检兜底发布验证`;
  const { articleId: id2 } = await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/events-${T}-fallback-pub-2`, title: title2, bodyText: "积压文章正文二", bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 5 * 60_000),
  });
  await sql`UPDATE articles SET processing_state = 'analyzed', created_at = now() - interval '3 minutes', updated_at = now() - interval '3 minutes' WHERE id = ${id2}`;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
            VALUES (${id2}, 1, 'rule', 'pass', 'ai-models', ${title2}, '摘要', 85, false, ${sql.json({ fact: { title: title2 } })})`;
  const swept = await sweepUngrouped();
  assert.ok(swept.published >= 1);
});

test("publications table keeps at most 8 total indexes after redundant index cleanup", async () => {
  const indexes = await sql<{ indexname: string }[]>`
    SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'publications' ORDER BY indexname`;
  assert.ok(
    indexes.length <= 8,
    `expected <= 8 indexes on publications, got ${indexes.length}: ${indexes.map((i) => i.indexname).join(", ")}`,
  );
});

test("loadHot falls back to representative publication summary when a single-source hot story has no digest", async () => {
  const text = randomText();
  const repId = await report("hot-fallback", `${text} 单源热榜新闻`, "单源代表报道摘要兜底内容");
  const grouped = await groupArticle(repId);
  const [st] = await sql<{ public_id: string }[]>`SELECT public_id FROM stories WHERE id = ${grouped.storyId!}`;
  await sql`UPDATE stories SET digest = NULL WHERE id = ${grouped.storyId!}`;
  const computedAt = new Date().toISOString();
  const hot = await loadHot(undefined, {
    id: 1,
    computedAt,
    ruleVersion: "v1",
    coverage: null,
    entries: [{
      rank: 1,
      storyId: grouped.storyId!,
      storyPublicId: st!.public_id,
      title: `${text} 单源热榜新闻`,
      heat: 12,
      trend: "new",
      trendPct: 100,
      badges: [],
      participantCount: 1,
      sourceCount: 1,
      signalCount: 1,
      reportCount: 1,
      sourceNames: ["Test events"],
      latestAt: computedAt,
      firstReportAt: computedAt,
      representativeItemId: repId,
      representativeUrl: `https://example.com/events-${T}-hot-fallback`,
      representativeSource: "Test events",
      participants: [{ sourceId: SOURCE, name: "Test events", kind: "editorial", tier: "T1" }],
    }],
  });
  assert.equal(hot.entries.length, 1);
  assert.equal(hot.entries[0]!.summary, "单源代表报道摘要兜底内容");
});

test("Case 18: backdated imports ingested together stay mutually visible in ActiveEditorialIndex via created_at", async () => {
  hold = gate();
  hold.open();
  const text = `${randomText()} 回溯导入同事件发布`;
  // Both discovered_at are 75 days ago (past 60d), while created_at is now(): ActiveEditorialIndex must see both!
  const oldDisc = new Date(Date.now() - 75 * 86_400_000);
  const recentPub = new Date(Date.now() - 3_600_000);
  const a = await report("case18-a", text, text, recentPub);
  const b = await report("case18-b", text, text, recentPub);
  await sql`UPDATE articles SET discovered_at = ${oldDisc} WHERE id IN (${a}, ${b})`;
  activeEditorialIndex.clear();

  const r1 = await groupArticle(a);
  assert.equal(r1.verdict, "new-story");
  activeEditorialIndex.clear(); // force cold reload from PostgreSQL to verify GREATEST(discovered_at, created_at) query
  const r2 = await groupArticle(b);
  assert.equal(r2.verdict, "same-fact");
  assert.equal(r2.factId, r1.factId);
});

test("cross-process partial detach from a multi-report fact is evicted from ActiveEditorialIndex on syncIfStale", async () => {
  hold = gate();
  hold.open();
  const topic = `${randomText()} 跨进程成员纠偏同步验证`;
  const a = await report("xproc-a", `${topic} 官方公告`, `${topic} 详情`);
  const b = await report("xproc-b", `${topic} 官方公告`, `${topic} 详情`);
  const r1 = await groupArticle(a);
  const r2 = await groupArticle(b);
  assert.equal(r2.factId, r1.factId);
  assert.equal(activeEditorialIndex.getFact(r1.factId!)?.repSigs.length, 2);

  // Simulate another process (API detach / admin date-archive resetAutomatic) deleting `b` from fact_articles
  // WITHOUT updating facts.updated_at (proves syncIfStale detects member count drop cleanly with zero fact locks).
  const prevVersion = activeEditorialIndex.getFact(r1.factId!)!.evidenceVersion;
  await sql`DELETE FROM fact_articles WHERE fact_id = ${r1.factId!} AND article_id = ${b}`;

  await activeEditorialIndex.syncIfStale(true);
  const refreshed = activeEditorialIndex.getFact(r1.factId!);
  assert.ok(refreshed, "surviving report keeps the fact alive");
  assert.deepEqual(refreshed.repSigs.map((s) => s.id), [a], "detached report must be evicted from cached repSigs");
  assert.ok(refreshed.evidenceVersion >= prevVersion, "full fact reload must never regress evidenceVersion");
});

test("concurrent similar selection candidates serialize Plane 4 so selection_value LLM is never billed twice per article", async () => {
  hold = gate();
  hold.open();
  const baseTopic = `${randomText()} 并发精选防重计费验证`;
  const makeSel = async (suffix: string, title: string, summary: string, publishedAt: Date) => {
    const { articleId } = await upsertMaterial({
      sourceId: SOURCE, url: `https://example.com/events-${T}-${suffix}`, title, bodyText: `${title} 详细正文`, bodyStatus: "ok", via: "fetch", publishedAt,
    });
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
              VALUES (${articleId}, 1, 'rule', 'pass', 'ai-models', ${title}, ${summary}, 92, true, ${sql.json({ scope: "single", fact: { title, subject: "实验室", action: "发布", object: title } })})`;
    return articleId;
  };

  // Seed an existing selected card, then age it 80h so both incoming candidates hit selection_value LLM without auto-merging into seed.
  const seedId = await makeSel("p4-seed", `${baseTopic} 首批技术发布`, `${baseTopic} 开源架构细节`, new Date(Date.now() - 60_000));
  const seedRes = await groupArticle(seedId);
  assert.equal(seedRes.verdict, "new-story");
  await ageRoot(seedId, 80);

  const candA = await makeSel("p4-a", `${baseTopic} 模型 v1.0 正式上线`, `${baseTopic} 首批开源权重与评测`, new Date(Date.now() - 120_000));
  const candB = await makeSel("p4-b", `${baseTopic} 模型 v2.0 正式上线`, `${baseTopic} 首批开源权重与评测`, new Date(Date.now() - 60_000));

  const prevRel = relation;
  relation = "UNRELATED";
  try {
    await Promise.all([groupArticle(candA), groupArticle(candB)]);
    const receipts = await sql<{ subject: string; n: number }[]>`
      SELECT subject, count(*)::int AS n FROM receipts
      WHERE purpose = 'selection_value' AND subject IN (${`article:${candA}`}, ${`article:${candB}`})
      GROUP BY subject`;
    for (const row of receipts) {
      assert.equal(row.n, 1, `${row.subject} must pay selection_value at most once (got ${row.n})`);
    }
    assert.equal(receipts.length, 2, "both distinct candidates evaluated selection_value once each");
  } finally {
    relation = prevRel;
  }
});

test("rejected ordinary selection candidate is never overturned by a concurrent independent selected source on the same fact", async () => {
  hold = gate();
  hold.open();
  const indepSource = `test-indep-${T}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
            VALUES (${indepSource}, 'Indep Column', 'mp_account', 'T1_5', 'editorial', '2100-01-01')
            ON CONFLICT (id) DO NOTHING`;
  installModules([{ name: "test-indep-plane4", independentSelectedSources: [indepSource] }]);
  const prevSel = selectionValueFn;
  const prevRel = relation;
  try {
    const topic = `${randomText()} 独立信源不改判普通重复候选`;
    const makeSel = async (sourceId: string, suffix: string, title: string, summary: string, publishedAt: Date) => {
      const { articleId } = await upsertMaterial({
        sourceId, url: `https://example.com/events-${T}-${suffix}`, title, bodyText: `${title} 完整正文`, bodyStatus: "ok", via: "fetch", publishedAt,
      });
      await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
                VALUES (${articleId}, 1, 'rule', 'pass', 'ai-models', ${title}, ${summary}, 92, true, ${sql.json({ scope: "single", fact: { title, subject: "团队", action: "发布", object: title } })})`;
      return articleId;
    };

    // An earlier ordinary selected card covers the same topic (different fact / 80h older) so selection_value rejects ordinary duplicate.
    const earlierOrd = await makeSel(SOURCE, "indep-earlier", `${topic} 首发官方报道`, `${topic} 关键信息`, new Date(Date.now() - 80 * 3_600_000));
    await groupArticle(earlierOrd);
    await ageRoot(earlierOrd, 80);

    // Now an independent source article AND an ordinary duplicate report arrive concurrently for the same fresh occurrence.
    const indepId = await makeSel(indepSource, "indep-col", `${topic} 独立专栏深度解读`, `${topic} 关键信息与完整解读`, new Date(Date.now() - 60_000));
    const ordDupId = await makeSel(SOURCE, "indep-ord-dup", `${topic} 独立专栏深度解读`, `${topic} 关键信息与完整解读`, new Date(Date.now() - 60_000));

    relation = "UNRELATED";
    selectionValueFn = (user) => user.includes("Indep Column");
    const [rIndep, rOrd] = await Promise.all([groupArticle(indepId), groupArticle(ordDupId)]);
    assert.equal(rIndep.factId, rOrd.factId, "both land on the same fact");
    const [pubIndep] = await sql<{ selected: boolean }[]>`SELECT selected FROM publications WHERE article_id = ${indepId}`;
    const [pubOrd] = await sql<{ selected: boolean }[]>`SELECT selected FROM publications WHERE article_id = ${ordDupId}`;
    assert.equal(pubIndep!.selected, true, "independent source enters 精选");
    assert.equal(pubOrd!.selected, false, "ordinary duplicate rejected by selection_value must NEVER be overturned by concurrent independent source");

    // Ordinary duplicate arriving AFTER independent source holds the only selected card on that fact also stays rejected.
    const ordDup2 = await makeSel(SOURCE, "indep-ord-dup2", `${topic} 独立专栏深度解读`, `${topic} 关键信息与完整解读`, new Date(Date.now() - 50_000));
    const rOrd2 = await groupArticle(ordDup2);
    assert.equal(rOrd2.factId, rIndep.factId);
    const [pub2] = await sql<{ selected: boolean }[]>`SELECT selected FROM publications WHERE article_id = ${ordDup2}`;
    assert.equal(pub2!.selected, false, "independent selected card on fact must NEVER trigger ordinary factHasCard bypass");
  } finally {
    selectionValueFn = prevSel;
    relation = prevRel;
    installModules([]);
  }
});

test("concurrent reports with conflicting model versions targeting a versionless seed fact never merge into the same fact", async () => {
  hold = gate();
  hold.open();
  const anchor = randomText();
  const seedTitle = `${anchor} 实验室正式发布 Nova 模型`;
  const seedId = await report("ver-seed", seedTitle, `${anchor} 新一代推理模型正式发布`, new Date(Date.now() - 60_000));
  const seedRes = await groupArticle(seedId);
  assert.equal(seedRes.verdict, "new-story");
  await ageRoot(seedId, 80); // put seed in 72h..96h gray window so both concurrent queries enter GRAY_FACT concurrently

  const repV1 = await report("ver-v1", `${anchor} 实验室正式发布 Nova 1.0 模型`, `${anchor} 新一代推理模型正式发布`, new Date(Date.now() - 60_000));
  const repV2 = await report("ver-v2", `${anchor} 实验室正式发布 Nova 2.0 模型`, `${anchor} 新一代推理模型正式发布`, new Date(Date.now() - 60_000));

  // Pause gray LLM until BOTH concurrent reports have queried against the still-versionless seed fact.
  const beforeHits = provider.hits();
  hold = gate();
  const prevRel = relation;
  relation = "SAME_OCCURRENCE";
  const p1 = groupArticle(repV1);
  const p2 = groupArticle(repV2);
  try {
    await pollFor(() => provider.hits() >= beforeHits + 2, "both concurrent versioned reports enter gray LLM against versionless seed");
  } finally {
    hold.open();
  }
  try {
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.notEqual(r1.factId, r2.factId, "complete-link recheck under commit lock must prevent Nova 1.0 and Nova 2.0 from merging into the same fact");
    assert.ok(r1.factId === seedRes.factId || r2.factId === seedRes.factId, "first-committing report joins the seed fact");
  } finally {
    relation = prevRel;
  }
});

test("revising a selected publication's copy invalidates stale vectors on syncSelectedDelta and on overridden commit", async () => {
  hold = gate();
  hold.open();
  const oldTopic = randomText() + randomText();
  const newTopic = randomText() + randomText();
  const { articleId } = await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/events-${T}-rev-vec`, title: "EN headline", bodyText: "正文", bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 60_000),
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
            VALUES (${articleId}, 1, 'rule', 'pass', 'ai-models', ${oldTopic}, ${oldTopic}, 92, true, ${sql.json({ fact: { title: oldTopic } })})`;
  await groupArticle(articleId);
  assert.ok(activeEditorialIndex.getSelectedEntry(articleId)?.vec !== null, "initial commit caches matching vector");

  // Simulate an operator editing title/summary in publications without regenerating embeddings.
  await sql`UPDATE publications SET title = ${newTopic}, summary = ${newTopic}, updated_at = now() + interval '1 second' WHERE article_id = ${articleId}`;
  await activeEditorialIndex.syncSelectedDelta();
  const afterSync = activeEditorialIndex.getSelectedEntry(articleId);
  assert.ok(afterSync, "revised selected card stays in memory");
  assert.ok(afterSync!.text.includes(newTopic), "cached text updates to revised copy");
  assert.equal(afterSync!.vec, null, "stale vector with old text_hash must be invalidated");

  // Recall on the revised topic recomputes the fresh vector and hits the revised card; old topic misses it.
  const hitNew = await recallSelectedBackground(`${T}-rev-q-new`, `${newTopic}。${newTopic}`, 0.72);
  assert.ok(hitNew.some((h) => h.articleId === articleId), "recall recomputes vector for revised copy and hits it");
  const hitOld = await recallSelectedBackground(`${T}-rev-q-old`, `${oldTopic}。${oldTopic}`, 0.72);
  assert.ok(!hitOld.some((h) => h.articleId === articleId), "old stale topic no longer matches revised card");

  // Editorial override present BEFORE grouping must not pair pre-override queryVec with overridden public copy.
  const preTopic = `${randomText()} 覆盖前分析文案`;
  const ovrTopic = `${randomText()} 覆盖后公开文案`;
  const { articleId: ovrId } = await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/events-${T}-ovr-vec`, title: `${preTopic} 原文`, bodyText: "正文", bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 60_000),
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
            VALUES (${ovrId}, 1, 'rule', 'pass', 'ai-models', ${`${preTopic} 原文`}, ${`${preTopic} 摘要`}, 92, true, ${sql.json({ fact: { title: `${preTopic} 原文` } })})`;
  await sql`INSERT INTO editorial_overrides (article_id, fields, updated_by)
            VALUES (${ovrId}, ${sql.json({ title: `${ovrTopic} 覆盖标题` })}, 'test')`;
  await groupArticle(ovrId);
  const ovrEntry = activeEditorialIndex.getSelectedEntry(ovrId);
  assert.ok(ovrEntry?.text.includes(ovrTopic), "in-memory selected entry stores final overridden public title");
  assert.equal(ovrEntry?.vec, null, "pre-override queryVec is not paired with overridden public copy");
});

test("GRAY_FACT LLM-approved DIFF_OCC (teaser vs launch) still merges into same-fact within fact span", async () => {
  hold = gate();
  hold.open();
  const sharedStem = `${randomText()}${randomText()}${randomText()} 全新多模态推理大模型核心架构与基准评测指标`;
  const teaserTitle = `${sharedStem} 预告`;
  const launchTitle = `${sharedStem} 正式发布`;
  const sharedSummary = `${sharedStem} 完整技术细节与开源说明`;
  const teaserId = await report("diffocc-teaser", teaserTitle, sharedSummary, new Date(Date.now() - 2 * 3_600_000));
  await setScope(teaserId, "single", { title: teaserTitle, subject: "实验室", action: "预告", object: "多模态模型" });
  const rTeaser = await groupArticle(teaserId);
  assert.equal(rTeaser.verdict, "new-story");

  const launchId = await report("diffocc-launch", launchTitle, sharedSummary, new Date(Date.now() - 60_000));
  await setScope(launchId, "single", { title: launchTitle, subject: "实验室", action: "发布", object: "多模态模型" });
  const prevRel = relation;
  relation = "SAME_OCCURRENCE";
  try {
    const rLaunch = await groupArticle(launchId);
    assert.equal(rLaunch.verdict, "same-fact", "Guardrail #3b: GRAY_FACT LLM-approved DIFF_OCC merges into same-fact");
    assert.equal(rLaunch.factId, rTeaser.factId);
  } finally {
    relation = prevRel;
  }
});

test("an account name that states its owner's product team sets neither their post nor the launch it joins apart", async () => {
  hold = gate();
  hold.open();
  const employee = `test-events-employee-${T}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
            VALUES (${employee}, 'X：测试员（OpenAI，Codex） (@tester)', 'x_search', 'T2', 'editorial', '2100-01-01')`;
  const details = "OpenAI 正式发布 GPT-9.1，主打更快的推理和更长的上下文，定价与上一代持平，今日起向付费用户开放。";
  const asked = provider.hits();
  const launch = await groupArticle(await report("team-launch", "OpenAI 发布旗舰模型 GPT-9.1，推理速度提升一倍", details));
  const theirs = await groupArticle(await report("team-employee", "OpenAI 发布旗舰模型 GPT-9.1，推理速度翻倍", details, new Date(), employee));
  assert.deepEqual([theirs.verdict, theirs.factId], ["same-fact", launch.factId]);

  // The launch's members are read back from the database, sources included, before the next report arrives. That report is
  // similar enough to join, though not enough (0.886) for the model to be asked about one that seems to be other news.
  activeEditorialIndex.clear();
  const next = await groupArticle(await report("team-next", "OpenAI 发布旗舰模型 GPT-9.1，付费用户今日可用", details.replace("定价与上一代持平，", "")));
  assert.deepEqual([next.verdict, next.factId], ["same-fact", launch.factId]);
  assert.equal(provider.hits(), asked, "no report of the launch needs the model to join it");
});

test("a reset while gray judgment is pending reuses the verdict for the same candidate", async () => {
  const topic = randomText();
  const root = await storyWithRoot(topic, "gray-drift-root", { ageHours: 80 });
  const query = await report("gray-drift-query", topic, topic);
  const prev = relation;
  relation = "UNRELATED";
  const start = grayBatchSizes.length;
  hold = gate();
  asked = gate();
  const pending = groupArticle(query);
  try {
    try {
      await Promise.race([asked.promise, pending.then(() => assert.fail("expected gray judgment"))]);
      await storyWithRoot(topic, "gray-drift-extra", { ageHours: 81 });
      await activeEditorialIndex.ensureLoaded();
    } finally {
      hold.open();
    }
    const result = await pending;
    assert.equal(result.verdict, "new-story");
    assert.notEqual(result.storyId, root.storyId);
    // The new root is assessed as a story core, then as a fact on retry. The first fact's answer
    // stays usable. Counting requests alone would miss a third batch containing both facts.
    assert.deepEqual(grayBatchSizes.slice(start), [1, 1, 1]);
  } finally {
    relation = prev;
  }
});

test("DB reloadDirty reset adding a conflicting version to a targeted fact is caught under commit lock", async () => {
  hold = gate();
  hold.open();
  const anchor = randomText();
  const seedId = await report("reset-seed", `${anchor} 实验室正式发布 Orion 模型`, `${anchor} 推理模型架构细节`, new Date(Date.now() - 60_000));
  const seedRes = await groupArticle(seedId);
  await ageRoot(seedId, 80);

  // Incoming report with Orion 2.0 enters GRAY_FACT against the still-versionless seed fact.
  const queryV2 = await report("reset-v2", `${anchor} 实验室正式发布 Orion 2.0 模型`, `${anchor} 推理模型架构细节`, new Date(Date.now() - 60_000));
  const externalV1 = await report("reset-ext-v1", `${anchor} 实验室正式发布 Orion 1.0 模型`, `${anchor} 推理模型架构细节`, new Date(Date.now() - 60_000));

  hold = gate();
  asked = gate();
  const prevRel = relation;
  relation = "SAME_OCCURRENCE";
  const pending = groupArticle(queryV2);
  try {
    await asked.promise;
    // Simulate an out-of-band DB update + reloadDirty reset placing Orion 1.0 into seedRes.factId mid-flight.
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${seedRes.factId!}, ${externalV1}, 'report')`;
    activeEditorialIndex.invalidateFact(seedRes.factId!);
    await activeEditorialIndex.ensureLoaded();
  } finally {
    hold.open();
  }
  try {
    const rV2 = await pending;
    assert.notEqual(rV2.factId, seedRes.factId, "hadReset reloadDirty introducing Orion 1.0 must block Orion 2.0 from merging into seed fact");
  } finally {
    relation = prevRel;
  }
});

test("author echo account suppressed by its independent source is never re-selected via factHasCard after retry", async () => {
  hold = gate();
  hold.open();
  const indepSource = `test-echo-indep-${T}`;
  const echoSource = `test-echo-x-${T}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES
    (${indepSource}, 'Author Column', 'mp_account', 'T1_5', 'editorial', '2100-01-01'),
    (${echoSource}, 'Author X', 'x_search', 'T1_5', 'editorial', '2100-01-01')
    ON CONFLICT (id) DO NOTHING`;
  installModules([{ name: "test-echo-guard", independentSelectedSources: [indepSource], independentSelectedEchoes: { [echoSource]: indepSource } }]);
  const prevRel = relation;
  try {
    const topic = `${randomText()} 作者公众号覆盖同题X帖不可被同事实普卡推翻`;
    const makeSel = async (sourceId: string, suffix: string, title: string, summary: string, publishedAt: Date) => {
      const { articleId } = await upsertMaterial({
        sourceId, url: `https://example.com/events-${T}-${suffix}`, title, bodyText: `${title} 正文`, bodyStatus: "ok", via: "fetch", publishedAt,
      });
      await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
                VALUES (${articleId}, 1, 'rule', 'pass', 'ai-models', ${title}, ${summary}, 92, true, ${sql.json({ scope: "single", fact: { title, subject: "作者", action: "发布", object: title } })})`;
      return articleId;
    };

    // Ordinary selected card holds the fact AND author's independent WeChat article covers the same news.
    const ordId = await makeSel(SOURCE, "echo-ord", `${topic} 官方新闻`, `${topic} 详情`, new Date(Date.now() - 120_000));
    const indepId = await makeSel(indepSource, "echo-mp", `${topic} 公众号长文`, `${topic} 详情`, new Date(Date.now() - 90_000));
    const rOrd = await groupArticle(ordId);
    await groupArticle(indepId);

    // Author's echo X post arrives for the same fact (where ordinary card exists -> factHasCard === true!).
    // Independent echo suppression MUST win over factHasCard!
    relation = "SAME_OCCURRENCE";
    const echoId = await makeSel(echoSource, "echo-x", `${topic} 微博转发`, `${topic} 详情`, new Date(Date.now() - 60_000));
    const rEcho = await groupArticle(echoId);
    assert.equal(rEcho.factId, rOrd.factId);
    const [pubEcho] = await sql<{ selected: boolean }[]>`SELECT selected FROM publications WHERE article_id = ${echoId}`;
    assert.equal(pubEcho!.selected, false, "echo post suppressed by independent source stays unselected even on a fact with an ordinary card");
  } finally {
    relation = prevRel;
    installModules([]);
  }
});
