// A poster is drawn once, so measure the same lines we send to the renderer.
// A guessed character count doesn't work for Chinese headlines with English model names.
import { posterLines } from "@aihot/contracts/poster-text";
import { ems, h, type Node } from "./og.ts";

export const PAPER = "#FCFBF7";
export const INK = "#142224";
export const DIM = "#526465";
export const TEAL = "#006B74";
export const LINE = "#D8DFDC";
export const COLUMN = 936;
export const MARGIN = 72;
export const HEAD = 248;
export const END = 1176;

export const box = (style: Record<string, unknown>, children?: string | Node[]) =>
  h("div", { display: "flex", flexShrink: 0, ...style }, children);
export function label(text: string, size: number, line: number, color = INK, weight: 400 | 700 = 400) {
  const style = { fontSize: size, fontWeight: weight, lineHeight: line / size, whiteSpace: "pre", color };
  // The first half of an opening full-width mark is mostly air. Align its ink with the column.
  if (!/^[《“（「『【]/m.test(text)) return box(style, text);
  return box({ flexDirection: "column" }, text.split("\n").map(row =>
    box({ ...style, left: /^[《“（「『【]/.test(row) ? -Math.round(size * 0.44) : 0 }, row)));
}

export const lineCount = (text: string) => text.split("\n").length;
export function lines(text: string, room: number, count: number, weight: 400 | 700 = 400, balance = false) {
  return posterLines(text, room, count, value => ems(value, weight), balance).join("\n");
}

export function headline(text: string, compact: boolean) {
  const sizes = compact ? [[80, 2], [72, 3], [64, 3], [58, 3], [54, 3]] : [[88, 2], [78, 3], [68, 4], [60, 5], [56, 5]];
  let title = "", titleSize = 0;
  for (const [size, max] of sizes) {
    titleSize = size;
    title = lines(text, COLUMN / size, max, 700, true);
    if (!title.endsWith("…")) break;
  }
  const titleLine = Math.round(titleSize * 1.26);
  return { title, titleSize, titleLine, titleHeight: lineCount(title) * titleLine };
}
