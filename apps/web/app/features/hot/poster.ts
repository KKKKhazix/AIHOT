import { shortAddresses } from "@aihot/contracts/addresses";
import type { HotResponse } from "@aihot/contracts/site";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { translator, type Locale } from "../../lib/i18n";
import { createPoster, DIM, INK, TEAL } from "../../lib/poster";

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
  p.text(title, 64, 180, 66, { weight: 800, maxWidth: 620 });
  p.text(t(`过去 ${hot.windowHours} 小时`, `Last ${hot.windowHours} hours`), 1016, 189, 34, { align: "right", color: DIM, maxWidth: 305 });
  p.box(64, 237, 952, 4, 2, INK);

  // A full board allows two lines per story. A short board has room for the stories' own summaries.
  const rows = hot.entries.slice(0, 10);
  const height = 964 / rows.length;
  const size = Math.min(46, Math.floor(height * 0.365));
  const leading = Math.round(size * 1.18);
  rows.forEach(({ rank, story, summary }, i) => {
    const y = 244 + i * height;
    if (i) p.box(64, y, 952, 2, 1, "#d6e2e1");
    const weight = i < 3 ? 700 : 550;
    const lines = p.lines(story.title, 858, size, rows.length <= 5 ? 3 : 2, weight);
    const room = Math.floor((height - lines.length * leading - 52) / 48);
    const body = summary && room > 0 ? p.lines(shortAddresses(summary), 858, 35, Math.min(room, 6)) : [];
    const first = y + (height - (lines.length - 1) * leading - (body.length ? body.length * 48 + 12 : 0)) / 2;
    p.text(String(rank).padStart(2, "0"), 64, first, 43, { mono: true, weight: 750, color: ["#bc402d", "#b65a22", "#91601d"][i] ?? TEAL });
    lines.forEach((line, j) => p.text(line, 158, first + j * leading, size, { weight, maxWidth: 858 }));
    body.forEach((line, j) => p.text(line, 158, first + lines.length * leading + 12 + j * 48, 35, { color: DIM, maxWidth: 858 }));
  });
  return p.png();
}
