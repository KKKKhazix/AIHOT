import type { TopicPage } from "@aihot/contracts/site";
import { topicDefinition } from "@aihot/contracts/taxonomy";
import { beijingDate } from "@aihot/contracts/time";
import { translator, type Locale } from "../../lib/i18n";
import { createPoster, DIM, TEAL } from "../../lib/poster";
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
  if (topic.brand?.src) await p.mark(topic.brand.src, 64, 144, 82);
  const left = topic.brand?.src ? 169 : 64;
  p.text(name, left, 186, 66, { weight: 800, maxWidth: 1016 - left });
  const intro = p.lines(history?.intro || topicDefinition(topic.slug, topic.definition, locale), 952, 37, 3);
  intro.forEach((line, i) => p.text(line, 64, 286 + i * 54, 37, { color: DIM, maxWidth: 952 }));
  const y = 310 + intro.length * 54;
  const heading = events.length ? t("发展历程", "Milestones") : page > 1
    ? t(`精选归档 · 第 ${page} 页`, `Top picks · Page ${page}`) : t("最新精选", "Latest picks");
  p.box(64, y, 952, 3, 1, TEAL);
  p.text(heading, 64, y + 52, 36, { color: TEAL, weight: 700 });
  const height = Math.min(220, (1208 - y - 90) / entries.length);
  if (entries.length > 1) p.box(78, y + 90 + height / 2, 3, (entries.length - 1) * height, 1, "#b3cfcd");
  entries.forEach(({ date, title, detail }, i) => {
    const top = y + 90 + i * height;
    const lines = p.lines(title, 890, 40, 2, 650);
    const middle = top + height / 2 - (lines.length - 1) * 25 - 26;
    p.box(68, top + height / 2 - 11, 23, 23, 12, TEAL);
    p.text(dateLabel(date), 126, middle, 30, { color: TEAL, mono: true, weight: 600 });
    p.text(detail, 345, middle, 30, { color: DIM, maxWidth: 671 });
    lines.forEach((line, j) => p.text(line, 126, middle + 52 + j * 50, 40, { weight: 650, maxWidth: 890 }));
  });
  return p.png();
}
