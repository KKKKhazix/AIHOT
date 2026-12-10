// Plane 3 hot_signal invariants: discussion posts skip analysis and attach to clean Story Cores;
// history waits behind live work and founds no event; early posts wait in the 48h SignalWaitingRing
// and wake when a matching fact arrives, upgrades evidenceVersion (fixing permanent bans while
// skipping unchanged versions, also after a worker restart reloads them), or when a quoted X post joins a fact; Singleflight coalesces
// concurrent grouping of the same post; ephemeral signal vectors never write to PostgreSQL embeddings.
import { stub, tag } from "./setup.ts";
import { pollFor } from "./poll.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial, updatePresentation } from "@aihot/backend/content/materials";
import { listenPublicCache } from "@aihot/backend/lib/cache-notify";
import { requestRegroup } from "@aihot/backend/events/corrections";
import { groupArticle } from "@aihot/backend/events/group";
import { activeEditorialIndex, signalWaitingRing } from "@aihot/backend/events/index";
import { finishRematch, groupSignal } from "@aihot/backend/events/signals";
import { heatRows } from "@aihot/backend/events/hot";
import { ReceiptUnknownError } from "@aihot/backend/providers/receipts";
import { queueProcessing, settleNonEditorial } from "@aihot/backend/jobs/content";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle } from "@aihot/backend/publication/publish";

const T = tag();
const EDITORIAL = `test-sig-ed-${T}`;
const EDITORIAL_2 = `test-sig-ed2-${T}`;
const SIGNAL = `test-sig-hs-${T}`;
const TOPIC = `Wl${T}`;
const ALONE = `Zz${T}`;

// Keep axes inside [2, 250] so default 256d Matryoshka vectors work cleanly without out-of-bounds indices.
const axis = 2 + (parseInt(T.slice(-4), 36) % 100);
const VECTORS = new Map<string, Array<[number, number]>>();
const direction = (base: number, components: number[]): Array<[number, number]> =>
  components.map((x, i) => [2 + ((axis - 2 + base + i) % 240), x]);

let postJudgements = 0;
let shownCandidates: string[] = [];
let crossPostHijackTarget = false;
const provider = await stub((_hit, req) => {
  const body = JSON.parse(req.body) as { input?: string[]; dimensions?: number; messages?: Array<{ role: string; content: string }> };
  if (body.input) {
    const dims = Number(body.dimensions ?? 256);
    return {
      data: body.input.map((text, index) => {
        const embedding = Array<number>(dims).fill(0);
        const marked = [...VECTORS].find(([marker]) => text.includes(marker))?.[1];
        if (marked) {
          for (const [i, x] of marked) embedding[i % dims] = x;
        } else {
          embedding[(text.includes(TOPIC) ? axis : text.includes(ALONE) ? axis + 1 : 1) % dims] = 1;
        }
        return { index, embedding };
      }),
    };
  }
  const user = body.messages?.find((m) => m.role === "user")?.content ?? "";
  if (user.includes("【待判断讨论帖】")) {
    const [candBlock, rest] = user.split("【待判断讨论帖】");
    const candLines = (candBlock ?? "").split("\n").filter((l) => /^C\d+\s/.test(l));
    const candByKey = new Map(candLines.map((l) => [/^C\d+/.exec(l)![0], l]));
    const postLines = (rest ?? "").split("\n").filter((l) => /^P\d+\s/.test(l));
    postJudgements += postLines.length;
    shownCandidates = candLines;
    const items = postLines.map((line) => {
      const post = /^(P\d+)/.exec(line)![1]!;
      const candKeys = (/\[候选:([^\]]+)\]/.exec(line)?.[1] ?? "").split(",").filter((k) => /^C\d+$/.test(k));
      const no = line.includes("NOPE");
      const firstKey = candKeys[0] ?? null;
      const firstText = firstKey ? candByKey.get(firstKey) ?? "" : "";
      if (crossPostHijackTarget && post === "P1") {
        // Deliberately return a candidate key belonging ONLY to another post in the batch.
        const foreignKey = [...candByKey.keys()].find((k) => !candKeys.includes(k)) ?? firstKey;
        return { post, target: foreignKey, relation: "SAME_OCCURRENCE", confidence: 0.99 };
      }
      const match = !no && firstKey !== null && !firstText.includes("OTHER");
      return {
        post,
        target: match ? firstKey : null,
        relation: match ? "SAME_OCCURRENCE" : "UNRELATED",
        confidence: 0.95,
      };
    });
    return { id: "stub", choices: [{ message: { content: JSON.stringify({ items }) } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
  }
  if (user.includes("已公开精选参考 R")) {
    return { id: "stub", choices: [{ message: { content: JSON.stringify({ addsValue: true, reason: "fixture" }) } }] };
  }
  const ids = [...user.matchAll(/【候选 (C\d+)】/g)].map((m) => m[1]!);
  return {
    id: "stub",
    choices: [{
      message: {
        content: JSON.stringify({
          decisions: ids.map((id, i) => ({ id, relation: i === 0 ? "SAME_OCCURRENCE" : "UNRELATED", confidence: 0.95 })),
        }),
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  };
});

for (const name of ["DASHSCOPE_BASE_URL", "DEEPSEEK_BASE_URL"]) process.env[name] = `${provider.url}/v1`;
for (const name of ["DASHSCOPE_API_KEY", "DEEPSEEK_API_KEY"]) process.env[name] = "test-key";

async function job(articleId: string) {
  const [j] = await sql<{ name: string; priority: number; data: { signalOnly?: boolean } }[]>`
    SELECT name, priority, data FROM pgboss.job WHERE singleton_key = ${articleId} ORDER BY created_on DESC LIMIT 1`;
  return j ?? null;
}

async function report(suffix: string, opts: { title: string; backfill?: string; publishedAt?: Date; sourceId?: string }) {
  const { articleId } = await upsertMaterial({
    sourceId: opts.sourceId ?? EDITORIAL, url: `https://example.com/sig-${T}-${suffix}`, title: opts.title, bodyText: "Body.", bodyStatus: "ok", via: "fetch",
    publishedAt: opts.publishedAt ?? new Date(), backfill: opts.backfill ?? null,
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
            VALUES (${articleId}, 1, 'rule', 'pass', 'ai-models', ${opts.title}, '摘要', 80, false, ${sql.json({ fact: { title: opts.title } })})`;
  await publishArticle(articleId);
  return articleId;
}

async function post(suffix: string, title: string, hoursAgo: number) {
  const at = new Date(Date.now() - hoursAgo * 3_600_000);
  const { articleId } = await upsertMaterial({ sourceId: SIGNAL, url: `https://example.com/sig-${T}-${suffix}`, title, via: "fetch", publishedAt: at });
  await sql`UPDATE articles SET discovered_at = ${at} WHERE id = ${articleId}`;
  assert.deepEqual(await settleNonEditorial(articleId), { group: true });
  return articleId;
}

before(async () => {
  await sql`UPDATE budgets SET per_minute = 1000, per_hour = 10000, per_day = 100000 WHERE service IN ('dashscope', 'deepseek')`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES
            (${EDITORIAL}, 'Test editorial', 'rss', 'T1', 'editorial', '2100-01-01'),
            (${EDITORIAL_2}, 'Test editorial two', 'rss', 'T2', 'editorial', '2100-01-01'),
            (${SIGNAL}, 'Test signal', 'rss', 'T2', 'hot_signal', '2100-01-01')`;
  activeEditorialIndex.clear();
  signalWaitingRing.clear();
});
after(async () => {
  await provider.close();
  await stopBoss();
  await closeDb();
});

test("a discussion post that came before any report is grouped again when a report founds its fact (and never writes PG embeddings)", async () => {
  const { articleId: postId } = await upsertMaterial({ sourceId: SIGNAL, url: `https://example.com/sig-${T}-post`, title: `AMD to acquire ${TOPIC}`, via: "fetch", publishedAt: new Date(Date.now() - 60_000) });
  await queueProcessing(postId);
  const queued = await job(postId);
  assert.deepEqual([queued?.name, queued?.priority, queued?.data.signalOnly], ["events.group-signal", -1, true], "straight to signal grouping queue");

  assert.deepEqual(await settleNonEditorial(postId), { group: true });
  assert.equal((await groupArticle(postId, { signalOnly: true })).verdict, "signal-unmatched");
  const [decided] = await sql<{ verdict: string }[]>`SELECT verdict FROM grouping_decisions WHERE article_id = ${postId}`;
  assert.equal(decided?.verdict, "signal-unmatched");

  const reportId = await report("first", { title: `AMD 收购 ${TOPIC}` });
  const founded = await groupArticle(reportId);
  assert.equal(founded.verdict, "new-story");
  assert.equal(founded.rematched, 1);
  assert.deepEqual([(await job(postId))?.name, (await job(postId))?.data.signalOnly], ["events.group-signal", true]);

  const again = await groupArticle(postId, { signalOnly: true });
  assert.equal(again.verdict, "signal");
  assert.equal(again.storyId, founded.storyId);
  assert.equal((await sql`SELECT 1 FROM embeddings WHERE ref_id = ${postId}`).length, 0, "hot_signal posts never write to PostgreSQL embeddings");
});

test("a revised discussion post replaces its old story's heat and removes it when no story matches", async () => {
  const markers = [`Va${T}`, `Vb${T}`, `Vc${T}`];
  markers.forEach((m, i) => VECTORS.set(m, direction(80 + i, [1])));
  const at = new Date(Date.now() - 60_000);
  const first = await groupArticle(await report("revision-first", { title: `Launch ${markers[0]}`, publishedAt: at }));
  const second = await groupArticle(await report("revision-second", { title: `Security issue ${markers[1]}`, publishedAt: at }));
  const material = (marker: string) => ({ sourceId: SIGNAL, url: `https://example.com/sig-${T}-revision`, title: `Discussion ${marker}`, bodyText: `Discussion ${marker}`, bodyStatus: "ok" as const, via: "fetch" as const, publishedAt: at });
  const { articleId } = await upsertMaterial(material(markers[0]!));
  await settleNonEditorial(articleId);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).storyId, first.storyId);
  const participants = async () => {
    const rows = await heatRows(new Date(), [], [first.storyId!, second.storyId!]);
    return [first, second].map((s) => Number(rows.find((r) => Number(r.story_id) === s.storyId)?.participants ?? 0));
  };
  assert.deepEqual(await participants(), [2, 1]);
  assert.equal((await upsertMaterial(material(markers[1]!))).revised, true);
  await settleNonEditorial(articleId);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).storyId, second.storyId);
  assert.deepEqual((await sql`SELECT story_id FROM story_signals WHERE article_id = ${articleId}`).map((r) => Number(r.story_id)), [second.storyId]);
  assert.deepEqual(await participants(), [1, 2]);
  assert.equal((await upsertMaterial(material(markers[2]!))).revised, true);
  await settleNonEditorial(articleId);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).verdict, "signal-unmatched");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${articleId}`).length, 0);
  assert.deepEqual(await participants(), [1, 1]);
});

test("a post revised away from its story is matched again when a report of its new subject arrives", async () => {
  const markers = [`Vr${T}`, `Vs${T}`];
  markers.forEach((m, i) => VECTORS.set(m, direction(95 + i, [1])));
  const at = new Date(Date.now() - 60_000);
  const first = await groupArticle(await report("rematch-first", { title: `Launch ${markers[0]}`, publishedAt: at }));
  const material = (marker: string) => ({ sourceId: SIGNAL, url: `https://example.com/sig-${T}-rematch`, title: `Discussion ${marker}`, bodyText: `Discussion ${marker}`, bodyStatus: "ok" as const, via: "fetch" as const, publishedAt: at });
  const { articleId } = await upsertMaterial(material(markers[0]!));
  await settleNonEditorial(articleId);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).storyId, first.storyId);
  assert.equal((await upsertMaterial(material(markers[1]!))).revised, true);
  await settleNonEditorial(articleId);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).verdict, "signal-unmatched");
  const founded = await groupArticle(await report("rematch-second", { title: `Security issue ${markers[1]}`, publishedAt: at }));
  assert.equal(founded.rematched, 1, "an earlier attachment no longer holds the post back");
  assert.equal((await groupArticle(articleId, { signalOnly: true })).storyId, founded.storyId);
});

test("an earlier no to a fact does not withdraw the attachment to it made since", async () => {
  const [launch, postM] = [`Vn${T}`, `Vp${T}`];
  const shared = `SharedV${T}`;
  VECTORS.set(launch, direction(100, [1]));
  VECTORS.set(postM, direction(100, [0.8, 0.6]));
  const at = new Date(Date.now() - 60_000);
  const { storyId } = await groupArticle(await report("earlier-no", { title: `Launch ${shared} ${launch}`, publishedAt: at }));
  const material = (title: string) => ({ sourceId: SIGNAL, url: `https://example.com/sig-${T}-earlier-no-post`, title, bodyText: title, bodyStatus: "ok" as const, via: "fetch" as const, publishedAt: at });
  const { articleId } = await upsertMaterial(material(`NOPE, first take on ${shared} ${postM}`));
  await settleNonEditorial(articleId);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).verdict, "signal-unmatched");
  const revise = async (title: string) => {
    assert.equal((await upsertMaterial(material(title))).revised, true);
    await settleNonEditorial(articleId);
  };
  await revise(`Second take on ${shared} ${postM}`);
  assert.equal((await groupArticle(articleId, { signalOnly: true, regroup: true })).storyId, storyId);
  await revise(`Third take on ${shared} ${postM}`);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).storyId, storyId);
  assert.deepEqual((await sql`SELECT story_id FROM story_signals WHERE article_id = ${articleId}`).map((r) => Number(r.story_id)), [storyId]);
});

test("a late re-evaluation that finds nothing keeps a post's heat in a story recall can no longer reach", async () => {
  const markers = [`Vl${T}`, `Vm${T}`];
  markers.forEach((m, i) => VECTORS.set(m, direction(90 + i, [1])));
  const reportId = await report("late-first", { title: `Launch ${markers[0]}` });
  const { storyId } = await groupArticle(reportId);
  const material = (marker: string) => ({ sourceId: SIGNAL, url: `https://example.com/sig-${T}-late`, title: `Discussion ${marker}`, bodyText: `Discussion ${marker}`, bodyStatus: "ok" as const, via: "fetch" as const, publishedAt: new Date(Date.now() - 60_000) });
  const { articleId } = await upsertMaterial(material(markers[0]!));
  await settleNonEditorial(articleId);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).storyId, storyId);
  const withdrawn = await report("late-withdrawn", { title: `Launch ${markers[0]} again` });
  assert.equal((await groupArticle(withdrawn)).storyId, storyId);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${withdrawn}`;
  // Move both discovered_at and created_at past the 60d recall window.
  await sql`UPDATE articles SET discovered_at = now() - interval '65 days', created_at = now() - interval '65 days' WHERE id = ${reportId}`;
  activeEditorialIndex.clear();
  assert.equal((await upsertMaterial(material(markers[1]!))).revised, true);
  await settleNonEditorial(articleId);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).verdict, "signal-unmatched");
  assert.deepEqual((await sql`SELECT story_id FROM story_signals WHERE article_id = ${articleId}`).map((r) => Number(r.story_id)), [storyId]);
});

test("history waits behind live work and founds no event; a new source's post from today is news", async () => {
  const old = await report("old", { title: `旧闻 ${T}`, backfill: "first-import", publishedAt: new Date(Date.now() - 30 * 86_400_000) });
  await queueProcessing(old, { step: "analyze" });
  assert.deepEqual([(await job(old))?.name, (await job(old))?.priority], ["content.analyze", -2]);
  assert.equal((await groupArticle(old)).verdict, "historical");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${old}`).length, 0);

  const fresh = await report("fresh", { title: `新闻 ${T}`, backfill: "first-import", publishedAt: new Date(Date.now() - 3_600_000) });
  await queueProcessing(fresh, { step: "analyze" });
  assert.equal((await job(fresh))?.priority, 0);
  assert.notEqual((await groupArticle(fresh)).verdict, "historical");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${fresh}`).length, 1);
});

test("a discussion post that quotes a post not yet collected joins its story when the original arrives", async () => {
  const tweetId = "99000000000007";
  const postIdForFixture = "19000000000007";
  const { articleId: postId } = await upsertMaterial({
    sourceId: SIGNAL, url: `https://x.com/danshipper/status/${postIdForFixture}`, title: `SONNET IS OUT! ${ALONE}`, via: "fetch", publishedAt: new Date(Date.now() - 60_000),
    xPost: { tweetId: postIdForFixture, authorName: "Dan", handle: "danshipper", text: "SONNET IS OUT!", quoted: { authorName: "Anthropic", handle: "AnthropicAI", text: "Introducing", url: `https://x.com/AnthropicAI/status/${tweetId}` } },
  });
  assert.deepEqual(await settleNonEditorial(postId), { group: true });
  assert.equal((await groupArticle(postId, { signalOnly: true })).verdict, "signal-unmatched");

  const first = await groupArticle(await report("quoted-first", { title: `Anthropic 发布 ${TOPIC} Sonnet` }));
  const { articleId: originalId } = await upsertMaterial({
    sourceId: EDITORIAL, url: `https://x.com/AnthropicAI/status/${tweetId}`, title: `Introducing ${TOPIC} Sonnet`, bodyText: "Introducing.", bodyStatus: "ok",
    via: "fetch", publishedAt: new Date(Date.now() - 60_000), xPost: { tweetId, authorName: "Anthropic", handle: "AnthropicAI", text: `Introducing ${TOPIC} Sonnet` },
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
            VALUES (${originalId}, 1, 'rule', 'pass', 'ai-models', ${`Anthropic 发布 ${TOPIC} Sonnet`}, '摘要', 80, false, ${sql.json({ fact: { title: "Sonnet" } })})`;
  const joined = await groupArticle(originalId);
  assert.equal(joined.verdict, "same-fact");
  assert.equal(joined.storyId, first.storyId);
  assert.equal(joined.reclaimed, 1);
  assert.equal((await job(postId))?.data.signalOnly, true);

  const again = await groupArticle(postId, { signalOnly: true });
  assert.deepEqual([again.verdict, again.storyId], ["signal-native", first.storyId]);
});

test("a post from earlier in the heat window is grouped again when a report founds its fact; one past the window is not", async () => {
  const m = `Hw${T}`;
  VECTORS.set(m, direction(10, [1]));
  const recent = await post("hw-recent", `Unconfirmed report of a flaw ${m}`, 20);
  const old = await post("hw-old", `An older word on the flaw ${m}`, 50);
  for (const id of [recent, old]) assert.equal((await groupArticle(id, { signalOnly: true })).verdict, "signal-unmatched");

  const founded = await groupArticle(await report("hw", { title: `Flaw disclosed ${m}` }));
  assert.deepEqual([founded.verdict, founded.rematched], ["new-story", 1]);
  assert.equal((await job(recent))?.data.signalOnly, true);
  assert.equal(await job(old), null, "it no longer counts for heat");
});

test("a report joining a fact upgrades evidenceVersion and wakes earlier waiting posts (fixing permanent ban)", async () => {
  const [first, second, reaction] = [`Ja${T}`, `Jb${T}`, `Jp${T}`];
  const shared = `JoinBrand${T}`;
  VECTORS.set(first, direction(20, [1, 0]));
  VECTORS.set(second, direction(20, [0.9, 0.436]));
  VECTORS.set(reaction, direction(20, [0.6, 0.8]));
  // Found first report so pre-filter passes for `shared` and reaction stores its 256d vector (cos 0.60 < 0.735 -> unmatched).
  const founded = await groupArticle(await report("join-1", { title: `${shared} Launch ${first}` }));
  const postId = await post("join", `${shared} Reaction ${reaction}`, 1);
  assert.equal((await groupArticle(postId, { signalOnly: true })).verdict, "signal-unmatched");

  // Second report merges into the fact (cos 0.90), raising centroid cosine with reaction above 0.735 and advancing evidenceVersion!
  const joined = await groupArticle(await report("join-2", { title: `${shared} Launch in detail ${second}` }));
  assert.deepEqual([joined.verdict, joined.storyId, joined.rematched], ["same-fact", founded.storyId, 1]);

  const again = await groupArticle(postId, { signalOnly: true });
  assert.deepEqual([again.verdict, again.storyId], ["signal", founded.storyId]);
});

test("a fact the judge said a post is not about is not offered again at the same evidenceVersion when another fact wakes it", async () => {
  const [elsewhere, here, take] = [`Na${T}`, `Nb${T}`, `Np${T}`];
  const shared = `AnsBrand${T}`;
  VECTORS.set(elsewhere, direction(50, [1, 0]));
  VECTORS.set(take, direction(50, [0.8, 0.6]));
  VECTORS.set(here, direction(50, [0.342, 0.94]));
  await groupArticle(await report("answered-1", { title: `${shared} OTHER launch ${elsewhere}` }));
  const takeId = await post("answered", `${shared} take ${take}`, 1);
  assert.equal((await groupArticle(takeId, { signalOnly: true })).verdict, "signal-unmatched", "the judge said no to the first fact");

  const founded = await groupArticle(await report("answered-2", { title: `${shared} Launch ${here}` }));
  assert.deepEqual([founded.verdict, founded.rematched], ["new-story", 1]);
  const again = await groupArticle(takeId, { signalOnly: true });
  assert.deepEqual([again.verdict, again.storyId, shownCandidates.length], ["signal", founded.storyId, 1], "only the new fact went to the judge");
});

test("an editor's regroup asks the judge again about a fact it said no to; grouping on its own does not; Singleflight deduplicates concurrent calls", async () => {
  const [factM, take] = [`Ra${T}`, `Rp${T}`];
  const shared = `RegroupBrand${T}`;
  VECTORS.set(factM, direction(70, [1, 0]));
  VECTORS.set(take, direction(70, [0.8, 0.6]));
  const launch = await groupArticle(await report("regroup-fact", { title: `${shared} OTHER launch ${factM}` }));
  const takeId = await post("regroup-take", `${shared} take ${take}`, 1);
  const offered = async () => (await sql<{ candidates: Array<{ id: number }> }[]>`
    SELECT candidates FROM grouping_decisions WHERE article_id = ${takeId} ORDER BY id DESC LIMIT 1`)[0]!.candidates.map((c) => c.id);

  // Concurrent groupArticle calls on the same hot_signal post coalesce via in-memory Singleflight (1 judgement, 0 ReceiptBusyError).
  const before = postJudgements;
  const [r1, r2] = await Promise.all([
    groupArticle(takeId, { signalOnly: true }),
    groupArticle(takeId, { signalOnly: true }),
  ]);
  assert.equal(r1.verdict, "signal-unmatched");
  assert.equal(r2.verdict, "signal-unmatched");
  assert.equal(postJudgements - before, 1, "Singleflight prevents duplicate LLM calls and ReceiptBusyError");
  assert.deepEqual(await offered(), [launch.factId], "the judge said no to the launch");

  // Grouping again on its own skips unchanged evidenceVersion.
  assert.equal((await groupArticle(takeId, { signalOnly: true })).verdict, "signal-unmatched");
  assert.deepEqual(await offered(), [], "grouped again on its own, unchanged fact is not asked again");

  // Editor regroup clears evaluatedVersions and offers the launch again.
  await requestRegroup(takeId, `regroup-${T}`);
  const [queued] = await sql<{ data: { regroup?: boolean } }[]>`SELECT data FROM pgboss.job WHERE singleton_key = ${`manual:group:${takeId}:regroup-${T}`}`;
  assert.equal(queued?.data.regroup, true);
  assert.equal((await groupArticle(takeId, { signalOnly: true, regroup: queued!.data.regroup })).verdict, "signal-unmatched");
  assert.deepEqual(await offered(), [launch.factId], "the editor's regroup offers the launch again");
});

test("a batched signal with an unresolved unknown receipt refuses to re-bill in a reshuffled batch", async () => {
  const [rMark, pMark] = [`UkR${T}`, `UkP${T}`];
  const shared = `UnknownGuard${T}`;
  VECTORS.set(rMark, direction(110, [1, 0]));
  VECTORS.set(pMark, direction(110, [0.8, 0.6]));
  await groupArticle(await report("uk-root", { title: `${shared} Launch ${rMark}` }));
  const postId = await post("uk-post", `${shared} reaction ${pMark}`, 1);

  const [unknownReceipt] = await sql<{ id: number }[]>`
    INSERT INTO receipts (logical_key, service, model, purpose, subject, status, request)
    VALUES (${`unknown-guard-${T}`}, 'deepseek', 'deepseek-flash', 'signal_gray', ${`signal-batch:${postId}x2`}, 'unknown', '{}'::jsonb)
    RETURNING id`;
  await sql`UPDATE articles SET grouping_status = 'pending', grouping_receipt_id = ${unknownReceipt!.id} WHERE id = ${postId}`;

  const before = postJudgements;
  await assert.rejects(groupSignal(postId, { embedWaitMs: 0, llmWaitMs: 0 }), (err: unknown) =>
    err instanceof ReceiptUnknownError && err.receiptId === Number(unknownReceipt!.id));
  assert.equal(postJudgements, before, "must never re-bill while prior batch receipt is still unknown");
});

test("cold-start restart hydrates 48h unmatched waiting signals from DB so finishRematch still wakes them", async () => {
  const shared = `ColdRestart${T}`;
  // Use a separate vector so the new report cannot join a fact from an earlier test.
  VECTORS.set(shared, direction(190, [1]));
  const postId = await post("cold-post", `${shared} benchmark architecture details`, 1);
  assert.equal((await groupArticle(postId, { signalOnly: true })).verdict, "signal-unmatched");

  // Simulate worker restart / blue-green cutover wiping in-memory SignalWaitingRing.
  signalWaitingRing.clear();
  assert.equal(signalWaitingRing.size, 0);

  // Use deferRematch=true so we exercise finishRematch directly right after cold restart.
  const title = `${shared} benchmark architecture release`;
  const reportId = await report("cold-report", { title });
  const founded = await groupArticle(reportId, { deferRematch: true });
  assert.equal(founded.verdict, "new-story");
  assert.equal(await job(postId), null);
  const rematch = await finishRematch({
    articleId: reportId,
    factId: founded.factId!,
    storyId: founded.storyId!,
    evidenceVersion: 1,
    text: title,
  });
  assert.deepEqual(rematch, { rematched: 1 }, "DB cold-hydration must wake the matching waiting post after restart");
  assert.equal((await job(postId))?.data.signalOnly, true);
});

/** A worker restart: both in-memory structures start empty and reload from the database. */
async function restart() {
  signalWaitingRing.clear();
  activeEditorialIndex.clear();
}

test("a post grouped again right after a restart is not asked again about a fact it was judged against", async () => {
  const [factM, grayM] = [`RgF${T}`, `RgG${T}`];
  const shared = `RestartGroup${T}`;
  VECTORS.set(factM, direction(140, [1, 0]));
  VECTORS.set(grayM, direction(140, [0.8, 0.6]));
  await groupArticle(await report("rg-fact", { title: `${shared} quartz meadow release ${factM}` }));
  const gray = await post("rg-gray", `NOPE ${shared} quartz meadow details ${grayM}`, 1);
  assert.equal((await groupArticle(gray, { signalOnly: true })).verdict, "signal-unmatched");

  await restart();
  const before = postJudgements;
  assert.equal((await groupArticle(gray, { signalOnly: true })).verdict, "signal-unmatched");
  assert.equal(postJudgements, before, "no paid judgement before any rematch has run");
  const [last] = await sql<{ candidates: unknown[] }[]>`SELECT candidates FROM grouping_decisions WHERE article_id = ${gray} ORDER BY id DESC LIMIT 1`;
  assert.deepEqual(last?.candidates, []);
});

test("a restart does not wake a post the judge said no to for a fact that gained no new source since", async () => {
  const [factM, sameM, grayM] = [`RsF${T}`, `RsS${T}`, `RsG${T}`];
  const shared = `RestartSame${T}`;
  VECTORS.set(factM, direction(200, [1, 0]));
  VECTORS.set(sameM, direction(200, [0.95, 0.312]));
  VECTORS.set(grayM, direction(200, [0.8, 0.6]));
  const founded = await groupArticle(await report("rs-fact", { title: `${shared} orbit telemetry release ${factM}` }));
  const gray = await post("rs-gray", `NOPE ${shared} orbit telemetry details ${grayM}`, 1);
  assert.equal((await groupArticle(gray, { signalOnly: true })).verdict, "signal-unmatched");
  const [offered] = await sql<{ candidates: Array<{ id: number }> }[]>`SELECT candidates FROM grouping_decisions WHERE article_id = ${gray} ORDER BY id DESC LIMIT 1`;
  assert.deepEqual(offered?.candidates.map((c) => c.id), [founded.factId], "the judge was asked about the fact");

  await restart();
  // A second report from the same source joins the fact: its evidenceVersion stays the same.
  const joined = await groupArticle(await report("rs-same", { title: `${shared} orbit telemetry release notes ${sameM}` }));
  assert.deepEqual([joined.verdict, joined.factId, joined.rematched], ["same-fact", founded.factId, 0]);
  assert.equal(await job(gray), null);
});

test("after a restart a post woken by a new fact is not asked again about a fact it was judged against", async () => {
  const [elsewhere, here, take] = [`RnA${T}`, `RnB${T}`, `RnP${T}`];
  const shared = `RestartAsk${T}`;
  VECTORS.set(elsewhere, direction(245, [1, 0]));
  VECTORS.set(take, direction(245, [0.8, 0.6]));
  VECTORS.set(here, direction(245, [0.342, 0.94]));
  await groupArticle(await report("rn-1", { title: `${shared} OTHER launch ${elsewhere}` }));
  const takeId = await post("rn-take", `${shared} take ${take}`, 1);
  assert.equal((await groupArticle(takeId, { signalOnly: true })).verdict, "signal-unmatched", "the judge said no to the first fact");

  await restart();
  const founded = await groupArticle(await report("rn-2", { title: `${shared} Launch ${here}` }));
  assert.deepEqual([founded.verdict, founded.rematched], ["new-story", 1]);
  const again = await groupArticle(takeId, { signalOnly: true });
  assert.deepEqual([again.verdict, again.storyId, shownCandidates.length], ["signal", founded.storyId, 1], "only the new fact went to the judge");
});

test("after a restart a report from a new source joining the fact still wakes a post the judge said no to", async () => {
  const [factM, joinM, grayM] = [`RjF${T}`, `RjJ${T}`, `RjG${T}`];
  const shared = `RestartJoin${T}`;
  VECTORS.set(factM, direction(215, [1, 0]));
  VECTORS.set(joinM, direction(215, [0.95, 0.312]));
  VECTORS.set(grayM, direction(215, [0.8, 0.6]));
  const founded = await groupArticle(await report("rj-fact", { title: `${shared} glacier routing release ${factM}` }));
  const gray = await post("rj-gray", `NOPE ${shared} glacier routing details ${grayM}`, 1);
  assert.equal((await groupArticle(gray, { signalOnly: true })).verdict, "signal-unmatched");

  await restart();
  const joined = await groupArticle(await report("rj-join", { title: `${shared} glacier routing release notes ${joinM}`, sourceId: EDITORIAL_2 }));
  assert.deepEqual([joined.verdict, joined.factId, joined.rematched], ["same-fact", founded.factId, 1]);
  assert.equal((await job(gray))?.data.signalOnly, true);
});

test("a restart keeps the limit of three paid judgements when a report from a new source joins the fact", async () => {
  const [factM, joinM] = [`RcF${T}`, `RcJ${T}`];
  const shared = `RestartCap${T}`;
  VECTORS.set(factM, direction(230, [1, 0]));
  VECTORS.set(joinM, direction(230, [0.95, 0.312]));
  const founded = await groupArticle(await report("rc-fact", { title: `${shared} lantern harvest release ${factM}` }));
  const judged = async (suffix: string, times: number) => {
    const id = await post(suffix, `${shared} lantern harvest details ${suffix}`, 1);
    for (let i = 0; i < times; i++) {
      const [receipt] = await sql<{ id: number }[]>`
        INSERT INTO receipts (logical_key, service, model, purpose, subject, status, request)
        VALUES (${`${T}-${suffix}-${i}`}, 'deepseek', 'deepseek-flash', 'signal_gray', ${`article:${id}`}, 'completed', '{}'::jsonb) RETURNING id`;
      await sql`INSERT INTO grouping_decisions (article_id, verdict, candidates, receipt_id)
                VALUES (${id}, 'signal-unmatched', ${sql.json([{ id: founded.factId!, score: 0.8, relation: "UNRELATED", confidence: 0.95 }])}, ${receipt!.id})`;
    }
    return id;
  };
  const capped = await judged("rc-capped", 3);
  const open = await judged("rc-open", 2);

  await restart();
  const joined = await groupArticle(await report("rc-join", { title: `${shared} lantern harvest release notes ${joinM}`, sourceId: EDITORIAL_2 }));
  assert.deepEqual([joined.verdict, joined.factId, joined.rematched], ["same-fact", founded.factId, 1]);
  assert.equal(await job(capped), null, "three paid judgements already spent");
  assert.equal((await job(open))?.data.signalOnly, true);
});

test("after a restart a source whose earlier report was withdrawn counts as new again when it rejoins", async () => {
  const [factM, firstM, againM, grayM] = [`RwF${T}`, `RwO${T}`, `RwA${T}`, `RwG${T}`];
  const shared = `RestartWithdrawn${T}`;
  VECTORS.set(factM, direction(175, [1, 0]));
  VECTORS.set(firstM, direction(175, [0.95, 0.312]));
  VECTORS.set(againM, direction(175, [0.96, 0.28]));
  VECTORS.set(grayM, direction(175, [0.8, 0.6]));
  const founded = await groupArticle(await report("rw-fact", { title: `${shared} copper lagoon release ${factM}` }));
  const first = await report("rw-first", { title: `${shared} copper lagoon release notes ${firstM}`, sourceId: EDITORIAL_2 });
  assert.equal((await groupArticle(first)).factId, founded.factId);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${first}`;
  await restart();
  const gray = await post("rw-gray", `NOPE ${shared} copper lagoon details ${grayM}`, 1);
  assert.equal((await groupArticle(gray, { signalOnly: true })).verdict, "signal-unmatched");

  await restart();
  const again = await groupArticle(await report("rw-again", { title: `${shared} copper lagoon release notes update ${againM}`, sourceId: EDITORIAL_2 }));
  assert.deepEqual([again.verdict, again.factId, again.rematched], ["same-fact", founded.factId, 1]);
  assert.equal((await job(gray))?.data.signalOnly, true);
});

test("a multi-post signal batch rejects an LLM target belonging only to another post in the same batch", async () => {
  const [f1, f2, p1, p2] = [`BpF1${T}`, `BpF2${T}`, `BpP1${T}`, `BpP2${T}`];
  const b1 = `BatchAlpha${T}`;
  const b2 = `BatchBeta${T}`;
  VECTORS.set(f1, direction(130, [1, 0]));
  VECTORS.set(p1, direction(130, [0.8, 0.6]));
  VECTORS.set(f2, direction(160, [1, 0]));
  VECTORS.set(p2, direction(160, [0.8, 0.6]));
  const s1 = await groupArticle(await report("bp-f1", { title: `${b1} Launch ${f1}` }));
  const s2 = await groupArticle(await report("bp-f2", { title: `${b2} Launch ${f2}` }));
  const post1 = await post("bp-p1", `${b1} commentary ${p1}`, 1);
  const post2 = await post("bp-p2", `${b2} commentary ${p2}`, 1);

  crossPostHijackTarget = true;
  try {
    const [r1, r2] = await Promise.all([
      groupSignal(post1, { embedWaitMs: 25, llmWaitMs: 50 }),
      groupSignal(post2, { embedWaitMs: 25, llmWaitMs: 50 }),
    ]);
    const [firstId, secondId] = [post1, post2].sort();
    const firstRes = firstId === post1 ? r1 : r2;
    const secondRes = secondId === post1 ? r1 : r2;
    const secondStory = secondId === post1 ? s1.storyId : s2.storyId;
    assert.equal(firstRes.verdict, "signal-unmatched", "post P1 must reject foreign candidate IDs from another post in the same batch");
    assert.deepEqual([secondRes.verdict, secondRes.storyId], ["signal", secondStory]);
  } finally {
    crossPostHijackTarget = false;
  }
});

test("non-editorial sources never insert publications or emit lists/articleChanged cache notifications (including legacy rows)", async () => {
  const isolated = `test-sig-iso-${T}`;
  const past = new Date(Date.now() - 60_000);
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
    VALUES (${isolated}, 'Test isolated', 'rss', 'T2', 'isolated', '2100-01-01')`;
  const scopes: string[] = [];
  const stopListen = await listenPublicCache((scope) => { scopes.push(scope); });
  try {
    // 1. Fresh hot_signal and isolated articles: ingest, settle, publish, revise, and presentation update
    // must never insert into publications or emit any cache invalidation.
    for (const [mode, sourceId] of [["hot_signal", SIGNAL], ["isolated", isolated]] as const) {
      const url = `https://example.com/sig-${T}-no-pub-${mode}`;
      const { articleId } = await upsertMaterial({
        sourceId, url, title: `Initial ${mode} ${T}`, bodyText: "Body v1", bodyHtml: "<p>Body v1</p>", bodyStatus: "ok", via: "fetch", publishedAt: past,
      });
      await settleNonEditorial(articleId);
      assert.equal(await publishArticle(articleId), null, `fresh ${mode} must not insert into publications`);
      await upsertMaterial({
        sourceId, url, title: `Revised ${mode} ${T}`, bodyText: "Body v2", bodyHtml: "<p>Body v2</p>", bodyStatus: "ok", via: "fetch", publishedAt: past,
      });
      await sql.begin((tx) => updatePresentation(tx, articleId, { html: "<p>Body v2 formatted</p>" }));
      await settleNonEditorial(articleId);
      assert.equal((await sql`SELECT 1 FROM publications WHERE article_id = ${articleId}`).length, 0, `${mode} must keep 0 publications rows`);
    }

    // 2. Pre-existing legacy hot_signal row in publications (eligible=false): revise, presentation update,
    // and settle must not emit lists or articleChanged cache invalidations.
    const legacyUrl = `https://example.com/sig-${T}-legacy-hs`;
    const { articleId: legacyId } = await upsertMaterial({
      sourceId: SIGNAL, url: legacyUrl, title: `Legacy hot signal ${T}`, bodyText: "Legacy v1", bodyHtml: "<p>Legacy v1</p>", bodyStatus: "ok", via: "fetch", publishedAt: past,
    });
    await sql`INSERT INTO publications (article_id, revision, visibility, eligible, selected, selection_candidate, title, source_id, channel, first_party, url, discovered_at, timeline_at, backfill, body_mode, suppress_original, syndicate, indexable, search_text, sort_at)
      VALUES (${legacyId}, 1, 'public', false, false, false, 'Legacy hot signal', ${SIGNAL}, 'news', false, ${legacyUrl}, ${past}, ${past}, false, 'summary', false, false, false, 'legacy', ${past})`;
    await upsertMaterial({
      sourceId: SIGNAL, url: legacyUrl, title: `Legacy hot signal revised ${T}`, bodyText: "Legacy v2", bodyHtml: "<p>Legacy v2</p>", bodyStatus: "ok", via: "fetch", publishedAt: past,
    });
    await sql.begin((tx) => updatePresentation(tx, legacyId, { html: "<p>Legacy v2 formatted</p>" }));
    await settleNonEditorial(legacyId);

    // 3. Ineligible (rejected) brand-new editorial article must not invalidate lists either.
    const { articleId: rejectedId } = await upsertMaterial({
      sourceId: EDITORIAL, url: `https://example.com/sig-${T}-rejected`, title: `Rejected ${T}`, bodyText: "Not AI", bodyStatus: "ok", via: "fetch", publishedAt: past,
    });
    await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
      VALUES (${rejectedId}, 1, 'rule', 'block', NULL, '不相关', '摘要', 10, false)`;
    await publishArticle(rejectedId);

    // 4. An eligible public editorial article DOES emit "lists". Because PG NOTIFY is strictly FIFO,
    // waiting for this single sentinel proves none of steps 1–3 emitted any cache notification.
    const edId = await report("emits-lists", { title: `Eligible editorial ${T}`, publishedAt: past });
    await pollFor(() => scopes.length > 0, `eligible editorial publish (${edId}) emits lists`);
    assert.deepEqual(scopes, ["lists"], `only the eligible editorial publish should emit a cache notification, got: ${scopes.join(", ")}`);

    // 5. Withdrawing a publication-less hot_signal post via editorial_overrides still excludes it from story heat.
    const m = `Wd${T}`;
    VECTORS.set(m, direction(190, [1]));
    const founded = await groupArticle(await report("wd-story", { title: `Withdraw heat ${m}`, publishedAt: past }));
    const hsId = await post("wd-post", `Discussion ${m}`, 1);
    assert.equal((await groupArticle(hsId, { signalOnly: true })).storyId, founded.storyId);
    assert.equal((await sql`SELECT 1 FROM publications WHERE article_id = ${hsId}`).length, 0);
    const beforeRows = await heatRows(new Date(), [], [founded.storyId!]);
    assert.equal(Number(beforeRows[0]?.participants ?? 0), 2);
    await sql`INSERT INTO editorial_overrides (article_id, visibility, reason, version, updated_by)
      VALUES (${hsId}, 'withdrawn', 'test withdraw', 1, 'test')`;
    const afterRows = await heatRows(new Date(), [], [founded.storyId!]);
    assert.equal(Number(afterRows[0]?.participants ?? 0), 1, "withdrawn override must exclude publication-less hot_signal from heat");
  } finally {
    await stopListen();
  }
});
