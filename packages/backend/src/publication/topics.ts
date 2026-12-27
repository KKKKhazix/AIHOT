// Topics: stable slugs in three groups (companies, directions, content forms), defined by the industry
// pack (industry/topics.json) and read from there when the process starts. Which reports a topic takes
// follows the same tag and title rule: a direction or form uses tags, narrowed by explicit terms for a shared tag; a company takes the reports
// it is a subject of, but not those that only mention it — among several subject companies, its name must
// appear in the Chinese or the original title. Lists and counts read the selected set one report per
// fact, as v1 and RSS do, in rows as home folds them: a topic's facts of an event's day are one row, led and
// counted as home leads and counts its rows, so totals and pages count rows.
import type { CategoryKey } from "@aihot/contracts/taxonomy";
import type {
  Brand, TopicGroup, TopicGroupKey, TopicLink, TopicPage, TopicSummary, TopicsResponse,
} from "@aihot/contracts/site";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../config.ts";
import { sql } from "../db.ts";
import { topicNames, topicTitlePattern } from "./topic-subjects.ts";
import { ENTITIES } from "../editorial/vocabulary.ts";
import { isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";
import { cached, type Cached } from "../lib/cache.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { serverModules, type ServerModule } from "../modules.ts";
import { evidenceCondition, foldableSelectionCondition, listedCondition, ownFactEvidenceCondition, seatedCondition, selectedCondition, storyReportCondition } from "./scope.ts";
import { assembleKeptRows, homeRows, type Grouped } from "./timeline.ts";

export interface Topic {
  slug: string;
  name: string;
  group: TopicGroupKey;
  definition: string;
  /** Companies: the subject id (industry/taxonomy.ts ENTITIES). */
  entityId: string | null;
  /** Tags that put a report in the topic: a company's subject tag, a direction's or a form's tags. */
  tags: string[];
  /** Company names or required terms for a narrow field sharing a wider tag (a PostgreSQL regular expression). */
  pattern: string | null;
  /** Companies: what a whole search query may call it. */
  aliases: string[];
}

interface TopicFile {
  groups: TopicGroup[];
  topics: Array<{
    family?: { name: string; models: string[] };
    slug: string; name: string; group: TopicGroupKey; entityId?: string; aliases?: string[]; tags?: string[]; titleTerms?: string[]; definition: string;
  }>;
}

const nameParts = (name: string) => name.split("/").map((s) => s.trim()).filter(Boolean);

/** Any name of the company: the topic's name and its parts, the subject's names. Latin names match as whole words. */
function titlePattern(name: string, entityId: string): string {
  return topicTitlePattern([name, ...nameParts(name), ...topicNames(entityId)]);
}

const file = JSON.parse(readFileSync(path.join(REPO_ROOT, "industry/topics.json"), "utf8")) as TopicFile;

export const TOPIC_GROUPS: TopicGroup[] = file.groups;

export const TOPICS: Topic[] = file.topics.map((t) => ({
  slug: t.slug,
  name: t.name,
  group: t.group,
  definition: t.definition,
  entityId: t.entityId ?? null,
  tags: t.entityId ? [`entity:${t.entityId}`] : (t.tags ?? []),
  pattern: t.titleTerms?.length ? topicTitlePattern(t.titleTerms) : t.entityId ? titlePattern(t.name, t.entityId) : null,
  aliases: t.entityId ? [t.slug, t.name, ...nameParts(t.name), ...(t.aliases ?? [])] : [],
}));

// Family searches also find individually named models without including unrelated
// business news from the same parent company. This tag lives only in the search index.
const families = file.topics.flatMap(t => t.entityId && t.family ? [{
  name: t.family.name.toLowerCase(), parent: "entity:" + t.entityId,
  tag: "entity:family:" + t.family.name.toLowerCase(),
  pattern: new RegExp(topicTitlePattern([t.family.name, ...t.family.models]), "i"),
}] : []);
export const familySearchTag = (query: string) => families.find(f => f.name === query)?.tag;
export function indexTags(row: TopicText) {
  const tags = searchTags(row);
  const extra = families.filter(f => tags.includes(f.parent)
    && (f.pattern.test(row.title) || f.pattern.test(row.originalTitle ?? "")));
  return extra.length ? [...tags, ...extra.map(f => f.tag)] : tags;
}

const BY_SLUG = new Map(TOPICS.map((t, position) => [t.slug, { topic: t, position }]));

export function findTopic(slug: string): Topic | null {
  return BY_SLUG.get(slug)?.topic ?? null;
}

const position = (slug: string) => BY_SLUG.get(slug)?.position ?? Number.MAX_SAFE_INTEGER;

export function topicLinks(slugs: string[]): TopicLink[] {
  return slugs.map((s) => findTopic(s)).filter((t): t is Topic => !!t).map((t) => ({ slug: t.slug, name: t.name }));
}

/** The tags readers see that are a topic's own: a direction's or a form's, and the tag cards show for a company (never its subject tag). */
const TAG_TOPIC = new Map(TOPICS.flatMap((t) => {
  // A broad tool-use tag still links to the tag filter, not the narrower protocol.
  if (!t.entityId && t.pattern) return [];
  const shown = t.entityId ? [ENTITIES[t.entityId]?.displayTag ?? null] : t.tags;
  return shown.flatMap((tag) => (tag ? [[tag, t.slug] as const] : []));
}));

/** Of `tags`, each that is a topic's own, with that topic's slug: the topic's page covers what the tag names. */
export function tagTopics(tags: string[]): Record<string, string> {
  return Object.fromEntries(tags.flatMap((tag) => {
    const slug = TAG_TOPIC.get(tag);
    return slug ? [[tag, slug]] : [];
  }));
}

/** Stable browse links in the same order as the topic directory, without its counts or modules. */
export function topicBrowseLinks() {
  return TOPICS.map(({ slug, name, group }) => {
    const card = historyFor(slug)?.cards.get(slug);
    return { slug, name, group, ...(card ? { aliases: [card.name, ...card.aliases] } : {}) };
  });
}

// Some entities cover multiple product lines. For a narrower topic, a sole owner tag
// cannot substitute for the required name in the headline or original headline.
const narrow = new Set(file.topics.filter(t => t.entityId && t.titleTerms?.length).map(t => t.slug));
const acceptsSoleSubject = (t: Topic) => !!t.entityId && !narrow.has(t.slug);

/** One membership rule for topic discovery and a single topic's page and count. */
function topicMatch(tags: ReturnType<typeof sql>, pattern: ReturnType<typeof sql>, company: ReturnType<typeof sql>) {
  return sql`(cardinality(${tags}) = 0 AND ${pattern} IS NOT NULL OR p.tags && ${tags}) AND (${pattern} IS NULL OR p.title ~* ${pattern} OR coalesce(p.original_title, '') ~* ${pattern}
    OR (${company} AND (SELECT count(*) FROM unnest(p.tags) AS e(tag) WHERE e.tag LIKE 'entity:%') = 1))`;
}

/**
 * The topics report `p` belongs to, in topic order: its tags meet the topic's and, for a company, the
 * title names it or the topic allows a sole subject tag as evidence.
 */
export function topicMembership(topics: Topic[] = TOPICS) {
  const rows = topics.map((t) => ({ slug: t.slug, tags: t.tags, pattern: t.pattern, company: acceptsSoleSubject(t), position: position(t.slug) }));
  return sql`ARRAY(
    SELECT t.slug FROM jsonb_to_recordset(${sql.json(rows)}::jsonb) AS t(slug text, tags text[], pattern text, company boolean, position int)
    WHERE ${topicMatch(sql`t.tags`, sql`t.pattern`, sql`t.company`)}
    ORDER BY t.position)`;
}

type TopicText = { title: string; originalTitle: string | null; tags: string[] };
const patterns = new WeakMap(TOPICS.flatMap(t => t.pattern === null ? [] : [[t, new RegExp(t.pattern, "i")] as const]));

export function requiredCompanyTitle(slug: string) {
  const t = narrow.has(slug) && findTopic(slug);
  return t ? patterns.get(t) : undefined;
}

export function matchTopicSlugs(row: TopicText, topics: Topic[] = TOPICS): string[] {
  const singleEntity = row.tags.filter(tag => tag.startsWith("entity:")).length === 1;
  const matched = topics.filter(t => {
    if (t.tags.length ? !t.tags.some(tag => row.tags.includes(tag)) : !t.pattern) return false;
    if ((singleEntity && acceptsSoleSubject(t)) || t.pattern === null) return true;
    let re = patterns.get(t);
    if (!re) patterns.set(t, re = new RegExp(t.pattern, "i"));
    return re.test(row.title) || re.test(row.originalTitle ?? "");
  });
  if (topics !== TOPICS) matched.sort((a, b) => position(a.slug) - position(b.slug));
  return matched.map(t => t.slug);
}

// The saved index, incremental overlay and searchable subject names all use the same
// membership predicate. Full-text matches in an article remain searchable as before.
const companies = TOPICS.filter(t => t.entityId);
const narrowTags = new Set(companies.filter(t => narrow.has(t.slug)).flatMap(t => t.tags));
export function needsSubjectFilter(tags: string[]) {
  return tags.some(tag => narrowTags.has(tag)) || tags.filter(t => t.startsWith("entity:")).length > 1;
}
// Repair also needs the exact previous projection, when every company allowed a sole subject.
const previousCompanies = companies.map(t => narrow.has(t.slug) ? { ...t, pattern: titlePattern(t.name, t.entityId!) } : t);
export function previousSearchTags(row: TopicText) {
  return row.tags.filter(tag => tag.startsWith("entity:")).length < 2 ? row.tags : filteredTags(row, previousCompanies);
}
export function searchTags(row: TopicText) {
  return needsSubjectFilter(row.tags) ? filteredTags(row, companies) : row.tags;
}
function filteredTags(row: TopicText, candidates: Topic[]) {
  const matches = matchTopicSlugs(row, candidates);
  const allowed = new Set(matches.flatMap(slug => findTopic(slug)!.tags));
  return row.tags.filter(tag => !tag.startsWith("entity:") || allowed.has(tag));
}

/** Report `p` is in topic `t`; the tag overlap comes first, for the tags index. */
export function inTopic(t: Topic) {
  const pattern: ReturnType<typeof sql> = t.pattern === null ? sql`NULL::text` : sql`${t.pattern}::text`;
  return topicMatch(sql`${t.tags}::text[]`, pattern, sql`${acceptsSoleSubject(t)}`);
}

// ---------------------------------------------------------------------------------------------------
// The selected set by topic, shared until a publication changes or the freshness window expires.

/** A selected report in the topic index: the facts about it that the topic pages and their modules' parts read. */
export interface TopicMember {
  id: string;
  /** Public projection changes, including corrections that leave the timeline unchanged. */
  revision: number;
  at: Date;
  /** When the selected report became visible. */
  released: Date;
  title: string;
  /** The topics it belongs to, in topic order. */
  topics: string[];
  originalTitle: string | null;
  category: CategoryKey | null;
  tags: string[];
  score: number | null;
  publishedAt: Date | null;
  /** Its source is a first-party one. */
  firstParty: boolean;
  /** The fact it reports, and that fact's subject, action and date when known. */
  factId: number | null;
  factSubject: string | null;
  factAction: string | null;
  factOccurredAt: Date | null;
  /** Earliest currently public selected evidence of the same fact, including replaced representatives. */
  factPublishedAt: Date | null;
  /** Whether its analysis found one event or several ("composite"). */
  scope: string | null;
  /** Its public story's id, when it belongs to one. */
  story: string | null;
  /** Home folds it by its fact (own evidence of it, not an independent source's): it shares its fact's row. */
  foldable: boolean;
  /** Where home places it: its fact's first appearance when folded by its fact, else its own place in the timeline. */
  anchor: Date;
}

/**
 * A topic's row: home's row of the same key, with the topic's seats in it (each by its fact, or as a digest),
 * placed by the earliest of them, as home places a row it lists under a filter.
 */
interface TopicRow {
  gk: string;
  anchor: number;
  members: Array<{ id: string; anchor: number; fact: number | null; digest: boolean }>;
}

interface SeatRow {
  id: string;
  revision: number;
  at: Date;
  released: Date;
  title: string;
  original_title: string | null;
  published_at: Date | null;
  fact_published_at: Date | null;
  tags: string[];
  score: number | null;
  first_party: boolean;
  category: CategoryKey | null;
  fact_id: number | null;
  fact_subject: string | null;
  fact_action: string | null;
  fact_occurred_at: Date | null;
  scope: string | null;
  story: string | null;
  foldable: boolean;
  anchor: Date;
}

interface TopicIndex {
  at: Date;
  /** Each topic's reports, newest first. */
  bySlug: Map<string, TopicMember[]>;
  /** Each topic's rows, newest first: what its pages list and its counts count. */
  rows: Map<string, TopicRow[]>;
  byId: Map<string, TopicMember>;
  connected: boolean;
  generation: number;
  /** What each module's part of the topic pages computed with the index, by the module's name. */
  modules: Map<string, unknown>;
}

/** The full index or a bounded set of its candidates, with their current content and membership. */
async function readSeats(now: Date, ids?: string[], topics: Topic[] = TOPICS): Promise<TopicMember[]> {
  const rows = await sql<SeatRow[]>`
    WITH seats AS (
      SELECT p.article_id AS id, p.revision, p.timeline_at AS at, p.visible_after AS released, p.title, p.score, (s.tier = 'T1') AS first_party,
        p.category, p.original_title, p.published_at, p.tags, p.fact_id,
        f.subject AS fact_subject, f.action AS fact_action, f.occurred_at AS fact_occurred_at, a.output->>'scope' AS scope,
        st.public_id::text AS story, (p.fact_id IS NOT NULL AND ${ownFactEvidenceCondition()} AND ${foldableSelectionCondition()}) AS foldable,
        p.sort_at
      FROM publications p JOIN sources s ON s.id = p.source_id
      LEFT JOIN facts f ON f.id = p.fact_id
      LEFT JOIN analyses a ON a.id = p.analysis_id
      LEFT JOIN stories st ON st.id = p.story_id AND st.merged_into IS NULL
      WHERE ${seatedCondition(now)}
        ${ids ? sql`AND p.article_id = ANY(${[...new Set(ids)]}::text[])` : sql``}
    ), dates AS (
      -- A fact's first appearance where home folds it: as home anchors the fact's row (timeline.ts).
      SELECT p.fact_id, min(coalesce(p.published_at, p.timeline_at)) AS fact_published_at,
        min(p.sort_at) FILTER (WHERE ${foldableSelectionCondition()}) AS fact_anchor
      FROM publications p WHERE p.fact_id IN (SELECT fact_id FROM seats WHERE fact_id IS NOT NULL)
        AND ${selectedCondition(now)} AND ${ownFactEvidenceCondition()}
      GROUP BY p.fact_id
    )
    SELECT seats.*, dates.fact_published_at,
      CASE WHEN seats.foldable THEN coalesce(dates.fact_anchor, seats.sort_at) ELSE seats.sort_at END AS anchor
    FROM seats LEFT JOIN dates ON dates.fact_id = seats.fact_id
    ORDER BY seats.at DESC, seats.id DESC`;
  return rows.map((r) => ({
    id: r.id, revision: r.revision, at: r.at, released: r.released, title: r.title, topics: matchTopicSlugs({ title: r.title, originalTitle: r.original_title, tags: r.tags }, topics),
    score: r.score, firstParty: r.first_party, category: r.category, factId: r.fact_id, story: r.story,
    originalTitle: r.original_title, publishedAt: r.published_at, factPublishedAt: r.fact_published_at, tags: r.tags,
    factSubject: r.fact_subject, factAction: r.fact_action, factOccurredAt: r.fact_occurred_at, scope: r.scope, foldable: r.foldable, anchor: r.anchor,
  }));
}

/**
 * Each topic's rows, as home folds its own and lists them under a filter: a seat home folds by its fact joins
 * that fact's row, as does a digest home hosts in an event's row, when the topic has a fact of it; any other
 * seat (an independent source's own article, a report standing alone, a digest without the event's facts)
 * keeps a row of its own. A row holds only the topic's seats: it is placed by the earliest of them and led
 * by the most reported of the topic's facts in it.
 */
function topicRows(members: TopicMember[], home: Grouped[]): Map<string, TopicRow[]> {
  const byFact = new Map<number, Grouped>();
  const byDigest = new Map<string, Grouped>();
  for (const g of home) {
    for (const f of g.facts) byFact.set(f, g);
    for (const d of g.digests) byDigest.set(d, g);
  }
  const bySlug = new Map(TOPICS.map((t) => [t.slug, new Map<string, TopicRow>()]));
  for (const seat of members) {
    const viaFact = seat.foldable && seat.factId !== null ? byFact.get(seat.factId) : undefined;
    const viaDigest = viaFact ? undefined : byDigest.get(seat.id);
    const gk = (viaFact ?? viaDigest)?.gk ?? `a${seat.id}`;
    const member = { id: seat.id, anchor: seat.anchor.getTime(), fact: viaFact ? seat.factId : null, digest: !!viaDigest };
    for (const slug of seat.topics) {
      const rows = bySlug.get(slug);
      if (!rows) continue;
      const row = rows.get(gk);
      if (row) { row.members.push(member); row.anchor = Math.min(row.anchor, member.anchor); }
      else rows.set(gk, { gk, anchor: member.anchor, members: [member] });
    }
  }
  // Newest first, as home orders its rows.
  return new Map([...bySlug].map(([slug, rows]) => [slug, [...rows.values()].flatMap(standAlone).sort(newestFirst)]));
}

const newestFirst = (a: { gk: string; anchor: number }, b: { gk: string; anchor: number }) => b.anchor - a.anchor || (a.gk < b.gk ? 1 : a.gk > b.gk ? -1 : 0);

/** A row whose digests have no fact of the event beside them: each digest a row of its own, as home lists them under a filter. */
function standAlone(row: TopicRow): TopicRow[] {
  if (row.gk.startsWith("a") || row.members.some((m) => m.fact !== null)) return [row];
  return row.members.map((m) => ({ gk: `a${m.id}`, anchor: m.anchor, members: [{ ...m, digest: false }] }));
}

/**
 * The rows of a page as home assembles them, from the seats that still stand. Home's assembly leads each fact
 * with its representative, picked as its seat is (publish.ts settleSeats): the seat the recheck confirmed.
 */
function keptRows(rows: TopicRow[], standing: (id: string) => boolean): Grouped[] {
  return rows.flatMap((row) => {
    const members = row.members.filter((m) => standing(m.id));
    return members.length ? standAlone({ ...row, members, anchor: Math.min(...members.map((m) => m.anchor)) }) : [];
  }).map((row) => ({
    gk: row.gk, anchor: row.anchor,
    facts: row.members.flatMap((m) => (m.fact !== null ? [m.fact] : [])),
    digests: row.members.flatMap((m) => (m.digest ? [m.id] : [])),
  }));
}

/** `afresh`: home's rows read at `now` too (a given time), else as home has them cached. */
async function readIndex(now: Date, afresh: boolean): Promise<TopicIndex> {
  const connected = isCacheNotifyConnected();
  const generation = indexGeneration;
  const [seats, home] = await Promise.all([readSeats(now), homeRows(afresh ? now : undefined)]);
  const byId = new Map(seats.map(s => [s.id, s]));
  const members = seats.filter((seat) => seat.topics.length > 0);
  const bySlug = new Map(TOPICS.map((t) => [t.slug, [] as TopicMember[]]));
  for (const seat of members) for (const slug of seat.topics) bySlug.get(slug)?.push(seat);
  const parts = serverModules().flatMap((m) => (m.topics?.page?.index ? [{ name: m.name, index: m.topics.page.index }] : []));
  return {
    at: now, bySlug, rows: topicRows(members, home), byId, connected, generation,
    modules: new Map(await Promise.all(parts.map(async (p) => [p.name, await p.index(members, now)] as const))),
  };
}

let indexGeneration = 0;
let indexCaches = new WeakMap<readonly ServerModule[], Cached<TopicIndex>>();

function topicIndexCache(): Cached<TopicIndex> {
  const modules = serverModules();
  let c = indexCaches.get(modules);
  if (!c) {
    c = cached(() => readIndex(new Date(), false), { freshMs: 60_000, maxStaleMs: 180_000, listenHealthy: isCacheNotifyConnected });
    indexCaches.set(modules, c);
  }
  return c;
}

/** A given `now` reads afresh (tests, a clock other than this minute's). */
const topicIndex = (now?: Date) => (now ? readIndex(now, true) : topicIndexCache().get());

const DAY = 86400_000;
const RECENT_DAYS = 30;
export const TOPIC_PAGE_SIZE = 20;

/** A company's initial, drawn as its mark. */
/** A company's mark without a logo: its name's first letter (English pages: of its English name). */
export const monogramOf = (name: string) => name.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 1).toUpperCase();
const monogram = (t: Topic): Brand => ({ src: null, monogram: monogramOf(t.name), raster: false });

/** Every company's mark, by its topic's slug. */
let brandCaches = new WeakMap<readonly ServerModule[], Cached<Map<string, Brand>>>();

function companyBrands(): Promise<Map<string, Brand>> {
  const modules = serverModules();
  let entry = brandCaches.get(modules);
  if (!entry) {
    entry = cached(() => readBrands(modules), { freshMs: 5 * 60_000, maxStaleMs: 10 * 60_000, listenHealthy: isCacheNotifyConnected, requireListen: true });
    brandCaches.set(modules, entry);
  }
  return entry.get();
}

async function readBrands(modules: readonly ServerModule[]): Promise<Map<string, Brand>> {
  const companies = TOPICS.filter((t) => t.group === "company");
  const brands = new Map<string, Brand>(companies.map((t) => [t.slug, monogram(t)]));
  // The modules' marks over the monograms.
  for (const m of modules) {
    if (!m.topics?.marks) continue;
    for (const [slug, mark] of Object.entries(await m.topics.marks())) if (brands.has(slug)) brands.set(slug, mark);
  }
  return brands;
}

const recentCount = (rows: TopicRow[], now: Date) => rows.filter((r) => r.anchor > now.getTime() - RECENT_DAYS * DAY).length;

/** A reviewed timeline stands on its own. Feed-only pages still need sufficient coverage. */
const isIndexable = (slug: string, total: number, recent: number) =>
  !!historyFor(slug) || total >= 50 || (total >= 20 && recent > 0);

/** Reports to look at for a topic's newest one, in case the newest was withdrawn since the index was read. */
const LATEST_CANDIDATES = 3;

/**
 * Recheck only the reports a page may name: withdrawals and corrections, including the title and
 * membership, take effect even while counts are cached.
 */
async function currentSeats(ids: string[], now: Date, topics: Topic[] = TOPICS, index?: TopicIndex): Promise<Map<string, TopicMember>> {
  if (ids.length === 0) return new Map();
  if (index?.connected && isCacheNotifyConnected() && index.generation === indexGeneration && ids.every(id => index.byId.has(id))) {
    return new Map(ids.map(id => {
      const seat = index.byId.get(id)!;
      return [id, topics === TOPICS ? seat : { ...seat, topics: seat.topics.filter(slug => topics.some(t => t.slug === slug)) }];
    }));
  }
  return new Map((await readSeats(now, ids, topics)).map((s) => [s.id, s]));
}

function historyFor(slug: string) {
  return serverModules().find(m => m.topics?.history?.cards.has(slug))?.topics?.history;
}
export function historyReferences(articleId: string, row?: { title: string | null; url: string; timeline_at: Date }): string[] {
  return serverModules().flatMap(m => {
    const history = m.topics?.history;
    const extra = row && history?.additional?.({ ...row, title: row.title ?? "" });
    return [...history?.references.get(articleId) ?? [], ...extra ?? []];
  });
}

const normal = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s_.-]+/g, "");
export function historyTopic(query: string) {
  const key = normal(query);
  if (!key) return undefined;
  for (const m of serverModules()) {
    const cards = m.topics?.history?.cards;
    if (!cards) continue;
    for (const [slug, card] of cards) {
      if ([slug, card.name, ...card.aliases].some(alias => normal(alias) === key)) return { slug, name: card.name };
    }
  }
  return undefined;
}

export function loadTopicActivity(slug: string, now = new Date()) {
  const topic = findTopic(slug);
  if (topic) return historyFor(slug)?.activity(topic, now);
}

function summarize(t: Topic, index: TopicIndex, brands: Map<string, Brand>, live: Map<string, TopicMember>, last?: { date: string; title: string }): TopicSummary {
  const card = historyFor(t.slug)?.cards.get(t.slug);
  const seats = index.bySlug.get(t.slug)!;
  const rows = index.rows.get(t.slug)!;
  const recent = recentCount(rows, index.at);
  const latest = seats.slice(0, LATEST_CANDIDATES).map((s) => live.get(s.id)).find((s) => s?.topics.includes(t.slug));
  return {
    slug: t.slug,
    name: t.name,
    history: card && last ? { ...card, last: { date: last.date, title: last.title } } : card,
    group: t.group,
    definition: t.definition,
    brand: brands.get(t.slug) ?? null,
    total: rows.length,
    recent,
    indexable: isIndexable(t.slug, rows.length, recent),
    latest: latest ? { id: latest.id, title: latest.title, at: latest.at.toISOString() } : null,
  };
}

export async function listTopicSummaries(): Promise<TopicsResponse> {
  const now = new Date();
  const [index, brands, updates] = await Promise.all([
    topicIndex(), companyBrands(), Promise.all(serverModules().map(m => m.topics?.history?.latest?.(now))),
  ]);
  const last = new Map(updates.flatMap(u => u ? [...u] : []));
  const live = await currentSeats(TOPICS.flatMap((t) => index.bySlug.get(t.slug)!.slice(0, LATEST_CANDIDATES).map((s) => s.id)), new Date(), TOPICS, index);
  return { groups: TOPIC_GROUPS, topics: TOPICS.map((t) => summarize(t, index, brands, live, last.get(t.slug))) };
}

export interface TopicCount {
  slug: string;
  pages: number;
  indexable: boolean;
  /** Newest selected report timestamp in this topic, for sitemap <lastmod>. */
  latestAt: Date | null;
  /** Content identity includes removed reports and module contributions, not just the latest arrival. */
  revision?: string;
}

/** For discovery: every topic's pages and their current content identity. */
export async function topicPageCounts(now?: Date, revisions = false): Promise<TopicCount[]> {
  const index = await topicIndex(now);
  const brands = revisions ? await companyBrands() : null;
  const histories = new Map<string, string>();
  if (revisions) {
    for (const m of serverModules()) {
      const changes = await m.topics?.history?.revisions?.(index.at);
      if (changes) for (const [slug, value] of changes) histories.set(slug, value);
    }
  }
  return TOPICS.map((t) => {
    const seats = index.bySlug.get(t.slug)!;
    const rows = index.rows.get(t.slug)!;
    let revision: string | undefined;
    if (revisions) {
      const current = new Map(seats.map((s) => [s.id, s]));
      const parts = serverModules().flatMap((m) => {
        const part = m.topics?.page?.read({ topic: t, page: 1, members: seats, index: index.modules.get(m.name), now: index.at });
        return part ? [[m.name, part.part(current)]] : [];
      });
      // Rows too: a regrouping moves a report into another row, or moves a row, without changing the report.
      revision = sha256(stableJson([t, histories.get(t.slug), seats, rows.map((r) => [r.gk, r.anchor, r.members.map((m) => m.id)]), parts, brands?.get(t.slug) ?? null]));
    }
    return {
      slug: t.slug,
      pages: Math.max(1, Math.ceil(rows.length / TOPIC_PAGE_SIZE)),
      indexable: isIndexable(t.slug, rows.length, recentCount(rows, index.at)),
      latestAt: seats[0]?.at ?? null,
      ...(revision ? { revision } : {}),
    };
  });
}

const poolCounts = new Map<string, Cached<number>>();

registerLocalCacheInvalidator(scope => {
  const contentChanged = matchesCacheScope(scope, ["lists"]);
  const leaderboardChanged = matchesCacheScope(scope, ["leaderboard"], false);
  if (contentChanged || leaderboardChanged) {
    indexGeneration++;
    indexCaches = new WeakMap();
  }
  if (contentChanged) for (const count of poolCounts.values()) count.clear();
  if (leaderboardChanged) brandCaches = new WeakMap();
});

/** Every listed report of the topic, selected or not (收录). */
function poolTotal(t: Topic, now?: Date): Promise<number> {
  const read = async (at: Date) => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM publications p WHERE ${listedCondition(at)} AND ${inTopic(t)}`)[0]?.n ?? 0;
  if (now) return read(now);
  let count = poolCounts.get(t.slug);
  if (!count) poolCounts.set(t.slug, (count = cached(() => read(new Date()), { freshMs: 60_000, maxStaleMs: 180_000, listenHealthy: isCacheNotifyConnected })));
  return count.get();
}

export async function loadTopicPage(slug: string, page: number, now?: Date): Promise<TopicPage | null> {
  const topic = findTopic(slug);
  if (!topic || !Number.isInteger(page) || page < 1) return null;
  const index = await topicIndex(now);
  const seats = index.bySlug.get(slug)!;
  const rows = index.rows.get(slug)!;
  const pageCount = Math.max(1, Math.ceil(rows.length / TOPIC_PAGE_SIZE));
  if (page > pageCount) return null;
  const listed = rows.slice((page - 1) * TOPIC_PAGE_SIZE, page * TOPIC_PAGE_SIZE);
  const at = now ?? new Date();
  // Reports read again before the page names them: the seats behind its rows, the newest few for the
  // topic's latest one, and the ones the modules' parts may name.
  const recheck = [...listed.flatMap((r) => r.members.map((m) => m.id)), ...seats.slice(0, LATEST_CANDIDATES).map((s) => s.id)];
  const parts = serverModules().flatMap((m) => {
    const part = m.topics?.page?.read({ topic, page, members: seats, index: index.modules.get(m.name), now: at });
    return part ? [{ name: m.name, ...part }] : [];
  });
  for (const part of parts) recheck.push(...part.recheck);
  const [pool, brands, live, history] = await Promise.all([
    poolTotal(topic, now),
    companyBrands(),
    currentSeats(recheck, at, [topic], now ? undefined : index),
    historyFor(slug)?.read(topic, at),
  ]);
  // The rows as home assembles its own, from the seats still the topic's: a withdrawn or corrected one leaves.
  const cards = await assembleKeptRows(keptRows(listed, (id) => !!live.get(id)?.topics.includes(slug)), at);
  const groupName = TOPIC_GROUPS.find((g) => g.key === topic.group)?.name ?? "";
  const items = cards.map((c) => c.item);
  return {
    topic: { ...summarize(topic, index, brands, live, history?.events.at(-1)), groupName, poolTotal: pool },
    ...(page === 1 && history ? { history } : {}),
    modules: Object.fromEntries(parts.map((part) => [part.name, part.part(live)])),
    items,
    rows: cards.map((c) => ({ anchorAt: c.anchorAt, group: c.group, ...(c.developments ? { developments: c.developments } : {}) })),
    tagTopics: tagTopics([...new Set(items.flatMap((i) => i.tags))]),
    page,
    pageCount,
    pageSize: TOPIC_PAGE_SIZE,
  };
}

/**
 * A topic's last page, for an address past it: pages shrink as reports leave or fold into rows, and an
 * address once listed leads to where its last entries now are. Null for a topic that does not exist.
 */
export async function topicLastPage(slug: string, now?: Date): Promise<number | null> {
  if (!findTopic(slug)) return null;
  const index = await topicIndex(now);
  return Math.max(1, Math.ceil(index.rows.get(slug)!.length / TOPIC_PAGE_SIZE));
}

const STORY_TOPICS = 6;

/** The topics of a story's reports, most reports first. */
export async function topicsOfStory(storyId: number, now = new Date()): Promise<TopicLink[]> {
  const rows = await sql<TopicText[]>`
    SELECT DISTINCT ON (p.article_id) p.title, p.original_title AS "originalTitle", p.tags
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    JOIN sources s ON s.id = p.source_id
    WHERE f.story_id = ${storyId} AND ${evidenceCondition()} AND ${storyReportCondition(now)}
    ORDER BY p.article_id`;
  return topicsOfStoryFromReports(rows);
}

export function topicsOfStoryFromReports(rows: TopicText[]): TopicLink[] {
  const reports = new Map<string, number>();
  for (const r of rows) for (const slug of matchTopicSlugs(r)) reports.set(slug, (reports.get(slug) ?? 0) + 1);
  const slugs = [...reports].sort(([a, x], [b, y]) => y - x || position(a) - position(b)).map(([slug]) => slug);
  return topicLinks(slugs.slice(0, STORY_TOPICS));
}
