// Draw a snapshot of the public data the reader is looking at. Imported only after choosing a poster.
import { webModules } from "../site-modules";
import { encode } from "uqr";
import { posterLines } from "@aihot/contracts/poster-text";
import { SITE } from "@aihot/site";
import { translator, type Locale } from "./i18n";
import { shareUrl } from "./share";

export const INK = "#142224";
export const DIM = "#526465";
export const TEAL = "#006B74";
const SANS = 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
const SERIF = 'Georgia, "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", SimSun, serif';
const MONO = 'ui-monospace, Menlo, Consolas, monospace';
const font = (size: number, weight = 400, mono = false, serif = false) => `${weight} ${size}px ${mono ? MONO : serif ? SERIF : SANS}`;
const [wordmark] = Object.values(import.meta.glob<string>("../../../../site/brand/wordmark.svg", { eager: true, query: "?url", import: "default" }));

interface TextStyle {
  weight?: number;
  color?: string;
  align?: "left" | "right" | "center";
  maxWidth?: number;
  mono?: boolean;
  serif?: boolean;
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

/** 1080×1440. The shared masthead and QR leave x=72…1008 and y=163…1180 for the edition. */
export async function createPoster({ path, locale, stamp, footer, note }: PosterOptions) {
  const t = translator(locale);
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1440;
  const ctx = canvas.getContext("2d")!;
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#FCFBF7";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  function box(x: number, y: number, w: number, h: number, radius: number, color: string) {
    ctx.fillStyle = color;
    if (!radius || !ctx.roundRect) return ctx.fillRect(x, y, w, h);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.fill();
  }

  const measure = (value: string) => ctx.measureText(value).width;
  function lines(value: string, width: number, size: number, maxLines: number, weight = 400, serif = false) {
    ctx.font = font(size, weight, false, serif);
    return posterLines(value, width, maxLines, measure, weight >= 500);
  }

  function text(value: string, x: number, y: number, size: number, opts: TextStyle = {}) {
    ctx.font = font(size, opts.weight, opts.mono, opts.serif);
    if (opts.maxWidth) {
      const width = measure(value);
      if (width > opts.maxWidth) {
        ctx.font = font(Math.max(size * 0.8, Math.floor(size * opts.maxWidth / width)), opts.weight, opts.mono, opts.serif);
        if (measure(value) > opts.maxWidth) value = posterLines(value, opts.maxWidth, 1, measure)[0] ?? "";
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
  if (logo) ctx.drawImage(logo, 50, 39, 256, 82);
  else text(SITE.name, 72, 80, 48, { weight: 750, maxWidth: 240 });
  text(stamp, 1008, 80, 32, { align: "right", color: DIM, weight: 500, maxWidth: 670 });
  box(72, 138, 936, 2, 0, "#D8DFDC");
  box(0, 1210, 1080, 230, 0, "#E6F2EF");
  const url = shareUrl(path, locale);
  const qr = encode(url, { border: 4, ecc: "M" });
  // Whole pixels and a full quiet zone make the code robust when a messenger resizes the PNG.
  const dot = Math.floor(204 / qr.size);
  const side = qr.size * dot;
  const left = 918 - Math.floor(side / 2);
  const top = 1325 - Math.floor(side / 2);
  box(left, top, side, side, 12, "#fff");
  ctx.fillStyle = INK;
  qr.data.forEach((row, i) => row.forEach((on, j) => {
    if (on) ctx.fillRect(left + j * dot, top + i * dot, dot, dot);
  }));
  const host = new URL(url).host;
  const caption = note ? `${host}   ·   ${note}` : host;
  ctx.font = font(32, 500);
  const separate = note && measure(caption) > 708;
  text(footer ?? t("扫码查看完整内容", "Scan to read more"), 72, separate ? 1267 : 1280, 40, { weight: 660, maxWidth: 708 });
  if (separate) text(note, 72, 1327, 31, { color: DIM, maxWidth: 708 });
  text(separate ? host : caption, 72, separate ? 1381 : 1354, 32, { color: TEAL, weight: 500, maxWidth: 708 });
  return { ctx, text, lines, box, mark, png };
}
