// Project company subjects without enlarging the extraction prompt or changing editorial decisions.
// The owner of a source may be reporting someone else's news. It is supporting evidence only.
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../config.ts";
import type { TopicGroup, TopicGroupKey } from "@aihot/contracts/site";
import { PRODUCT_TOPICS, TOPIC_IDENTITIES } from "@aihot/industry/taxonomy";
import { ENTITIES, entityIdentity, entityNames } from "../editorial/vocabulary.ts";

interface TopicFile {
  groups: TopicGroup[];
  topics: Array<{
    ownerLaunchTerms?: string[];
    family?: { name: string; models: string[] };
    slug: string; name: string; group: TopicGroupKey; entityId?: string; aliases?: string[]; tags?: string[]; titleTerms?: string[]; definition: string;
  }>;
}

export const topicCatalog = JSON.parse(readFileSync(path.join(REPO_ROOT, "industry/topics.json"), "utf8")) as TopicFile;

export function topicNames(id: string): string[] {
  const entity = ENTITIES[id];
  return entity ? [...entityNames(entity), ...(TOPIC_IDENTITIES[id] ?? []), ...(PRODUCT_TOPICS[id] ?? [])] : [];
}
const names = Object.keys(ENTITIES).flatMap(id => topicNames(id).map(name => ({ id, name })));
const aliases = new Map(Object.entries(TOPIC_IDENTITIES).flatMap(([id, list]) => list.map(name => [name.normalize("NFKC").toLowerCase(), id] as const)));
const identify = (s: string) => entityIdentity(s) ?? aliases.get(s.normalize("NFKC").trim().toLowerCase());
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Keep the boundary on each mention so a comparison can still name the base model.
// This expression runs in both PostgreSQL and JavaScript.
const modelVersionEnd = "(?![A-Za-z0-9]|[.][0-9]|[-_][A-Za-z0-9]|\\s+(?:Flash|Air|Turbo|Mini|Pro|Lite|Plus|Max)(?![A-Za-z]))";
export function topicTitlePattern(names: string[]): string {
  return [...new Set(names)].map(name => {
    const start = /^[a-z]/i.test(name) ? "(?<![A-Za-z])" : "";
    const end = /[0-9]\.[0-9]+$/.test(name) ? modelVersionEnd
      : /[a-z]$/i.test(name) ? "(?![A-Za-z])" : /[0-9]$/.test(name) ? "(?![A-Za-z0-9]|[.][0-9])" : "";
    return start + escape(name) + end;
  }).join("|");
}
// Some localised product names and short brands are ambiguous anywhere
// except the owner's own news desk. Do not promote them to global aliases.
const launchVerb = /(?:(?:今日|正式|首次|重磅|全新|已经|现已|宣布|全面|全球|即将)\s*)*(?:发布|开源|开放|推出|上线|更新|升级|完成融资|收购|宣布|launch(?:es|ed)?(?![A-Za-z0-9_])|releases?(?![A-Za-z0-9_])|introduces?(?![A-Za-z0-9_])|announces?(?![A-Za-z0-9_])|unveils?(?![A-Za-z0-9_]))/i;
const release = new RegExp("^" + launchVerb.source, "i");
const ownerLaunches = new Map(topicCatalog.topics.flatMap(t => {
  if (!t.entityId || !t.ownerLaunchTerms?.length) return [];
  const name = "^(?:" + topicTitlePattern(t.ownerLaunchTerms) + ")";
  const action = "(?:" + launchVerb.source + "|[^，。！？]{0,20}面向.{1,10}用户(?:推出|开放|上线))";
  return [[t.entityId, { subject: new RegExp(name + "$", "i"), headline: new RegExp(name + "\\s*" + action, "i") }] as const];
}));
export function ownAnnouncement(owner: string, title: string, subject?: string | null) {
  const local = ownerLaunches.get(owner);
  return !!local && (!subject || local.subject.test(subject)) && local.headline.test(title);
}

// Used only after the matching company tag is present. Both the SQL list and
// the in-memory search projection must recognise the same launch headline.
export function companyTitlePattern(id: string, names: string[]) {
  const standard = topicTitlePattern(names);
  const local = ownerLaunches.get(id);
  return local ? standard + "|" + local.headline.source : standard;
}

const patterns = new Map(Object.keys(ENTITIES).map(id => [id, new RegExp(topicTitlePattern(topicNames(id)), "i")]));
const head = new RegExp("^(?:" + names.sort((a, b) => b.name.length - a.name.length)
  .map(({ name }) => escape(name.normalize("NFKC")) + (/[a-z]$/i.test(name) ? "(?![a-z])" : "")).join("|") + ")", "i");
const version = /^\s*[- ]?v?\d[.\d]*(?:\s+(?:API|Pro|Flash|Preview|Max|Turbo))*\s*/i;

// Legacy articles with no fact: require the grammatical actor of an announcement. No substring
// or tag-only expansion, and don't take a vendor merely because a platform offers its model.
function headlineSubject(title: string, owner: string | null): string | null {
  const text = title.normalize("NFKC").trim();
  const name = head.exec(text)?.[0];
  if (!name) return null;
  const id = identify(name);
  if (!id || (!ENTITIES[id]?.ownerOnly && owner !== id)) return null;
  const tail = text.slice(name.length).trimStart();
  if (release.test(tail)) return id;
  if (owner === id && release.test(tail.replace(version, ""))) return id;
  return null;
}

export interface TopicEvidence {
  tags: string[];
  owner: string | null;
  title: string | null;
  originalTitle: string | null;
  factSubject: string | null;
  firstParty?: boolean;
  composite?: boolean;
  manualTags?: unknown;
}

export function projectTopicTags(row: TopicEvidence): string[] {
  const { owner, factSubject, manualTags } = row;
  let tags = row.tags;
  if (row.composite || (Array.isArray(manualTags) && manualTags.some(t => typeof t === "string" && t.startsWith("entity:")))) return tags;
  const subject = factSubject?.trim();
  const ids = new Set<string>();
  if (subject) {
    const exact = identify(subject);
    const parts = exact ? [exact] : subject.split(/[、，,；;＋+&＆/]/).map(identify);
    for (const id of parts) {
      if (id) ids.add(id);
    }
    // One mistaken product tag used to override an unrelated named actor (e.g. Linear's buyback).
    // Keep first-party posts, including releases whose titles only name an individual feature.
    const evidence = [row.title, row.originalTitle].filter(Boolean).join(" ");
    const rejected = tags.filter(tag => {
      if (!tag.startsWith("entity:")) return false;
      const id = tag.slice("entity:".length);
      return Object.hasOwn(PRODUCT_TOPICS, id) && owner !== id && !ids.has(id) && !patterns.get(id)?.test(evidence);
    });
    if (rejected.length) tags = tags.filter(tag => !rejected.includes(tag));
  }
  const announcedBy = row.firstParty && row.owner && ownAnnouncement(row.owner, row.title ?? "", subject) ? row.owner : null;
  if (announcedBy) ids.add(announcedBy);
  if (!ids.size && !tags.some(tag => tag.startsWith("entity:"))) {
    for (const title of [row.title, row.originalTitle]) {
      if (!title) continue;
      const id = headlineSubject(title, owner);
      if (id && (!subject || (id === owner && /发布|开源|推出|launch|introduc|release/i.test(title)))) ids.add(id);
    }
    if (ids.size > 1) return tags;
  }
  const other = tags.some(tag => tag.startsWith("entity:"));
  const extra = [...ids].filter(id => {
    if (tags.includes("entity:" + id)) return false;
    // A secondary subject or a non-owner report also needs headline evidence.
    if (id === announcedBy || (!other && ids.size === 1 && id === owner)) return true;
    const pattern = patterns.get(id);
    return pattern?.test(row.title ?? "") || pattern?.test(row.originalTitle ?? "");
  }).map(id => "entity:" + id);
  return extra.length ? [...tags, ...extra] : tags;
}
