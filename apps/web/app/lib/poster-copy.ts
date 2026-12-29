import type { Locale } from "./i18n";
import type { PosterCanvas } from "./poster";

/** Prefer a smaller complete headline over a large, clipped one. */
export function posterTitle(p: PosterCanvas, value: string, width: number, { size, min, target, maxLines = target, weight, serif = false }: {
  size: number; min: number; target: number; maxLines?: number; weight: number; serif?: boolean;
}) {
  while (size > min) {
    const lines = p.lines(value, width, size, target + 1, weight, serif);
    if (lines.length <= target) return { size, lines };
    size = Math.max(min, size - 3);
  }
  return { size, lines: p.lines(value, width, size, maxLines, weight, serif) };
}

/** Keep the intro on a sentence boundary. Don't repeat a headline supplied as the first sentence. */
export function posterIntro(p: PosterCanvas, locale: Locale, value: string, headline: string, width: number, size: number, maxLines: number, weight = 400) {
  const normalize = (s: string) => s.replace(/\s/g, "").replace(/[。！？.!?]+$/, "").toLowerCase();
  if (!value || maxLines < 1) return [];
  const sentences = typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(locale, { granularity: "sentence" }).segment(value)
    : [{ segment: value }];
  let text = "";
  let lines: string[] = [];
  for (const { segment } of sentences) {
    if (normalize(segment) === normalize(headline)) continue;
    const candidate = p.lines(text + segment, width, size, maxLines + 1, weight);
    if (candidate.length > maxLines) break;
    lines = candidate;
    text += segment;
  }
  return lines;
}
