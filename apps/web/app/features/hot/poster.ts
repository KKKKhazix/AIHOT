import { shortAddresses } from "@aihot/contracts/addresses";
import type { HotResponse } from "@aihot/contracts/site";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { translator, type Locale } from "../../lib/i18n";
import { createPoster, DIM, INK, TEAL } from "../../lib/poster";
import { posterIntro } from "../../lib/poster-copy";

/** The picture preserves the ranking the reader saw. Its QR code opens the live page. */
export async function hotPoster(hot: HotResponse, locale: Locale, title: string) {
  const t = translator(locale);
  const at = hot.computedAt!;
  const p = await createPoster({
    path: "/hot", locale,
    stamp: `${beijingDate(at)}  ${beijingTime(at)} ${t("北京时间", "GMT+8")}`,
    footer: t("扫码查看最新热点榜", "Scan for the latest ranking"),
    note: t("点进事件，查看各方报道和进展", "Open a story for coverage and updates"),
  });
  p.text(title, 72, 199, 70, { weight: 800, maxWidth: 626 });
  p.text(t(`过去 ${hot.windowHours} 小时`, `Last ${hot.windowHours} hours`), 1008, 209, 33, { align: "right", color: DIM, maxWidth: 286 });
  p.box(72, 254, 936, 4, 0, INK);

  // Set the whole list together. A two-line story gets another line's worth of room,
  // not half the margins of its neighbours. The lead has its own display size.
  const entries = hot.entries.slice(0, 10);
  const width = 808;
  function layout(base: number) {
    return entries.map(({ rank, story, summary }, i) => {
      const size = i === 0 ? base + 11 : base;
      const weight = i === 0 ? 760 : i < 3 ? 660 : 560;
      const leading = Math.round(size * 1.2);
      const lines = p.lines(story.title, width, size, i === 0 || entries.length <= 5 ? 3 : 2, weight);
      const height = Math.max(i === 0 ? 94 : 46, lines.length * leading);
      return { rank, size, weight, leading, lines, height, summary, title: story.title };
    });
  }
  const total = (rows: ReturnType<typeof layout>) => rows.reduce((n, row) => n + row.height, 0);
  const room = 1180 - 258;
  let base = entries.length <= 5 ? 45 : 41;
  let rows = layout(base);
  while (base > 31 && total(rows) + rows.length * 20 + 18 > room) {
    base -= 2;
    rows = layout(base);
  }

  // On short lists, give the story's own digest the space left by the missing rows.
  const extra = (room - total(rows) - 18) / Math.max(1, rows.length);
  let y = 258;
  rows.forEach(({ rank, size, weight, leading, lines, height, summary, title }, i) => {
    const count = Math.min(5, Math.floor((extra - 44) / 46));
    const body = entries.length <= 5 && summary ? posterIntro(p, locale, shortAddresses(summary), title, width, 34, count) : [];
    const block = height + Math.min(extra, 86 + body.length * 46) + (i === 0 ? 18 : 0);
    if (i === 1) p.box(72, y, 936, 2, 0, TEAL);
    if (i > 1) p.box(200, y, width, 2, 0, "#D8DFDC");
    const center = y + (block - (body.length ? 12 + body.length * 46 : 0)) / 2;
    p.text(String(rank).padStart(2, "0"), 122, center, i === 0 ? 82 : 42, {
      align: "center", weight: i < 3 ? 750 : 550, color: i < 3 ? TEAL : DIM, maxWidth: 100,
    });
    const first = center - (lines.length - 1) * leading / 2;
    lines.forEach((line, j) => p.text(line, 200, first + j * leading, size, { weight, maxWidth: width }));
    body.forEach((line, j) => p.text(line, 200, center + height / 2 + 35 + j * 46, 34, { color: DIM, maxWidth: width }));
    y += block;
  });
  return p.png();
}
