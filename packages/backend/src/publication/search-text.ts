import { collapseWhitespace } from "../lib/text.ts";
import { displayTags, publicSourceName } from "./rules.ts";
import { searchTags } from "./topics.ts";

/** Do not reintroduce a rejected secondary subject as a hidden full-text keyword. */
export function publicationSearchText(row: {
  title: string | null; originalTitle: string | null; summary: string | null; source: string; tags: string[]; subjects: string[];
}) {
  const tags = searchTags({ title: row.title ?? "", originalTitle: row.originalTitle, tags: row.tags });
  const subjects = row.subjects.filter(id => tags.includes("entity:" + id));
  return collapseWhitespace(
    [row.title, row.originalTitle, row.summary, publicSourceName(row.source), ...displayTags(tags), ...subjects].filter(Boolean).join(" "),
  ).toLowerCase();
}
