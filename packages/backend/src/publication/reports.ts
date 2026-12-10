// Reports through the public read layer: website DTOs and the v1 shapes. Only real reports are
// listed; a missing date is a 404, never another day. Withdrawn citations are marked, not shown.
import type { PeriodKind, ReportCitation, ReportDetail, ReportIndexEntry, ReportKind, ReportNavigationEntry } from "@aihot/contracts/reports";
import { REPORTS, SITE, withSubject } from "@aihot/site";
import { survivingStory } from "../events/identity.ts";
import { sql } from "../db.ts";
import { isCacheNotifyConnected, matchesCacheScope, registerLocalCacheInvalidator } from "../lib/cache-notify.ts";
import { cached, type Cached } from "../lib/cache.ts";
import { proxiedImage, proxiedImageSet } from "../media/imgproxy.ts";
import { isoWeekRange, monthRange } from "@aihot/contracts/time";
import { dailyUrl, itemUrl, periodUrl } from "./links.ts";
import { publicSourceName } from "./rules.ts";
import { listedCondition } from "./scope.ts";
import { mentionsIn } from "./mentions.ts";

export type { PeriodKind, ReportKind };

/** Stable daily section key carried on v1 sections without entering JSON wire output (for English section labels). */
export const SECTION_KEY = Symbol("section key");

export interface V1ReportLinks { aihot: string | null; original: string }
export interface V1ReportSource { id?: string; name: string }
export interface V1ReportAttribution { name: string; url: string }
export interface V1DailyItem {
  id: string | null;
  title: string;
  summary: string;
  source: V1ReportSource;
  links: V1ReportLinks;
  attribution: V1ReportAttribution;
}
export interface V1DailyFlash {
  id: string | null;
  title: string;
  source: V1ReportSource;
  links: V1ReportLinks;
  publishedAt: string;
  attribution: V1ReportAttribution;
}
export interface V1DailySection {
  label: string;
  items: V1DailyItem[];
  [SECTION_KEY]?: string;
}
export interface V1DailyReport {
  date: string;
  generatedAt: string;
  windowStart: string;
  windowEnd: string;
  links: { aihot: string };
  attribution: V1ReportAttribution;
  lead: { title: string; leadParagraph: string } | null;
  sections: V1DailySection[];
  flashes: V1DailyFlash[];
  highlights: V1DailyItem[];
}
export interface V1DailyResponse {
  schemaVersion: 1;
  report: V1DailyReport;
}
export interface V1PeriodItem {
  id: string | null;
  title: string;
  summary: string;
  source: V1ReportSource;
  links: V1ReportLinks;
  publishedAt: string | null;
  attribution: V1ReportAttribution;
}
export interface V1PeriodSection {
  label: string;
  summary: string | null;
  items: V1PeriodItem[];
}
export interface V1PeriodReport {
  week?: string;
  month?: string;
  periodStart: string | null;
  periodEnd: string | null;
  generatedAt: string;
  windowStart: string;
  windowEnd: string;
  links: { aihot: string };
  attribution: V1ReportAttribution;
  headline: string | null;
  overview: string | null;
  sections: V1PeriodSection[];
  [COMPOSED_OVERVIEW]?: ComposedOverview;
}
export interface V1PeriodResponse {
  schemaVersion: 1;
  report: V1PeriodReport;
}

interface ReportRow {
  kind: ReportKind;
  key: string;
  window_start: Date;
  window_end: Date;
  content: Record<string, any>;
  generated_at: Date;
}

interface Availability {
  available: boolean;
  /** The article's public summary, for issues saved before summaries were frozen into them. */
  summary: string | null;
  firstParty: boolean;
  sourceId: string | null;
  sourceName: string | null;
  sourceIcon: string | null;
  publishedAt: Date | null;
  storyId: string | null;
}

async function availability(ids: string[]): Promise<Map<string, Availability>> {
  const out = new Map<string, Availability>();
  if (ids.length === 0) return out;
  const rows = await sql<{ id: string; available: boolean; summary: string | null; first_party: boolean; source_id: string; source_name: string | null; icon_url: string | null; story_id: string | null; at: Date | null }[]>`
    SELECT p.article_id AS id, (${listedCondition(new Date())}) AS available, p.summary, (s.tier = 'T1') AS first_party, p.source_id, s.name AS source_name, s.icon_url,
      coalesce(merged_st.public_id, direct_st.public_id)::text AS story_id, coalesce(p.published_at, p.discovered_at) AS at
    FROM publications p LEFT JOIN sources s ON s.id = p.source_id
    LEFT JOIN stories direct_st ON direct_st.id = p.story_id
    LEFT JOIN LATERAL (
      SELECT root.public_id FROM (${survivingStory(sql`direct_st.merged_into`)}) root WHERE direct_st.merged_into IS NOT NULL
    ) merged_st ON direct_st.merged_into IS NOT NULL
    WHERE p.article_id IN ${sql(ids)}`;
  for (const r of rows) {
    out.set(r.id, {
      available: r.available,
      summary: r.summary,
      firstParty: r.first_party,
      sourceId: r.source_id,
      sourceName: r.source_name,
      sourceIcon: r.icon_url,
      publishedAt: r.at,
      storyId: r.story_id,
    });
  }
  return out;
}

/** Ids among `ids` that are no longer public. Ids absent from this database stay cited as published. */
async function unavailableIds(ids: string[]): Promise<Set<string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Set();
  const rows = await sql<{ id: string }[]>`
    SELECT p.article_id AS id FROM publications p
    WHERE p.article_id = ANY(${unique}::text[]) AND NOT (${listedCondition(new Date())})`;
  return new Set(rows.map((r) => r.id));
}

/**
 * Directory/feed metadata only: citation summaries and full report prose stay in the detail read. Issue
 * numbers come from the persisted `issue_number` assigned on publication, falling back to series order
 * only for unbackfilled rows.
 */
export async function reportIndexRows(kind: ReportKind, limit: number) {
  return sql<{ key: string; issue_number: number; content: Record<string, any>; generated_at: Date }[]>`
    SELECT key, generated_at, coalesce(issue_number, (row_number() OVER (ORDER BY key))::int) AS issue_number, jsonb_build_object(
      'lead', content->'lead', 'headline', content->'headline', 'title', content->'title',
      'leadItemId', content->'leadItemId', 'highlights', content->'highlights',
      CASE WHEN kind = 'daily' THEN 'sections' ELSE 'themes' END,
      jsonb_build_array(jsonb_build_object(CASE WHEN kind = 'daily' THEN 'items' ELSE 'storyRefs' END,
        (SELECT coalesce(jsonb_agg(jsonb_build_object('itemId', item->'itemId', 'title', item->'title') ORDER BY ord), '[]'::jsonb)
         FROM jsonb_array_elements(jsonb_path_query_array(content,
           CASE WHEN kind = 'daily' THEN '$.sections[*].items[*]'::jsonpath ELSE '$.themes[*].storyRefs[*]'::jsonpath END
         )) WITH ORDINALITY AS cited(item, ord))))) AS content
    FROM reports WHERE kind = ${kind} ORDER BY key DESC LIMIT ${limit}`;
}

/** The entries an issue cites in reading order: a daily's sections, a weekly's or monthly's themes. */
function entriesOf(content: Record<string, any>, kind: "daily" | "periodic"): Array<Record<string, any>> {
  return kind === "daily" ? (content.sections ?? []).flatMap((s: any) => s.items ?? []) : (content.themes ?? []).flatMap((t: any) => t.storyRefs ?? []);
}

/**
 * The entries an issue may lead with, in order. An issue that names its lead item (composed by rule)
 * leads with that entry, then its highlights, then the rest; an issue without a written lead with its
 * entries as cited. A written lead is matched to its citation just as its cover is, so its
 * withdrawal can replace that lead too. An unmatched written lead has no individual citation.
 */
function leadCandidates(content: Record<string, any>, kind: "daily" | "periodic"): Array<Record<string, any>> {
  const entries = entriesOf(content, kind);
  const leadId = content.leadItemId ?? writtenLeadId(content, kind, entries);
  if (!leadId) return (kind === "daily" ? content.lead?.title : periodicHeadline(content)) ? [] : entries;
  const byId = new Map(entries.filter((e) => e.itemId).map((e) => [String(e.itemId), e]));
  const order = new Set([leadId, ...(content.highlights ?? []), ...entries.map((e) => e.itemId)].filter(Boolean).map(String));
  return [...order].map((id) => byId.get(id)).filter((e): e is Record<string, any> => !!e);
}

export interface IssueLead { itemId: string | null; title: string; leadParagraph: string | null }

/** A written lead's citation, using the same title match as a daily's front-page picture. */
function writtenLeadId(content: Record<string, any>, kind: "daily" | "periodic", entries = entriesOf(content, kind)): string | null {
  const title = kind === "daily" ? content.lead?.title : periodicHeadline(content);
  if (!title) return null;
  return leadItemOf(title, [], entries as ReportCitation[])?.itemId ?? null;
}

/**
 * The lead an issue shows, everywhere it is shown (page, indexes, feeds, v1, MCP). An issue that
 * names its lead item leads with that entry's own title and summary; once the item is withdrawn, the
 * next candidate still public leads in its own words, so a withdrawn report is never set above the
 * others. An earlier issue keeps its written lead, else its first cited item still public. A weekly's
 * or monthly's lead has no paragraph of its own (see periodOverview). `gone` must cover the candidates
 * before the first public one (see {@link unavailableHeadlineIds}); entries read without summaries lead
 * without a paragraph.
 */
export function issueLead(content: Record<string, any>, kind: "daily" | "periodic", gone: Set<string>): IssueLead | null {
  const candidates = leadCandidates(content, kind);
  if (!candidates.length) {
    const title = kind === "daily" ? content.lead?.title : periodicHeadline(content);
    return title ? { itemId: null, title: String(title), leadParagraph: kind === "daily" ? content.lead?.leadParagraph ?? null : null } : null;
  }
  const first = candidates.find((e) => !e.itemId || !gone.has(String(e.itemId)));
  if (!first) return null;
  const lead = { itemId: first.itemId ? String(first.itemId) : null, title: String(first.title ?? "") };
  const writtenId = content.leadItemId ? null : writtenLeadId(content, kind);
  if (writtenId && first.itemId === writtenId) return { ...lead,
    title: String(kind === "daily" ? content.lead.title : periodicHeadline(content)),
    leadParagraph: kind === "daily" ? content.lead.leadParagraph ?? null : null };
  if (kind === "periodic") return { ...lead, leadParagraph: null };
  const own = first.itemId === content.leadItemId && typeof content.lead?.leadParagraph === "string";
  return { ...lead, leadParagraph: own ? content.lead.leadParagraph : (content.leadItemId || writtenId) && typeof first.summary === "string" ? first.summary : null };
}

/**
 * Projected indexes and feeds keep no citation prose. Fetch just a replacement lead's frozen
 * paragraph after choosing it, in one batch; the 400-issue navigation stays free of full summaries.
 */
async function dailyLeads(rows: Array<{ key: string; content: Record<string, any> }>, gone: Set<string>): Promise<Map<string, IssueLead | null>> {
  const leads = new Map(rows.map((r) => [r.key, issueLead(r.content, "daily", gone)]));
  const replacements = rows.flatMap((r) => {
    const lead = leads.get(r.key);
    return lead?.itemId && lead.leadParagraph === null && (r.content.leadItemId || writtenLeadId(r.content, "daily"))
      ? [{ key: r.key, item_id: lead.itemId }] : [];
  });
  if (!replacements.length) return leads;
  const paragraphs = await sql<{ key: string; summary: string | null }[]>`
    SELECT r.key, (SELECT i->>'summary' FROM jsonb_path_query(r.content, '$.sections[*].items[*]') i
      WHERE i->>'itemId' = wanted.item_id LIMIT 1) AS summary
    FROM reports r JOIN jsonb_to_recordset(${sql.json(replacements)}) AS wanted(key text, item_id text) ON wanted.key = r.key
    WHERE r.kind = 'daily'`;
  for (const p of paragraphs) leads.get(p.key)!.leadParagraph = p.summary;
  return leads;
}

/** What a composed overview says: how many stories the issue carries and the titles it names, each with its article. */
export interface ComposedOverview {
  count: number;
  named: Array<{ title: string; itemId: string | null }>;
}

/**
 * Kept on a weekly's or monthly's answer whose overview periodOverview composed, under this key, which JSON leaves
 * out: English pages say that overview in English (publication/english.ts).
 */
export const COMPOSED_OVERVIEW = Symbol("composed overview");

/**
 * A weekly's or monthly's overview: the one written for it, else what it carries, naming the first three
 * of its lead, highlights and entries still public. `gone` must cover every entry.
 */
function periodOverview(content: Record<string, any>, kind: "weekly" | "monthly", gone: Set<string>): { text: string | null; composed: ComposedOverview | null } {
  const changed = entriesOf(content, "periodic").some((e) => e.itemId && gone.has(e.itemId));
  if (!changed && typeof content.overview === "string" && content.overview) return { text: content.overview, composed: null };
  const shown = leadCandidates(content, "periodic").filter((e) => !e.itemId || !gone.has(String(e.itemId)));
  if (!shown.length) return { text: null, composed: null };
  const named = shown.slice(0, 3).map((e) => ({ title: String(e.title), itemId: e.itemId ? String(e.itemId) : null }));
  return {
    text: `${kind === "weekly" ? "本周" : "本月"} ${shown.length} ${REPORTS.entry.measure}${REPORTS.entry.noun}，最受关注的是：${named.map((n) => n.title).join("；")}。`,
    composed: { count: shown.length, named },
  };
}

/** A weekly or monthly's own headline; the composer's "<site name> 周报 · 2026-W38" names the issue, not its news. */
function periodicHeadline(content: Record<string, any>): string | null {
  const text = String(content.headline ?? content.title ?? "");
  const issueName = text.startsWith(`${SITE.name} `) && /^[周月]报 · /.test(text.slice(SITE.name.length + 1));
  return text && !issueName ? text : null;
}

/** Check only the first possible lead of each report; advance reports whose candidate was withdrawn. */
export async function unavailableHeadlineIds(rows: Array<{ content: Record<string, any> }>, kind: "daily" | "periodic"): Promise<Set<string>> {
  const reports = rows.map((r) => leadCandidates(r.content, kind)).filter((items) => items.length > 0);
  const gone = new Set<string>();
  const checked = new Set<string>();
  while (true) {
    const candidates = reports.map((items) => items.find((i) => !i.itemId || !gone.has(i.itemId))?.itemId)
      .filter((id): id is string => !!id && !checked.has(id));
    if (!candidates.length) return gone;
    for (const id of await unavailableIds(candidates)) gone.add(id);
    for (const id of candidates) checked.add(id);
  }
}

export interface ReportFrontSummary {
  leadTitle: string | null;
  /** Atomic Chinese/text fields that english.ts `front` + `issueTitle` require in English for the EN page to be indexable. */
  atomicTexts: string[];
}

/**
 * Resolves visible lead titles and atomic English-readiness texts for a batch of reports,
 * matching loadReport + english.ts `front` / `issueTitle` without loading full per-report availability.
 */
export async function reportFrontTexts(
  rows: Array<{ kind: ReportKind; key: string; content: Record<string, any> }>,
): Promise<Map<string, ReportFrontSummary>> {
  const dailies = rows.filter((r) => r.kind === "daily");
  const periodics = rows.filter((r) => r.kind !== "daily");
  const periodicItemIds = periodics.flatMap((r) => entriesOf(r.content, "periodic").map((e) => e.itemId).filter((id): id is string => typeof id === "string" && !!id));
  // Dailies without a written lead fall back to the first still-available highlight entry (and may read
  // the article's current summary when the frozen citation omitted one), matching loadReport + citationMetadata.
  const dailyFallbackIds: string[] = [];
  for (const r of dailies) {
    const c = r.content;
    const hasCitedLead = !!c.leadItemId || !!writtenLeadId(c, "daily");
    if (hasCitedLead || c.lead?.title?.trim()) continue;
    const entries = entriesOf(c, "daily");
    const byId = new Map(entries.filter((e) => e.itemId).map((e) => [String(e.itemId), e]));
    const hlIds: string[] = Array.isArray(c.highlights) ? c.highlights.map((h: any) => typeof h === "string" ? h : h?.itemId).filter(Boolean) : [];
    const candidates = hlIds.length ? hlIds.map((id) => byId.get(String(id))).filter((e): e is Record<string, any> => !!e) : entries.slice(0, 3);
    for (const cand of candidates) if (cand.itemId) dailyFallbackIds.push(String(cand.itemId));
  }
  const [goneDailyHead, fallbackAvail, gonePeriodic] = await Promise.all([
    dailies.length ? unavailableHeadlineIds(dailies, "daily") : Promise.resolve(new Set<string>()),
    dailyFallbackIds.length ? availability(dailyFallbackIds) : Promise.resolve(new Map<string, Availability>()),
    periodicItemIds.length ? unavailableIds(periodicItemIds) : Promise.resolve(new Set<string>()),
  ]);
  const goneDaily = new Set(goneDailyHead);
  for (const [id, avail] of fallbackAvail) if (!avail.available) goneDaily.add(id);
  const out = new Map<string, ReportFrontSummary>();
  for (const r of rows) {
    const c = r.content;
    const atomic: Array<string | null | undefined> = [];
    if (r.kind === "daily") {
      const hasCitedLead = !!c.leadItemId || !!writtenLeadId(c, "daily");
      const named = hasCitedLead ? issueLead(c, "daily", goneDaily) : null;
      const leadTitle = (hasCitedLead ? named?.title : c.lead?.title)?.trim() || null;
      const leadParagraph = hasCitedLead ? named?.leadParagraph ?? null : c.lead?.leadParagraph ?? null;
      if (leadTitle) {
        atomic.push(leadTitle, leadParagraph);
      } else {
        const entries = entriesOf(c, "daily");
        const byId = new Map(entries.filter((e) => e.itemId).map((e) => [String(e.itemId), e]));
        const hlIds: string[] = Array.isArray(c.highlights) ? c.highlights.map((h: any) => typeof h === "string" ? h : h?.itemId).filter(Boolean) : [];
        const candidates = hlIds.length ? hlIds.map((id) => byId.get(String(id))).filter((e): e is Record<string, any> => !!e) : entries.slice(0, 3);
        const fallback = candidates.find((e) => !e.itemId || !goneDaily.has(String(e.itemId)));
        if (fallback) {
          const fallbackSummary = fallback.summary ?? (fallback.itemId ? fallbackAvail.get(String(fallback.itemId))?.summary ?? null : null);
          atomic.push(fallback.title, fallbackSummary);
        }
      }
      const newsLead = issueLead(c, "daily", goneDaily)?.title.trim() || null;
      out.set(`${r.kind}/${r.key}`, { leadTitle: newsLead ?? leadTitle, atomicTexts: atomic.filter((t): t is string => typeof t === "string" && !!t) });
    } else {
      const hasCitedLead = !!c.leadItemId || !!writtenLeadId(c, "periodic");
      const named = hasCitedLead ? issueLead(c, "periodic", gonePeriodic) : null;
      const period = periodOverview(c, r.kind, gonePeriodic);
      const headline = periodicHeadline(c);
      const leadTitle = (hasCitedLead ? named?.title : c.lead?.title ?? headline)?.trim() || null;
      const defaultTitle = r.kind === "weekly" ? `${SITE.name} 周报 · ${r.key}` : `${SITE.name} 月报 · ${r.key}`;
      const pageTitle = String((hasCitedLead && c.title === headline ? named?.title : c.title) ?? defaultTitle);
      if (pageTitle !== defaultTitle) atomic.push(pageTitle);
      if (period.composed) {
        atomic.push(leadTitle, ...period.composed.named.map((n) => n.title));
      } else {
        atomic.push(leadTitle, period.text);
      }
      const newsLead = issueLead(c, "periodic", gonePeriodic)?.title.trim() || null;
      out.set(`${r.kind}/${r.key}`, { leadTitle: newsLead ?? leadTitle, atomicTexts: atomic.filter((t): t is string => typeof t === "string" && !!t) });
    }
  }
  return out;
}

/** Ids among the cited items that are no longer public, from an availability read. */
const goneIn = (avail: Map<string, Availability>) => new Set([...avail].filter(([, a]) => !a.available).map(([id]) => id));

/** Items absent from this database (older than the imported window) stay cited as they were published. */
const stillPublic = (raw: Record<string, any>, avail: Map<string, Availability>) => !raw.itemId || (avail.get(raw.itemId)?.available ?? true);

/** Frozen citation fields, with current source metadata and a public summary only if none was saved. */
function citationMetadata(raw: Record<string, any>, a: Availability | undefined) {
  return {
    summary: raw.summary ?? a?.summary ?? null,
    sourceName: String(a?.sourceName ?? raw.sourceName ?? raw.source?.name ?? ""),
    sourceUrl: String(raw.sourceUrl ?? raw.links?.original ?? ""),
    publishedAt: a?.publishedAt?.toISOString() ?? (raw.publishedAt ? new Date(raw.publishedAt).toISOString() : null),
  };
}

/** An introduction cannot keep quoting an unavailable entry after that entry leaves its section. */
function sectionSummary(section: Record<string, any>, avail: Map<string, Availability>): string | null {
  if ((section.storyRefs ?? []).some((e: Record<string, any>) => !stillPublic(e, avail))) return null;
  return typeof section.summary === "string" && section.summary ? section.summary : null;
}

function citationFrom(raw: Record<string, any>, avail: Map<string, Availability>): ReportCitation {
  const id = raw.itemId ?? null;
  const a = id ? avail.get(id) : undefined;
  if (!stillPublic(raw, avail)) {
    // Withdrawn since: the reader sees a marked title; the summary and links are not sent at all.
    return {
      itemId: id, title: String(raw.title ?? ""), summary: null, sourceName: "", sourceUrl: "", sourceIconUrl: null,
      firstParty: false, publishedAt: null, available: false,
    };
  }
  const iconSrcSet = a?.sourceIcon ? proxiedImageSet(a.sourceIcon, "avatar") : null;
  const metadata = citationMetadata(raw, a);
  return {
    itemId: id,
    title: String(raw.title ?? ""),
    ...metadata,
    sourceId: a?.sourceId ?? (typeof raw.sourceId === "string" ? raw.sourceId : null),
    sourceName: publicSourceName(metadata.sourceName),
    sourceIconUrl: a?.sourceIcon ? proxiedImage(a.sourceIcon, "avatar") : null,
    ...(iconSrcSet ? { sourceIconSrcSet: iconSrcSet } : {}),
    firstParty: a?.firstParty ?? false,
    available: true,
  };
}

/**
 * How many sources an issue cites: those of its entries still public and of what is listed under them, as
 * the database has them, else as the issue recorded them.
 */
function citedSources(content: Record<string, any>, kind: "daily" | "periodic", avail: Map<string, Availability>): number {
  const cited = entriesOf(content, kind).filter((e) => stillPublic(e, avail)).flatMap((e) => [e, ...(e.related ?? [])]);
  return new Set(cited.filter((e) => stillPublic(e, avail)).map((e) => (e.itemId ? avail.get(e.itemId)?.sourceId : undefined) ?? e.sourceId).filter(Boolean)).size;
}

/** How many of the event's other developments a daily entry lists under it. */
const LISTED_DEVELOPMENTS = 4;

/**
 * A cited entry with what a daily entry composed by rule adds: how many other sources reported the
 * event, the event's other developments listed under it (the first few, titles only), and the earlier
 * daily it follows.
 */
function entryCitation(raw: Record<string, any>, avail: Map<string, Availability>): ReportCitation {
  const citation = citationFrom(raw, avail);
  if (!citation.available) return citation;
  const related: ReportCitation[] = (raw.related ?? []).slice(0, LISTED_DEVELOPMENTS).map((r: Record<string, any>) => ({ ...citationFrom(r, avail), summary: null }));
  const storyId = raw.itemId ? avail.get(raw.itemId)?.storyId : null;
  return {
    ...citation,
    ...(Number(raw.sources) > 1 ? { otherSources: Number(raw.sources) - 1, ...(storyId ? { storyId } : {}) } : {}),
    ...(related.length ? { related } : {}),
    ...(typeof raw.followUp === "string" ? { followUp: raw.followUp } : {}),
  };
}

const bigrams = (text: string) => {
  const chars = [...text.toLowerCase().replace(/[\s\p{P}]/gu, "")];
  return new Set(chars.slice(1).map((ch, i) => chars[i] + ch));
};

/**
 * The item a daily's front page leads with. Without an editors' lead it is the first highlight (else
 * the first story), as the page sets it. The editors' lead is written about one of the items, so it is
 * the item whose title shares most of the lead's character pairs, if most of them are shared; a lead
 * that matches no item clearly has none.
 */
export function leadItemOf(leadTitle: string | undefined, highlights: ReportCitation[], all: ReportCitation[]): ReportCitation | undefined {
  if (!leadTitle) return highlights.find((c) => c.available) ?? all.find((c) => c.available);
  const want = bigrams(leadTitle);
  if (want.size === 0) return undefined;
  let best: { c: ReportCitation; share: number } | undefined;
  for (const c of all) {
    const have = bigrams(c.title);
    const share = [...want].filter((b) => have.has(b)).length / want.size;
    if (!best || share > best.share) best = { c, share };
  }
  return best && best.share >= 0.5 ? best.c : undefined;
}

/**
 * A picture for the front page's lead item: its own first sizeable image, else one from another public
 * report of the same event (first-hand first). Items shown as summaries only lend no pictures.
 */
async function leadCover(itemId: string): Promise<{ url: string; srcSet?: string; width: number | null; height: number | null } | null> {
  const [row] = await sql<{ m: { url: string; width?: number; height?: number } }[]>`
    SELECT img.m
    FROM publications p JOIN articles a ON a.id = p.article_id
    CROSS JOIN LATERAL (
      SELECT m FROM jsonb_array_elements(coalesce(a.media, '[]'::jsonb)) m
      WHERE m->>'kind' = 'image' AND coalesce((m->>'width')::numeric, 800) >= 480
        AND coalesce(m->>'url', '') ~* '^https?://'
        AND NOT (btrim(m->>'url') = ANY(p.stripped_images))
      LIMIT 1
    ) img
    WHERE (p.article_id = ${itemId} OR p.fact_id IN (SELECT f.id FROM facts f WHERE f.story_id = (SELECT story_id FROM publications WHERE article_id = ${itemId})))
      AND ${listedCondition(new Date())} AND p.body_mode <> 'summary'
    ORDER BY (p.article_id = ${itemId}) DESC, p.first_party DESC, coalesce(p.score, 0) DESC, p.article_id
    LIMIT 1`;
  if (!row) return null;
  const url = proxiedImage(row.m.url, "full");
  if (!url) return null;
  const srcSet = proxiedImageSet(row.m.url, "hero");
  return { url, ...(srcSet ? { srcSet } : {}), width: typeof row.m.width === "number" ? row.m.width : null, height: typeof row.m.height === "number" ? row.m.height : null };
}

function readingMinutes(text: string): number {
  return Math.max(1, Math.round([...text].length / 450));
}

async function neighbors(kind: ReportKind, key: string): Promise<{ prev: string | null; next: string | null }> {
  const [row] = await sql<{ prev: string | null; next: string | null }[]>`
    SELECT (SELECT key FROM reports WHERE kind = ${kind} AND key < ${key} ORDER BY key DESC LIMIT 1) AS prev,
      (SELECT key FROM reports WHERE kind = ${kind} AND key > ${key} ORDER BY key ASC LIMIT 1) AS next`;
  return { prev: row?.prev ?? null, next: row?.next ?? null };
}

/** Whether each report an issue cites is still public: its entries, what is listed under them, its flashes. */
function issueIds(c: Record<string, any>): string[] {
  const entries: Array<Record<string, any>> = [
    ...(c.sections ?? []).flatMap((s: any) => s.items ?? []),
    ...(c.flashes ?? []),
    ...(c.themes ?? []).flatMap((t: any) => t.storyRefs ?? []),
    ...(c.picks ?? []),
  ];
  const rawItems = [...entries, ...entries.flatMap((e) => e.related ?? [])];
  return rawItems.map(i => i.itemId).filter(Boolean);
}

function issueAvailability(c: Record<string, any>) {
  return availability([...new Set(issueIds(c))]);
}

/**
 * An issue's citations as its page shows them, and the one it leads with: the item it names (an issue composed
 * by rule records it), or the one standing in for it once withdrawn (issueLead); an earlier daily's written
 * lead matched by title; without a lead of its own, its first highlight still public, else its first entry.
 */
function issueAsShown(kind: ReportKind, c: Record<string, any>, avail: Map<string, Availability>, gone = goneIn(avail)) {
  const cite = (raw: Record<string, any>) => entryCitation(raw, avail);
  const sections: ReportDetail["sections"] = kind === "daily"
    ? (c.sections ?? []).map((s: any) => ({ ...(typeof s.key === "string" ? { key: s.key } : {}), label: String(s.label), summary: null, items: (s.items ?? []).map(cite) }))
    : (c.themes ?? []).map((t: any) => ({ ...(typeof t.key === "string" ? { key: t.key } : {}), label: String(t.heading), summary: sectionSummary(t, avail), items: (t.storyRefs ?? []).map(cite) }));
  const all = sections.flatMap((s) => s.items);
  // A thin daily's highlights also name the reports it was filled with (picks), which never lead it.
  const highlightable = [...all, ...(c.picks ?? []).map(cite)];
  const highlightIds: string[] = c.highlights ?? [];
  const highlights = highlightIds.length
    ? highlightIds.map((id) => highlightable.find((x: ReportCitation) => x.itemId === id)).filter((x): x is ReportCitation => !!x)
    : all.slice(0, 3);
  const flashes: ReportCitation[] = (c.flashes ?? []).map(cite);
  const hasCitedLead = !!c.leadItemId || !!writtenLeadId(c, kind === "daily" ? "daily" : "periodic");
  const named = hasCitedLead ? issueLead(c, kind === "daily" ? "daily" : "periodic", gone) : null;
  const leadItem = hasCitedLead
    ? all.find((x) => x.itemId === named?.itemId)
    : kind === "daily" ? leadItemOf(c.lead?.title, highlights, all) : (highlights.find((x) => x.available) ?? all.find((x) => x.available));
  const leadItemId = (kind === "daily" || c.leadItemId) && leadItem?.available ? leadItem.itemId : null;
  return { sections, all, highlights, flashes, gone, hasCitedLead, named, leadItem, leadItemId };
}

export async function loadReport(kind: ReportKind, key: string): Promise<ReportDetail | null> {
  // Persisted issue_number stays fixed; fallback counts every issue up to it for unbackfilled rows.
  const [r] = await sql<(Pick<ReportRow, "content" | "generated_at" | "window_start" | "window_end"> & { issue_number: number })[]>`
    SELECT r.content, r.generated_at, r.window_start, r.window_end,
      coalesce(r.issue_number, (SELECT count(*)::int FROM reports earlier WHERE earlier.kind = r.kind AND earlier.key <= r.key)) AS issue_number
    FROM reports r WHERE r.kind = ${kind} AND r.key = ${key}`;
  if (!r) return null;
  const c = r.content;
  const avail = await issueAvailability(c);
  const { sections, all, highlights, flashes, gone, hasCitedLead, named, leadItem, leadItemId } = issueAsShown(kind, c, avail);
  const text = [c.lead?.leadParagraph ?? "", c.overview ?? "", ...all.flatMap((i: ReportCitation) => [`${i.title}${i.summary ?? ""}`, ...(i.related ?? []).map((r) => r.title)])].join("");
  const period = kind === "daily" ? null : periodOverview(c, kind, gone);
  const overview = kind === "daily" ? c.overview ?? null : period!.text;
  // An earlier weekly's or monthly's picture is captioned with the item it comes from.
  const [{ prev, next }, picture] = await Promise.all([neighbors(kind, key), leadItem?.itemId && leadItem.available ? leadCover(leadItem.itemId) : null]);
  const cover = picture && leadItem ? { ...picture, caption: kind === "daily" || c.leadItemId ? null : leadItem.title } : null;
  const headline = kind === "daily" ? null : periodicHeadline(c);
  const lead = hasCitedLead
    ? (named ? { title: named.title, leadParagraph: (kind === "daily" ? named.leadParagraph : overview) ?? "" } : null)
    : kind === "daily" ? c.lead ?? null
      : c.lead ? { ...c.lead, leadParagraph: overview ?? "" } : (headline ? { title: headline, leadParagraph: overview ?? "" } : null);
  const title = kind === "daily" ? `${withSubject("日报")} · ${key}`
    : String((hasCitedLead && c.title === headline ? named?.title : c.title) ?? (kind === "weekly" ? `${SITE.name} 周报 · ${key}` : `${SITE.name} 月报 · ${key}`));
  const detail: ReportDetail = {
    kind,
    key,
    issueNumber: r.issue_number,
    title,
    generatedAt: r.generated_at.toISOString(),
    windowStart: r.window_start.toISOString(),
    windowEnd: r.window_end.toISOString(),
    lead,
    leadItemId,
    overview,
    highlights,
    sections,
    flashes,
    cover,
    metrics: {
      ...c.metrics,
      ...(c.metrics?.firstPartyEvents !== undefined ? { firstPartyEvents: all.filter((i) => i.firstParty).length } : {}),
      ...(c.metrics?.sourcesCount !== undefined ? { sourcesCount: citedSources(c, kind === "daily" ? "daily" : "periodic", avail) } : {}),
    },
    readingMinutes: readingMinutes(text),
    prev,
    next,
    // The texts the issue's page draws: its lead, overview and each section's summary and stories.
    mentions: await mentionsIn([lead?.leadParagraph, overview, ...sections.flatMap((s) => [s.summary, ...s.items.map((i) => i.summary)])]),
  };
  return period?.composed ? Object.assign(detail, { [COMPOSED_OVERVIEW]: period.composed }) : detail;
}

type FirstDaily = { key: string; lead: boolean };

function listedCitations(shown: ReturnType<typeof issueAsShown>) {
  return [...shown.all.flatMap(e => [e, ...(e.related ?? [])]), ...shown.flashes, ...shown.highlights];
}

const firstDailyMap = cached(async () => {
  // Keep citation order, including empty/historical entries and picks used to fill thin issues.
  const issues = await sql<{ key: string; content: Record<string, any> }[]>`
    SELECT key, jsonb_build_object(
      'lead', content->'lead', 'leadItemId', content->'leadItemId', 'highlights', content->'highlights',
      'sections', jsonb_build_array(jsonb_build_object('items', (
        SELECT jsonb_agg(jsonb_build_object('itemId', item->'itemId', 'title', item->'title',
          'related', (SELECT jsonb_agg(jsonb_build_object('itemId', r->'itemId') ORDER BY n)
                      FROM jsonb_path_query(item, '$.related[*]') WITH ORDINALITY AS rel(r, n))) ORDER BY pos)
        FROM jsonb_path_query(content, '$.sections[*].items[*]') WITH ORDINALITY AS entries(item, pos)))),
      'picks', (SELECT jsonb_agg(jsonb_build_object('itemId', item->'itemId', 'title', item->'title') ORDER BY pos)
                FROM jsonb_path_query(content, '$.picks[*]') WITH ORDINALITY AS picks(item, pos)),
      'flashes', (SELECT jsonb_agg(jsonb_build_object('itemId', item->'itemId') ORDER BY pos)
                  FROM jsonb_path_query(content, '$.flashes[*]') WITH ORDINALITY AS flashes(item, pos))) AS content
    FROM reports WHERE kind = 'daily' ORDER BY key ASC`;
  const gone = await unavailableIds(issues.flatMap(r => issueIds(r.content)));
  const unavailable: Availability = { available: false, summary: null, firstParty: false, sourceId: null,
    sourceName: null, sourceIcon: null, publishedAt: null, storyId: null };
  const avail = new Map([...gone].map(id => [id, unavailable]));
  const first = new Map<string, FirstDaily>();
  for (const { key, content } of issues) {
    const shown = issueAsShown("daily", content, avail, gone);
    for (const { itemId, available } of listedCitations(shown)) {
      if (itemId && available && !first.has(itemId)) first.set(itemId, { key, lead: itemId === shown.leadItemId });
    }
  }
  return first;
}, { freshMs: 5 * 60_000, maxStaleMs: 10 * 60_000, listenHealthy: isCacheNotifyConnected, requireListen: true });

/**
 * The first daily whose page lists an article, as an entry, a flash, a development listed under an entry
 * still public or one of the highlights a thin issue was filled with, while the article itself is (an issue
 * strikes through what it no longer lists); `lead`: that issue leads with it. Both as the issue's page shows
 * them (issueAsShown).
 */
export async function firstDaily(itemId: string): Promise<{ key: string; lead: boolean } | null> {
  if (isCacheNotifyConnected()) return (await firstDailyMap.get()).get(itemId) ?? null;
  // Every daily citing it anywhere, oldest first. strict: in lax mode `.**` reaches every array member a second time.
  const issues = await sql<{ key: string; content: Record<string, any> }[]>`
    SELECT key, content FROM reports
    WHERE kind = 'daily' AND jsonb_path_query_array(content, 'strict $.**.itemId') ? ${itemId}
    ORDER BY key`;
  for (const { key, content } of issues) {
    const shown = issueAsShown("daily", content, await issueAvailability(content));
    if (listedCitations(shown).some((c) => c.itemId === itemId && c.available)) return { key, lead: shown.leadItemId === itemId };
  }
  return null;
}

/**
 * The newest 400 issues of a kind with their withdrawn headline candidates. Every archive, navigation
 * and feed of that kind reads this. Without notifications, readers wait for fresh data after one minute.
 */
const INDEX_LIMIT = 400;
const indexes = new Map<ReportKind, Cached<{ rows: Awaited<ReturnType<typeof reportIndexRows>>; gone: Set<string> }>>();
registerLocalCacheInvalidator(scope => {
  if (matchesCacheScope(scope, ["reports", "lists"])) {
    firstDailyMap.clear();
    for (const index of indexes.values()) index.clear();
  }
});

export function reportIndex(kind: ReportKind) {
  let entry = indexes.get(kind);
  if (!entry) {
    entry = cached(async () => {
      const rows = await reportIndexRows(kind, INDEX_LIMIT);
      return { rows, gone: await unavailableHeadlineIds(rows, kind === "daily" ? "daily" : "periodic") };
    }, { freshMs: 60_000, maxStaleMs: 300_000, listenHealthy: isCacheNotifyConnected });
    indexes.set(kind, entry);
  }
  return entry.get();
}

export async function listReports(kind: ReportKind, limit = INDEX_LIMIT): Promise<ReportIndexEntry[]> {
  const index = await reportIndex(kind);
  const rows = index.rows.slice(0, limit);
  const shape = kind === "daily" ? "daily" : "periodic";
  const gone = index.gone;
  return rows.map((r) => ({
    key: r.key,
    issueNumber: r.issue_number,
    title: issueLead(r.content, shape, gone)?.title ?? null,
    count: entriesOf(r.content, shape).length,
  }));
}

// v1

const attribution = (url: string) => ({ name: SITE.name, url });

export async function v1Dailies(limit: number) {
  const index = await reportIndex("daily");
  const rows = index.rows.slice(0, limit);
  const gone = index.gone;
  const leads = await dailyLeads(rows, gone);
  const items = rows.map((r) => {
    const url = dailyUrl(r.key);
    const lead = leads.get(r.key);
    return {
      date: r.key,
      generatedAt: r.generated_at.toISOString(),
      leadTitle: lead?.title ?? null,
      leadParagraph: lead?.leadParagraph ?? null,
      links: { aihot: url },
      attribution: attribution(url),
    };
  });
  return { schemaVersion: 1 as const, count: items.length, items };
}

/**
 * What a daily entry adds for readers of the Agent answer, keyed by the entry's link: other sources,
 * the event's other developments (title and link on this site), and the earlier daily it follows.
 */
export interface DailyNote {
  otherSources: number;
  related: Array<{ title: string; link: string }>;
  followUp: string | null;
}

/** The v1 daily (its fields are only ever added to) and the notes the Agent answer adds to it. */
export async function dailyWithNotes(date: string | "latest") {
  const [r] = date === "latest"
    ? await sql<ReportRow[]>`SELECT kind, key, window_start, window_end, content, generated_at FROM reports WHERE kind = 'daily' ORDER BY key DESC LIMIT 1`
    : await sql<ReportRow[]>`SELECT kind, key, window_start, window_end, content, generated_at FROM reports WHERE kind = 'daily' AND key = ${date}`;
  if (!r) return null;
  const c = r.content;
  const items = (c.sections ?? []).flatMap((s: any) => s.items ?? []);
  const raw = [...items, ...(c.flashes ?? [])];
  const picks = c.picks ?? [];
  const avail = await availability([...new Set([...raw, ...raw.flatMap((i: any) => i.related ?? []), ...picks].map((i: any) => i.itemId).filter(Boolean))] as string[]);
  const ok = (i: any) => !i.itemId || (avail.get(i.itemId)?.available ?? true);
  const metadata = (i: any) => citationMetadata(i, avail.get(i.itemId));
  const links = (i: any) => ({ aihot: i.itemId ? itemUrl(i.itemId) : null, original: metadata(i).sourceUrl });
  const url = dailyUrl(r.key);
  const lead = c.lead || c.leadItemId ? issueLead(c, "daily", goneIn(avail)) : null;
  // 今日看点 as the page lists them after the lead: the entries its highlights name and the reports a thin
  // issue was filled with (picks), else its first entries; withdrawn ones are left out, as everywhere in v1.
  const named: string[] = c.highlights?.length ? c.highlights : items.slice(0, 3).map((i: any) => i.itemId);
  const highlights = named.map((id) => [...items, ...picks].find((i: any) => i.itemId === id))
    .filter((i: any) => i && i.itemId !== lead?.itemId).slice(0, 3).filter(ok);
  const sourceOf = (i: any) => {
    const id = (i.itemId ? avail.get(i.itemId)?.sourceId : null) ?? (typeof i.sourceId === "string" ? i.sourceId : null);
    return { ...(id ? { id } : {}), name: metadata(i).sourceName };
  };
  const notes = new Map<string, DailyNote>();
  for (const i of raw.filter(ok)) {
    const related = (i.related ?? []).filter((x: any) => x.itemId && ok(x)).map((x: any) => ({ title: String(x.title), link: itemUrl(x.itemId) }));
    const otherSources = Number(i.sources) > 1 ? Number(i.sources) - 1 : 0;
    if (otherSources || related.length || i.followUp) notes.set(i.itemId ? String(i.itemId) : (links(i).aihot ?? links(i).original), { otherSources, related, followUp: i.followUp ?? null });
  }
  const sections: V1DailySection[] = (c.sections ?? []).map((s: any) => {
    const section: V1DailySection = {
      label: String(s.label),
      items: (s.items ?? []).filter(ok).map((i: any): V1DailyItem => ({
        id: i.itemId ? String(i.itemId) : null,
        title: String(i.title),
        summary: String(metadata(i).summary ?? ""),
        source: sourceOf(i),
        links: links(i),
        attribution: attribution(i.itemId ? itemUrl(i.itemId) : url),
      })),
    };
    if (typeof s.key === "string") section[SECTION_KEY] = s.key;
    return section;
  });
  const body: V1DailyResponse = {
    schemaVersion: 1 as const,
    report: {
      date: r.key,
      generatedAt: r.generated_at.toISOString(),
      windowStart: r.window_start.toISOString(),
      windowEnd: r.window_end.toISOString(),
      links: { aihot: url },
      attribution: attribution(url),
      lead: lead ? { title: lead.title, leadParagraph: lead.leadParagraph ?? "" } : null,
      sections,
      flashes: (c.flashes ?? []).filter(ok).map((i: any): V1DailyFlash => ({
        id: i.itemId ? String(i.itemId) : null,
        title: String(i.title),
        source: sourceOf(i),
        links: links(i),
        publishedAt: metadata(i).publishedAt ?? r.generated_at.toISOString(),
        attribution: attribution(i.itemId ? itemUrl(i.itemId) : url),
      })),
      highlights: highlights.map((i: any): V1DailyItem => ({
        id: i.itemId ? String(i.itemId) : null,
        title: String(i.title),
        summary: String(metadata(i).summary ?? ""),
        source: sourceOf(i),
        links: links(i),
        attribution: attribution(i.itemId ? itemUrl(i.itemId) : url),
      })),
    },
  };
  return { body, notes, leadItemId: lead?.itemId ?? null };
}

export async function v1Daily(date: string | "latest"): Promise<V1DailyResponse | null> {
  return (await dailyWithNotes(date))?.body ?? null;
}

export interface FeedIssue {
  key: string;
  generatedAt: Date;
  headline: string | null;
  /** A daily's lead paragraph; a weekly's or monthly's overview (one composed by rule keeps COMPOSED_OVERVIEW). */
  leadParagraph: string | null;
  /** The article the headline and lead are about. */
  leadItemId: string | null;
  sections: Array<{ key?: string; label: string; items: Array<{ id: string; title: string }> }>;
}

/**
 * The newest issues of a kind for its RSS feed: headline, lead paragraph (a weekly's or monthly's
 * overview) and each section's entry titles with their links on this site, withdrawn ones left out.
 */
export async function feedIssues(kind: ReportKind, limit: number): Promise<FeedIssue[]> {
  const rows = kind === "daily"
    ? await sql<{ key: string; generated_at: Date; content: Record<string, any> }[]>`
      SELECT key, generated_at, jsonb_build_object(
        'lead', content->'lead', 'leadItemId', content->'leadItemId', 'highlights', content->'highlights',
        'sections', (SELECT coalesce(jsonb_agg(jsonb_build_object('key', s->'key', 'label', s->'label', 'items',
          (SELECT coalesce(jsonb_agg(jsonb_build_object('itemId', i->'itemId', 'title', i->'title') ORDER BY ord), '[]'::jsonb)
           FROM jsonb_array_elements(coalesce(s->'items', '[]'::jsonb)) WITH ORDINALITY AS e(i, ord))) ORDER BY sord), '[]'::jsonb)
          FROM jsonb_array_elements(coalesce(content->'sections', '[]'::jsonb)) WITH ORDINALITY AS x(s, sord))) AS content
      FROM reports WHERE kind = 'daily' ORDER BY key DESC LIMIT ${limit}`
    : await sql<{ key: string; generated_at: Date; content: Record<string, any> }[]>`
      SELECT key, generated_at, jsonb_build_object(
        'headline', content->'headline', 'title', content->'title', 'overview', content->'overview',
        'leadItemId', content->'leadItemId', 'highlights', content->'highlights',
        'themes', (SELECT coalesce(jsonb_agg(jsonb_build_object('heading', t->'heading', 'storyRefs',
          (SELECT coalesce(jsonb_agg(jsonb_build_object('itemId', i->'itemId', 'title', i->'title') ORDER BY ord), '[]'::jsonb)
           FROM jsonb_array_elements(coalesce(t->'storyRefs', '[]'::jsonb)) WITH ORDINALITY AS e(i, ord))) ORDER BY tord), '[]'::jsonb)
          FROM jsonb_array_elements(coalesce(content->'themes', '[]'::jsonb)) WITH ORDINALITY AS x(t, tord))) AS content
      FROM reports WHERE kind = ${kind} ORDER BY key DESC LIMIT ${limit}`;
  const shape = kind === "daily" ? "daily" : "periodic";
  const gone = await unavailableIds(rows.flatMap((r) => entriesOf(r.content, shape).map((i) => i.itemId)));
  const leads = kind === "daily" ? await dailyLeads(rows, gone) : null;
  return rows.map((r) => {
    const lead = leads ? leads.get(r.key) : issueLead(r.content, shape, gone);
    const groups: Array<{ key?: string; label: unknown; items?: Array<Record<string, any>> }> = kind === "daily"
      ? (r.content.sections ?? []).map((s: any) => ({ ...(typeof s.key === "string" ? { key: s.key } : {}), label: s.label, items: s.items }))
      : (r.content.themes ?? []).map((t: any) => ({ label: t.heading, items: t.storyRefs }));
    const period = kind === "daily" ? null : periodOverview(r.content, kind, gone);
    const issue: FeedIssue = {
      key: r.key,
      generatedAt: r.generated_at,
      headline: lead?.title ?? null,
      leadParagraph: period ? period.text : lead?.leadParagraph ?? null,
      leadItemId: typeof r.content.leadItemId === "string" && !gone.has(r.content.leadItemId) ? r.content.leadItemId : null,
      sections: groups.map((g) => ({
        ...(g.key ? { key: g.key } : {}),
        label: String(g.label),
        items: (g.items ?? []).filter((i) => i.itemId && !gone.has(i.itemId)).map((i) => ({ id: String(i.itemId), title: String(i.title) })),
      })).filter((s) => s.items.length > 0),
    };
    return period?.composed ? Object.assign(issue, { [COMPOSED_OVERVIEW]: period.composed }) : issue;
  });
}

// v1 weeklies and monthlies

/** A weekly's or monthly's own key and calendar days: { week, periodStart, periodEnd } or { month, … }. */
function periodOf(kind: PeriodKind, key: string) {
  const range = kind === "weekly" ? isoWeekRange(key) : monthRange(key);
  return { ...(kind === "weekly" ? { week: key } : { month: key }), periodStart: range?.start ?? null, periodEnd: range?.end ?? null };
}

/** The v1 index of weeklies or monthlies, newest first: key, days, headline and link. */
export async function v1Periods(kind: PeriodKind, limit: number) {
  const index = await reportIndex(kind);
  const items = index.rows.slice(0, limit).map((r) => {
    const url = periodUrl(kind, r.key);
    return {
      ...periodOf(kind, r.key),
      generatedAt: r.generated_at.toISOString(),
      headline: issueLead(r.content, "periodic", index.gone)?.title ?? null,
      links: { aihot: url },
      attribution: attribution(url),
    };
  });
  return { schemaVersion: 1 as const, count: items.length, items };
}

/**
 * A weekly or monthly in v1: its headline, overview and sections, each with its introduction and the
 * items it carries in order. Withdrawn items are left out; source names are as stored, like the daily's.
 */
export async function v1Period(kind: PeriodKind, key: string | "latest"): Promise<V1PeriodResponse | null> {
  const [r] = key === "latest"
    ? await sql<ReportRow[]>`SELECT kind, key, window_start, window_end, content, generated_at FROM reports WHERE kind = ${kind} ORDER BY key DESC LIMIT 1`
    : await sql<ReportRow[]>`SELECT kind, key, window_start, window_end, content, generated_at FROM reports WHERE kind = ${kind} AND key = ${key}`;
  if (!r) return null;
  const c = r.content;
  const raw: Array<Record<string, any>> = (c.themes ?? []).flatMap((t: any) => t.storyRefs ?? []);
  const avail = await availability([...new Set(raw.map((i) => i.itemId).filter(Boolean))] as string[]);
  const ok = (i: Record<string, any>) => !i.itemId || (avail.get(i.itemId)?.available ?? true);
  const gone = goneIn(avail);
  const url = periodUrl(kind, r.key);
  const period = periodOverview(c, kind, gone);
  const sections: V1PeriodSection[] = (c.themes ?? []).map((t: any): V1PeriodSection => ({
    label: String(t.heading),
    summary: sectionSummary(t, avail),
    items: (t.storyRefs ?? []).filter(ok).map((i: any): V1PeriodItem => {
      const a = i.itemId ? avail.get(i.itemId) : undefined;
      const metadata = citationMetadata(i, a);
      const sourceId = a?.sourceId ?? (typeof i.sourceId === "string" ? i.sourceId : null);
      return {
        id: i.itemId ? String(i.itemId) : null,
        title: String(i.title),
        summary: String(metadata.summary ?? ""),
        source: { ...(sourceId ? { id: sourceId } : {}), name: metadata.sourceName },
        links: { aihot: i.itemId ? itemUrl(i.itemId) : null, original: metadata.sourceUrl },
        publishedAt: metadata.publishedAt,
        attribution: attribution(i.itemId ? itemUrl(i.itemId) : url),
      };
    }),
  })).filter((s: V1PeriodSection) => s.items.length > 0);
  const report: V1PeriodReport = {
    ...periodOf(kind, r.key),
    generatedAt: r.generated_at.toISOString(),
    windowStart: r.window_start.toISOString(),
    windowEnd: r.window_end.toISOString(),
    links: { aihot: url },
    attribution: attribution(url),
    headline: issueLead(c, "periodic", gone)?.title ?? null,
    overview: period.text,
    sections,
  };
  // An overview composed by rule is said in English from the titles it names (publication/english.ts).
  return { schemaVersion: 1 as const, report: period.composed ? Object.assign(report, { [COMPOSED_OVERVIEW]: period.composed }) : report };
}

export function reportNavigation(kind: ReportKind, index: ReportIndexEntry[], key: string): ReportNavigationEntry[] {
  const at = index.findIndex((e) => e.key === key);
  return index.map((entry, n) => ({ key: entry.key, issueNumber: entry.issueNumber,
    ...(kind !== "daily" || entry.key.slice(0, 7) === key.slice(0, 7) || n < 3 || Math.abs(n - at) <= 1 ? { title: entry.title } : {}),
  }));
}

export async function loadReportNavigation(kind: ReportKind, key: string) {
  return reportNavigation(kind, await listReports(kind), key);
}

export async function loadReportMonth(kind: ReportKind, month: string) {
  return (await listReports(kind)).filter((e) => e.key.startsWith(month)).map(({ key, issueNumber, title }) => ({ key, issueNumber, title }));
}
