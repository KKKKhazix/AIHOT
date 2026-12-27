import { POOL_FIELDS } from "@aihot/industry/pool-fields";
import { ITEM_COPY } from "@aihot/site";
import type { PoolFilters } from "./site.ts";

export { POOL_FIELDS };
export type PoolChoices = Pick<PoolFilters, "fields" | "minScore">;
type PoolTab = PoolChoices & { tab: "time" | "relevance" };

export function poolFieldTags(fields?: readonly string[]): string[] {
  return fields?.length ? POOL_FIELDS.filter(f => fields.includes(f.slug)).flatMap(f => f.tags) : [];
}

/** The pool's view travels in tab, already keyed by every cache for HTML, navigation and the API.
 * Plain time / relevance links still work. Example: time.coding.video.55 (either field, at least 55).
 * Topic order gives a single address regardless of the order in which the reader picked the fields. */
export function parsePoolTab(value: string | null | undefined): PoolTab {
  const [tab, ...parts] = (value ?? "").split(".");
  if (tab !== "time" && tab !== "relevance") return { tab: "time" };
  if (!parts.length) return { tab };
  const score = parts.at(-1)!;
  const fields = POOL_FIELDS.filter(f => parts.includes(f.slug)).map(f => f.slug);
  return {
    tab,
    ...(fields.length ? { fields } : {}),
    ...(ITEM_COPY.showScore && /^(?:[0-9]{1,2}|100)$/.test(score) ? { minScore: Number(score) } : {}),
  };
}

export function poolTabValue({ tab = "time", fields, minScore }: Partial<PoolTab>): string | null {
  const parts = POOL_FIELDS.filter(f => fields?.includes(f.slug)).map(f => f.slug);
  if (ITEM_COPY.showScore && minScore !== undefined) parts.push(String(minScore));
  return tab === "time" && !parts.length ? null : [tab, ...parts].join(".");
}
