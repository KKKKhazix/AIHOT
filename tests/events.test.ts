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
import { candidateViews } from "@aihot/backend/events/recall";
import { stopBoss } from "@aihot/backend/jobs/queue";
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
    answer = { addsValue: true, reason: "fixture news" };
  } else if (user.includes("报道 A")) {
    answer = { a: "发布", b: "发布", relation: pairRelation ?? relation, difference: "", confidence: 0.95 };
  } else {
    const ids = [...user.matchAll(/【候选 (C\d+)】/g)].map((m) => m[1]!);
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
  const [r1, r2] = await Promise.all([groupArticle(firstId), groupArticle(secondId)]);
  assert.equal(r1.verdict, "new-story");
  assert.equal(r2.verdict, "same-fact");
  assert.equal(r1.storyId, r2.storyId);
  assert.equal(r1.factId, r2.factId);
  assert.equal(provider.hits(), beforeHits, "deterministic CG-UF merges identical concurrent launch reports at ¥0 LLM cost");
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
