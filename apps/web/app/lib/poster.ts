// Draw a snapshot of the public data the reader is looking at. Imported only after choosing a poster.
import { webModules } from "../site-modules";
import { encode } from "uqr";
import { SITE } from "@aihot/site";
import { translator, type Locale } from "./i18n";
import { shareUrl } from "./share";

export const INK = "#13262b";
export const DIM = "#4e6267";
export const TEAL = "#176b75";
const SANS = 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
const MONO = 'ui-monospace, Menlo, Consolas, monospace';
const font = (size: number, weight = 400, mono = false) => `${weight} ${size}px ${mono ? MONO : SANS}`;
const [wordmark] = Object.values(import.meta.glob<string>("../../../../site/brand/wordmark.svg", { eager: true, query: "?url", import: "default" }));

interface TextStyle {
  weight?: number;
  color?: string;
  align?: "left" | "right" | "center";
  maxWidth?: number;
  mono?: boolean;
}

interface PosterOptions {
  path: string;
  locale: Locale;
  stamp: string;
  footer?: string;
  note?: string;
}

export type PosterCanvas = Awaited<ReturnType<typeof createPoster>>;

/** Optional first-party marks. A missing icon should not erase the name or prevent saving the poster. */
async function image(src?: string | null) {
  if (!src || !(src.startsWith("data:image/") || new URL(src, location.href).origin === location.origin)) return null;
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = src;
  try {
    await img.decode();
    return img;
  } catch {
    return null;
  }
}

/** 1080×1440. The shared masthead and QR leave x=64…1016 and y=132…1212 for the edition. */
export async function createPoster({ path, locale, stamp, footer, note }: PosterOptions) {
  const t = translator(locale);
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1440;
  const ctx = canvas.getContext("2d")!;
  ctx.textBaseline = "middle";
  const wash = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
  wash.addColorStop(0, "#f7f8f5");
  wash.addColorStop(0.5, "#eef5f2");
  wash.addColorStop(1, "#deefec");
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  function box(x: number, y: number, w: number, h: number, radius: number, color: string) {
    ctx.fillStyle = color;
    if (!radius || !ctx.roundRect) return ctx.fillRect(x, y, w, h);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.fill();
  }

  function ellipsis(value: string, width: number) {
    const letters = Array.from(value.trimEnd());
    while (letters.length && ctx.measureText(letters.join("") + "…").width > width) letters.pop();
    const clipped = letters.join("").trimEnd();
    const whole = clipped.length < value.trimEnd().length && /[a-zA-Z0-9]/.test(value[clipped.length] ?? "")
      ? clipped.replace(/\s+[a-zA-Z0-9_.+-]+$/, "") : clipped;
    return whole + "…";
  }

  // Keep Western words and Chinese opening/closing punctuation with their neighbours.
  const words = /[（《「“]*(?:[a-zA-Z0-9_.+-]+|.)[，。！？、：；”）》」,.!?:;]*/gu;
  function lines(value: string, width: number, size: number, maxLines: number, weight = 400) {
    if (maxLines <= 0) return [];
    ctx.font = font(size, weight);
    const rows: string[] = [];
    let row = "";
    for (const token of value.trim().replace(/\s+/g, " ").match(words) ?? []) {
      const units = ctx.measureText(token).width > width ? Array.from(token) : [token];
      for (const unit of units) {
        if (row && ctx.measureText(row + unit).width > width) {
          if (rows.length + 1 === maxLines) return [...rows, ellipsis(row, width)].map(line => line.trim());
          rows.push(row);
          row = "";
        }
        row += unit;
      }
    }
    // Avoid an orphaned character or word at the end of a headline.
    if (row && rows.length && weight >= 500 && ctx.measureText(row).width < width * 0.3) {
      const previous = rows.pop()!;
      const parts = previous.match(words) ?? [];
      while (parts.length > 1 && ctx.measureText(row).width < width * 0.4) {
        const next = parts[parts.length - 1]! + row;
        if (ctx.measureText(next).width > width) break;
        parts.pop();
        row = next;
      }
      rows.push(parts.join(""));
    }
    if (row.trim()) rows.push(row);
    return rows.map(line => line.trim());
  }

  function text(value: string, x: number, y: number, size: number, opts: TextStyle = {}) {
    ctx.font = font(size, opts.weight, opts.mono);
    if (opts.maxWidth) {
      const width = ctx.measureText(value).width;
      if (width > opts.maxWidth) {
        ctx.font = font(Math.max(size * 0.8, Math.floor(size * opts.maxWidth / width)), opts.weight, opts.mono);
        if (ctx.measureText(value).width > opts.maxWidth) value = ellipsis(value, opts.maxWidth);
      }
    }
    ctx.textAlign = opts.align ?? "left";
    ctx.fillStyle = opts.color ?? INK;
    ctx.fillText(value, x, y);
  }

  async function mark(src: string | undefined | null, x: number, y: number, size: number) {
    const img = await image(src);
    if (!img) return;
    if (src && webModules().some(m => m.darkMarks?.includes(src))) {
      box(x, y, size, size, size * 0.25, "#111");
      ctx.drawImage(img, x + size / 6, y + size / 6, size * 2 / 3, size * 2 / 3);
    } else ctx.drawImage(img, x, y, size, size);
  }

  function png() {
    return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error("Could not encode poster"));
    }, "image/png"));
  }

  const logo = await image(wordmark);
  if (logo) ctx.drawImage(logo, 44, 28, 222, 72);
  else text(SITE.name, 64, 65, 46, { weight: 750, maxWidth: 340 });
  text(stamp, 1016, 65, 32, { align: "right", color: DIM, weight: 500, maxWidth: 594 });
  const url = shareUrl(path, locale);
  const qr = encode(url, { border: 4, ecc: "M" });
  // Whole pixels and a full quiet zone make the code robust when a messenger resizes the PNG.
  const dot = Math.floor(204 / qr.size);
  const side = qr.size * dot;
  const left = 1020 - side;
  const top = 1320 - Math.floor(side / 2);
  box(left, top, side, side, 12, "#fff");
  ctx.fillStyle = INK;
  qr.data.forEach((row, i) => row.forEach((on, j) => {
    if (on) ctx.fillRect(left + j * dot, top + i * dot, dot, dot);
  }));
  text(footer ?? t("扫码查看完整内容", "Scan to read more"), 64, note ? 1266 : 1286, 42, { weight: 660, maxWidth: 720 });
  if (note) text(note, 64, 1327, 31, { color: DIM, maxWidth: 720 });
  text(new URL(url).host, 64, note ? 1383 : 1355, 33, { color: TEAL, weight: 600, maxWidth: 720 });
  return { ctx, text, lines, box, mark, png };
}
