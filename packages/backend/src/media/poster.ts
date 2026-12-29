// Share posters (1080×1440 PNG) for articles and stories, made for phones: saved from the page or long-pressed in
// chat apps. Same font pipeline as the share cards; the QR code opens the corresponding page.
import { createHash } from "node:crypto";
import { renderSVG } from "uqr";
import { needsEnglish } from "@aihot/contracts/english";
import { pendingReport, timelineLayout, timelineTree, type PosterReport } from "./story-timeline.ts";
import { brandMark, ENGLISH_LAYOUT_VERSION, ensurePngFile, FALLBACK_FONTS, h, nameMark, plainEnglish, renderPng, SITE_HOST, type Node } from "./og.ts";
import { box, COLUMN, DIM, END, HEAD, headline, INK, LINE, lineCount, lines, MARGIN, PAPER, TEAL, label } from "./poster-type.ts";

export const POSTER_TEMPLATE_VERSION = "poster-2026-12-29.2";
const WIDTH = 1080;
const HEIGHT = 1440;

export type Poster = {
  url: string;
  kicker: string;
  title: string;
  summary: string | null;
  date: string;
  /** Set only on an English poster (its QR code opens the English page), which is set as English. */
  lang?: "en";
} & (
  | { kind?: "item"; source: string; score: number | null }
  | { kind: "story"; coverage: string; timeline: PosterReport[] }
);

export function posterWaiting(p: Poster): boolean {
  return p.lang === "en" && (needsEnglish(p.title) || needsEnglish(p.summary) || (p.kind === "story" && p.timeline.some(pendingReport)));
}

type Lead = ReturnType<typeof headline> & { summary: string | null; summarySize: number; summaryLine: number };
export interface PosterText extends Lead {
  kicker: string; source: string; score: string | null; scan: string; date: string; host: string; english: boolean;
  timeline?: NonNullable<ReturnType<typeof timelineLayout>>["timeline"];
}

/** A headline, an excerpt and a source must all fit above the QR band. Use a larger
 * reading size for short articles. For long ones, prefer the last complete sentence. */
function article(title: string, summary: string | null, story: boolean): Lead {
  const head = headline(title, false);
  const room = (story ? END : 1060) - HEAD - head.titleHeight - 40;
  const fit = (text: string, size: number) => {
    const available = Math.floor(room / (size * 1.5));
    return lines(text, COLUMN / size, story ? Math.min(7, available) : available);
  };
  const sizes = [44, 40, 38, 36];
  let text = summary, summarySize = sizes[0];
  if (summary) {
    for (const size of sizes) {
      summarySize = size;
      text = fit(summary, size);
      if (!text.endsWith("…")) break;
    }
    if (text?.endsWith("…")) {
      const start = summary.slice(0, text.length);
      const last = Math.max(start.lastIndexOf("。"), start.lastIndexOf(". "));
      if (last >= text.length * 0.48) {
        const sentence = start.slice(0, last + 1);
        for (const size of sizes) {
          const larger = fit(sentence, size);
          if (larger.endsWith("…")) continue;
          text = larger;
          summarySize = size;
          break;
        }
      }
    }
  }
  return { ...head, summary: text, summarySize, summaryLine: summarySize * 1.5 };
}

export function posterText(p: Poster): PosterText {
  const en = p.lang === "en";
  const english = en && !needsEnglish(p.title) && !needsEnglish(p.summary);
  const clean = (s: string) => english ? plainEnglish(s) : s;
  const story = p.kind === "story";
  const source = story ? p.coverage : en ? "Source: " + p.source : "来源：" + p.source;
  const layout = story && p.timeline.length >= 2 && (!en || english)
    ? timelineLayout(p.title, p.summary, p.timeline, english) : null;
  const score = !story && p.score !== null ? Math.round(p.score) : null;
  return {
    ...(layout ?? article(clean(p.title), p.summary && clean(p.summary), story)),
    kicker: lines(clean(p.kicker), 15, 1, 700),
    source: lines(clean(source), story ? 14 : COLUMN / 32, 1),
    score: score === null ? null : en ? `Top Pick · AI score ${score}` : `精选 · ${score} 分`,
    scan: story ? (en ? "Scan to follow the story" : "扫码查看事件时间线") : (en ? "Scan to read" : "扫码查看详情"),
    date: p.date, host: SITE_HOST, english,
  };
}

/** Independent coordinates keep the header, byline and QR safe from long text.
 * The text renderer receives only pre-broken lines, no second wrapping pass. */
async function tree(p: Poster): Promise<Node> {
  const t = posterText(p);
  const at = (top: number, node: Node, left = MARGIN) =>
    box({ position: "absolute", top, left }, [node]);
  const mark = await brandMark("wordmark.svg", 82);
  const qr = `data:image/svg+xml;base64,${Buffer.from(renderSVG(p.url, { border: 4, ecc: "M", blackColor: INK, whiteColor: "#ffffff" })).toString("base64")}`;
  const item = p.kind !== "story";
  const height = t.titleHeight + (t.summary ? 40 + t.summaryLine * lineCount(t.summary) : 0);
  const slack = t.timeline ? 0 : (item ? 1060 : END) - HEAD - height;
  const top = HEAD + Math.round(slack * 0.35);
  const right = item ? t.score : t.source;
  return box({ width: WIDTH, height: HEIGHT, fontFamily: "Noto Sans SC", color: INK, backgroundColor: PAPER }, [
    at(39, box({ width: 212, height: 82, alignItems: "center", justifyContent: "center" }, [
      mark ?? nameMark(44, INK, TEAL),
    ])),
    at(56, box({ width: COLUMN, justifyContent: "flex-end" }, [label(t.date, 32, 48, DIM)])),
    at(138, box({ width: COLUMN, height: 2, backgroundColor: LINE })),
    at(172, box({ width: COLUMN, justifyContent: "space-between", alignItems: "center" }, [
      box({ alignItems: "center" }, [
        box({ width: 6, height: 32, marginRight: 18, backgroundColor: TEAL }),
        label(t.kicker, 34, 48, TEAL, 700),
      ]),
      ...(right ? [label(right, 31, 48, item ? TEAL : DIM, item ? 700 : 400)] : []),
    ])),
    at(top, label(t.title, t.titleSize, t.titleLine, INK, 700)),
    ...(t.summary ? [at(top + t.titleHeight + (t.timeline ? 26 : 40), label(t.summary, t.summarySize, t.summaryLine, DIM))] : []),
    ...(t.timeline ? [at(t.timeline.top, timelineTree(t.timeline))] : []),
    ...(item ? [
      at(1096, box({ width: COLUMN, height: 2, backgroundColor: LINE })),
      at(1122, label(t.source, 32, 48, DIM)),
    ] : []),
    at(1210, box({ width: WIDTH, height: 230, backgroundColor: "#E6F2EF" }), 0),
    at(1252, label(t.scan, 40, 56, INK, 700)),
    at(1330, label(t.host, 32, 48, TEAL, 700)),
    at(1225, h("img", { width: 200, height: 200 }, undefined, { src: qr, width: 200, height: 200 }), 818),
  ]);
}

export function posterEtag(p: Poster): string {
  const hash = createHash("sha256").update(POSTER_TEMPLATE_VERSION).update(FALLBACK_FONTS.join());
  if (p.lang === "en") hash.update(ENGLISH_LAYOUT_VERSION);
  return hash.update(JSON.stringify(p)).digest("hex").slice(0, 24);
}

/** PNG bytes for a poster, from the disk cache when this exact poster was rendered before. */
export async function renderPoster(p: Poster): Promise<{ png: Buffer; etag: string }> {
  const etag = posterEtag(p);
  return { png: await renderPng(`poster-${etag}`, { width: WIDTH, height: HEIGHT }, () => tree(p)), etag };
}

/** Ensures the poster PNG exists on disk for zero-copy serving without loading bytes into RAM when already cached. */
export async function ensurePosterFile(p: Poster): Promise<{ file: string; relPath: string; etag: string }> {
  const etag = posterEtag(p);
  const loc = await ensurePngFile(`poster-${etag}`, { width: WIDTH, height: HEIGHT }, () => tree(p));
  return { ...loc, etag };
}
