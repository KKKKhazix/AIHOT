// First-party site API (/api/site/*). Not a public API: it may evolve with the website,
// but it is served from the same public read layer as v1, RSS and MCP.
import type { MentionTarget } from "./mentions.ts";
import type { CategoryKey, ChannelKey } from "./taxonomy.ts";

export interface SourceRef {
  /** Stable canonical source id (`sources.id`); optional for legacy/unbacked citations. */
  id?: string;
  /** The name readers see (publication/rules.ts publicSourceName), as is every source name here. */
  name: string;
}

export interface MediaView {
  kind: "image" | "video";
  url: string;
  /** Full image for an on-demand viewer; list previews stay small. */
  fullUrl?: string;
  width: number | null;
  height: number | null;
  alt: string | null;
  poster: string | null;
  srcSet?: string;
}

/** The image proxy's AVIF variant of a rendition: its mode with this suffix, under the rendition's own signature. */
export const AVIF_MODE_SUFFIX = "-avif";

/** A proxied srcset's candidates as their AVIF variants, for a <picture> source ahead of the img's own. */
export function avifCandidates(srcSet: string): string {
  return srcSet.replace(/([?&]mode=[a-z0-9-]+)(?=&)/g, `$1${AVIF_MODE_SUFFIX}`);
}

/**
 * The post an item quotes, as its page shows it: its words and their translation as HTML from the same
 * renderer as the post's own text and the full RSS (paragraphs, lists, addresses as short links).
 */
export interface QuotedPostView {
  authorName: string;
  handle: string;
  url: string;
  html: string;
  translationHtml: string | null;
}

export interface XPostView {
  authorName: string;
  handle: string;
  avatarUrl: string | null;
  avatarSrcSet?: string;
  text: string;
  translation: string | null;
  /** translation: Chinese translation of the quoted post, when it is in another language. */
  quoted: { authorName: string; handle: string; text: string; url: string; translation: string | null } | null;
  media: MediaView[];
  /** The post publishes a long X Article: its page reads like an article, under a headline. */
  article: boolean;
}

export interface StoryRef {
  publicId: string;
  title: string;
  /** The event page stands in search (sourceCount >= STORY_INDEX_MIN_SOURCES). */
  indexable?: boolean;
}

/** What every site answer about an article carries; a card and a page each add the X post in their own form. */
export interface ItemSummary {
  id: string;
  title: string;
  originalTitle: string | null;
  summary: string | null;
  reason: string | null;
  source: SourceRef;
  links: { original: string };
  publishedAt: string | null;
  discoveredAt: string;
  timelineAt: string;
  category: CategoryKey | null;
  tags: string[];
  score: number | null;
  selected: boolean;
  channel: "news" | "x";
  story: StoryRef | null;
}

/** The fields rendered by a site feed card; full original text lives in the item detail. */
export interface FeedItemSummary extends Pick<ItemSummary, "id" | "title" | "summary" | "reason" | "source" | "publishedAt" | "timelineAt" | "category" | "tags" | "score" | "selected" | "channel"> {
  x: (Pick<XPostView, "authorName" | "handle" | "avatarUrl" | "avatarSrcSet" | "media" | "article"> & {
    quoted: Omit<NonNullable<XPostView["quoted"]>, "url"> | null;
  }) | null;
  /**
   * A selected report whose fact is represented by another report (全部动态 and search): that report,
   * so the card can say "同一件事，精选收录的是《…》" instead of claiming a seat of its own.
   */
  sameEvent?: { id: string; title: string } | null;
}

export interface GroupInfo {
  factId: string;
  /**
   * The event's other facts folded into this card (the home timeline shows one row per event a day).
   * Their reports open with this fact's, and the counts below cover them too, apart from the reports
   * the card already lists as its developments.
   */
  alsoFactIds?: string[];
  /** Other public sources reporting this same news fact, under the current filters. */
  additionalSourceCount: number;
  /** Distinct public reports of this fact. */
  reportCount: number;
  /**
   * The selected reports of this fact under the current filters. The timeline's reader-side unread
   * filter keeps a group while any of them is unread; the timeline fills it, other callers omit it.
   */
  memberIds?: string[];
}

export interface TimelineCard {
  key: string;
  anchorAt: string;
  item: FeedItemSummary;
  group: GroupInfo | null;
  /**
   * The event's other developments first reported the same Beijing day, newest first: the
   * representative report of each other fact at that fact's first appearance, and a digest that names
   * only this event. Each has a card of its own nowhere else on the timeline.
   */
  developments?: GroupReport[];
}

export interface HotStripEntry {
  computedAt: string;
  /** Preserve the clicked chart even if a cached detail predates several updates. */
  heatHistory?: HeatPoint[];
  rank: number;
  title: string;
  heat: number;
  trend: "up" | "down" | "flat" | "new" | "unknown";
  storyPublicId: string | null;
  itemId: string | null;
  participants: HotParticipant[];
  participantCount: number;
}

export interface TimelineFilters {
  channel: ChannelKey;
  category: CategoryKey | null;
  tag: string | null;
}

export interface PoolFilters extends TimelineFilters {
  fields?: string[];
  minScore?: number;
}

export interface TimelineResponse {
  filters: TimelineFilters;
  cards: TimelineCard[];
  nextCursor: string | null;
  hot: HotStripEntry[] | null;
  dayCounts: Record<string, number>;
}

export interface PoolResponse {
  /** An exact topic identity, independent of text matches in the pool. */
  historyTopic?: TopicLink;
  filters: PoolFilters & { q: string | null; tab: "time" | "relevance" };
  items: FeedItemSummary[];
  /** Of the items' tags, each that is a topic's own, with that topic's slug. */
  tagTopics?: Record<string, string>;
  page: number;
  pageCount: number;
  total: number;
  todayCount: number;
  freshness: string;
}

export interface OutlineEntry {
  id: string;
  text: string;
  level: number;
}

/**
 * An article page (/api/site/items/:id) in one language: Chinese (the article itself or its translation)
 * unless …/original asks for the original. Only the body shown is sent, with its outline.
 */
export interface SiteItemDetail extends ItemSummary {
  /** First release in this site's selection. The source's date stays in publishedAt / publishedDay. */
  releasedAt?: string | null;
  /** The source supplied a calendar day without a time. */
  publishedDay: string | null;
  /** The post with all its media; its text is the body, and the post it quotes is set as that body is. */
  x: (Omit<XPostView, "text" | "translation" | "quoted"> & { quoted: QuotedPostView | null }) | null;
  /** Selected, but its fact's seat is held by this report: marked 同事件, without a reason of its own. */
  sameEvent?: { id: string; title: string } | null;
  readingMode: "full" | "summary-only";
  author: string | null;
  /** Whitelisted HTML of the language shown; the other one is null. */
  body: { zh: string | null; original: string | null; zhKind: "translation" | "original" | null; complete: boolean } | null;
  outline: OutlineEntry[];
  relatedStories: StoryRef[];
  /** The topics the report belongs to. */
  topics: TopicLink[];
  /** Of its tags, each that is a topic's own (a direction's or a form's, or the tag shown for a company), with that topic's slug. */
  tagTopics: Record<string, string>;
  /** The first daily that carries it, while that issue lists it: the issue's key, and whether the issue leads with it. */
  daily: { key: string; lead: boolean } | null;
  indexable: boolean;
  /** Indexable, but its own text says no more than its summary: only Google is asked not to index it. */
  googleNoindex: boolean;
  markdownAvailable: boolean;
  /** Its row's on home when it leads one (counts and other reports over the row's facts); else its own fact's. */
  group: GroupInfo | null;
  /** When it leads its row on home: the row's other developments of that day, as the row lists them. */
  developments?: GroupReport[];
  /** Inlined story follow-ups ("事件后续"), matching `/api/site/stories/:publicId/followups`. */
  followups?: StoryFollowupsResponse | null;
  hasTranslation: boolean;
  bodyLanguage: "zh" | "original";
  /** On sites with an English edition, true only when the EN page passes atomic readiness and is not a Chinese-origin stub. */
  enIndexable?: boolean;
  /** On English item responses, true when a Chinese-origin body was stripped so the EN page stays noindex. */
  thinEnglish?: boolean;
  /** The pages its summary names (mentions.ts). */
  mentions: MentionTarget[];
}

/** A fact's public reports under the list's filters: what "另外 N 家也报道了" opens. */
export interface GroupReport {
  id: string;
  title: string;
  source: SourceRef;
  timelineAt: string;
  originalUrl: string;
}

export interface GroupReportsResponse {
  factId: string;
  reports: GroupReport[];
}

// Hot ranking and stories

/** Home and hot-ranking faces show the same maximum number of editorial participants. */
export const HOT_FACE_LIMIT = 6;

export interface HotParticipant {
  sourceId?: string;
  name: string;
  kind: "editorial" | "signal";
  /** Only visible faces carry images: the source's icon or its latest collected X avatar (proxied). */
  iconUrl?: string | null;
  iconSrcSet?: string;
}


export interface HotEntryView {
  rank: number;
  story: StoryRef;
  heat: number;
  trend: "up" | "down" | "flat" | "new" | "unknown";
  trendPct: number | null;
  badges: Array<"surge" | "new" | "rising">;
  participantCount: number;
  sourceCount: number;
  sourceNames: string[];
  participants: HotParticipant[];
  /** Hourly heat over the 24 hours up to the ranking, oldest first; null where no comparable snapshot exists. */
  spark: Array<number | null>;
  /** Last 24 hours of observed heat, including readings before first entering the ranking. */
  heatHistory?: HeatPoint[];
  /** A card excerpt of the story's AI digest, else its fact statement; full text is on the event page. */
  summary: string | null;
  /** The latest development, one line. */
  latest: string | null;
  /** A picture from the story's public reports (the representative first), for the leading cards. */
  cover: { url: string; srcSet?: string; width: number | null; height: number | null } | null;
}

export interface HotResponse {
  computedAt: string | null;
  windowHours: number;
  entries: HotEntryView[];
}

export interface HeatPoint {
  /** ISO observation time, including five-minute timestamps in heatHistory. */
  hour: string;
  heat: number;
  participants: number;
  /** Five-minute observation. Older readings can be more widely spaced. */
  sampled?: boolean;
  /** Recalculated from historical evidence for a slot with no recorded reading. */
  reconstructed?: boolean;
}

export interface StoryReportView {
  id: string;
  title: string;
  summary: string | null;
  source: SourceRef & { firstParty: boolean };
  publishedAt: string;
  selected: boolean;
}

export interface StoryFactView {
  factId: string;
  title: string;
  firstReportAt: string;
  reportCount: number;
  representative: StoryReportView;
}

/**
 * An event page stands for its reports in search once at least this many distinct public editorial sources
 * cover it (sourceCount): single-source clusters only repeat that source's own pages, so the event page is
 * noindex and neither the sitemap nor change notifications list it; with multiple sources, its reports' own
 * pages leave Google to the event page (2026-11-20; previously 2 reports regardless of source).
 */
export const STORY_INDEX_MIN_SOURCES = 2;

export interface StoryArchiveEntry {
  publicId: string;
  title: string;
  summary: string | null;
  status: "active" | "watching" | "settled";
  sourceCount: number;
  reportCount: number;
  firstReportAt: string | null;
  latestAt: string | null;
  topics: TopicLink[];
}

export interface StoriesArchiveResponse {
  entries: StoryArchiveEntry[];
  page: number;
  pageCount: number;
  pageSize: number;
  total: number;
  latestAt: string | null;
}

export interface StoryDetail {
  /** When this site first published its own digest, independent of subsequent rewrites or reports. */
  digestPublishedAt?: string | null;
  publicId: string;
  title: string;
  status: "active" | "watching" | "settled";
  reportCount: number;
  sourceCount: number;
  firstReportAt: string | null;
  latestAt: string | null;
  digest: string | null;
  digestUpdatedAt: string | null;
  /** The story's own factual summary, when it has one. */
  summary: string | null;
  /** Without a digest or summary: the summary of the report the story started from. */
  excerpt: { itemId?: string; text: string; sourceId?: string; sourceName: string } | null;
  latest: string | null;
  /** The current public report supplying latest; never inferred from an independently generated digest. */
  latestReport: { id: string } | null;
  whyHot: {
    participants48h: number;
    newParticipants6h: number;
    recentReports24h: number;
    observationComplete: boolean;
    rank: number | null;
    /** Latest heat observed for this ranking. The original hourly field retains its comparison cohort. */
    rankingHeat?: { heat: number; computedAt: string };
  };
  developments: StoryFactView[];
  officialReports: StoryReportView[];
  timeline: StoryReportView[];
  heat: HeatPoint[];
  /** Same observations as the ranking card, extended up to seven days. */
  heatHistory?: HeatPoint[];
  related: Array<StoryRef & { relation: "storyline" | "related" }>;
  /** The topics its reports belong to, most reports first. */
  topics: TopicLink[];
  /** On sites with an English edition, true only when the EN story passes source threshold and atomic readiness. */
  enIndexable?: boolean;
  /** The pages its overview names (mentions.ts). */
  mentions: MentionTarget[];
}

/** Site-wide facts for the web shell: the changelog red-dot anchor. */
export interface SiteMeta {
  changelogVersion: string;
}

/** One entry of the site's changelog (site/changelog.json), newest first. */
export interface ChangelogRelease {
  /** Stable canonical release id (e.g. "2026-11-15-1757"). */
  id?: string;
  date: string;
  time: string;
  kind: "更新" | "优化" | "公告" | "下线";
  title: string;
  body: string[];
  /** A notice readers must act on: drawn in the warning red so it cannot be skimmed past. */
  urgent?: true;
  /** A major release's long form, drawn by the site's own drawing when it ships one; its shape is the site's. */
  feature?: unknown;
}

export interface ChangelogResponse {
  latestVersion: string;
  releases: ChangelogRelease[];
}

/**
 * The about page's contact codes (uploaded in the admin or shipped with the site; null when there is
 * none) and the maker's avatar through the image proxy.
 */
export interface SiteContact {
  wechatQr: string | null;
  feishuQr: string | null;
  makerAvatar: string | null;
}

/** Figures and samples for the about page (site-only; not part of v1). */
export interface SiteStats {
  /** Sources collected from now. */
  sources: number;
  /** Enabled sources by kind: x_search, rss, web_list, mp_account, json_list. */
  sourceKinds: Record<string, number>;
  /** Everything collected and not withdrawn, heat-only sources included. */
  items: number;
  selected: number;
  dailies: number;
  /** The last 24 hours: items found (heat-only sources included), and items that made 精选 (by their place on the timeline). */
  day: { collected: number; selected: number };
  /** Enabled sources in a daily shuffle, for the about page's river: one line per source. */
  sampleSources: Array<{ name: string; kind: string; heatOnly: boolean }>;
  /** The latest 精选, newest first. */
  latest: Array<{ id: string; title: string; source: string }>;
}

export interface StoryFollowup {
  factId: string;
  representative: { id: string; title: string; source: SourceRef; timelineAt: string };
}
export interface StoryFollowupsResponse { items: StoryFollowup[]; more: boolean }

/**
 * A starred item as the site can show it now (/api/site/items/availability, keyed by id). Stars keep the
 * source name of the day they were saved; a public item also brings the name shown today.
 */
export interface ItemAvailability {
  status: "public" | "summary-only" | "unavailable";
  sourceName?: string;
  /** The current public title and summary in the requested language. */
  title?: string;
  summary?: string | null;
}

// Topics

export type TopicGroupKey = "company" | "field" | "genre";

export interface TopicGroup {
  key: TopicGroupKey;
  name: string;
  blurb: string;
}

export interface TopicLink {
  slug: string;
  name: string;
}

/** A mark drawn beside a name: its logo, or a monogram when there is none. */
export interface Brand {
  /** Site-relative logo path, or null when only a monogram is available. */
  src: string | null;
  monogram: string;
  /** Raster marks get a light backing plate in dark mode. */
  raster: boolean;
  /** An app icon: its own tile, drawn edge to edge. */
  fill?: boolean;
}

export interface TopicHistoryCard {
  name: string;
  type: "company" | "product" | "model" | "field" | "protocol";
  aliases: string[];
  first: { date: string; title: string };
  last: { date: string; title: string };
}

export interface TopicReport {
  id: string;
  title: string;
  date: string;
  source: string;
}

export interface TopicActivity {
  since: string;
  through: string;
  events: Array<TopicReport & {
    kind: "news" | "review" | "guide" | "opinion" | "integration";
    more: TopicReport[];
  }>;
}

export interface TopicHistory {
  intro: string;
  related: TopicLink[];
  events: Array<{
    date: string;
    stage: string;
    title: string;
    change: string;
    source: string;
    url: string;
    major?: boolean;
    /** Verified first-party report since the last editorial review. */
    automatic?: boolean;
    links: TopicReport[];
  }>;
}

export interface TopicSummary extends TopicLink {
  history?: TopicHistoryCard;
  group: TopicGroupKey;
  definition: string;
  /** Companies: their logo mark where the site has one, else their initial. */
  brand: Brand | null;
  /** Rows of its selected reports, as home folds them: one per fact, an event's facts of one day in one row. */
  total: number;
  /** Of those rows, in the last 30 days. */
  recent: number;
  /** Enough content to be listed and indexed. */
  indexable: boolean;
  /** The newest selected report. */
  latest: { id?: string; title: string; at: string } | null;
}

export interface TopicsResponse {
  groups: TopicGroup[];
  topics: TopicSummary[];
}

/** Phone search only needs links, not the topic pages or full hot ranking. */
export interface SearchSuggestions {
  topics: Array<TopicLink & { group: TopicGroupKey; aliases?: string[] }>;
  hot: Array<{ rank: number; title: string; to: string }>;
}

/** A topic page's row: home's row of the same event's day, kept to the topic's facts. */
export interface TopicPageRow {
  /** Its place in the list and its day, as home places its rows. */
  anchorAt: string;
  group: GroupInfo | null;
  /** The topic's other facts of the event that day, under the lead. */
  developments?: GroupReport[];
}

export interface TopicPage {
  history?: TopicHistory;
  topic: TopicSummary & { groupName: string; /** Every listed report, selected or not. */ poolTotal: number };
  /** The site's modules' parts of the page, under their names; each module's web part draws its own. */
  modules: Record<string, unknown>;
  /** Each row's lead. */
  items: FeedItemSummary[];
  /** Each item's row, in the same order. */
  rows?: TopicPageRow[];
  /** Of the items' tags, each that is a topic's own, with that topic's slug. */
  tagTopics?: Record<string, string>;
  page: number;
  pageCount: number;
  pageSize: number;
}
