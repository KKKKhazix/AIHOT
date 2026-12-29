import type { ReportDetail } from "@aihot/contracts/reports";
import { withSubject } from "@aihot/site";
import { translator, type Locale } from "../../lib/i18n";
import { createPoster, DIM, INK, TEAL } from "../../lib/poster";
import { dateLine, kindName } from "./format";

/** Keep the front page's own lead and order, dropping withdrawn stories and repeated citations. */
export async function reportPoster(report: ReportDetail, locale: Locale, path: string) {
  const t = translator(locale);
  const { kind, key, issueNumber } = report;
  const accent = { daily: TEAL, weekly: "#395899", monthly: "#94502c" }[kind];
  const stories = report.sections.flatMap(section => section.items).filter(c => c.available);
  const lead = stories.find(c => c.itemId === report.leadItemId && c.itemId);
  const headline = report.lead?.title || lead?.title || stories[0]?.title || report.flashes.find(c => c.available)?.title;
  const paragraph = (kind === "daily" && report.lead?.leadParagraph) || lead?.summary || report.overview;
  const highlights = [...new Set([...report.highlights, ...stories, ...report.flashes]
    .filter(c => c.available && (!c.itemId || c.itemId !== report.leadItemId))
    .map(c => c.title.trim()).filter(title => title && title !== headline))].slice(0, 3);
  const p = await createPoster({
    path, locale,
    stamp: t(`第 ${issueNumber} 期`, `Issue ${issueNumber}`),
    footer: t("扫码阅读本期全文", "Scan to read this issue"),
    note: t(`约 ${report.readingMinutes} 分钟读完`, `${report.readingMinutes} min read`),
  });
  p.text(withSubject(kindName(kind, locale)), 64, 185, 66, { color: accent, weight: 850, maxWidth: 435 });
  p.text(dateLine(kind, key, locale), 1016, 194, 32, { color: DIM, align: "right", maxWidth: 490 });
  p.box(64, 248, 952, 5, 2, INK);
  p.box(64, 260, 952, 2, 1, INK);

  // The remaining height after setting the headline and highlights belongs to the lead paragraph.
  const lines = p.lines(headline || report.title, 952, 61, 3, 800);
  lines.forEach((line, i) => p.text(line, 64, 330 + i * 80, 61, { weight: 800, maxWidth: 952 }));
  const y = 330 + lines.length * 80;
  const bottom = 1208 - (highlights.length ? 88 + highlights.length * 130 : 0);
  const body = paragraph ? p.lines(paragraph, 952, 38, Math.floor((bottom - y) / 56)) : [];
  body.forEach((line, i) => p.text(line, 64, y + 6 + i * 56, 38, { color: DIM, maxWidth: 952 }));
  if (highlights.length) {
    const top = Math.min(bottom, y + body.length * 56 + 46);
    p.box(64, top, 952, 3, 1, accent);
    p.text(t("本期看点", "Highlights"), 64, top + 49, 33, { color: accent, weight: 700 });
    const height = Math.min(176, (1208 - top - 88) / highlights.length);
    highlights.forEach((title, i) => {
      const row = top + 88 + height * i;
      if (i) p.box(64, row, 952, 2, 1, "#d6e2e1");
      const text = p.lines(title, 865, 40, 2, 650);
      const first = row + height / 2 - (text.length - 1) * 26;
      p.text(String(i + 1).padStart(2, "0"), 64, first, 38, { weight: 650, mono: true, color: accent });
      text.forEach((line, j) => p.text(line, 151, first + j * 52, 40, { weight: 650, maxWidth: 865 }));
    });
  }
  return p.png();
}
