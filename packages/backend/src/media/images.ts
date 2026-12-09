// Image fetch, resize and cache, shared by the signed image proxy and the vision analysis: a (mode, url)
// is fetched once through the egress route and both get the same file.
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants } from "node:zlib";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp, { type Metadata, type Sharp } from "sharp";
import { config } from "../config.ts";
import { guardedFetch, HttpStatusError, type GuardedResponse } from "../lib/http-fetch.ts";
import { AVIF_MODE_SUFFIX } from "@aihot/contracts/site";
import { IMAGE_WIDTHS, AVIF_MODES } from "./renditions.ts";
import { GIF_VIDEO_MODE, isGifUrl, X_VIDEO_MODE } from "./imgproxy.ts";
import { isXVideoUrl } from "../lib/video-url.ts";
import { luma, ssim } from "./similarity.ts";
import { recordUpstream, upstreamAllowed } from "./upstream.ts";

// Bound libvips native thread pool and operation cache so media transcoding stays within predictable CPU and memory.
sharp.concurrency(2);
sharp.cache({ memory: 32, files: 10, items: 50 });

/** Maximum decoded pixel count for a single still image (e.g. 8000×8000 or 4000×16000 infographic). */
export const IMAGE_MAX_PIXELS = 64_000_000;

function isGifHeader(buf: Buffer): boolean {
  if (buf.length < 13) return false;
  const sig = buf.subarray(0, 6).toString("ascii");
  return sig === "GIF89a" || sig === "GIF87a";
}

function isCompleteGifBytes(buf: Buffer): boolean {
  return isGifHeader(buf) && buf[buf.length - 1] === 0x3b;
}

const CACHE_DIR = path.join(config.dataDir, "imgcache");
const ORIGINAL_TTL_MS = 60_000;
const PROXY_MAX_BYTES = 15 * 1024 * 1024;
const ORIGINAL_MAX_BYTES = 32 * 1024 * 1024;
const ORIGINAL_MAX_ENTRIES = 32;
export const SVG_PASSTHROUGH_MAX_BYTES = 128 * 1024;
const recentOriginals = new Map<string, { value: GuardedResponse; until: number }>();
let originalBytes = 0;
export interface PreparedImage {
  body: Buffer;
  type: string;
  /** A GIF awaiting background conversion must not hide its replacement behind a multi-day cache. */
  pendingAnimation?: boolean;
  /** The rendition standing in for an AVIF variant not prepared yet, under the same rule. */
  pendingAvif?: boolean;
  pendingVideo?: boolean;
}
const inflight = new Map<string, Promise<PreparedImage>>();
const originals = new Map<string, Promise<GuardedResponse>>();
const failures = new Map<string, { until: number; error: unknown }>();

// Bounded hot memory LRU for small finalized renditions (avatars, icons, thumbnails).
// Validated by file mtime + size so cross-process replacements (e.g. worker GIF->WebP) stay coherent.
const compressSvg = promisify(brotliCompress);
let hotImageLimit = 48 * 1024 * 1024;
const HOT_IMAGE_MAX_ITEM_BYTES = 192 * 1024;
interface HotImageEntry { body: Buffer; type: string; mtimeMs: number; etag: string }
const hotImages = new Map<string, HotImageEntry>();
let hotImageBytes = 0;
/** Side-channel ETag table keyed by the returned Buffer, preserving PreparedImage's exact object shape. */
const bufferEtags = new WeakMap<Buffer, string>();

export function computeImageEtag(type: string, body: Buffer): string {
  return `"${createHash("sha256").update(type).update("\0").update(body).digest("hex")}"`;
}

export function preparedImageEtag(image: Pick<PreparedImage, "body" | "type">): string {
  let etag = bufferEtags.get(image.body);
  if (!etag) {
    etag = computeImageEtag(image.type, image.body);
    bufferEtags.set(image.body, etag);
  }
  return etag;
}

function parseEtagSidecar(raw: string | null, bytes: number, type: string): string | null {
  if (!raw) return null;
  const parts = raw.split("\t");
  if (parts.length !== 3 || Number(parts[0]) !== bytes || parts[1] !== type || !parts[2]) return null;
  return parts[2];
}

export function setHotImageCacheLimit(maxBytes: number): void {
  hotImageLimit = maxBytes;
  for (const [key, entry] of hotImages) {
    if (hotImageBytes <= maxBytes) break;
    hotImages.delete(key);
    hotImageBytes -= entry.body.length;
  }
}

const EVICTABLE_MODES = [
  ...Object.keys(IMAGE_WIDTHS),
  ...AVIF_MODES.map((m) => `${m}${AVIF_MODE_SUFFIX}`),
  GIF_VIDEO_MODE,
  X_VIDEO_MODE,
];

/** Drops in-memory cached images and originals (e.g. when another process revokes media). */
export function clearHotMediaCaches(): void {
  hotImages.clear();
  hotImageBytes = 0;
  recentOriginals.clear();
  originalBytes = 0;
}

/** Evicts every cached rendition on disk and in memory for revoked upstream media URLs. */
export async function evictCachedMedia(urls: Iterable<string>): Promise<void> {
  const unique = [...new Set(urls)];
  if (unique.length === 0) return;
  const urlSet = new Set(unique);
  for (const [key, orig] of recentOriginals) {
    const sep = key.indexOf("|");
    if (sep >= 0 && urlSet.has(key.slice(sep + 1))) {
      originalBytes -= orig.value.body.length;
      recentOriginals.delete(key);
    }
  }
  for (const key of failures.keys()) {
    const sep = key.indexOf("|");
    if (sep >= 0 && urlSet.has(key.slice(sep + 1))) failures.delete(key);
  }
  const deletions: Promise<void>[] = [];
  for (const url of unique) {
    for (const mode of EVICTABLE_MODES) {
      const key = `${mode}|${url}`;
      const hot = hotImages.get(key);
      if (hot) {
        hotImageBytes -= hot.body.length;
        hotImages.delete(key);
      }
      const file = cacheFile(url, mode);
      for (const suffix of ["", ".type", ".etag", ".prepared"]) {
        deletions.push(rm(`${file}${suffix}`, { force: true }).catch(() => {}));
      }
    }
  }
  await Promise.all(deletions);
}

function rememberHotImage(key: string, entry: HotImageEntry): void {
  if (!hotImageLimit || entry.body.length > Math.min(HOT_IMAGE_MAX_ITEM_BYTES, hotImageLimit)) return;
  const prev = hotImages.get(key);
  if (prev) {
    hotImageBytes -= prev.body.length;
    hotImages.delete(key);
  }
  while (hotImageBytes + entry.body.length > hotImageLimit) {
    const oldest = hotImages.keys().next().value;
    if (oldest === undefined) break;
    hotImageBytes -= hotImages.get(oldest)!.body.length;
    hotImages.delete(oldest);
  }
  hotImages.set(key, entry);
  hotImageBytes += entry.body.length;
}

function attachEtag(file: string, key: string, image: PreparedImage, sidecar: string | null, mtimeMs: number | null): PreparedImage {
  const cached = parseEtagSidecar(sidecar, image.body.length, image.type);
  const etag = cached ?? computeImageEtag(image.type, image.body);
  bufferEtags.set(image.body, etag);
  if (!cached) {
    void writeFile(`${file}.etag`, `${image.body.length}\t${image.type}\t${etag}`).catch(() => {});
  }
  if (mtimeMs !== null && !image.pendingAnimation && !image.pendingAvif && !image.pendingVideo) {
    rememberHotImage(key, { body: image.body, type: image.type, mtimeMs, etag });
  }
  return image;
}

/**
 * How long a failed image is kept failed, in seconds (here and at the CDN). A server that refuses it or no
 * longer has it keeps doing so: production 10-20..10-28, the same images were refused for days and fetched
 * ~1,400 times each at a minute apiece. A timeout, a 5xx or a dropped connection may be gone a minute later.
 */
export function failureSeconds(error: unknown): number {
  return error instanceof HttpStatusError && [401, 403, 404, 410].includes(error.status) ? 6 * 3600 : 60;
}

// Responsive candidates and a later lightbox can request the same source in successive turns.
// Keep at most 32 MiB / 32 originals for one minute as well as sharing in-flight downloads.
function pruneOriginals(now: number): void {
  for (const [url, entry] of recentOriginals) {
    if (entry.until <= now) {
      originalBytes -= entry.value.body.length;
      recentOriginals.delete(url);
    }
  }
}

function rememberOriginal(key: string, value: GuardedResponse): void {
  const now = Date.now();
  pruneOriginals(now);
  if (value.body.length > ORIGINAL_MAX_BYTES) return;
  while (recentOriginals.size >= ORIGINAL_MAX_ENTRIES || originalBytes + value.body.length > ORIGINAL_MAX_BYTES) {
    const first = recentOriginals.keys().next().value!;
    originalBytes -= recentOriginals.get(first)!.value.body.length;
    recentOriginals.delete(first);
  }
  recentOriginals.set(key, { value, until: now + ORIGINAL_TTL_MS });
  originalBytes += value.body.length;
}
function original(url: string, maxBytes = PROXY_MAX_BYTES): Promise<GuardedResponse> {
  // A raw-image refusal must not prevent the same GIF from becoming a small poster and movie.
  const key = `${maxBytes}|${url}`;
  pruneOriginals(Date.now());
  const recent = recentOriginals.get(key);
  if (recent) {
    recentOriginals.delete(key);
    recentOriginals.set(key, recent);
    return Promise.resolve(recent.value);
  }
  const failed = failures.get(key);
  if (failed && failed.until > Date.now()) return Promise.reject(failed.error);
  failures.delete(key);
  let job = originals.get(key);
  if (!job) {
    job = fetchOriginal(url, maxBytes).then((res) => {
      rememberOriginal(key, res);
      return res;
    }).catch((error: unknown) => {
      // A failed original is not refetched while its failure is kept; this also coalesces failures across signed
      // modes. Budget failures must be rechecked against the current minute instead of being cached.
      if (error instanceof ImageBudgetExceeded) throw error;
      failures.set(key, { until: Date.now() + failureSeconds(error) * 1000, error });
      if (failures.size > 512) failures.delete(failures.keys().next().value!);
      throw error;
    }).finally(() => originals.delete(key));
    originals.set(key, job);
  }
  return job;
}

async function fetchOriginal(url: string, maxBytes: number): Promise<GuardedResponse> {
  const allowed = upstreamAllowed();
  if (!allowed.ok) throw new ImageBudgetExceeded(allowed.reason);
  const video = isXVideoUrl(url);
  const res = await guardedFetch(url, {
    timeoutMs: 20_000, maxBytes,
    headers: { accept: video ? "video/mp4" : "image/avif,image/webp,image/*,*/*;q=0.8" },
    ...(video ? { redirectPolicy: "same-origin" as const } : {}),
  });
  recordUpstream(res.body.length);
  if (res.status !== 200) throw new HttpStatusError(res.status, `upstream ${res.status}`);
  if (res.body.length > PROXY_MAX_BYTES && res.body.toString("ascii", 0, 3) !== "GIF") throw new Error("large preview source is not GIF");
  return res;
}

/**
 * The largest picture in a Windows icon (favicon.ico), as something sharp reads: PNG entries as they
 * are, 32- and 24-bit bitmap entries as raw RGBA. Other depths are skipped.
 */
export function decodeIco(buf: Buffer): Buffer | { raw: Buffer; width: number; height: number } | null {
  if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return null;
  const entries = Array.from({ length: buf.readUInt16LE(4) }, (_, i) => 6 + i * 16)
    .filter((at) => at + 16 <= buf.length)
    .map((at) => ({ size: buf[at] || 256, bytes: buf.readUInt32LE(at + 8), offset: buf.readUInt32LE(at + 12) }))
    .filter((e) => e.offset + e.bytes <= buf.length)
    .sort((a, b) => b.size - a.size);
  for (const e of entries) {
    const data = buf.subarray(e.offset, e.offset + e.bytes);
    if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return Buffer.from(data);
    if (data.length < 40) continue;
    const width = data.readInt32LE(4);
    const height = Math.abs(data.readInt32LE(8)) / 2;
    const bits = data.readUInt16LE(14);
    if ((bits !== 32 && bits !== 24) || width <= 0 || height <= 0) continue;
    const stride = Math.ceil((width * bits) / 32) * 4;
    const pixels = data.subarray(data.readUInt32LE(0));
    if (pixels.length < stride * height) continue;
    const raw = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      const row = pixels.subarray((height - 1 - y) * stride);
      for (let x = 0; x < width; x++) {
        const p = x * (bits / 8);
        const o = (y * width + x) * 4;
        raw[o] = row[p + 2]!;
        raw[o + 1] = row[p + 1]!;
        raw[o + 2] = row[p]!;
        raw[o + 3] = bits === 32 ? row[p + 3]! : 255;
      }
    }
    return { raw, width, height };
  }
  return null;
}

/** The upstream budget is spent (upstream.ts): uncached images wait for the window to reset. */
export class ImageBudgetExceeded extends Error {}

/** The cached rendition of an image for a mode, fetched and resized on first use. */
export function produceImage(url: string, mode: string): Promise<PreparedImage> {
  const key = `${mode}|${url}`;
  let job = inflight.get(key);
  if (!job) {
    job = produce(url, mode).finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  return job;
}

function cacheFile(url: string, mode: string): string {
  const key = createHash("sha256").update(`${mode}|${url}`).digest("hex");
  return path.join(CACHE_DIR, key.slice(0, 2), key);
}

async function saveImage(file: string, image: { body: Buffer; type: string }): Promise<string> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const etag = computeImageEtag(image.type, image.body);
  bufferEtags.set(image.body, etag);
  await Promise.all([
    writeFile(tmp, image.body),
    writeFile(`${tmp}.type`, image.type),
    writeFile(`${tmp}.etag`, `${image.body.length}\t${image.type}\t${etag}`),
  ]);
  await rename(tmp, file);
  await rename(`${tmp}.type`, `${file}.type`);
  await rename(`${tmp}.etag`, `${file}.etag`).catch(() => {});
  return etag;
}

async function cachedImage(file: string, body: Buffer, type: string, mode: string): Promise<PreparedImage> {
  // Replacements publish two files. A reader can see either MIME alongside the other body;
  // the actual WebP bytes identify a completed conversion, including one done by another process.
  const webp = body.toString("ascii", 0, 4) === "RIFF" && body.toString("ascii", 8, 12) === "WEBP";
  if (webp) type = "image/webp";
  else if (type === "image/webp") {
    type = isGifHeader(body)
      ? "image/gif"
      : await sharp(body, { limitInputPixels: IMAGE_MAX_PIXELS }).metadata().then((m) => m.mediaType ?? type, () => type);
  }
  if (type === "image/svg+xml" && body.length > SVG_PASSTHROUGH_MAX_BYTES) {
    if (await readFile(`${file}.prepared`).then(() => true, () => false)) return { body, type };
    const image = await resizeImage(body, type, mode);
    if (image.type === "image/svg+xml") await writeFile(`${file}.prepared`, "original");
    else await saveImage(file, image);
    return image;
  }
  if (type !== "image/gif") return { body, type };
  const prepared = await readFile(`${file}.prepared`).then(() => true, () => false);
  if (prepared) return { body, type };
  const meta = await sharp(body, { animated: true, limitInputPixels: ANIMATION_MAX_PIXELS }).metadata().catch(() => null);
  const pixels = meta ? (meta.width ?? 0) * (meta.pageHeight ?? 0) * (meta.pages ?? 1) : 0;
  // Unsupported large animations are kept as-is; shortening their cache would only add traffic.
  return { body, type, ...(pixels > 0 && pixels <= ANIMATION_MAX_PIXELS ? { pendingAnimation: true } : {}) };
}

// Previously published images can still have a full rendition after their upstream URL goes away.
async function readingSource(url: string): Promise<Buffer> {
  try {
    return await readFile(cacheFile(url, "full"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return (await original(url, isGifUrl(url) ? ORIGINAL_MAX_BYTES : PROXY_MAX_BYTES)).body;
  }
}

async function produce(url: string, mode: string): Promise<PreparedImage> {
  const key = `${mode}|${url}`;
  const file = cacheFile(url, mode);
  const hot = hotImages.get(key);
  if (hot) {
    const info = await stat(file).catch(() => null);
    if (info && info.size === hot.body.length && info.mtimeMs === hot.mtimeMs) {
      hotImages.delete(key);
      hotImages.set(key, hot);
      bufferEtags.set(hot.body, hot.etag);
      return { body: hot.body, type: hot.type };
    }
    hotImageBytes -= hot.body.length;
    hotImages.delete(key);
  }
  try {
    const [body, meta, sidecar, info] = await Promise.all([
      readFile(file),
      readFile(`${file}.type`, "utf8"),
      readFile(`${file}.etag`, "utf8").catch(() => null),
      stat(file),
    ]);
    const img = await cachedImage(file, body, meta, mode);
    if (mode === "reading" && isGifUrl(url)) {
      const videoFile = cacheFile(url, GIF_VIDEO_MODE);
      const [ready, skipped] = await Promise.all([
        stat(videoFile, { throwIfNoEntry: false }),
        stat(`${videoFile}.prepared`, { throwIfNoEntry: false }),
      ]);
      if (!ready && !skipped) return attachEtag(file, key, { ...img, pendingVideo: true }, sidecar, info.mtimeMs);
    }
    return attachEtag(file, key, img, sidecar, info.mtimeMs);
  } catch {
    // not cached
  }
  if (mode === "reading") {
    const body = await readingSource(url);
    const preview = await resizeImage(body, "", mode);
    await mkdir(path.dirname(file), { recursive: true });
    await saveImage(file, preview);
    return { ...preview, pendingVideo: isGifUrl(url) };
  }
  const res = await original(url);
  const suppliedType = res.headers.get("content-type") ?? "";
  if (mode === X_VIDEO_MODE && (suppliedType.split(";")[0] !== "video/mp4" || res.body.toString("ascii", 4, 8) !== "ftyp")) {
    throw new Error("upstream did not serve an MP4");
  }
  const image = mode === X_VIDEO_MODE ? { body: res.body, type: "video/mp4" } : await resizeImage(res.body, suppliedType, mode);
  await mkdir(path.dirname(file), { recursive: true });
  const etag = await saveImage(file, image);
  if (image.type === "image/svg+xml" && image.body.length > SVG_PASSTHROUGH_MAX_BYTES) await writeFile(`${file}.prepared`, "original");
  const prepared = await cachedImage(file, image.body, image.type, mode);
  const info = await stat(file).catch(() => null);
  return attachEtag(file, key, prepared, `${prepared.body.length}\t${prepared.type}\t${etag}`, info?.mtimeMs ?? null);
}

/** Only the serial media worker runs the encoder. A cold player can still use the original GIF. */
export async function cachedGifVideo(url: string): Promise<Buffer | null> {
  try {
    return await readFile(cacheFile(url, GIF_VIDEO_MODE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function prepareGifVideo(url: string): Promise<void> {
  const file = cacheFile(url, GIF_VIDEO_MODE);
  if (await stat(file, { throwIfNoEntry: false }) || await stat(`${file}.prepared`, { throwIfNoEntry: false })) return;
  const markUnavailable = async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(`${file}.prepared`, "unavailable");
  };
  let gif: Buffer;
  try {
    const cached = await readingSource(url);
    // A previously prepared full image can already be animated WebP. FFmpeg needs the GIF for timing.
    gif = cached.subarray(0, 3).toString() === "GIF" ? cached : (await original(url, ORIGINAL_MAX_BYTES)).body;
  } catch (error) {
    if (error instanceof HttpStatusError && [401, 403, 404, 410].includes(error.status)) {
      await markUnavailable();
      return;
    }
    throw error;
  }
  const meta = await sharp(gif, { limitInputPixels: IMAGE_MAX_PIXELS }).metadata().catch(() => null);
  if (meta?.format !== "gif") {
    await markUnavailable();
    return;
  }
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID();
  try {
    await writeFile(tmp, gif);
    await promisify(execFile)("ffmpeg", [
      "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-ignore_loop", "1", "-f", "gif", "-i", tmp,
      "-an", "-vf", "scale='max(2,trunc(min(iw,1200)/2)*2)':-2",
      "-threads", "1", "-c:v", "libx264", "-crf", "23", "-pix_fmt", "yuv420p",
      "-fps_mode", "vfr", "-movflags", "+faststart", "-f", "mp4", tmp + ".mp4",
    ], { timeout: 120_000, killSignal: "SIGKILL" });
    await rename(tmp + ".mp4", file);
  } finally {
    await Promise.all([rm(tmp, { force: true }), rm(tmp + ".mp4", { force: true })]);
  }
}

/** Most frames × pixels an animation may have to be re-encoded (all frames are decoded at once). */
const ANIMATION_MAX_PIXELS = 200_000_000;

/**
 * Replaces a cached animated rendition (GIF passed through on the request path) with an animated
 * WebP at the rendition's width, keeping every frame, its timing and the loop count, when that is
 * clearly smaller. Background work only (media.prepare): decoding all frames is too heavy for a
 * request. Returns the bytes saved (0 when nothing changed).
 */
export async function convertAnimated(url: string, mode: string): Promise<number> {
  const file = cacheFile(url, mode);
  const [body, type] = await Promise.all([readFile(file).catch(() => null), readFile(`${file}.type`, "utf8").catch(() => null)]);
  if (!body || type !== "image/gif") return 0;
  if (await readFile(`${file}.prepared`).then(() => true, () => false)) return 0;
  const meta = await sharp(body, { animated: true, limitInputPixels: ANIMATION_MAX_PIXELS }).metadata().catch(() => null);
  const frames = meta?.pages ?? 1;
  if (!meta?.width || !meta.pageHeight || meta.width * meta.pageHeight * frames > ANIMATION_MAX_PIXELS) return 0;
  const width = IMAGE_WIDTHS[mode as keyof typeof IMAGE_WIDTHS] ?? 1600;
  const webp = await sharp(body, { animated: true, limitInputPixels: ANIMATION_MAX_PIXELS })
    .resize({ width, withoutEnlargement: true })
    .webp({ quality: 80, effort: 4, loop: meta.loop ?? 0, ...(meta.delay ? { delay: meta.delay } : {}) })
    .toBuffer().catch(() => null);
  if (!webp || webp.length > body.length * 0.85) {
    // Preparation finished, but this GIF cannot be converted or the original is smaller.
    // Keep it normally cached instead of repeatedly queueing the same immutable source.
    await writeFile(`${file}.prepared`, "original");
    return 0;
  }
  await saveImage(file, { body: webp, type: "image/webp" });
  return body.length - webp.length;
}

/** Qualities tried for an AVIF variant, lowest first; above the last one it is rarely smaller than the rendition. */
const AVIF_QUALITIES = [50, 60, 70];

/**
 * A rendition's AVIF variant once background preparation made one. Until then the rendition stands in
 * (marked pending, so caches keep it a minute), and it stays for good when no AVIF was clearly smaller at
 * the same sharpness, or for animations and vectors: a browser that chose the AVIF source always gets a
 * picture, never an error.
 */
export async function produceAvif(url: string, mode: string): Promise<PreparedImage> {
  const avifMode = `${mode}${AVIF_MODE_SUFFIX}`;
  const key = `${avifMode}|${url}`;
  const file = cacheFile(url, avifMode);
  const hot = hotImages.get(key);
  if (hot) {
    const info = await stat(file).catch(() => null);
    if (info && info.size === hot.body.length && info.mtimeMs === hot.mtimeMs) {
      hotImages.delete(key);
      hotImages.set(key, hot);
      bufferEtags.set(hot.body, hot.etag);
      return { body: hot.body, type: hot.type };
    }
    hotImageBytes -= hot.body.length;
    hotImages.delete(key);
  }
  const [avif, sidecar, info] = await Promise.all([
    readFile(file).catch(() => null),
    readFile(`${file}.etag`, "utf8").catch(() => null),
    stat(file).catch(() => null),
  ]);
  if (avif) return attachEtag(file, key, { body: avif, type: "image/avif" }, sidecar, info?.mtimeMs ?? null);
  const image = await produceImage(url, mode);
  if (image.pendingAnimation || (image.type !== "image/jpeg" && image.type !== "image/webp")) return image;
  if (await readFile(`${file}.prepared`).then(() => true, () => false)) return image;
  return { ...image, pendingAvif: true };
}

/**
 * Prepares a rendition's AVIF variant (media.prepare; several encodes are too heavy for a request): from
 * the original, at the lowest quality whose SSIM against the lossless resize reaches the rendition's own,
 * kept only when at least a tenth smaller. Pictures with transparency keep their rendition. Returns the
 * bytes saved; 0 when the rendition stays, which is recorded so the variant is not tried again.
 */
export async function convertAvif(url: string, mode: string): Promise<number> {
  const file = cacheFile(url, `${mode}${AVIF_MODE_SUFFIX}`);
  if (await readFile(file).then(() => true, () => false) || await readFile(`${file}.prepared`).then(() => true, () => false)) return 0;
  const rendition = await produceImage(url, mode);
  let avif: Buffer | null = null;
  if (!rendition.pendingAnimation && (rendition.type === "image/jpeg" || rendition.type === "image/webp")) {
    const res = await original(url);
    const still = await stillRendition(res.body, res.headers.get("content-type") ?? "", mode, true);
    if (!("kept" in still) && (await still.image.clone().stats()).isOpaque) avif = await sharpAvif(still.image, rendition.body);
  }
  await mkdir(path.dirname(file), { recursive: true });
  if (!avif) {
    await writeFile(`${file}.prepared`, "original");
    return 0;
  }
  await saveImage(file, { body: avif, type: "image/avif" });
  return rendition.body.length - avif.length;
}

async function sharpAvif(image: Sharp, rendition: Buffer): Promise<Buffer | null> {
  const reference = await luma(image);
  const target = ssim(reference, await luma(rendition));
  if (target === null) return null;
  for (const quality of AVIF_QUALITIES) {
    const avif = await image.clone().avif({ quality, effort: 4 }).toBuffer();
    // A higher quality only adds bytes.
    if (avif.length > rendition.length * 0.9) return null;
    if ((ssim(reference, await luma(avif)) ?? 0) >= target) return avif;
  }
  return null;
}

/** Deterministic output for a signed rendition: the request's Accept header never changes the bytes. */
export function resizeImage(body: Buffer, upstreamType: string, mode: string): Promise<{ body: Buffer; type: string }> {
  return encodeImage(body, upstreamType, mode, true);
}

/** A bitmap for consumers that cannot read SVG, using the same dimensions and encoder. */
export function rasterImage(body: Buffer, upstreamType: string, mode: string): Promise<{ body: Buffer; type: string }> {
  return encodeImage(body, upstreamType, mode, false);
}

/** A picture resized for its rendition and not yet encoded, or bytes that stay as they are (animations, compact vectors). */
type Still = { kept: { body: Buffer; type: string } } | { image: Sharp; type: string; ico: boolean; avatar: boolean };

async function stillRendition(body: Buffer, upstreamType: string, mode: string, vectors: boolean): Promise<Still> {
  const ico = decodeIco(body);
  const suppliedType = upstreamType.split(";")[0]!.trim().toLowerCase();
  // Google Storage serves some real WebP images as generic binary. Decode their metadata before
  // accepting them; a missing MIME type must not turn HTML/error pages into successful images.
  const binary = suppliedType === "application/octet-stream" || suppliedType === "binary/octet-stream" || suppliedType === "";
  if (!suppliedType.startsWith("image/") && !ico && !binary) throw new Error("upstream is not an image");
  // Some favicon endpoints label a standalone PNG as an icon. Recognize its bytes before
  // requiring the ICO container; the image decoder still verifies the complete payload.
  const pngIcon = /icon$/.test(suppliedType) && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  let type = ico || pngIcon ? "image/png" : suppliedType;
  if (/icon$/.test(type) && !ico) throw new Error("unreadable icon");
  const avatar = mode === "avatar" || mode.startsWith("avatar-");
  const width = IMAGE_WIDTHS[mode as keyof typeof IMAGE_WIDTHS] ?? 1600;
  const raw = ico && !Buffer.isBuffer(ico) ? { raw: { width: ico.width, height: ico.height, channels: 4 as const } } : {};
  const input = ico && !Buffer.isBuffer(ico) ? ico.raw : ico ?? body;
  let meta: Metadata;
  try {
    meta = await sharp(input, { ...raw, failOn: "none", limitInputPixels: IMAGE_MAX_PIXELS }).metadata();
  } catch (error) {
    // Only an oversized complete GIF (pixel count over IMAGE_MAX_PIXELS) passes through untouched on
    // non-reading modes; truncated or corrupt headers still fail and are never cached.
    if (
      mode !== "reading"
      && type === "image/gif"
      && isCompleteGifBytes(body)
      && error instanceof Error
      && /pixel limit/i.test(error.message)
    ) {
      return { kept: { body, type } };
    }
    throw error;
  }
  if (binary && !ico) {
    if (!meta.mediaType?.startsWith("image/")) throw new Error("upstream is not an image");
    type = meta.mediaType;
  }
  // A large animation can be hundreds of frames: do not silently replace it with a still or decode
  // all its frames on an HTTP request. Keep frame timing, loop count and transparency unchanged.
  if (mode !== "reading" && ((meta.pages ?? 1) > 1 || type === "image/gif")) return { kept: { body, type } };
  // Small vectors are already compact and remain sharp at every zoom level. Rasterize oversized
  // SVGs (often screenshots embedded as base64) and avatars at their actual display rendition.
  if (vectors && type === "image/svg+xml" && !avatar && (body.length <= SVG_PASSTHROUGH_MAX_BYTES || (meta.width !== undefined && meta.width < width))) return { kept: { body, type } };
  const density = type === "image/svg+xml" && meta.width ? Math.max(72, Math.min(300, Math.ceil(width / meta.width * 72))) : 72;
  let image = sharp(input, { ...raw, failOn: "none", density, limitInputPixels: IMAGE_MAX_PIXELS }).rotate();
  image = avatar ? image.resize(width, width, { fit: "cover" }) : image.resize({ width, withoutEnlargement: true });
  return { image, type, ico: Boolean(ico), avatar };
}

async function encodeImage(body: Buffer, upstreamType: string, mode: string, vectors: boolean): Promise<{ body: Buffer; type: string }> {
  const still = await stillRendition(body, upstreamType, mode, vectors);
  if ("kept" in still) return still.kept;
  const { image, type, ico, avatar } = still;
  if (mode === "reading") {
    const webp = await image.webp({ quality: 76, alphaQuality: 100, smartSubsample: true, effort: 4 }).toBuffer();
    return { body: webp, type: "image/webp" };
  }
  // Screenshots and transparent PNGs benefit most from modern encoding. Already lossy JPEGs
  // measured larger at WebP 88, so retain their established encoder/quality instead of growing them.
  if (ico || type === "image/png" || type === "image/svg+xml") {
    const webp = await image.webp({ quality: 88, alphaQuality: 100, smartSubsample: true, effort: 4 }).toBuffer();
    // SVG is compressed as text in transit. Rasterizing a compact transfer would add bytes even
    // when its uncompressed file is larger; retain its sharp vector representation in that case.
    if (vectors && type === "image/svg+xml" && !avatar && webp.length >= (await compressSvg(body, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
    })).length) return { body, type };
    return { body: webp, type: "image/webp" };
  }
  if (type === "image/webp") return { body: await image.webp({ quality: 82 }).toBuffer(), type };
  return { body: await image.jpeg({ quality: 82, mozjpeg: true }).toBuffer(), type: "image/jpeg" };
}
