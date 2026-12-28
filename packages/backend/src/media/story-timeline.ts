// A phone poster is a sample of the reporting timeline, not a chronology of when
// the events happened. Only quote public copy; keep each excerpt with its own byline.
import { needsEnglish } from "@aihot/contracts/english";
import { beijingDate, beijingTime, monthDay, monthDayEn } from "@aihot/contracts/time";
import { ems, h, plainEnglish, type Node } from "./og.ts";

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

/** Set actual lines, including mixed Latin and Chinese titles. Leave room for
 * punctuation with the last word, and only break a word wider than the column. */
function lines(text: string, room: number, count: number, weight: 400 | 700 = 400) {
  const tokens: string[] = [];
  for (const { segment } of words.segment(text.replace(/\s+/g, " ").trim())) {
    if (tokens.length && /^[，。！？：；、）”》,.!?:;)]$/.test(segment)) tokens[tokens.length - 1] += segment;
    else tokens.push(segment);
  }
  const rows = [""];
  for (const token of tokens) {
    for (const part of ems(token, weight) > room ? [...token] : [token]) {
      const next = (rows.at(-1)! + part).trimStart();
      if (ems(next, weight) <= room) rows[rows.length - 1] = next;
      else if (rows.length < count) rows.push(part.trimStart());
      else {
        let last = rows.pop()!.trimEnd();
        while (ems(last + "…", weight) > room) last = last.replace(/(?:\s+[a-z0-9'-]+|.)$/iu, "");
        rows.push(last.trimEnd() + "…");
        return rows.map(r => r.trim()).join("\n");
      }
    }
  }
  return rows.map(r => r.trim()).join("\n");
}

/** Prefer a complete sentence. For a long Chinese sentence, keep its opening
 * clauses together instead of cutting a specification or forecast in half. */
function excerpt(text: string, room: number, count: number) {
  const whole = lines(text, room, count);
  if (!whole.endsWith("…")) return whole;
  const [a, b, rest] = text.split("，", 3);
  if (!rest || count < 2 || !b || /[“”《》（）「」]/.test(a + b)) return whole;
  // Do not end an excerpt on a reporting verb, a condition or the first half of a contrast.
  if (/(?:后|前|时|表示|认为|称|指出|显示|如果|由于|尽管|虽然)$/.test(b) || /^(?:但|不过|然而|而是|却|否则)/.test(rest)) return whole;
  if ([a, b].some(c => ems(c, 400) + 1 > room)) return whole;
  return ems(a + b, 400) + 2 <= room ? a + "，" + b + "。" : a + "，\n" + b + "。";
}

const lineCount = (text: string) => text.split("\n").length;
const rowHeight = (text: string) => 42 * lineCount(text) + 38;
const pointGap = (count: number) => count === 3 ? 10 : 16;

export function timelineLayout(title: string, summary: string | null, reports: PosterReport[], en: boolean) {
  const clean = (s: string) => en ? plainEnglish(s) : s;
  const points: Array<{ day: string; time: string; source: string; text: string }> = [];
  let previous = "";
  for (const r of reports) {
    if (en && pendingReport(r)) continue;
    const details = split(r.summary);
    const room = en ? 24 : 22.6;
    let text = lines(clean(r.title), room, 2);
    if (!previous && details.length && repeated(r.title, title) > 0.6) {
      const lead = excerpt(clean(details[0]), room, 2);
      if (!lead.endsWith("…")) text = lead;
    }
    if (previous && repeated(r.title, previous) > 0.5) {
      // Two reports can describe one announcement. Pick a sentence with new
      // information from the later report, or omit a syndicated duplicate.
      const fresh = details.map(s => excerpt(clean(s), room, 2))
        .map(text => ({ text, overlap: repeated(text, previous) }))
        .filter(d => d.overlap <= 0.7 && !d.text.endsWith("…"))
        .sort((a, b) => a.overlap - b.overlap)[0];
      if (fresh) text = fresh.text;
      // A later headline may add a detail that was buried in the earlier
      // report but did not make it onto this poster.
      else if (previous.includes(r.title) || points.some(p => repeated(text, p.text) > 0.7)) continue;
    }
    if (points.some(p => p.text === text)) continue;
    points.push({ day: beijingDate(r.publishedAt), time: beijingTime(r.publishedAt), source: lines(clean(r.source), 28.8, 1), text });
    previous += " " + r.title + " " + (r.summary ?? "");
  }
  if (points.length < 2) return null;

  let titleSize = 76;
  let headline = lines(clean(title), 900 / titleSize, 3, 700);
  for (const size of [66, 58]) {
    if (lineCount(headline) <= 2 && !headline.endsWith("…")) break;
    titleSize = size;
    headline = lines(clean(title), 900 / size, 3, 700);
  }
  // 758px between the start of the title and the fixed QR block. Reserve
  // 32px above the QR, 116px for the rule and heading and 26px before the lead.
  const left = 758 - 32 - 116 - (summary ? 26 : 0) - Math.ceil(lineCount(headline) * titleSize * 1.3);
  const leadLines = () => Math.floor((left - points.reduce((sum, p) => sum + rowHeight(p.text), 0) - (points.length - 1) * pointGap(points.length)) / 48);
  if (points.length === 3 && leadLines() < (summary ? 2 : 0)) points.splice(1, 1);
  const [first, second] = split(summary);
  const start = points[0].text.replace(/\n/g, en ? " " : "");
  const lead = first && second && repeated(start, first) > 0.6
    && !points.slice(1).some(p => repeated(second, p.text) > 0.65) ? second : first;

  const commonDay = points[0].day === points.at(-1)!.day;
  const day = points[0].day;
  const sameYear = day.slice(0, 4) === points.at(-1)!.day.slice(0, 4);
  const zone = en ? "Beijing time" : "北京时间";
  return {
    title: headline, titleSize,
    summary: lead ? excerpt(clean(lead), 28, Math.min(3, leadLines())) : null,
    timeline: {
      heading: en ? "Key coverage" : "关键报道时间线",
      stamp: commonDay ? (en ? monthDayEn(day) : monthDay(day)) + " · " + zone : zone,
      points: points.map(p => ({ ...p, day: commonDay ? "" : sameYear ? p.day.slice(5) : p.day })),
      fontSize: en ? 30 : 32,
    },
  };
}

type Timeline = NonNullable<ReturnType<typeof timelineLayout>>["timeline"];

export function timelineTree(timeline: Timeline, accent: string): Node {
  const box = (style: Record<string, unknown>, children?: string | Node[]) => h("div", { display: "flex", ...style }, children);
  const muted = "#5c7175";
  return box({ flexDirection: "column", marginTop: 34, borderTop: "2px solid #d5dfdf", paddingTop: 22 }, [
    box({ height: 44, alignItems: "center", justifyContent: "space-between", marginBottom: 14 }, [
      box({ fontSize: 32, fontWeight: 700, color: accent }, timeline.heading),
      box({ fontSize: 25, color: muted }, timeline.stamp),
    ]),
    ...timeline.points.map(({ time, day, source, text }, i) => {
      const last = i === timeline.points.length - 1;
      const height = rowHeight(text) + (last ? 0 : pointGap(timeline.points.length));
      return box({ height, alignItems: "flex-start" }, [
        box({ width: 21, height: 42, justifyContent: "center", alignItems: "center" }, [
          ...(last ? [] : [box({ position: "absolute", left: 9, top: 21, height, width: 3, backgroundColor: "#9fc7c9" })]),
          box({ width: 19, height: 19, borderRadius: 20, border: "4px solid " + accent, backgroundColor: last ? accent : "#f5f6f5" }),
        ]),
        box({ flexDirection: "column", width: 132, marginLeft: 23, color: accent }, [
          box({ fontSize: 31, fontWeight: 700, lineHeight: 1.35 }, time),
          ...(day ? [box({ fontSize: day.length > 5 ? 20 : 25, marginTop: 3, color: muted }, day)] : []),
        ]),
        box({ flexDirection: "column", flex: 1 }, [
          box({ fontSize: timeline.fontSize, lineHeight: 42 / timeline.fontSize, whiteSpace: "pre" }, text),
          box({ fontSize: 25, marginTop: 3, color: muted }, source),
        ]),
      ]);
    }),
  ]);
}
