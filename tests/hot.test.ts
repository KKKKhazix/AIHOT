// Heat is counted from the evidence as it stands: a withdrawn report no longer counts and a source
// counts in its current role; participants are independent actors (one company's channels are one,
// every Hacker News author is one); the change compares with the earlier time's full 48-hour window,
// and a source added since then is left out of the comparison.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { setCacheNotifyConnectedForTest } from "@aihot/backend/lib/cache-notify";
import { computeHotRanking, heatRows, saveHeatSamples, snapshotHeat, type HotEntry } from "@aihot/backend/events/hot";
import { loadHotStrip, nextHeatDeadline, rankingParticipants } from "@aihot/backend/publication/hot";
import { loadHot, loadStoryDetail, v1HotTopics } from "@aihot/backend/publication/stories";
import { buildApp } from "../apps/api/src/app.ts";

const T = `hot-${tag()}`;
const AT = new Date("2099-03-01T12:00:00Z");
const H = 3600_000;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

after(async () => {
  await app?.close();
  await closeDb();
});

async function source(key: string, opts: { mode?: string; owner?: string; createdAt?: Date } = {}) {
  const id = `${T}-${key}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, owner_entity_id, created_at, next_fetch_at)
            VALUES (${id}, ${id}, 'rss', 'T2', ${opts.mode ?? "editorial"}, ${opts.owner ?? null}, ${opts.createdAt ?? new Date("2099-01-01")}, '2100-01-01')`;
  return id;
}

let n = 0;
async function signal(story: number, sourceId: string, hoursBeforeOrAt: number | Date, opts: { author?: string; kind?: string; withdrawn?: boolean; role?: string | null; composite?: boolean; standalone?: boolean } = {}) {
  n += 1;
  const id = `${T}-a${n}`;
  const at = hoursBeforeOrAt instanceof Date ? hoursBeforeOrAt : new Date(AT.getTime() - hoursBeforeOrAt * H);
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, author, discovered_at, timeline_at)
            VALUES (${id}, ${sourceId}, ${id}, ${`https://example.org/${id}`}, ${id}, ${opts.author ?? null}, ${at}, ${at})`;
  const [analysis] = await sql`INSERT INTO analyses (article_id,input_revision,origin,output)
    VALUES (${id},1,'rule',${sql.json({scope:opts.composite ? 'composite' : 'single'})}) RETURNING id`;
  await sql`INSERT INTO publications (article_id, analysis_id, revision, visibility, eligible, selected, title, source_id, channel, first_party, url, discovered_at, timeline_at, body_mode, sort_at)
    VALUES (${id}, ${analysis!.id}, 1, ${opts.withdrawn ? 'withdrawn' : 'public'}, true, false, ${id}, ${sourceId}, 'news', false, ${`https://example.org/${id}`}, ${at}, ${at}, 'summary', ${at})`;
  if (opts.role !== null) {
    const [f] = await sql`INSERT INTO facts (public_id,story_id,title) VALUES (${id},${story},${id}) RETURNING id`;
    await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${f!.id},${id},${opts.role ?? 'report'})`;
  }
  if (opts.standalone) await sql`INSERT INTO grouping_overrides (article_id,mode,reason) VALUES (${id},'standalone','Reviewed independent roundup')`;
  // The stored key and kind are what the grouping wrote at the time; heat reads the current ones.
  await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
            VALUES (${story}, ${id}, ${`source:${sourceId}`}, ${sourceId}, ${opts.kind ?? "editorial"}, ${at})`;
  return id;
}

async function story() {
  const [s] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, ${T}) RETURNING id`;
  return s!.id;
}
const rowOf = async (id: number, at = AT) => (await heatRows(at)).find((r) => Number(r.story_id) === id);

test("editorial heat follows factual membership; signal-only evidence survives without a fact", async () => {
  const s = await story();
  const report = await signal(s, await source('member'), 1);
  await signal(s, await source('mention'), 1, {role:'mention'});
  await signal(s, await source('orphan'), 1, {role:null});
  await signal(s, await source('composite'), 1, {composite:true});
  await signal(s, await source('signal-only', {mode:'hot_signal'}), 1, {role:null,kind:'signal'});
  await signal(s, await source('independent-signal', {mode:'hot_signal'}), 1, {role:null,kind:'signal',standalone:true});
  await signal(s, await source('independent-report'), 1, {standalone:true});
  const before = await rowOf(s);
  assert.deepEqual([Number(before?.participants),Number(before?.editorial_participants),Number(before?.signal_participants)],[2,1,1]);
  const moved = await story();
  await sql`UPDATE facts SET story_id=${moved} WHERE id IN (SELECT fact_id FROM fact_articles WHERE article_id=${report})`;
  const after = await rowOf(s);
  assert.deepEqual([Number(after?.participants),Number(after?.editorial_participants),Number(after?.signal_participants)],[1,0,1]);
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id=${s}`).length,7,'stale evidence is retained for audit');
});

test("withdrawn reports and changed roles are counted as they stand now", async () => {
  const s = await story();
  await signal(s, await source("a"), 1);
  await signal(s, await source("b"), 1, { withdrawn: true });
  await signal(s, await source("c", { mode: "hot_signal" }), 1, { kind: "editorial" }); // since demoted
  await signal(s, await source("d", { mode: "isolated" }), 1);
  const r = await rowOf(s);
  assert.equal(Number(r?.participants), 2, "a and c; the withdrawn report and the isolated source are out");
  assert.equal(Number(r?.editorial_participants), 1);
  assert.equal(Number(r?.signal_participants), 1);
});

test("one company's channels are one participant; every community author is one", async () => {
  const s = await story();
  await signal(s, await source("owner-x", { owner: `acme-${T}` }), 2);
  await signal(s, await source("owner-y", { owner: `acme-${T}` }), 2);
  // The real community feeds are named in the code; a test source stands for none of them, so here the
  // authors of one ordinary feed stay one participant.
  const feed = await source("feed");
  await signal(s, feed, 2, { author: "alice" });
  await signal(s, feed, 2, { author: "bob" });
  const r = await rowOf(s);
  assert.equal(Number(r?.participants), 2);
});

test("publisher attribution repairs participant identity without rewriting stored evidence", async () => {
  const s = await story();
  const publisher = await source('verified-publisher', {owner:`publisher-${T}`});
  const discovery = await source('aggregator');
  await signal(s, publisher, 2);
  const corrected = await signal(s, discovery, 1);
  assert.equal(Number((await rowOf(s))?.participants),2);
  await sql`UPDATE articles SET source_id=${publisher} WHERE id=${corrected}`;
  assert.equal(Number((await rowOf(s))?.participants),1,'the same publisher is one participant after provenance repair');
  assert.equal((await sql`SELECT source_id FROM story_signals WHERE article_id=${corrected}`)[0]!.source_id,discovery,'the original evidence remains auditable');
});

test("the change compares with the earlier time's full 48-hour window, without sources added since", async () => {
  const s = await story();
  await signal(s, await source("now-1"), 1);
  await signal(s, await source("now-2"), 1);
  // Seen 50 hours ago only: outside the current window, inside the one six hours earlier.
  await signal(s, await source("old"), 50);
  const r = await rowOf(s);
  assert.equal(Number(r?.participants), 2);
  assert.ok(Number(r?.heat_prev) > 0, "the earlier window keeps its first six hours");

  const t = await story();
  const steady = await source("steady");
  await signal(t, steady, 2);
  await signal(t, steady, 8);
  await signal(t, await source("added", { createdAt: new Date(AT.getTime() - 3 * H) }), 1);
  const u = await rowOf(t);
  assert.equal(Number(u?.participants), 2);
  assert.equal(Number(u?.uncomparable), 1, "the source added three hours ago is left out of the change");
  assert.ok(Number(u?.heat_obs) < Number(u?.heat));
});

// Snapshot batching must keep incomplete-hour repair, upsert idempotency and corrected cohort
// counts.
test("hourly snapshots are idempotent and repair an incomplete hour after collection catches up", async () => {
  const s = await story();
  const src = await source("snapshot");
  await signal(s, src, 2);
  await snapshotHeat(AT);
  assert.equal((await sql`SELECT complete FROM story_heat_hourly WHERE story_id = ${s} AND hour = ${AT}`)[0]!.complete, false);
  await sql`UPDATE sources SET last_ok_at = ${new Date(+AT + H)} WHERE id = ${src}`;
  await snapshotHeat(new Date(+AT + H));
  await snapshotHeat(new Date(+AT + H));
  const rows = await sql`SELECT hour, complete, participants FROM story_heat_hourly WHERE story_id = ${s} ORDER BY hour`;
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r.complete && r.participants === 1));
});

test("an hour taken again updates the cohort after a source changes role", async () => {
  const s = await story();
  const src = await source("cohort");
  const id = await signal(s, src, 2);
  const hour = new Date(Math.floor(Date.now() / H) * H);
  await sql`UPDATE story_signals SET observed_at = ${new Date(+hour - H)} WHERE article_id = ${id}`;
  await sql`UPDATE sources SET created_at = '2020-01-01', last_ok_at = ${new Date()} WHERE id = ${src}`;
  await snapshotHeat(hour);
  await sql`UPDATE sources SET participation_mode = 'hot_signal' WHERE id = ${src}`;
  await snapshotHeat(hour);
  const rows = await sql`SELECT participants, cohort FROM story_heat_hourly WHERE story_id = ${s}`;
  assert.ok(rows.length > 0);
  assert.ok(rows.every(r => r.participants === 1 && r.cohort === 0));
});

test("hot cards send a Unicode-safe excerpt while the event keeps its complete public text", async () => {
  const at = new Date(Date.now() - 120_000);
  const intro = "摘要".repeat(238) + "🤖".repeat(4);
  const full = intro + "仅在详情显示".repeat(300);
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES ('hot-card','Hot card','rss','T1','editorial','2100-01-01')`;
  const [s] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories(public_id,title,summary)
    VALUES (${randomUUID()},'Hot card',${full}) RETURNING id,public_id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts(public_id,story_id,title)
    VALUES (${randomUUID()},${s!.id},'Hot card') RETURNING id`;
  await sql`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at)
    VALUES ('hot-card','hot-card','hot-card','https://example.org/hot-card','Hot card',${at},${at})`;
  await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES (${fact!.id},'hot-card','report')`;
  await sql`INSERT INTO publications(article_id,source_id,title,summary,url,timeline_at,discovered_at,sort_at,body_mode,eligible,channel,story_id,fact_id)
    VALUES ('hot-card','hot-card','Hot card',${full},'https://example.org/hot-card',${at},${at},${at},'summary',true,'news',${s!.id},${fact!.id})`;
  const entry: HotEntry = { rank: 1, storyId: s!.id, storyPublicId: s!.public_id, title: "Hot card", heat: 10, trend: "flat", trendPct: 0, badges: [], participantCount: 0, sourceCount: 1, signalCount: 0, reportCount: 1, sourceNames: ["Hot card"], latestAt: at.toISOString(), firstReportAt: at.toISOString(), representativeItemId: "hot-card", representativeUrl: "https://example.org/hot-card", representativeSource: "Hot card", participants: [] };
  await sql`INSERT INTO hot_rankings(computed_at,rule_version,entries,published) VALUES (${at},'test',${sql.json([entry] as never)},true)`;
  assert.equal((await loadHot()).entries[0]!.summary, intro + "…");
  assert.equal((await loadStoryDetail(s!.id))!.summary, full, "the event remains the full reading surface");
  await sql`UPDATE stories SET summary='短摘要' WHERE id=${s!.id}`;
  await sql`UPDATE publications SET summary='短摘要' WHERE article_id='hot-card'`;
  assert.equal((await loadHot()).entries[0]!.summary, "短摘要");
});

test("hot covers follow current visibility and full-text rights within one ranking", async () => {
  const src = "cover-scope";
  const at = new Date(Date.now() - 90_000);
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES (${src},${src},'rss','T1','editorial','2100-01-01')`;
  const [s] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories (public_id,title)
    VALUES (${randomUUID()},'封面范围') RETURNING id,public_id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id,story_id,title)
    VALUES (${randomUUID()},${s!.id},'封面范围') RETURNING id`;
  for (const [id, image] of [["cover-representative", null], ["cover-primary", "primary"], ["cover-fallback", "fallback"]] as const) {
    await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,timeline_at,media)
      VALUES (${id},${src},${id},${"https://example.org/" + id},${id},${at},${at},
        ${sql.json(image ? [{ kind: "image", url: "https://example.org/" + image + ".png", width: 800, height: 450 }] : [])})`;
    await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${fact!.id},${id},'report')`;
    await sql`INSERT INTO publications (article_id,source_id,title,url,timeline_at,discovered_at,sort_at,body_mode,eligible,channel,story_id,fact_id,score)
      VALUES (${id},${src},${id},${"https://example.org/" + id},${at},${at},${at},${image ? "full" : "summary"},true,'news',${s!.id},${fact!.id},${image === "primary" ? 90 : 80})`;
  }
  const entry: HotEntry = { rank: 1, storyId: s!.id, storyPublicId: s!.public_id, title: "封面范围", heat: 10, trend: "flat", trendPct: 0, badges: [],
    participantCount: 2, sourceCount: 1, signalCount: 0, reportCount: 3, sourceNames: [src], latestAt: at.toISOString(), firstReportAt: at.toISOString(),
    representativeItemId: "cover-representative", representativeUrl: "https://example.org/cover-representative", representativeSource: src, participants: [] };
  await sql`INSERT INTO hot_rankings (computed_at,rule_version,entries,published)
    VALUES (${at},'test',${sql.json([entry] as never)},true)`;
  const cover = async () => {
    const hot = await loadHot();
    assert.equal(hot.entries.length, 1, "the public representative keeps the story on the same ranking");
    const url = hot.entries[0]!.cover?.url;
    return url ? new URL(url, "http://localhost").searchParams.get("u") : null;
  };
  assert.equal(await cover(), "https://example.org/primary.png");
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = 'cover-primary'`;
  assert.equal(await cover(), "https://example.org/fallback.png", "a withdrawn secondary report cannot remain the cover");
  await sql`UPDATE publications SET body_mode = 'summary' WHERE article_id = 'cover-fallback'`;
  assert.equal(await cover(), null, "revoking full-text permission also removes its cover");
});

test("faces are 精选组 sources by tier (T1, T1.5, T2), at most 6; 氛围组 only counts in +N", async () => {
  const facesTag = `hotfaces-${T}`;
  const inputs = [
    { name: "signal T1 with avatar", kind: "signal", tier: "T1", avatar: true },
    { name: "T2 with avatar A", kind: "editorial", tier: "T2", avatar: true },
    { name: "T1 without avatar", kind: "editorial", tier: "T1", avatar: false },
    { name: "T1.5 with avatar", kind: "editorial", tier: "T1_5", avatar: true },
    { name: "signal without avatar", kind: "signal", tier: "T2", avatar: false },
    { name: "T1 with avatar", kind: "editorial", tier: "T1", avatar: true },
    { name: "T2 with avatar B", kind: "editorial", tier: "T2", avatar: true },
    { name: "T2 without avatar", kind: "editorial", tier: "T2", avatar: false },
    { name: "T2 with avatar C", kind: "editorial", tier: "T2", avatar: true },
    { name: "T2 with avatar D", kind: "editorial", tier: "T2", avatar: true },
  ] as const;
  const faceName = (i: number) => `${facesTag}-${inputs[i]!.name}`;
  const faceSourceId = (i: number) => `${facesTag}-${i}`;
  const imageUrl = (i: number) => inputs[i]!.avatar ? `https://example.org/${facesTag}/${i}.png` : null;
  const at = new Date(Date.now() - 60_000);
  for (const [i, person] of inputs.entries()) {
    await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,icon_url,next_fetch_at)
      VALUES (${faceSourceId(i)},${faceName(i)},'rss',${person.tier},${person.kind === "editorial" ? "editorial" : "hot_signal"},${imageUrl(i)},'2100-01-01')`;
    await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,timeline_at)
      VALUES(${faceSourceId(i)},${faceSourceId(i)},${faceSourceId(i)},${"https://example.org/" + faceSourceId(i)},${faceName(i)},${at},${at})`;
  }
  const entries: HotEntry[] = [];
  for (let i = 0; i < 3; i++) {
    const [s] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories(public_id,title) VALUES(${randomUUID()},${facesTag}) RETURNING id,public_id`;
    const [fact] = await sql`INSERT INTO facts(public_id,story_id,title) VALUES(${randomUUID()},${s!.id},${facesTag}) RETURNING id`;
    for (const [p, person] of inputs.entries()) if (person.kind === "editorial") {
      await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES(${fact!.id},${faceSourceId(p)},'report')`;
      await sql`INSERT INTO publications(article_id,source_id,title,url,timeline_at,discovered_at,sort_at,body_mode,eligible,channel)
        VALUES(${faceSourceId(p)},${faceSourceId(p)},${faceName(p)},${"https://example.org/" + faceSourceId(p)},${at},${at},${at},'summary',true,'news')
        ON CONFLICT(article_id) DO NOTHING`;
    }
    for (const [p, person] of inputs.entries()) await sql`INSERT INTO story_signals(story_id,article_id,participant_key,source_id,kind,observed_at)
      VALUES(${s!.id},${faceSourceId(p)},${faceSourceId(p)},${faceSourceId(p)},${person.kind},${at})`;
    entries.push({ rank: i + 1, storyId: s!.id, storyPublicId: s!.public_id, title: facesTag, heat: 10, trend: "flat", trendPct: 0, badges: [],
      participantCount: 12, sourceCount: 8, signalCount: 2, reportCount: 5, sourceNames: inputs.map((_, idx) => faceName(idx)), latestAt: at.toISOString(), firstReportAt: at.toISOString(),
      representativeItemId: faceSourceId(1), representativeUrl: "https://example.org/" + faceSourceId(1), representativeSource: faceName(1), participants: [
        ...inputs.map((p, idx) => ({ sourceId: faceSourceId(idx), name: faceName(idx), kind: p.kind, tier: p.tier })),
        { sourceId: `${facesTag}-other`, name: `${faceName(5)}（another channel）`, kind: "editorial", tier: "T1" },
      ] });
  }
  const [saved] = await sql<{ id: number }[]>`INSERT INTO hot_rankings(computed_at,rule_version,entries,published)
    VALUES(${at},'test',${sql.json(entries as never)},true) RETURNING id`;
  const ranking = { id: saved!.id, computedAt: at.toISOString(), ruleVersion: "test", entries, coverage: null };
  const participants = await rankingParticipants(ranking);
  const full = participants(entries[0]!);
  const home = (await loadHotStrip())![0]!;
  const board = await loadHot();
  const hot = board.entries[0]!;
  const detail = (await loadStoryDetail(entries[0]!.storyId))!;
  assert.deepEqual(detail.whyHot.rankingHeat, { heat: hot.heat, computedAt: board.computedAt });
  assert.equal(detail.whyHot.rank, hot.rank);
  assert.equal(home.heat, hot.heat);
  assert.equal(home.computedAt, board.computedAt);
  assert.deepEqual(home.heatHistory, hot.heatHistory);
  const order = [5, 2, 3, 1, 6, 8, 9, 7, 0, 4];
  assert.deepEqual(full.map(p => p.name), order.map(faceName));
  assert.deepEqual(home.participants, full, "home shows the same faces");
  assert.deepEqual(hot.participants, full, "/hot shows the same faces");
  assert.equal(home.participantCount, 12, "the +N count still includes everyone");
  assert.equal(hot.participantCount, 12);
  assert.deepEqual(full.slice(0, 6).map(p => p.iconUrl ? new URL(p.iconUrl, "http://localhost").searchParams.get("u") : null), order.slice(0, 6).map(imageUrl), "visible faces keep their image or initial");
  assert.equal(full[1]!.iconUrl, null, "a visible initial still takes one of the six slots");
  const signals = participants({ ...entries[0]!, participants: entries[0]!.participants.filter(p => p.kind === "signal") });
  assert.deepEqual(signals, order.filter(i => inputs[i]!.kind === "signal").map(i => ({ sourceId: faceSourceId(i), name: faceName(i), kind: "signal" })), "no editorial faces means no image URLs at all");
  const external = (await v1HotTopics()).items[0]!;
  assert.equal(external.participantCount, 12);
  assert.equal(external.storyPublicId, entries[0]!.storyPublicId);
  assert.deepEqual(external.sourceNames, entries[0]!.sourceNames, "machine clients keep every stored source name");
  assert.deepEqual(Object.keys(external).sort(), ["rank", "id", "storyPublicId", "title", "source", "links", "sourceCount", "signalCount", "participantCount", "sourceNames", "latestAt"].sort(), "the external hot-topic contract adds storyPublicId");

  // Renaming a source still resolves its icon when the stored participant carries sourceId.
  const renamedEntry: HotEntry = {
    ...entries[0]!,
    participants: [{ sourceId: faceSourceId(5), name: `${faceName(5)} 旧名`, kind: "editorial", tier: "T1" }],
  };
  const resolved = participants(renamedEntry);
  assert.equal(resolved[0]!.sourceId, faceSourceId(5));
  assert.equal(new URL(resolved[0]!.iconUrl!, "http://localhost").searchParams.get("u"), imageUrl(5));
});

test("search carries exactly the existing topic links and five visible hot links, including after a withdrawal", async () => {
  app ??= await buildApp();
  const at = new Date(Date.now() - 30_000);
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES ('suggestions','Suggestions','rss','T1','editorial','2100-01-01')`;
  const entries: HotEntry[] = [];
  for (let i = 1; i <= 6; i++) {
    const title = `Suggestion ${i}`;
    const id = `suggestion-${i}`;
    const [s] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories (public_id,title)
      VALUES (${randomUUID()},${title}) RETURNING id,public_id`;
    const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id,story_id,title)
      VALUES (${randomUUID()},${s!.id},${title}) RETURNING id`;
    await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,timeline_at)
      VALUES (${id},'suggestions',${id},${"https://example.org/" + id},${title},${at},${at})`;
    await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${fact!.id},${id},'report')`;
    await sql`INSERT INTO publications (article_id,source_id,title,url,timeline_at,discovered_at,sort_at,body_mode,eligible,channel,story_id,fact_id)
      VALUES (${id},'suggestions',${title},${"https://example.org/" + id},${at},${at},${at},'summary',true,'news',${s!.id},${fact!.id})`;
    entries.push({ rank: i, storyId: s!.id, storyPublicId: s!.public_id, title, heat: 10, trend: "flat", trendPct: 0, badges: [],
      participantCount: 0, sourceCount: 1, signalCount: 0, reportCount: 1, sourceNames: ["Suggestions"], latestAt: at.toISOString(), firstReportAt: at.toISOString(),
      representativeItemId: id, representativeUrl: "https://example.org/" + id, representativeSource: "Suggestions", participants: [] });
  }
  await sql`INSERT INTO hot_rankings (computed_at,rule_version,entries,published) VALUES (${at},'test',${sql.json(entries as never)},true)`;
  const read = () => app!.inject({ method: "GET", url: "/api/site/search/suggestions" });
  const fullTopics = (await app!.inject({ method: "GET", url: "/api/site/topics" })).json();
  const first = await read();
  assert.equal(first.statusCode, 200);
  const expectedTopics = fullTopics.topics.map((t: { slug: string; name: string; group: string }) => ({ slug: t.slug, name: t.name, group: t.group }));
  const expectedHot = entries.slice(0, 5).map(e => ({ rank: e.rank, title: e.title, to: "/story/" + e.storyPublicId }));
  assert.deepEqual(first.json(), { topics: expectedTopics, hot: expectedHot });
  assert.equal(first.headers["cache-control"], "public, max-age=30, s-maxage=30, must-revalidate");
  assert.ok(first.headers.etag);
  assert.equal((await app!.inject({ method: "GET", url: "/api/site/search/suggestions", headers: { "if-none-match": String(first.headers.etag) } })).statusCode, 304);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = 'suggestion-1'`;
  const next = await read();
  assert.deepEqual(next.json().hot, entries.slice(1, 6).map(e => ({ rank: e.rank, title: e.title, to: "/story/" + e.storyPublicId })));
  assert.notEqual(next.headers.etag, first.headers.etag);
});

test("computeHotRanking skips duplicate rows on pure time-decay ticks, refreshes hourly, and writes when visible content changes", async () => {
  // Isolate from earlier synthetic hot_rankings rows in this test file.
  await sql`DELETE FROM hot_rankings`;
  const s = await story();
  const s1 = await source("decay-a");
  const s2 = await source("decay-b");
  await signal(s, s1, 1);
  await signal(s, s2, 1);
  const t0 = AT;
  const first = await computeHotRanking(t0);
  assert.equal(first.changed, true);
  assert.ok(first.entries >= 1);
  const countRows = async () => Number((await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM hot_rankings`)[0]!.n);
  assert.equal(await countRows(), 1);

  // Five minutes later with zero new signals: raw heat decays slightly, but all visible ranking fields stay identical.
  const second = await computeHotRanking(new Date(t0.getTime() + 5 * 60_000));
  assert.equal(second.changed, false);
  assert.equal(second.id, first.id, "decay-only tick reuses the previous ranking row");
  assert.equal(await countRows(), 1);

  // Adding a third participant changes participantCount/sourceCount and writes a fresh ranking immediately.
  await signal(s, await source("decay-c"), 0.5);
  const third = await computeHotRanking(new Date(t0.getTime() + 10 * 60_000));
  assert.equal(third.changed, true);
  assert.notEqual(third.id, first.id);
  assert.equal(await countRows(), 2);

  // After a full quiet hour, a populated ranking refreshes once so computedAt and sparklines stay current.
  const hourly = await computeHotRanking(new Date(t0.getTime() + 70 * 60_000));
  assert.equal(hourly.changed, true);
  assert.notEqual(hourly.id, third.id);
  assert.equal(await countRows(), 3);
});

test("hot cards and stories preserve each publication and use complete hours in unpublished slots", async (t) => {
  setCacheNotifyConnectedForTest(true);
  t.after(() => setCacheNotifyConnectedForTest(null));
  const id = await story();
  const src = await source("history");
  const article = await signal(id, src, 32);
  const [s] = await sql`SELECT public_id FROM stories WHERE id = ${id}`;
  const time = (minutes: number, ms = 0) => new Date(+AT + minutes * 60_000 + ms);
  const point = (minutes: number, heat: number, participants: number, ms = 0) =>
    ({ hour: time(minutes, ms).toISOString(), heat, participants });
  const publish = async (minutes: number, heat: number | null, ms = 0, published = true) => {
    const at = time(minutes, ms);
    const entries: HotEntry[] = heat === null ? [] : [{
      rank: 1, storyId: id, storyPublicId: s!.public_id, title: T, heat, trend: "up", trendPct: 18, badges: [],
      participantCount: 27, sourceCount: 1, signalCount: 26, reportCount: 1, sourceNames: [src], participants: [],
      firstReportAt: at.toISOString(), latestAt: at.toISOString(), representativeItemId: article,
      representativeUrl: "https://example.org/" + article, representativeSource: src,
    }];
    const [saved] = await sql`INSERT INTO hot_rankings (computed_at, rule_version, entries, published)
      VALUES (${at}::timestamptz + interval '42 microseconds', 'test', ${sql.json(entries as never)}, ${published}) RETURNING id`;
    return { id: saved!.id, computedAt: at.toISOString(), entries, ruleVersion: "test", coverage: null };
  };
  for (const [minutes, heat, complete] of [[-1440, 45, true], [-300, 50, true], [-240, 75, false], [-180, 80, true],
    [-120, 91, true], [-60, 110, true], [0, 189.8, true], [60, 176, true]] as const) {
    await sql`INSERT INTO story_heat_hourly (story_id, hour, heat, participants, complete)
      VALUES (${id}, ${time(minutes)}, ${heat}, 12, ${complete})`;
  }
  await publish(-1405, 47, 52);
  await publish(-1400, null);
  await publish(-190, 88);
  await publish(-145, null);
  await publish(0, 180.1, 80);
  await publish(20, 207.9, 54);
  await publish(20, 207.8, 230);
  await publish(30, 999, 0, false);
  const shown = await publish(35, 206.4, 52);
  const later = await publish(55, null);
  const board = (await loadHot(undefined, shown)).entries[0]!;
  const detail = (await loadStoryDetail(id, time(63), shown))!;
  const expected = [
    point(-1405, 47, 27, 52), point(-300, 50, 12), point(-190, 88, 27), point(-180, 80, 12), point(-120, 91, 12), point(-60, 110, 12),
    point(0, 180.1, 27, 80), point(20, 207.9, 27, 54), point(20, 207.8, 27, 230), point(35, 206.4, 27, 52),
  ];
  assert.deepEqual(board.heatHistory, expected);
  assert.deepEqual(detail.heatHistory, [point(-1440, 45, 12), ...expected]);
  assert.equal(board.spark.length, 25);
  assert.equal(board.spark.at(-1), 189.8, "old hourly clients keep the hourly slots");
  const hidden = (await loadStoryDetail(id, time(63), { ...shown, entries: [] }))!;
  assert.equal(hidden.whyHot.rank, null);
  assert.equal(hidden.heatHistory!.some(p => p.hour === shown.computedAt), false, "a cached round cannot reintroduce a removed representative");
  const off = (await loadStoryDetail(id, time(63), later))!;
  assert.equal(off.whyHot.rank, null);
  assert.deepEqual(off.heatHistory, [...detail.heatHistory!, point(60, 176, 12)]);

  // Replaying older gaps must not move the start of regular sampling or hide real readings.
  t.after(async () => { await sql`DELETE FROM story_heat_samples WHERE story_id = ${id}`; });
  const sample = (minutes: number, heat: number) => ({ story_id: id, hour: time(minutes), heat, participants: 27 });
  await sql.begin(tx => saveHeatSamples(tx, [sample(65, 175)], "observed"));
  const replay = () => sql.begin(tx => saveHeatSamples(tx, [
    sample(20, 999), sample(25, 207.4), sample(60, 999), sample(65, 999),
  ], "reconstructed"));
  assert.equal(await replay(), 3, "a real sample cannot be replaced");
  assert.equal(await replay(), 0, "replaying is idempotent");
  const repaired = (await loadStoryDetail(id, time(66), later))!;
  const added = { ...point(25, 207.4, 27), reconstructed: true };
  assert.deepEqual(repaired.heatHistory, [
    ...detail.heatHistory!.slice(0, -1), added, point(35, 206.4, 27, 52),
    point(60, 176, 12), { ...point(65, 175, 27), sampled: true },
  ]);
  assert.equal(nextHeatDeadline(added, +time(26)), null);
  assert.deepEqual(repaired.heat, off.heat);
});

test("five-minute samples cover every active story even when the ranking stays unchanged", async (t) => {
  setCacheNotifyConnectedForTest(false);
  t.after(() => setCacheNotifyConnectedForTest(null));
  await sql`DELETE FROM hot_rankings`;
  const start = Math.floor(Date.now() / H) * H - H;
  const time = (minutes: number, ms = 0) => new Date(start + minutes * 60_000 + ms);
  const createdAt = time(-8 * 24 * 60);
  const a = await source("tick-a", { createdAt });
  const b = await source("tick-b", { createdAt });
  const top = [];
  for (let i = 0; i < 10; i++) {
    const id = await story();
    top.push(id);
    await signal(id, a, time(-24));
    if (i < 9) await signal(id, b, time(-24));
  }
  const eleventh = await story();
  await signal(eleventh, a, time(-120));
  await signal(eleventh, b, time(-120));
  const single = await story();
  await signal(single, a, time(-120));
  await sql`INSERT INTO story_heat_hourly (story_id, hour, heat, participants) VALUES
    (${single}, ${time(-60)}, 9.7, 1), (${single}, ${time(0)}, 99, 1)`;

  // The last legacy board contains the older pair at rank 10. A new participant displaces it.
  await computeHotRanking(time(-5));
  await signal(top[9]!, b, time(-24));
  const first = await computeHotRanking(time(0, 105), "sample");
  assert.equal(first.changed, true);
  assert.equal(first.entries, 10);
  const quiet = await computeHotRanking(time(5, 220), "sample");
  assert.equal(quiet.changed, false);
  assert.equal(quiet.id, first.id);

  const board = await loadHot();
  const home = (await loadHotStrip())![0]!;
  const leader = (await loadStoryDetail(top[0]!, time(6)))!;
  const card = board.entries[0]!;
  assert.equal(board.computedAt, time(5).toISOString());
  assert.equal(card.story.publicId, leader.publicId);
  assert.equal(card.heat, 19.7);
  assert.deepEqual(leader.whyHot.rankingHeat, { heat: card.heat, computedAt: board.computedAt });
  assert.equal(home.computedAt, board.computedAt);
  assert.equal(home.heat, card.heat);
  const sample = (minutes: number, heat: number, participants: number) =>
    ({ hour: time(minutes).toISOString(), heat, participants, sampled: true });
  assert.deepEqual(card.heatHistory, [
    { hour: time(-5).toISOString(), heat: 19.8, participants: 2 }, sample(0, 19.8, 2), sample(5, 19.7, 2),
  ]);
  assert.deepEqual(home.heatHistory, card.heatHistory);
  assert.deepEqual(leader.heatHistory, card.heatHistory);
  const off = (await loadStoryDetail(eleventh, time(6)))!;
  assert.equal(off.whyHot.rank, null);
  assert.deepEqual(off.heatHistory?.slice(-2), [sample(0, 18.9, 2), sample(5, 18.8, 2)]);

  // Five seconds before the next tick, neither the API nor a new HTML page built
  // from its response can cache the previous reading across the boundary.
  const server = app ??= await buildApp();
  const due = +time(10);
  const clock = t.mock.method(Date, "now", () => due - 5000);
  for (const path of ["hot", "timeline", "stories/" + off.publicId, "stories/" + leader.publicId]) {
    const res = await server.inject("/api/site/" + path);
    assert.equal(res.statusCode, 200, path);
    assert.equal(res.headers["x-accel-expires"], "@" + due / 1000, path);
    assert.match(String(res.headers["cache-control"]), /max-age=5, s-maxage=5/, path);
  }
  clock.mock.mockImplementation(() => due);
  const pending = await server.inject("/api/site/stories/" + off.publicId);
  assert.equal(pending.headers["x-accel-expires"], "0");
  assert.match(String(pending.headers["cache-control"]), /no-cache/);
  clock.mock.restore();

  // Late reports would now put the solo story first. Replaying the same tick must leave
  // both the published board and its samples intact.
  await signal(single, a, time(4));
  await signal(single, b, time(4));
  const replay = await computeHotRanking(time(7), "sample");
  assert.equal(replay.changed, false);
  assert.equal(replay.id, first.id);
  const solo = (await loadStoryDetail(single, time(8)))!;
  assert.equal(solo.whyHot.rank, null);
  assert.deepEqual(solo.heatHistory, [
    { hour: time(-60).toISOString(), heat: 9.7, participants: 1 }, sample(0, 9.4, 1), sample(5, 9.4, 1),
  ]);
  const refresh = await computeHotRanking(time(8));
  assert.equal(refresh.changed, true, "administrative refreshes can still update the ranking");
  const updated = (await loadHot()).entries[0]!;
  assert.equal(updated.story.publicId, solo.publicId);
  assert.equal(updated.heatHistory!.at(-1)!.hour, time(8).toISOString());
  assert.equal(updated.heatHistory!.at(-1)!.heat, updated.heat);
  const samples = await sql`SELECT sampled_at FROM story_heat_samples WHERE story_id = ${single} ORDER BY sampled_at`;
  assert.deepEqual(samples.map(r => r.sampled_at), [time(0), time(5)]);

  // A gap in the new cadence cannot be filled with a legacy hourly reading.
  await sql`INSERT INTO story_heat_hourly (story_id, hour, heat, participants) VALUES (${single}, ${time(60)}, 999, 1)`;
  await computeHotRanking(time(65), "sample");
  const afterGap = (await loadStoryDetail(single, time(66)))!;
  assert.deepEqual(afterGap.heatHistory!.map(p => p.hour), [-60, 0, 5, 65].map(m => time(m).toISOString()));
  assert.equal(afterGap.heatHistory!.at(-1)!.participants, 2);
});

test("the five-minute tick expires samples exactly seven days old even when no story is active", async () => {
  const now = new Date(+AT + 30 * 24 * H);
  const cutoff = new Date(+now - 7 * 24 * H);
  const kept = new Date(+cutoff + 5 * 60_000);
  const inactive = await story();
  await signal(inactive, await source("expired-tick"), new Date(+now - 48 * H));
  await sql`INSERT INTO story_heat_samples (story_id, sampled_at, heat, participants) VALUES
    (${inactive}, ${cutoff}, 10, 1), (${inactive}, ${kept}, 9, 1)`;
  await sql.begin(tx => saveHeatSamples(tx, [
    { story_id: inactive, hour: new Date(+cutoff - 300_000), heat: 11, participants: 1 },
  ], "reconstructed"));
  await computeHotRanking(now, "sample");
  const samples = await sql`SELECT sampled_at FROM story_heat_samples WHERE story_id = ${inactive}`;
  assert.deepEqual(samples.map(r => r.sampled_at), [kept]);
});
