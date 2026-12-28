// Share posters (1080×1440 PNG) for articles and stories, made for phones: saved from the page or long-pressed in
// chat apps. Same font pipeline as the share cards; the QR code opens the corresponding page.
import { createHash } from "node:crypto";
import { renderSVG } from "uqr";
import { ENGLISH, needsEnglish } from "@aihot/contracts/english";
import { SITE } from "@aihot/site";
import { pendingReport, timelineLayout, timelineTree, type PosterReport } from "./story-timeline.ts";
import { brandMark, clamp, ENGLISH_LAYOUT_VERSION, ensurePngFile, FALLBACK_FONTS, fitLines, h, nameMark, plainEnglish, renderPng, SITE_HOST, wrapLines, type Node } from "./og.ts";

export const POSTER_TEMPLATE_VERSION = "poster-2026-09-29.1";
const WIDTH = 1080;
const HEIGHT = 1440;

export type Poster = {
  url: string;
  kicker: string;
  title: string;
  summary: string | null;
  date: string;
  /** Set only on an English poster (its QR code opens the English page), which is set as English (englishText). */
  lang?: "en";
} & (
  | { kind?: "item"; source: string; score: number | null }
  | { kind: "story"; coverage: string; timeline: PosterReport[] }
);

const INK = "#0e191b";
const ACCENT = "#176b75";

export function posterWaiting(p: Poster): boolean {
  return p.lang === "en" && (needsEnglish(p.title) || needsEnglish(p.summary) || (p.kind === "story" && p.timeline.some(pendingReport)));
}

/** The poster's own words. */
interface Words { score: (n: number) => string; source: (name: string) => string; scan: string; read: string; story: string; tagline: string }
const WORDS: Record<"zh" | "en", Words> = {
  zh: { score: (n: number) => `精选 · ${n} 分`, source: (name: string) => `来源：${name}`, scan: "长按识别二维码", read: "阅读全文、中文译文与原文链接", story: "查看事件进展和完整报道时间线", tagline: SITE.tagline },
  en: { score: (n: number) => `Top Pick · AI score ${n}`, source: (name: string) => `Source: ${name}`, scan: "Scan to read", read: "The summary and a link to the original", story: "Follow the story and explore the timeline", tagline: ENGLISH?.tagline ?? SITE.tagline },
};

/** Every word a poster shows: its text, and its own words in the poster's language. */
export interface PosterText {
  kicker: string; title: string; titleSize: number; summary: string | null; source: string;
  score: string | null; scan: string; read: string; footer: string; date: string; host: string; english: boolean;
  timeline?: NonNullable<ReturnType<typeof timelineLayout>>["timeline"];
}

/** What a poster shows: as og.ts cardText, an English poster is set as English once its title and summary are. */
export function posterText(p: Poster): PosterText {
  const words = WORDS[p.lang ?? "zh"];
  const source = p.kind === "story" ? p.coverage : words.source(p.source);
  const text = p.lang === "en" && !needsEnglish(p.title) && !needsEnglish(p.summary) ? englishText(p, source) : chineseText(p, source);
  const layout = p.kind === "story" && p.timeline.length >= 2 && (p.lang !== "en" || text.english)
    ? timelineLayout(p.title, p.summary, p.timeline, text.english) : null;
  return {
    ...text,
    ...(layout ?? { summary: p.kind === "story" ? storyExcerpt(text.summary) : text.summary }),
    score: p.kind !== "story" && p.score !== null ? words.score(Math.round(p.score)) : null,
    scan: words.scan, read: p.kind === "story" ? words.story : words.read,
    footer: `${SITE.name} · ${words.tagline}`, date: p.date, host: SITE_HOST,
  };
}

/** When a digest is cut, avoid leaving a fragment of the next sentence on the poster. */
function storyExcerpt(text: string | null): string | null {
  if (!text?.endsWith("…")) return text;
  const end = Math.max(text.lastIndexOf("。"), text.lastIndexOf(". "));
  return end >= text.length / 2 ? text.slice(0, end + 1) : text;
}

type SetText = Omit<PosterText, "score" | "scan" | "read" | "footer" | "date" | "host">;

/** A poster's text cut by characters, as Chinese is: the summary takes the room the title leaves. */
function chineseText(p: Poster, source: string): SetText {
  const title = clamp(p.title, 72);
  const len = [...title].length;
  const limit = p.kind === "story" ? (len > 48 ? 100 : len > 30 ? 124 : 160) : (len > 48 ? 120 : len > 30 ? 150 : 180);
  return {
    kicker: clamp(p.kicker, 20),
    title,
    titleSize: len > 48 ? 58 : len > 30 ? 66 : 76,
    summary: p.summary ? clamp(p.summary, limit) : null,
    source: clamp(source, 34),
    english: false,
  };
}

/** Title sizes, largest first, with the lines each may take (og.ts fits English by lines); the text column and the height title and summary share. */
const TITLE_SIZES: Array<[size: number, lines: number]> = [[76, 3], [66, 4], [58, 5]];
const TEXT_WIDTH = WIDTH - 176;
const TEXT_HEIGHT = 600;

function englishText(p: Poster, source: string): SetText {
  const title = plainEnglish(p.title);
  const [titleSize, most] = TITLE_SIZES.find(([size, lines]) => wrapLines(title, TEXT_WIDTH / size).length <= lines) ?? TITLE_SIZES.at(-1)!;
  const left = Math.min(6, Math.floor((TEXT_HEIGHT - Math.min(most, wrapLines(title, TEXT_WIDTH / titleSize).length) * titleSize * 1.3) / (34 * 1.7)));
  return {
    // The kicker shares its line with the score.
    kicker: fitLines(plainEnglish(p.kicker), 16, 1),
    title: fitLines(title, TEXT_WIDTH / titleSize, most),
    titleSize,
    summary: p.summary && left > 0 ? fitLines(plainEnglish(p.summary), TEXT_WIDTH / 34, left, 400) : null,
    source: fitLines(plainEnglish(source), TEXT_WIDTH / 28, 1, 400),
    english: true,
  };
}

async function tree(p: Poster): Promise<Node> {
  // Every word comes from posterText. English breaks a word only wider than its line, where og.ts wrapLines does.
  const { kicker, title, titleSize, summary, source, score, scan, read, footer, date, host, english, timeline } = posterText(p);
  const story = p.kind === "story";
  const wrap = timeline ? { whiteSpace: "pre" } : english || story ? { wordBreak: "break-word" } : {};
  const qr = `data:image/svg+xml;base64,${Buffer.from(renderSVG(p.url, { border: 0, ecc: "M", blackColor: INK, whiteColor: "#ffffff" })).toString("base64")}`;
  return h(
    "div",
    {
      width: WIDTH,
      height: HEIGHT,
      display: "flex",
      flexDirection: "column",
      padding: "84px 88px 72px",
      fontFamily: "Noto Sans SC",
      color: INK,
      backgroundColor: "#f5f6f5",
      backgroundImage: "radial-gradient(circle at 100% 0%, rgba(23,107,117,0.16), rgba(245,246,245,0) 52%), radial-gradient(circle at 0% 100%, rgba(44,226,232,0.10), rgba(245,246,245,0) 45%)",
    },
    [
      h("div", { display: "flex", alignItems: "center", justifyContent: "space-between" }, [
        (await brandMark("wordmark.svg", 50)) ?? nameMark(44, INK, ACCENT),
        h("div", { display: "flex", fontSize: 26, color: "#66757a" }, date),
      ]),
      h("div", { display: "flex", alignItems: "center", marginTop: timeline ? 64 : 96 }, [
        h("div", { width: 12, height: 12, borderRadius: 999, backgroundColor: ACCENT, marginRight: 16 }),
        h("div", { display: "flex", fontSize: 30, fontWeight: 700, color: ACCENT, letterSpacing: 1, ...wrap }, kicker),
        story ? h("div", { display: "flex", marginLeft: "auto", fontSize: 28, color: "#526469" }, source) : null,
        score !== null
          ? h("div", { display: "flex", marginLeft: 20, padding: "4px 16px", borderRadius: 999, backgroundColor: "rgba(23,107,117,0.09)", fontSize: 26, color: "#0f5a63" }, score)
          : null,
      ].filter(Boolean)),
      h("div", { display: "flex", marginTop: timeline ? 24 : 30, fontSize: titleSize, fontWeight: 700, lineHeight: 1.3, color: INK, ...wrap }, title),
      summary ? h("div", { display: "flex", marginTop: timeline ? 26 : 36, fontSize: timeline ? 32 : 34, lineHeight: timeline ? 1.5 : 1.7, color: "#3a484c", ...wrap }, summary) : null,
      timeline ? timelineTree(timeline, ACCENT) : null,
      story ? null : h("div", { display: "flex", marginTop: 36, fontSize: 28, color: "#66757a", ...wrap }, source),
      h("div", { display: "flex", flex: 1 }),
      h(
        "div",
        { display: "flex", alignItems: "center", padding: "36px 40px", borderRadius: 32, backgroundColor: "#ffffff", boxShadow: "0 1px 2px rgba(14,25,27,0.06), 0 12px 32px rgba(14,25,27,0.07)" },
        [
          h("img", { width: 200, height: 200 }, undefined, { src: qr, width: 200, height: 200 }),
          h("div", { display: "flex", flexDirection: "column", marginLeft: 44, flex: 1 }, [
            h("div", { display: "flex", fontSize: 36, fontWeight: 700, color: INK }, scan),
            h("div", { display: "flex", marginTop: 14, fontSize: 28, lineHeight: 1.5, color: "#66757a" }, read),
            h("div", { display: "flex", marginTop: 22, fontSize: 26, color: ACCENT }, host),
          ]),
        ],
      ),
      h("div", { display: "flex", justifyContent: "center", marginTop: 40, fontSize: 24, color: "#98a4a7" }, footer),
    ].filter(Boolean),
  );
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
