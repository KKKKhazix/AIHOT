import type { TopicHistory, TopicHistoryCard } from "@aihot/contracts/site";
import { L } from "../../lib/i18n";

export const typeLabel = {
  company: L("公司", "Company"), product: L("产品", "Product"), model: L("模型", "Model"),
  field: L("技术方向", "Technology"), protocol: L("协议", "Protocol"),
} satisfies Record<TopicHistoryCard["type"], ReturnType<typeof L>>;

export const normalizeTopic = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s_.-]+/g, "");
export const dateLabel = (value: string) => value.replaceAll("-", ".");
export const badge = "inline-flex shrink-0 rounded-mark bg-accent-soft px-2 py-0.5 text-ui-caption font-medium text-accent";
export const chip = "inline-flex min-h-9 items-center rounded-control border border-line bg-surface px-3 text-ui-label text-ink-2 transition-colors hover:border-accent hover:text-accent active:bg-bg-sunk";

// Keep the last verified release visible alongside editorial highlights.
// A release does not become a permanent highlight simply by being new.
export function onShortTimeline(event: TopicHistory["events"][number], index: number, events: TopicHistory["events"]) {
  return event.major || (event.automatic && index === events.length - 1);
}
