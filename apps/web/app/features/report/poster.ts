import type { ReportDetail } from "@aihot/contracts/reports";
import { withSubject } from "@aihot/site";
import { translator, type Locale } from "../../lib/i18n";
import { createPoster, DIM, TEAL } from "../../lib/poster";
import { posterIntro, posterTitle } from "../../lib/poster-copy";
import { dateLine, kindName } from "./format";

/** Keep the front page's own lead and order, dropping withdrawn stories and repeated citations. */
export async function reportPoster(report: ReportDetail, locale: Locale, path: string) {
  const t = translator(locale);
  const { kind, key, issueNumber } = report;
  const accent = { daily: TEAL, weekly: "#395899", monthly: "#94502c" }[kind];
  const stories = report.sections.flatMap(section => section.items).filter(c => c.available);
  const lead = stories.find(c => c.itemId === report.leadItemId && c.itemId);
  const headline = (report.lead?.title || lead?.title || stories[0]?.title || report.flashes.find(c => c.available)?.title || report.title).trim();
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
  p.text(withSubject(kindName(kind, locale)), 72, 199, 70, { color: accent, weight: 820, maxWidth: 405 });
  p.text(dateLine(kind, key, locale), 1008, 208, 33, { align: "right", color: DIM, maxWidth: 510 });
  p.box(72, 253, 936, 6, 0, accent);
  p.box(72, 266, 936, 2, 0, accent);

  // Typeset the two sections before placing either. Headlines have priority over an excerpt.
  const picks = highlights.map(value => {
    const title = posterTitle(p, value, 846, { size: 41, min: 35, target: 2, maxLines: 3, weight: 620 });
    const leading = Math.round(title.size * 1.26);
    return { ...title, leading, height: title.lines.length * leading };
  });
  const picksHeight = picks.reduce((sum, row) => sum + row.height, 0);
  const room = 1180 - 268 - (picks.length ? 76 + picksHeight + picks.length * 28 : 0);
  const title = posterTitle(p, headline, 936, { size: 74, min: 56, target: 3, maxLines: 4, weight: 700, serif: true });
  const leading = Math.round(title.size * 1.23);
  const headHeight = title.lines.length * leading;
  const count = Math.min(picks.length ? 3 : 7, Math.floor((room - headHeight - 88) / 52));
  const intro = posterIntro(p, locale, paragraph ?? "", headline, 916, 37, count, 500);

  const used = headHeight + (intro.length ? 22 + intro.length * 52 : 0);
  const margin = Math.min(picks.length ? 106 : 160, (room - used) * 0.42);
  const start = 268 + margin;
  title.lines.forEach((line, i) => p.text(line, 540, start + (i + 0.5) * leading, title.size, {
    weight: 700, serif: true, align: "center", maxWidth: 936,
  }));
  intro.forEach((line, i) => p.text(line, 540, start + headHeight + 48 + i * 52, 37, { weight: 500, color: DIM, align: "center", maxWidth: 916 }));

  if (picks.length) {
    const divider = start + used + margin + 28;
    p.box(72, divider, 348, 2, 0, accent);
    p.box(660, divider, 348, 2, 0, accent);
    p.text(t("本期看点", "Highlights"), 540, divider, 35, { color: accent, align: "center", weight: 700, maxWidth: 204 });
    let y = divider + 48;
    const gap = Math.min(96, (1180 - y - picksHeight) / picks.length);
    picks.forEach(({ lines, size, height, leading }, i) => {
      if (i) p.box(162, y, 846, 2, 0, "#D8DFDC");
      const first = y + (gap + leading) / 2;
      p.text(String(i + 1).padStart(2, "0"), 72, first, 41, { weight: 740, color: accent, maxWidth: 68 });
      lines.forEach((line, j) => p.text(line, 162, first + j * leading, size, { weight: 620, maxWidth: 846 }));
      y += height + gap;
    });
  }
  return p.png();
}
