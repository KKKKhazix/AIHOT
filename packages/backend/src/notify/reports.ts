import type { ReportDetail } from "@aihot/contracts/reports";
import { SITE } from "@aihot/site";
import { config, credential } from "../config.ts";
import { sql } from "../db.ts";
import { collapseWhitespace, truncate } from "../lib/text.ts";
import { dailyUrl, periodUrl } from "../publication/links.ts";
import { loadReport } from "../publication/reports.ts";
import { dueDaily, dueMonthly, dueWeekly } from "../reports/compose.ts";
import { deliverContent, FEISHU_REPORT_TARGET } from "./deliver.ts";

const labels = { daily: "日报", weekly: "周报", monthly: "月报" } as const;

const paragraph = (content: string) => ({ tag: "div", text: { tag: "plain_text", content } });
const button = (label: string, url: string, type: "primary" | "default") => ({
  tag: "button", type, text: { tag: "plain_text", content: label }, behaviors: [{ type: "open_url", default_url: url }],
});
type CardElement = ReturnType<typeof paragraph> | ReturnType<typeof button>;

const card = (title: string, elements: CardElement[]) => ({
  schema: "2.0", header: { title: { tag: "plain_text", content: title } }, body: { elements },
});

function dailyCards(report: ReportDetail, title: string, intro: string) {
  const fullReport = button("阅读完整报告", dailyUrl(report.key), "primary");
  const citations = [...report.sections.flatMap((section) => section.items), ...report.highlights, ...report.flashes];
  const items = [...new Map(citations.filter((item) => item.available)
    .map((item) => [item.itemId || item.sourceUrl || item.title, item])).values()];
  if (!items.length) return [card(title, [paragraph(intro || "本期暂无新闻。"), fullReport])];

  // The custom bot caps the whole request at 20 KB. Leave room for the page number in the header.
  const fits = (elements: CardElement[]) => Buffer.byteLength(JSON.stringify({ msg_type: "interactive", card: card(title, [...elements, fullReport]) })) <= 19_900;
  const pages: CardElement[][] = [[]];
  for (const [index, item] of items.entries()) {
    const summary = truncate(collapseWhitespace(item.summary ?? ""), 120);
    const text = [`${index + 1}. ${truncate(collapseWhitespace(item.title), 100)}`, summary].filter(Boolean).join("\n");
    const elements: CardElement[] = [paragraph(text)];
    const url = URL.parse(item.sourceUrl);
    if (url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      const original = button("查看原文", url.href, "default");
      if (fits([...elements, original])) elements.push(original);
      else elements[0] = paragraph(`${text}\n原文链接超出飞书长度限制。`);
    }
    const page = pages.at(-1)!;
    if (fits([...page, ...elements])) page.push(...elements);
    else pages.push(elements);
  }
  return pages.map((elements, index) => card(pages.length === 1 ? title : `${title} · ${index + 1}/${pages.length}`, [...elements, fullReport]));
}

export function reportPushConfigured(): boolean {
  return config.feishuContentPushEnabled && !!credential("integrations", "FEISHU_REPORT_WEBHOOK_URL");
}

export async function pushDueReports(now = new Date()) {
  const results: Record<string, string> = {};
  if (!reportPushConfigured()) return results;
  const due = { daily: dueDaily(now), weekly: dueWeekly(now), monthly: dueMonthly(now) };
  for (const kind of ["daily", "weekly", "monthly"] as const) {
    const key = due[kind];
    const subjectId = `${kind}:${key}`;
    const dedupeKey = `report:${subjectId}`;
    const [issue] = await sql<{ created_at: Date }[]>`
      SELECT r.created_at FROM reports r JOIN notify_targets t ON t.key = ${FEISHU_REPORT_TARGET}
      WHERE r.kind = ${kind} AND r.key = ${key} AND t.enabled
        AND (t.enabled_at IS NULL OR r.created_at >= t.enabled_at)
        AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.target_key = t.key AND d.dedupe_key = ${dedupeKey})`;
    if (!issue) continue;
    const report = await loadReport(kind, key);
    if (!report) continue;
    const text = [report.lead?.title, report.overview || report.lead?.leadParagraph].filter(Boolean).join("\n\n").slice(0, 800);
    const title = `${SITE.name} ${labels[kind]} · ${key}`;
    const cards = kind === "daily" ? dailyCards(report, title, text) : [card(title, [
      ...(text ? [paragraph(text)] : []), button("阅读完整报告", periodUrl(kind, key), "primary"),
    ])];
    for (const [index, card] of cards.entries()) {
      // The last part takes the issue's original key, so an interrupted run can still claim later parts.
      const last = index === cards.length - 1;
      const part = `${subjectId}:part:${index + 1}`;
      const partKey = last ? dedupeKey : `report:${part}`;
      // Each card of a split issue names its part, so the admin can tell which one is in doubt.
      const [delivery] = await deliverContent({ subjectKind: "report", subjectId: cards.length === 1 ? subjectId : part,
        dedupeKey: partKey, contentAt: issue.created_at, card });
      if (delivery) results[last ? subjectId : part] = delivery.status;
      else if (!last) {
        const [inFlight] = await sql`SELECT 1 FROM deliveries WHERE target_key = ${FEISHU_REPORT_TARGET}
          AND dedupe_key = ${partKey} AND status IN ('pending', 'sending')`;
        if (inFlight) break;
      }
    }
  }
  return results;
}
