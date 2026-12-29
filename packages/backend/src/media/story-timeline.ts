// A phone poster is a sample of the reporting timeline, not a chronology of when
// the events happened. Only quote public copy; keep each excerpt with its own byline.
import { needsEnglish } from "@aihot/contracts/english";
import { beijingDate, beijingTime, monthDay, monthDayEn } from "@aihot/contracts/time";
import { plainEnglish } from "./og.ts";
import { box, COLUMN, DIM, END, HEAD, headline, INK, LINE, lineCount, lines, PAPER, TEAL, label } from "./poster-type.ts";

export interface PosterReport {
  publishedAt: string;
  source: string;
  title: string;
  summary: string | null;
}

export function pendingReport(r: PosterReport) {
  return needsEnglish(r.title) || needsEnglish(r.summary) || needsEnglish(r.source);
}

const words = new Intl.Segmenter("zh", { granularity: "word" });
const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });
const split = (text: string | null) => Array.from(sentences.segment(text ?? ""), s => s.segment.trim()).filter(Boolean);

/** Avoid printing a headline again as the lead or as another outlet's update. */
function repeated(text: string, previous: string) {
  const terms = Array.from(words.segment(text.toLowerCase())).filter(w => w.isWordLike);
  const seen = previous.toLowerCase();
  const total = terms.reduce((n, w) => n + w.segment.length, 0);
  return terms.reduce((n, w) => n + (seen.includes(w.segment) ? w.segment.length : 0), 0) / (total || 1);
}

const POINT_SIZE = 34;
const rowHeight = (text: string) => 46 * lineCount(text) + 48;
const HEADER = 102;
const LEAD_LINE = 54;
const rowTotal = (rows: { text: string }[]) => rows.reduce((n, r) => n + rowHeight(r.text), 0);

export function timelineLayout(title: string, summary: string | null, reports: PosterReport[], en: boolean) {
  const clean = (s: string) => en ? plainEnglish(s) : s;
  const points: Array<{ day: string; time: string; source: string; text: string }> = [];
  let previous = "";
  for (const r of reports) {
    if (en && pendingReport(r)) continue;
    // Always retain the ellipsis on an unfinished sentence. The omitted part may qualify the claim.
    const details = split(r.summary);
    const room = (COLUMN - 188) / POINT_SIZE;
    let text = lines(clean(r.title).replace(/[：:]$/, ""), room, 2, 400, true);
    if (!previous && details.length && repeated(r.title, title) > 0.6) {
      const lead = lines(clean(details[0]), room, 2);
      if (!lead.endsWith("…")) text = lead;
    }
    if (previous && repeated(r.title, previous) > 0.5) {
      // Two reports can describe one announcement. Pick a sentence with new
      // information from the later report, or omit a syndicated duplicate.
      const fresh = details.map(s => lines(clean(s), room, 2))
        .map(text => ({ text, overlap: repeated(text, previous) }))
        .filter(d => d.overlap <= 0.7 && !d.text.endsWith("…"))
        .sort((a, b) => a.overlap - b.overlap)[0];
      if (fresh) text = fresh.text;
      // A later headline may add a detail that was buried in the earlier
      // report but did not make it onto this poster.
      else if (previous.includes(r.title) || points.some(p => repeated(text, p.text) > 0.7)) continue;
    }
    if (points.some(p => p.text === text)) continue;
    points.push({ day: beijingDate(r.publishedAt), time: beijingTime(r.publishedAt), source: lines(clean(r.source), (COLUMN - 188) / 28, 1), text });
    previous += " " + r.title + " " + (r.summary ?? "");
  }
  if (points.length < 2) return null;
  if (points.length > 3) points.splice(2, points.length - 3);

  const head = headline(clean(title), true);
  const [first, second] = split(summary);
  const start = points[0].text.replace(/\n/g, en ? " " : "");
  const lead = first && second && repeated(start, first) > 0.6
    && !points.slice(1).some(p => repeated(second, p.text) > 0.65) ? second : first;
  // Allocate the actual height of each headline and byline before setting the lead.
  // Preserve the first and latest reports if all three would squeeze the overview out.
  const afterTitle = HEAD + head.titleHeight;
  const room = COLUMN / 36;
  const left = () => END - afterTitle - 52 - HEADER - rowTotal(points) - 28 * (points.length - 1);
  const wanted = lead ? lineCount(lines(clean(lead), room, 3)) * LEAD_LINE + 26 : 0;
  if (points.length === 3 && left() < wanted) points.splice(1, 1);
  const leadLines = Math.min(3, Math.floor((left() - 26) / LEAD_LINE));
  const intro = lead && leadLines > 0 ? lines(clean(lead), room, leadLines) : null;
  const startY = afterTitle + (intro ? 26 + lineCount(intro) * LEAD_LINE : 0);
  const extra = END - startY - HEADER - rowTotal(points);
  const gap = Math.min(72, Math.floor((extra - 52) / points.length));
  const top = startY + Math.min(124, extra - gap * (points.length - 1));
  const commonDay = points[0].day === points.at(-1)!.day;
  const day = points[0].day;
  const sameYear = day.slice(0, 4) === points.at(-1)!.day.slice(0, 4);
  const zone = en ? "Beijing time" : "北京时间";
  return {
    ...head, summary: intro, summarySize: 36, summaryLine: LEAD_LINE,
    timeline: {
      heading: en ? "Key coverage" : "关键报道时间线",
      stamp: commonDay ? (en ? monthDayEn(day) : monthDay(day)) + " · " + zone : zone,
      points: points.map(p => ({ ...p, day: commonDay ? "" : sameYear ? p.day.slice(5) : p.day })),
      top, gap,
    },
  };
}

type Timeline = NonNullable<ReturnType<typeof timelineLayout>>["timeline"];

export function timelineTree(timeline: Timeline) {
  return box({ flexDirection: "column", width: COLUMN, borderTop: "2px solid " + LINE }, [
    box({ height: HEADER - 2, alignItems: "center", justifyContent: "space-between" }, [
      label(timeline.heading, 34, 46, TEAL, 700),
      label(timeline.stamp, 28, 42, DIM),
    ]),
    ...timeline.points.map(({ time, day, source, text }, i) => {
      const last = i === timeline.points.length - 1;
      const height = rowHeight(text) + (last ? 0 : timeline.gap);
      return box({ height, alignItems: "flex-start" }, [
        box({ width: 20, height: 46, justifyContent: "center", alignItems: "center" }, [
          ...(last ? [] : [box({ position: "absolute", left: 9, top: 23, height, width: 2, backgroundColor: "#9CBEBB" })]),
          box({ width: 18, height: 18, borderRadius: 9, border: "4px solid " + TEAL, backgroundColor: last ? TEAL : PAPER }),
        ]),
        box({ flexDirection: "column", width: 148, marginLeft: 20 }, [
          label(time, 34, 46, TEAL, 700),
          ...(day ? [label(day, day.length > 5 ? 22 : 28, 42, DIM)] : []),
        ]),
        box({ flexDirection: "column", width: COLUMN - 188 }, [
          label(text, POINT_SIZE, 46, INK),
          box({ marginTop: 6 }, [label(source, 28, 40, DIM)]),
        ]),
      ]);
    }),
  ]);
}
