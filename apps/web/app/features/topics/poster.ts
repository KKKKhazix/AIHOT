import type { TopicPage } from "@aihot/contracts/site";
import { topicDefinition } from "@aihot/contracts/taxonomy";
import { beijingDate } from "@aihot/contracts/time";
import { translator, type Locale } from "../../lib/i18n";
import { createPoster, DIM, TEAL } from "../../lib/poster";
import { posterIntro, posterTitle } from "../../lib/poster-copy";
import { dateLabel, onShortTimeline, typeLabel } from "./identity";

/** Timeline dates keep the precision of the sources. Archive rows use the dates of the picks on this page. */
export async function topicPoster(data: TopicPage, locale: Locale, name: string, path: string) {
  const t = translator(locale);
  const { topic, history, items, page } = data;
  const timeline = history && !path.endsWith("#archive");
  const events = timeline ? history.events.filter((event, i, all) => onShortTimeline(event, i, all) || i === all.length - 1).slice(-4) : [];
  const entries = events.length
    ? events.map(e => ({ date: e.date, title: e.title, detail: e.stage }))
    : items.slice(0, 4).map((item, i) => ({
        date: beijingDate(data.rows?.[i]?.anchorAt ?? item.timelineAt), title: item.title, detail: item.source.name,
      }));
  const p = await createPoster({
    path, locale,
    stamp: topic.history ? t(typeLabel[topic.history.type]) : t("主题", "Topic"),
    footer: t("扫码查看主题", "Scan to explore the topic"),
    note: t(`共 ${topic.total.toLocaleString("zh-CN")} 条精选`, `${topic.total.toLocaleString("en-US")} top ${topic.total === 1 ? "pick" : "picks"}`),
  });
  const left = topic.brand?.src ? 184 : 72;
  const title = posterTitle(p, name, 1008 - left, { size: 72, min: 52, target: 1, maxLines: 2, weight: 800 });
  const leading = Math.round(title.size * 1.16);
  const center = 163 + Math.max(90, title.lines.length * leading) / 2;
  if (topic.brand?.src) await p.mark(topic.brand.src, 72, center - 44, 88);
  title.lines.forEach((line, i) => p.text(line, left, center + (i - (title.lines.length - 1) / 2) * leading, title.size, {
    weight: 800, maxWidth: 1008 - left,
  }));

  const rows = entries.map(({ date, title, detail }) => {
    const text = posterTitle(p, title, 684, { size: 40, min: 34, target: 2, maxLines: 3, weight: 670 });
    const leading = Math.round(text.size * 1.24);
    return { date, detail, ...text, leading, height: text.lines.length * leading + (detail ? 45 : 0) };
  });
  const total = rows.reduce((sum, row) => sum + row.height, 0);
  const top = 2 * center - 163;
  const count = Math.min(4, Math.floor((1180 - top - 154 - total - rows.length * 16) / 52));
  const intro = posterIntro(p, locale, history?.intro || topicDefinition(topic.slug, topic.definition, locale), name, 936, 37, count, 500);
  intro.forEach((line, i) => p.text(line, 72, top + 49 + i * 52, 37, { weight: 500, color: DIM, maxWidth: 936 }));

  const heading = events.length ? t("发展历程", "Milestones") : page > 1
    ? t(`精选归档 · 第 ${page} 页`, `Top picks · Page ${page}`) : t("最新精选", "Latest picks");
  const section = top + 78 + intro.length * 52;
  p.text(heading, 72, section, 38, { color: TEAL, weight: 730 });
  p.box(72, section + 37, 936, 2, 0, "#D8DFDC");

  // Date, marker, and the first line share an axis, even with mixed date precision
  // and multi-line titles. Only the newest entry gets a filled marker.
  let y = section + 76;
  const gap = Math.min(110, (1180 - y - total) / Math.max(rows.length, 1));
  const points = rows.map(row => {
    const point = y + (gap + row.leading) / 2;
    y += gap + row.height;
    return point;
  });
  if (points.length > 1) p.box(288, points[0], 3, points[points.length - 1] - points[0], 0, "#B3CFCD");
  rows.forEach(({ date, lines, leading, size, detail }, i) => {
    const first = points[i];
    const current = events.length ? i === rows.length - 1 : i === 0;
    p.text(dateLabel(date), 72, first, 31, { mono: true, weight: 600, color: TEAL, maxWidth: 188 });
    if (current) p.box(268, first - 21, 42, 42, 21, "#E6F2EF");
    p.box(278, first - 11, 22, 22, 11, TEAL);
    if (!current) p.box(283, first - 6, 12, 12, 6, "#FCFBF7");
    lines.forEach((line, j) => p.text(line, 324, first + j * leading, size, { weight: 670, maxWidth: 684 }));
    if (detail) p.text(detail, 324, first + lines.length * leading + 3, 31, { color: DIM, maxWidth: 684 });
  });
  return p.png();
}
