// Failure cases: an event's facets of one day each taking a row; a fact with reports on two days
// splitting across them; the next day's development folding into yesterday's row; a facet leading over
// the most reported fact, or taking the lead of a day that is over through later reports; a cursor of the
// list folded by fact followed into this one; counts, unread members or "另外 N 家" covering only the lead fact; a digest of
// several events, or an independent source's own article, disappearing under an event; a filter
// leaving a row led by a report outside it; day counts or pages still counting facets.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { InvalidCursorError } from "@aihot/backend/lib/cursor";
import { installModules } from "@aihot/backend/modules";
import { loadItemDetail } from "@aihot/backend/publication/detail";
import { loadStoryFollowups } from "@aihot/backend/publication/followups";
import { loadGroupReports } from "@aihot/backend/publication/groups";
import { loadTimeline } from "@aihot/backend/publication/timeline";

after(closeDb);

test("the home timeline shows one row per event a day, with the day's other developments under it", async () => {
  const T = `event-rows-${tag()}`;
  // 2026-01-01 10:00 Beijing: the whole first day and the start of the next fit before `now`.
  const at = new Date("2026-01-01T02:00:00Z");
  const hours = (n: number) => new Date(+at + n * 3_600_000);
  const now = hours(40);
  const source = async (name: string, tier = "T2") => {
    const id = `${T}-${name}`;
    await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${id}, ${id}, 'rss', ${tier})`;
    return id;
  };
  const story = async (name: string) => {
    const publicId = randomUUID();
    const [row] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${publicId}, ${`${T}-${name}`}) RETURNING id`;
    return { id: row!.id, publicId };
  };
  const fact = async (name: string, storyId: number | null) => {
    const publicId = `${T}-${name}`;
    const [row] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, title, story_id) VALUES (${publicId}, ${publicId}, ${storyId}) RETURNING id`;
    return { id: row!.id, publicId };
  };
  const report = async (name: string, sourceId: string, hour: number, options: { facts?: Array<{ id: number }>; role?: string; scope?: string; selected?: boolean; channel?: string } = {}) => {
    const id = `${T}-${name}`;
    const time = hours(hour);
    const own = options.role === "mention" || options.scope ? null : options.facts?.[0]?.id ?? null;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${id}, ${sourceId}, ${id}, ${`https://example.org/${id}`}, ${id}, ${time}, ${time})`;
    const [analysis] = await sql<{ id: number }[]>`INSERT INTO analyses (article_id, input_revision, origin, output)
      VALUES (${id}, 1, 'rule', ${sql.json(options.scope ? { scope: options.scope } : {})}) RETURNING id`;
    await sql`INSERT INTO publications (article_id, source_id, analysis_id, title, url, discovered_at, timeline_at, sort_at, visible_after,
      selected, eligible, visibility, channel, tags, fact_id)
      VALUES (${id}, ${sourceId}, ${analysis!.id}, ${id}, ${`https://example.org/${id}`}, ${time}, ${time}, ${time}, ${time},
        ${options.selected ?? true}, true, 'public', ${options.channel ?? "news"}, ${[T]}, ${own})`;
    for (const f of options.facts ?? []) await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${f.id}, ${id}, ${options.role ?? "report"})`;
    return id;
  };

  const [official, outletA, outletB, outletC, partner, own] = await Promise.all([source("official", "T1"), source("outlet-a"), source("outlet-b"), source("outlet-c"), source("partner"), source("own")]);
  installModules([{ name: "test-event-rows", independentSelectedSources: [own] }]);
  const launch = await story("launch");
  const other = await story("other");
  const release = await fact("release", launch.id);
  const listing = await fact("listing", launch.id);
  const review = await fact("review", launch.id);
  const elsewhere = await fact("elsewhere", other.id);

  // Day one: a facet arrives first, then the release (three sources, one of them unselected), then a
  // changelog page naming only this event. The release is reported again the next day.
  const listed = await report("listing", partner, 1, { facts: [listing] });
  const released = await report("release", official, 2, { facts: [release] });
  const covered = await report("release-outlet", outletA, 3, { facts: [release], channel: "x" });
  await report("release-unselected", outletB, 3, { facts: [release], selected: false });
  const changelog = await report("changelog", official, 4, { facts: [release], role: "mention", scope: "composite" });
  const late = await report("release-late", outletB, 20, { facts: [release] });
  // Day two: a review of the release, and three standalone cards that must stay standalone.
  const reviewed = await report("review", outletA, 18, { facts: [review] });
  // The listing is picked up by three more outlets the next day: more sources than the release has by now,
  // but the day it leads or follows is over.
  const picked = [
    await report("listing-next-a", outletA, 30, { facts: [listing], selected: false }),
    await report("listing-next-b", outletB, 31, { facts: [listing], selected: false }),
    await report("listing-next-c", outletC, 32, { facts: [listing], selected: false }),
  ];
  const roundup = await report("roundup", outletA, 19, { facts: [review, elsewhere], role: "mention", scope: "composite" });
  const ownDigest = await report("own-digest", own, 21, { facts: [review], role: "mention", scope: "composite" });
  const unrelated = await report("elsewhere", outletB, 22, { facts: [elsewhere] });
  // An event whose only other report is its development: that report is named once, as the development.
  const follow = await report("elsewhere-follow", outletA, 23, { facts: [await fact("elsewhere-follow", other.id)] });

  const filters = { channel: "all" as const, category: null, tag: T, now };
  const full = await loadTimeline(filters);
  const dayOne = `s:${launch.publicId}:2026-01-01`, dayTwo = `s:${launch.publicId}:2026-01-02`;
  assert.deepEqual(full.cards.map((c) => [c.key, c.item.id]), [
    [`s:${other.publicId}:2026-01-02`, unrelated],
    [`a${ownDigest}`, ownDigest],
    [`a${roundup}`, roundup],
    [dayTwo, reviewed],
    [dayOne, released],
  ], "one row per event a day; a digest of two events and an independent source's digest keep their cards");
  assert.deepEqual(full.dayCounts, { "2026-01-01": 1, "2026-01-02": 4 });

  const row = full.cards.at(-1)!;
  assert.equal(row.anchorAt, hours(1).toISOString(), "the row stays where the event first appeared that day");
  assert.deepEqual(row.developments!.map((d) => [d.id, d.timelineAt]), [[changelog, hours(4).toISOString()], [listed, hours(1).toISOString()]]);
  assert.deepEqual(row.group!.alsoFactIds, [listing.publicId]);
  assert.equal(row.group!.factId, release.publicId);
  assert.equal(row.group!.additionalSourceCount, 3, "the three outlets: the partner's listing is named as a development, not counted again");
  assert.equal(row.group!.reportCount, 7);
  assert.deepEqual(new Set(row.group!.memberIds), new Set([released, covered, late, listed, changelog]));
  const lone = full.cards[0]!;
  assert.deepEqual(lone.developments!.map((d) => d.id), [follow]);
  assert.deepEqual([lone.group!.additionalSourceCount, lone.group!.reportCount], [0, 1], "no other report is left to open");
  assert.deepEqual(new Set(lone.group!.memberIds), new Set([unrelated, follow]));
  assert.equal(full.cards.find((c) => c.key === dayTwo)!.developments, undefined, "the next day's row has only its own fact");

  // Under a filter the row is led by what the filter keeps.
  const x = await loadTimeline({ ...filters, channel: "x" });
  assert.deepEqual(x.cards.map((c) => [c.key, c.item.id, c.developments]), [[dayOne, covered, undefined]]);

  const paged = [];
  let cursor: string | null = null;
  do {
    const page = await loadTimeline({ ...filters, cursor, limit: 2 });
    paged.push(...page.cards);
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(JSON.stringify(paged), JSON.stringify(full.cards));
  // A cursor of the list as it was folded by fact is a place in another list: refused, so the page starts over.
  const { nextCursor } = await loadTimeline({ ...filters, limit: 2 });
  await assert.rejects(loadTimeline({ ...filters, limit: 2, cursor: nextCursor!.replace(/^[^.]+/, "tl2") }), InvalidCursorError);

  // "另外 N 家也报道了" opens the reports of every fact in the row; alone, a fact opens its own.
  const reports = await loadGroupReports({ factPublicId: release.publicId, also: row.group!.alsoFactIds, channel: "all", category: null, tag: T }, now);
  assert.deepEqual(new Set(reports!.reports.map((r) => r.id)), new Set([released, covered, `${T}-release-unselected`, late, listed, ...picked]));
  const alone = await loadGroupReports({ factPublicId: listing.publicId, channel: "all", category: null, tag: T }, now);
  assert.deepEqual(alone!.reports.map((r) => r.id), [...picked.reverse(), listed]);
});

// Failure cases: the page of a row's lead counting only its own fact ("另外 N 家" differing from the row's),
// leaving out the day's developments the row lists, or a development's page claiming the row's.
test("the article page of a row's lead shows the row's developments and counts, read from the row itself", async () => {
  const T = `lead-page-${tag()}`;
  // 2026-02-02 10:00 Beijing, and the rest of that day: well clear of midnight on both sides.
  const at = new Date("2026-02-02T02:00:00Z");
  const hours = (n: number) => new Date(+at + n * 3_600_000);
  const now = hours(10);
  const source = async (name: string, tier = "T2") => {
    const id = `${T}-${name}`;
    await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${id}, ${id}, 'rss', ${tier})`;
    return id;
  };
  const publicId = randomUUID();
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${publicId}, ${T}) RETURNING id`;
  const fact = async (name: string) => (await sql<{ id: number; public_id: string }[]>`
    INSERT INTO facts (public_id, title, story_id) VALUES (${`${T}-${name}`}, ${`${T}-${name}`}, ${story!.id}) RETURNING id, public_id`)[0]!;
  const report = async (name: string, sourceId: string, hour: number, f: { id: number }) => {
    const id = `${T}-${name}`;
    const time = hours(hour);
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${id}, ${sourceId}, ${id}, ${`https://example.org/${id}`}, ${id}, ${time}, ${time})`;
    await sql`INSERT INTO publications (article_id, source_id, title, url, discovered_at, timeline_at, sort_at, visible_after,
      selected, eligible, visibility, channel, tags, fact_id)
      VALUES (${id}, ${sourceId}, ${id}, ${`https://example.org/${id}`}, ${time}, ${time}, ${time}, ${time}, true, true, 'public', 'news', ${[T]}, ${f.id})`;
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${f.id}, ${id}, 'report')`;
    return id;
  };
  const [official, outlet, wire, partner] = await Promise.all([source("official", "T1"), source("outlet"), source("wire"), source("partner")]);
  const launch = await fact("launch"), listing = await fact("listing");
  const released = await report("launch", official, 1, launch);
  await report("launch-outlet", outlet, 2, launch);
  await report("launch-wire", wire, 2, launch);
  const listed = await report("listing", partner, 3, listing);
  await report("listing-outlet", outlet, 4, listing);

  // The page reads home's unfiltered row, so compare it with that row.
  const timeline = await loadTimeline({ channel: "all", category: null, tag: null, limit: 40, now });
  const row = timeline.cards.find((c) => c.key === `s:${publicId}:2026-02-02`)!;
  assert.equal(row.item.id, released, "the most reported fact leads");
  assert.deepEqual(row.developments?.map((d) => d.id), [listed]);
  const lead = await loadItemDetail(released, "zh", now);
  assert.equal(lead.kind, "found");
  if (lead.kind !== "found") return;
  assert.deepEqual(lead.item.group, row.group, "the same counts and the same other reports as the row");
  assert.deepEqual(lead.item.developments, row.developments, "the same developments as the row");

  const development = await loadItemDetail(listed, "zh", now);
  assert.equal(development.kind, "found");
  if (development.kind !== "found") return;
  assert.equal(development.item.developments, undefined, "a development's page lists no developments of its own");
  assert.equal(development.item.group?.factId, listing.public_id, "a development's page counts its own fact, not the row");
  assert.equal(development.item.group?.reportCount, 2);
  assert.equal(development.item.group?.additionalSourceCount, 1);
});

// Failure cases: the facts a lead page lists above left out only after the list is cut, so a page whose row
// has many developments shows nothing older under 事件后续; or "more" counted before they were left out.
test("事件后续 leaves out the facts a page lists above before it cuts the list", async () => {
  const T = `followups-${tag()}`;
  const at = new Date("2026-02-03T02:00:00Z");
  const hours = (n: number) => new Date(+at + n * 3_600_000);
  const now = hours(20);
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${T}, ${T}, 'rss', 'T2')`;
  const publicId = randomUUID();
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${publicId}, ${T}) RETURNING id`;
  const facts: string[] = [];
  for (let i = 0; i < 10; i++) {
    const [f] = await sql<{ id: number; public_id: string }[]>`
      INSERT INTO facts (public_id, title, story_id) VALUES (${`${T}-f${i}`}, ${`${T}-f${i}`}, ${story!.id}) RETURNING id, public_id`;
    const id = `${T}-r${i}`, time = hours(i);
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${id}, ${T}, ${id}, ${`https://example.org/${id}`}, ${id}, ${time}, ${time})`;
    await sql`INSERT INTO publications (article_id, source_id, title, url, discovered_at, timeline_at, sort_at, visible_after,
      selected, eligible, visibility, channel, tags, fact_id, story_id)
      VALUES (${id}, ${T}, ${id}, ${`https://example.org/${id}`}, ${time}, ${time}, ${time}, ${time}, true, true, 'public', 'news', ${[T]}, ${f!.id}, ${story!.id})`;
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${f!.id}, ${id}, 'report')`;
    facts.push(f!.public_id);
  }
  const all = await loadStoryFollowups(publicId, now);
  assert.deepEqual(all!.items.map((d) => d.factId), facts.slice(2).reverse(), "the eight newest facts");
  assert.equal(all!.more, true);
  const below = await loadStoryFollowups(publicId, now, facts.slice(8));
  assert.deepEqual(below!.items.map((d) => d.factId), facts.slice(0, 8).reverse(), "the two listed above left out, the next eight shown");
  assert.equal(below!.more, false, "nothing more once the listed facts are left out");
});
