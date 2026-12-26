// JSON kept in reports.content. New editions freeze the full attribution below. Earlier imports
// and the lightweight index/feed projections can carry only part of it.
export interface ReportEntry {
  itemId: string;
  factId: string | null;
  storyPublicId: string | null;
  title: string;
  summary: string;
  sourceName: string;
  sourceUrl: string;
  sourceId: string;
  firstParty: boolean;
  /** Official first-hand maker or spokesperson (representativePriority < 3); replaces role-text checks. */
  official?: boolean;
  role: string;
  score: number | null;
  publishedAt: string;
}

/** Another development of an entry's event, or a report of the launch it was merged with. */
export type RelatedReport = Pick<ReportEntry, "itemId" | "factId" | "storyPublicId" | "title" | "sourceName" | "sourceUrl" | "sourceId">;

/** One event of a daily as stored. */
export interface DailyEntry extends ReportEntry {
  /** Sources that reported the event by the cutoff, this one included. */
  sources: number;
  related?: RelatedReport[];
  /** The latest earlier issue that covered this event. */
  followUp?: string;
  /** Carried for its official post and independent coverage, though none of its reports was selected. */
  fillIn?: true;
  /** Event aligned into the pack's headline release kind from same-fact or sibling-official release evidence. */
  release?: true;
}

/** Older issues can have nested attribution, no local id, or a citation without a frozen summary. */
export interface StoredCitation extends Partial<Omit<DailyEntry, "itemId" | "summary" | "related">> {
  itemId?: string | null;
  summary?: string | null;
  source?: { name?: string };
  links?: { original?: string };
  related?: StoredCitation[] | null;
}

export function hasItemId<T extends StoredCitation>(entry: T): entry is T & { itemId: string } {
  return !!entry.itemId;
}

/** Main entries always project their titles. Related links and flashes may only carry an id. */
export type StoredEntry = StoredCitation & { title: string };

export interface StoredGroup {
  key?: string;
  label?: string;
  heading?: string;
  summary?: string | null;
  items?: StoredEntry[] | null;
  storyRefs?: StoredEntry[] | null;
}

export interface StoredReport {
  title?: string | null;
  headline?: string | null;
  overview?: string | null;
  lead?: { title: string; leadParagraph: string } | null;
  leadItemId?: string | null;
  highlights?: (string | StoredCitation)[] | null;
  picks?: StoredEntry[] | null;
  flashes?: StoredCitation[] | null;
  sections?: StoredGroup[] | null;
  themes?: StoredGroup[] | null;
  metrics?: Record<string, number>;
}

/** Main citations in reading order, excluding flashes, highlights and related developments. */
export function entriesOf(content: StoredReport, kind: "daily" | "periodic"): StoredEntry[] {
  return kind === "daily"
    ? (content.sections ?? []).flatMap((section) => section.items ?? [])
    : (content.themes ?? []).flatMap((theme) => theme.storyRefs ?? []);
}
