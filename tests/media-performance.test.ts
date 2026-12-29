import "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { ENGLISH } from "@aihot/contracts/english";
import { SITE } from "@aihot/site";

const dir = await mkdtemp(path.join(tmpdir(), "aihot-media-test-"));
process.env.AIHOT_DATA_DIR = dir;
process.env.ALLOW_PRIVATE_NETWORK_FETCH = "true";
process.env.MODEL_CALLS_ENABLED = "false";
const { produceImage } = await import("@aihot/backend/media/images");
const { renderOg, ogEtag, fallbackFontFiles, FALLBACK_FONTS, OG_TEMPLATE_VERSION, ENGLISH_LAYOUT_VERSION, ASCII_WIDTHS, cardText, ems, fitLines, plainEnglish, wrapLines } = await import("@aihot/backend/media/og");
const { REPO_ROOT } = await import("@aihot/backend/config");
const { posterEtag, posterText, posterWaiting, renderPoster, POSTER_TEMPLATE_VERSION } = await import("@aihot/backend/media/poster");
const { xView } = await import("@aihot/backend/publication/items");

let imageHits = 0;
let failureHits = 0;
let refusalHits = 0;
let animationHits = 0;
let goneGifReads = 0;
const png = await sharp({ create: { width: 800, height: 400, channels: 3, background: "#176b75" } }).png().toBuffer();
const separator = await sharp({ create: { width: 2920, height: 10, channels: 3, background: "#176b75" } }).png().toBuffer();
// A photo-like JPEG (gradients and soft shapes) that AVIF encodes in far fewer bytes at the same sharpness.
const photo = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1d3557"/><stop offset="0.5" stop-color="#e9c46a"/><stop offset="1" stop-color="#e76f51"/></linearGradient><radialGradient id="r"><stop offset="0" stop-color="#fff" stop-opacity="0.9"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs><rect width="1600" height="900" fill="url(#g)"/><circle cx="480" cy="360" r="260" fill="url(#r)"/><circle cx="1180" cy="560" r="180" fill="#2a9d8f" opacity="0.7"/><rect x="760" y="140" width="320" height="200" rx="40" fill="#264653" opacity="0.6"/></svg>`)).jpeg({ quality: 95 }).toBuffer();
// Ten noisy 160×120 frames: a GIF that animated WebP clearly beats.
const frames = await sharp({ create: { width: 160, height: 1200, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 40 } } }).raw().toBuffer();
const animatedGif = await sharp(frames, { raw: { width: 160, height: 1200, channels: 3, pageHeight: 120 } }).gif({ loop: 0, delay: Array(10).fill(90) }).toBuffer();
const tinyGif = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), { raw: { width: 1, height: 2, channels: 3, pageHeight: 1 } }).gif({ loop: 2, delay: [80, 160] }).toBuffer();
// Inflate the two image descriptors only: metadata exceeds the decode budget without actually
// allocating hundreds of millions of pixels in this test (or on an HTTP request).
const overBudgetGif = Buffer.from(tinyGif);
const descriptor = Buffer.from([44, 0, 0, 0, 0, 1, 0, 1, 0]);
for (let at = overBudgetGif.indexOf(descriptor); at !== -1; at = overBudgetGif.indexOf(descriptor, at + 9)) {
  overBudgetGif.writeUInt16LE(11000, at + 5);
  overBudgetGif.writeUInt16LE(11000, at + 7);
}
const server = createServer(async (req, res) => {
  if (req.url === "/separator.png") { res.writeHead(200, { "content-type": "image/png" }); return res.end(separator); }
  if (req.url === "/large-source.gif") {
    res.writeHead(200, { "content-type": "image/gif" });
    res.write(animatedGif);
    return res.end(Buffer.alloc(16 * 1024 * 1024));
  }
  if (req.url === "/oversized-source.gif" || req.url === "/oversized-error.gif") {
    res.writeHead(req.url === "/oversized-source.gif" ? 200 : 503, { "content-type": "image/gif" });
    return res.end(Buffer.alloc(33 * 1024 * 1024));
  }
  if (req.url === "/gone-after-reading.gif") {
    if (goneGifReads++ === 0) { res.writeHead(200, { "content-type": "image/gif" }); return res.end(animatedGif); }
    res.writeHead(404);
    return res.end();
  }
  if (req.url === "/negotiated.gif") {
    const accept = String(req.headers.accept ?? "");
    if (accept.includes("image/webp") || accept.includes("image/avif")) {
      res.writeHead(200, { "content-type": "image/webp" });
      return res.end(await sharp(png).webp().toBuffer());
    }
    res.writeHead(200, { "content-type": "image/gif" });
    return res.end(animatedGif);
  }
  if (req.url === "/actually-png.gif") {
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(png);
  }
  if (req.url?.startsWith("/anim.gif")) { animationHits++; res.writeHead(200, { "content-type": "image/gif" }); return res.end(animatedGif); }
  if (req.url === "/tiny.gif") { res.writeHead(200, { "content-type": "image/gif" }); return res.end(tinyGif); }
  if (req.url?.startsWith("/photo.jpg")) { res.writeHead(200, { "content-type": "image/jpeg" }); return res.end(photo); }
  if (req.url === "/over-budget.gif") { res.writeHead(200, { "content-type": "image/gif" }); return res.end(overBudgetGif); }
  if (req.url === "/binary-image") { res.writeHead(200, { "content-type": "application/octet-stream" }); return res.end(png); }
  if (req.url === "/binary-alias") { res.writeHead(200, { "content-type": "binary/octet-stream" }); return res.end(png); }
  if (req.url === "/binary-alias-error") { res.writeHead(200, { "content-type": "binary/octet-stream" }); return res.end("<html>Not an image</html>"); }
  if (req.url === "/binary-error") { res.writeHead(200, { "content-type": "application/octet-stream" }); return res.end("<html>Image not found</html>"); }
  if (req.url === "/fail") { failureHits++; res.writeHead(502); return res.end(); }
  if (req.url === "/gone") { refusalHits++; res.writeHead(404); return res.end(); }
  if (req.url === "/refused") { refusalHits++; res.writeHead(403); return res.end(); }
  imageHits++;
  res.writeHead(200, { "content-type": "image/png" });
  res.end(png);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const { closeDb } = await import("@aihot/backend/db");
  const { stopBoss } = await import("@aihot/backend/jobs/queue");
  await stopBoss();
  await closeDb();
  await rm(dir, { recursive: true, force: true });
});

test("simultaneous modes share original bytes, preserve dimensions and use their disk caches", async () => {
  const [thumb, full, avatar, card] = await Promise.all([produceImage(`${base}/image`, "thumb"), produceImage(`${base}/image`, "full"), produceImage(`${base}/image`, "avatar"), produceImage(`${base}/image`, "card")]);
  assert.equal(imageHits, 1);
  assert.deepEqual(await Promise.all([thumb, full, avatar, card].map(async (image) => (await sharp(image.body).metadata()).width)), [720, 800, 96, 336]);
  assert.deepEqual(await produceImage(`${base}/image`, "thumb"), thumb);
  assert.equal(imageHits, 1);
});

test("failed originals are not retried for every mode", async () => {
  await assert.rejects(produceImage(`${base}/fail`, "thumb"));
  await assert.rejects(produceImage(`${base}/fail`, "full"));
  assert.equal(failureHits, 1);
});

// A previous encoder's disk entry must not bypass today's rendition rules, refetch the source,
// rasterize a compact vector, or expose a mismatched MIME while body/type files are replaced.
test("cached oversized SVGs use current renditions without downloading them again", async () => {
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="1920" height="1080" fill="#176b75"/><desc>${randomBytes(180000).toString("base64")}</desc></svg>`);
  const url = `${base}/cached-vector`;
  const key = createHash("sha256").update(`full|${url}`).digest("hex");
  const file = path.join(dir, "imgcache", key.slice(0, 2), key);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, svg);
  await writeFile(`${file}.type`, "image/svg+xml");
  const before = imageHits;
  const first = await produceImage(url, "full");
  assert.equal(first.type, "image/webp");
  const meta = await sharp(first.body).metadata();
  assert.deepEqual([meta.width, meta.height], [1600, 900]);
  assert.ok(first.body.length < svg.length / 10);
  assert.deepEqual(await produceImage(url, "full"), first);
  // Another serving process can read the old MIME alongside the new body, or the reverse.
  await writeFile(`${file}.type`, "image/svg+xml");
  assert.deepEqual(await produceImage(url, "full"), first);
  await writeFile(file, svg);
  await writeFile(`${file}.type`, "image/webp");
  assert.deepEqual(await produceImage(url, "full"), first);
  const smallUrl = `${base}/compact-vector`;
  const smallKey = createHash("sha256").update(`full|${smallUrl}`).digest("hex");
  const smallFile = path.join(dir, "imgcache", smallKey.slice(0, 2), smallKey);
  const compact = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="8"/></svg>');
  await mkdir(path.dirname(smallFile), { recursive: true });
  await writeFile(smallFile, compact);
  await writeFile(`${smallFile}.type`, "image/svg+xml");
  assert.deepEqual(await produceImage(smallUrl, "full"), { body: compact, type: "image/svg+xml" });
  assert.equal(imageHits, before);
});

// SVG can be much smaller over HTTP than its disk size, and its intrinsic display width is
// independent of a bitmap's pixel count. Neither may regress just to change the image format.
test("SVG preparation retains compact transfer and intrinsic display size", async () => {
  const { resizeImage } = await import("@aihot/backend/media/images");
  const compactTransfer = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="1920" height="1080" fill="#176b75"/><desc>${"compressible metadata ".repeat(10000)}</desc></svg>`);
  const smallDisplay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="180" height="34"><rect width="180" height="34" fill="#176b75"/><desc>${randomBytes(180000).toString("base64")}</desc></svg>`);
  for (const [name, body] of [["compact-transfer", compactTransfer], ["small-display", smallDisplay]] as const) {
    assert.deepEqual(await resizeImage(body, "image/svg+xml", "full"), { body, type: "image/svg+xml" });
    const url = `${base}/${name}`;
    const key = createHash("sha256").update(`full|${url}`).digest("hex");
    const file = path.join(dir, "imgcache", key.slice(0, 2), key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
    await writeFile(`${file}.type`, "image/svg+xml");
    assert.deepEqual(await produceImage(url, "full"), { body, type: "image/svg+xml" });
    assert.equal(await readFile(`${file}.prepared`, "utf8"), "original");
    assert.deepEqual(await produceImage(url, "full"), { body, type: "image/svg+xml" });
  }
});

test("a retained large SVG still supplies the model's raster thumbnail", async () => {
  const { firstImagePart } = await import("@aihot/backend/editorial/input");
  const url = `${base}/model-vector`;
  const key = createHash("sha256").update(`thumb|${url}`).digest("hex");
  const file = path.join(dir, "imgcache", key.slice(0, 2), key);
  const body = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="180" height="34"><rect width="180" height="34" fill="#176b75"/><desc>${randomBytes(180000).toString("base64")}</desc></svg>`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body);
  await writeFile(`${file}.type`, "image/svg+xml");
  const before = imageHits;
  const part = await firstImagePart({ media: [{ kind: "image", url }] } as Parameters<typeof firstImagePart>[0]);
  assert.ok(part && part.type === "image_url");
  const data = (part as { type: "image_url"; image_url: { url: string } }).image_url.url;
  assert.match(data, /^data:image\/(jpeg|png|webp);base64,/);
  assert.equal((await sharp(Buffer.from(data.split(",")[1]!, "base64")).metadata()).width, 720);
  assert.equal(imageHits, before);
});

test("model inputs retain thin images within the provider's minimum dimensions", async () => {
  const { firstImagePart, loadArticleImageParts } = await import("@aihot/backend/editorial/input");
  const url = `${base}/separator.png`;
  const narrow = await sharp({ create: { width: 1, height: 80, channels: 3, background: "#176b75" } }).png().toBuffer();
  const loaded = await loadArticleImageParts([url, `data:image/png;base64,${narrow.toString("base64")}`, `${base}/image`]);
  assert.equal(loaded.parts.length, 3, "thin images must still be reviewed");
  assert.equal(loaded.unverifiedCount, 0);
  const first = await firstImagePart({ media: [{ kind: "image", url }] });
  assert.ok(first);
  const bodies = [...loaded.parts, first].map((part) => {
    assert.equal(part.type, "image_url");
    return Buffer.from((part as { image_url: { url: string } }).image_url.url.split(",")[1]!, "base64");
  });
  for (const body of bodies) {
    const meta = await sharp(body).metadata();
    assert.ok(meta.width! > 10 && meta.height! > 10, "the provider rejects either dimension at 10 or below");
  }
  assert.deepEqual(bodies[2], (await produceImage(`${base}/image`, "thumb")).body, "ordinary images retain their bytes");

  // Reusing a preloaded first image skips produceImage/sharp, and knownHashes resolves cached entries before sharp decode.
  const preloadedUrl = `${base}/never-fetched-because-preloaded.png`;
  const preloadedPart = { type: "image_url" as const, image_url: { url: "data:image/webp;base64,PRELOADED" } };
  const hitsBeforePreload = imageHits;
  const knownSeen: string[] = [];
  const reused = await loadArticleImageParts([preloadedUrl, `data:image/png;base64,${narrow.toString("base64")}`, `${base}/image`], {
    preloaded: new Map([[preloadedUrl, preloadedPart]]),
    knownHashes: async (hashes) => {
      knownSeen.push(...hashes);
      return new Set(hashes);
    },
  });
  assert.equal(imageHits, hitsBeforePreload, "preloaded and disk-cached images trigger no new upstream fetches");
  assert.deepEqual(reused.parts, [preloadedPart], "cached non-preloaded images skip sharp decode and stay out of parts");
  assert.equal(reused.cachedHashes?.length, 2, "both cached images report their matched cache hashes");
  assert.ok(knownSeen.some((h) => h.startsWith("raw:")), "raw input hashes are checked before rasterizing data URIs");
  assert.equal(reused.unverifiedCount, 0);
});

test("site media exposes responsive previews and full lightboxes while RSS retains thumb images", () => {
  const row = { zh_text: null, x_post: { media: [{ url: "https://example.org/1.png" }, { url: "https://example.org/2.png", poster: "https://example.org/poster.png" }] } };
  assert.ok(xView(row, true)!.media.every((m) => m.url.includes("mode=card") && m.fullUrl?.includes("mode=full")));
  assert.ok(xView(row, true)!.media[1]!.poster!.includes("mode=card"));
  assert.ok(xView(row)!.media.every((m) => m.url.includes("mode=thumb") && m.fullUrl === undefined));
  const detail = xView(row, false, true)!.media;
  assert.ok(detail.every((m) => m.url.includes("mode=reading") && m.fullUrl?.includes("mode=full") && !m.srcSet));
  row.x_post.media[1]!.url = "javascript:invalid";
  const single = xView(row, true)!.media;
  assert.equal(single.length, 1);
  assert.ok(single[0]!.url.includes("mode=thumb"));
});

test("article photo grids reuse thumbnails for large stills while zoom and single images retain their own resolution", () => {
  const photo = { url: "https://pbs.twimg.com/media/1.jpg", width: 1600, height: 900 };
  const small = { ...photo, url: "https://pbs.twimg.com/media/2.jpg", width: 600 };
  const gif = { ...photo, url: "https://pbs.twimg.com/media/3.gif" };
  const row = { zh_text: null, x_post: { media: [photo, small, gif] } };
  const [tile, smallTile, animation] = xView(row, false, true)!.media;
  assert.match(tile!.url, /mode=thumb/);
  assert.equal(tile!.srcSet, undefined);
  assert.match(tile!.fullUrl!, /mode=full/);
  assert.match(smallTile!.url, /mode=reading/);
  assert.match(animation!.url, /mode=reading/);
  row.x_post.media = [photo];
  assert.match(xView(row, false, true)!.media[0]!.url, /mode=reading/);
});

test("web players retain a lead poster and distinct fallbacks without duplicate media candidates", async () => {
  const { proxyBodyImages } = await import("@aihot/backend/media/imgproxy");
  const { load } = await import("cheerio");
  const source = '<source src="https://example.org/clip.mp4" type="video/mp4">';
  const player = '<video poster="https://example.org/photo.jpg" autoplay>' + source + source +
    '<source src="https://example.org/other.webm" type="video/webm"></video>';
  const body = player + player;
  const videos = load(proxyBodyImages(body))("video");
  assert.equal(videos.length, 2);
  assert.equal(videos.first().attr("loading"), undefined);
  assert.equal(videos.last().attr("loading"), "lazy");
  assert.equal(videos.filter("[controls][preload=none][poster]").length, 2);
  assert.equal(videos.filter("[autoplay]").length, 0);
  assert.equal(videos.children("source").length, 4);
  assert.equal(videos.children('[type="video/webm"]').length, 2);
  assert.doesNotMatch(proxyBodyImages(body, true), /loading="lazy"/);
});

test("concurrent cold OG and poster requests all succeed with identical cached bytes", async () => {
  const card = { kicker: SITE.name, title: "并发渲染验证", subtitle: "同一图片只生成一次" };
  const cards = await Promise.all(Array.from({ length: 3 }, () => renderOg(card)));
  for (const result of cards) assert.deepEqual(result, cards[0]);
  assert.deepEqual(await renderOg(card), cards[0], "a warm share request gets identical bytes and ETag");
  const { width, height, format } = await sharp(cards[0]!.png).metadata();
  assert.deepEqual([width, height, format], [1200, 630, "png"]);
  const poster = { url: "https://example.com/items/test", kicker: SITE.name, title: "海报并发验证", summary: null, source: SITE.name, date: "2026-09-28", score: null };
  const posters = await Promise.all(Array.from({ length: 2 }, () => renderPoster(poster)));
  for (const result of posters) assert.deepEqual(result, posters[0]);
  assert.equal((await sharp(posters[0]!.png).metadata()).width, 1080);
});

test("story posters attribute the new information in a follow-up and skip repeated coverage", async () => {
  const first = { title: "新一代芯片开始量产", summary: "厂商宣布开始量产，首批推出八层版本。", source: "产业报", publishedAt: "2026-12-27T00:13:00Z" };
  const next = { ...first, summary: first.summary + "大规模出货前还需通过客户认证。", source: "科技周刊", publishedAt: "2026-12-27T06:45:00Z" };
  const p = { kind: "story" as const, title: first.title, summary: first.summary + "新一代芯片能效提高。", coverage: "2 篇报道 · 2 个来源",
    kicker: "热点事件", url: "https://example.com/story/1", date: "2026-12-27", timeline: [first, next] };
  const text = posterText(p);
  assert.equal(text.summary, "新一代芯片能效提高。");
  assert.match(text.timeline!.stamp, /北京时间/);
  assert.deepEqual(text.timeline!.points.map(r => [r.time, r.source, r.text]), [
    ["08:13", first.source, first.summary], ["14:45", next.source, "大规模出货前还需通过客户认证。"],
  ]);
  const claim = "厂商宣称新一代芯片采用了全新的生产工艺和内存架构并在与前代产品进行对比的内部性能测评中取得了大幅提高且能耗降低一半的成绩";
  const condition = "但这一成绩只适用于极少数特定工作负载和指定硬件环境且独立测试仍未能复现这一结果。";
  const qualified = posterText({ ...p, summary: claim + "；" + condition });
  assert.ok(qualified.summary?.includes("但") && qualified.summary.endsWith("…"), "an unfinished claim must retain the qualification and signal the cut");
  const duplicate = { ...p, timeline: [first, { ...next, summary: first.summary }] };
  assert.equal(posterText(duplicate).timeline, undefined);
  assert.notEqual(posterEtag(p), posterEtag(duplicate));
  const { png } = await renderPoster(p);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1080, 1440]);
});

test("poster timeline fits a long English story, keeps dates across New Year and waits for translated reports", async () => {
  const first = { title: "Testing starts", summary: null, source: "News", publishedAt: "2026-12-31T15:59:00Z" };
  const middle = { ...first, title: "Results released", publishedAt: "2026-12-31T16:01:00Z" };
  const last = { ...first, title: "New orders open", publishedAt: "2026-12-31T19:04:00Z", source: "Industry ".repeat(20) };
  const p = { kind: "story" as const, lang: "en" as const, title: "New chip ".repeat(50), summary: "Detailed overview ".repeat(40), coverage: "3 reports · 2 sources",
    kicker: "Story", url: "https://example.com/en/story/1", date: "January 1, 2027", timeline: [first, middle, last] };
  const text = posterText(p);
  assert.equal(posterWaiting(p), false);
  assert.deepEqual(text.timeline!.points.map(r => [r.day, r.time]), [["2026-12-31", "23:59"], ["2027-01-01", "00:01"], ["2027-01-01", "03:04"]]);
  assert.ok(text.title.split("\n").length <= 3 && text.summary!.split("\n").length <= 3);
  assert.ok(ems(text.timeline!.points.at(-1)!.source, 400) * 25 <= 728);
  const pending = { ...p, timeline: [first, { ...last, title: "等待翻译" }] };
  assert.equal(posterWaiting(pending), true);
  assert.equal(posterText(pending).timeline, undefined);
  const dense = { ...p, timeline: [first, { ...middle, title: "Researchers release results from the first independent evaluation" }, last] };
  assert.deepEqual(posterText(dense).timeline!.points.map(r => r.time), ["23:59", "03:04"], "preserve the endpoints when a row wraps");
  assert.ok((await renderPoster(p)).png.length > 0);
});

test("share images take added fonts only from <name>-400/-700.ttf beside Noto Sans SC", () => {
  const files = ["LICENSE", "noto-sans-sc-700.ttf", "noto-sans-kr-700.ttf", "noto-sans-sc-400.ttf", "noto-sans-kr-400.ttf", "extra.otf", "extra-500.ttf", "-400.ttf"];
  assert.deepEqual(fallbackFontFiles(files), ["noto-sans-kr-400.ttf", "noto-sans-kr-700.ttf"]);
  assert.deepEqual(fallbackFontFiles(["LICENSE", "noto-sans-sc-400.ttf", "noto-sans-sc-700.ttf"]), []);
});

test("English cards measure Latin type by the font's own widths", async () => {
  // opentype.js (a development dependency) ships no types.
  type Font = { unitsPerEm: number; charToGlyph(ch: string): { advanceWidth?: number } };
  const opentype = (await import("opentype.js" as string)).default as { parse(data: ArrayBuffer): Font };
  for (const weight of [400, 700] as const) {
    const file = await readFile(path.join(REPO_ROOT, `assets/og-fonts/noto-sans-sc-${weight}.ttf`));
    const font = opentype.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer);
    const widths = Array.from({ length: 95 }, (_, i) => Math.round((font.charToGlyph(String.fromCharCode(0x20 + i)).advanceWidth ?? 0) / font.unitsPerEm * 1000));
    assert.deepEqual(ASCII_WIDTHS[weight], widths, `ASCII_WIDTHS[${weight}] in media/og.ts: read it again from assets/og-fonts/noto-sans-sc-${weight}.ttf`);
  }
});

test("English cards break between words and cut with an ellipsis, in marks the font sets well", () => {
  assert.equal(plainEnglish("Anthropic’s “Claude” – Pokémon  "), `Anthropic's "Claude" - Pokemon`);
  const room = ems("one two three");
  const cut = fitLines("one two three four five six seven eight nine ten", room, 2);
  assert.equal(cut, "one two three four five six…");
  assert.ok(wrapLines(cut, room).length <= 2);
  assert.equal(fitLines("one two", room, 1), "one two", "what fits is left whole");
  assert.equal(plainEnglish("가나 ガ"), "가나 ガ", "letters of other scripts come back whole");
  // A word wider than a line (a commit hash, an address) is broken where the cards break it, and cut inside if need be.
  const hash = "3f9a8c1d2e7b6a5f4c3d2e1f0a9b8c7d6e5f4a3b";
  const lines = wrapLines(`reverts ${hash} today`, room);
  assert.ok(lines.length > 2 && lines.every((line) => ems(line) <= room) && lines.join("").replace(/ /g, "") === `reverts${hash}today`, lines.join(" | "));
  const cutHash = fitLines(`reverts ${hash} today`, room, 2);
  assert.ok(cutHash.endsWith("…") && wrapLines(cutHash, room).length <= 2 && `reverts ${hash}`.startsWith(cutHash.slice(0, -1)), cutHash);
  // The ellipsis takes letters from such a word, not the word's whole line: what fits of it stays.
  const url = "https://git.example.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=3f9a8c1d2e7b6a5f4c3d";
  const cutUrl = fitLines(`See ${url} for details`, room, 2);
  assert.ok(cutUrl.endsWith("…") && wrapLines(cutUrl, room).length <= 2 && cutUrl.length > "See https://git".length && `See ${url}`.startsWith(cutUrl.slice(0, -1)), cutUrl);
});

test("an English card or poster whose words are still Chinese is cut as Chinese, never left whole", () => {
  const [title, summary] = ["中".repeat(90), "文".repeat(200)];
  const card = cardText({ kicker: "Model Releases", title, subtitle: summary, meta: "Source · November 24, 2026", badge: { value: "88", label: "AI score" }, lang: "en" });
  assert.deepEqual([[...card.title].length, [...card.subtitle!].length, card.titleSize], [64, 26, 50]);
  const english = cardText({ kicker: "Model Releases", title: "word ".repeat(40), subtitle: "word ".repeat(80), meta: "Source", lang: "en" });
  assert.ok(english.title.endsWith("…") && english.subtitle!.endsWith("…"), "English is cut between words");
  const poster = posterText({ url: "https://example.test/en/items/a", kicker: "Research", title, summary, source: "来源名", date: "November 24, 2026", score: 88, lang: "en" });
  assert.equal(poster.source, "Source: 来源名");
  assert.ok(!poster.english && poster.title.endsWith("…") && poster.summary!.endsWith("…"));
  assert.ok(poster.title.split("\n").every(r => ems(r) * poster.titleSize <= 936));
  assert.ok(poster.summary!.split("\n").every(r => ems(r, 400) * poster.summarySize <= 936));
  assert.ok(248 + poster.titleHeight + 40 + poster.summary!.split("\n").length * poster.summaryLine <= 1060, "leave the byline clear");
});

// A site without an English edition draws no English poster (its tagline has no English).
test("a poster labels the score and scan action in the page language and keeps the same domain", { skip: ENGLISH === null }, () => {
  const base = { url: "https://example.test/items/a", kicker: "Research", title: "A small model matches big ones", summary: "It was trained on proofs it wrote.", source: "Example", date: "November 24, 2026", score: 88 };
  const english = posterText({ ...base, lang: "en" });
  assert.ok(english.english && english.scan === "Scan to read" && english.score === "Top Pick · AI score 88");
  assert.doesNotMatch(JSON.stringify(english), /[\u3400-\u9fff]/, "no Chinese anywhere on it");
  const chinese = posterText({ ...base, kicker: "研究", title: "小模型追平大模型", summary: "它用自己写的证明训练。" });
  assert.deepEqual([chinese.english, chinese.scan, chinese.score], [false, "扫码查看详情", "精选 · 88 分"]);
  assert.ok(chinese.host && chinese.host === english.host);
});

test("without added fonts, share images and posters keep their cache keys", { skip: FALLBACK_FONTS.length > 0 }, () => {
  const card = { kicker: SITE.name, title: "缓存键不变", subtitle: null };
  assert.equal(ogEtag(card), createHash("sha256").update(OG_TEMPLATE_VERSION).update(JSON.stringify(card)).digest("hex").slice(0, 24));
  const poster = { url: "https://example.test/a", kicker: "精选", title: "缓存键不变", summary: null, source: "来源", date: "2026-11-01", score: null };
  assert.equal(posterEtag(poster), createHash("sha256").update(POSTER_TEMPLATE_VERSION).update(JSON.stringify(poster)).digest("hex").slice(0, 24));
  // English images carry how English is set, so a change to it draws them again; the Chinese keys above stay.
  const english = { ...card, lang: "en" as const };
  assert.equal(ogEtag(english), createHash("sha256").update(OG_TEMPLATE_VERSION).update(ENGLISH_LAYOUT_VERSION).update(JSON.stringify(english)).digest("hex").slice(0, 24));
  const englishPoster = { ...poster, lang: "en" as const };
  assert.equal(posterEtag(englishPoster), createHash("sha256").update(POSTER_TEMPLATE_VERSION).update(ENGLISH_LAYOUT_VERSION).update(JSON.stringify(englishPoster)).digest("hex").slice(0, 24));
});

test("successive responsive candidates reuse the completed original download", async () => {
  const before = imageHits;
  const url = `${base}/successive`;
  const small = await produceImage(url, "card");
  const large = await produceImage(url, "image-1200");
  const avatar = await produceImage(url, "avatar-48");
  assert.equal(imageHits - before, 1);
  assert.deepEqual(await Promise.all([small, large, avatar].map(async (image) => (await sharp(image.body).metadata()).width)), [336, 800, 48]);
});

test("responsive URLs and web body candidates retain exact signatures and stable expiry", async () => {
  const { proxiedImage, proxiedImageSet, proxyBodyImages, purgeableMediaUrls, verifyProxyRequest } = await import("@aihot/backend/media/imgproxy");
  const { load } = await import("cheerio");
  const now = Date.parse("2026-09-28T08:00:00Z");
  const candidates = proxiedImageSet("https://example.org/image.png", "card", false, now)!;
  assert.equal(candidates, proxiedImageSet("https://example.org/image.png", "card", false, now + 1000));
  // 30-day window stays stable across consecutive days in the same window and lasts >= 30 days.
  assert.equal(proxiedImage("https://example.org/image.png", "reading", false, now), proxiedImage("https://example.org/image.png", "reading", false, now + 2 * 86_400_000));
  for (const candidate of candidates.split(", ")) {
    const [value, width] = candidate.split(" ");
    const u = new URL(value!, "http://localhost");
    assert.deepEqual([...u.searchParams.keys()].sort(), ["exp", "mode", "sig", "u"]);
    const query = Object.fromEntries(u.searchParams);
    assert.equal(verifyProxyRequest(query, now).ok, true);
    assert.ok(Number(query.exp) - Math.floor(now / 1000) >= 30 * 86_400, "non-avatar signature lasts at least 30 days");
    assert.equal(width, query.mode === "card" ? "336w" : "720w");
    assert.equal(verifyProxyRequest({ ...query, mode: "full" }, now).ok, false);
  }
  const purgeUrls = purgeableMediaUrls("https://example.org/image.png", now);
  const liveReading = proxiedImage("https://example.org/image.png", "reading", true, now)!;
  const prevWindowReading = proxiedImage("https://example.org/image.png", "reading", true, now - 30 * 86_400_000)!;
  assert.ok(purgeUrls.includes(liveReading), "purge set covers active 30-day window");
  assert.ok(purgeUrls.includes(prevWindowReading), "purge set covers previous still-valid 30-day window");
  assert.ok(purgeUrls.some((u) => u.includes("mode=card-avif")), "purge set covers AVIF variants");

  const html = '<p><img src="https://example.org/image.png?a=1&amp;b=2" width="800" height="400"><img src="https://example.org/second.png" width="800" height="400"></p>';
  assert.ok(!proxyBodyImages('<img src="https://example.org/small.png" width="160" height="80">').includes('srcset='));
  assert.ok(!proxyBodyImages('<img src="https://example.org/unknown.png">').includes('srcset='));
  const web = proxyBodyImages(html);
  assert.doesNotMatch(web, /srcset=/);
  assert.match(web, / src="[^"]+mode=reading/);
  assert.match(web, / data-full-sig="[0-9a-f]{16}"/);
  assert.doesNotMatch(web, /mode=full/);
  const $ = load(web);
  const imgs = $("img");
  assert.equal(imgs.length, 2);
  assert.equal(imgs.eq(0).attr("loading"), "eager", "1st body image loads eagerly for LCP");
  assert.equal(imgs.eq(0).attr("fetchpriority"), "high", "1st body image sets fetchpriority=high");
  assert.equal(imgs.eq(1).attr("loading"), "lazy", "subsequent body images remain lazy");
  assert.equal(imgs.eq(1).attr("fetchpriority"), undefined, "subsequent body images omit fetchpriority");
  assert.match(web, /width="800" height="400"/);
  assert.doesNotMatch(web, /sizes="auto\b/, "body images must use their loaded ratio even if publisher dimensions are wrong");
  assert.doesNotMatch(proxyBodyImages(html, true), /srcset=/);
});

test("image HTTP responses serve signed URLs, reject tampering and unsigned modes before fetching and do not vary on Accept", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  const url = `${base}/http-image`;
  const exp = String(Math.ceil(Date.now() / 1000) + 3600);
  const params = new URLSearchParams({ u: url, mode: "card", exp, sig: signature(url, "card", exp) });
  const before = imageHits;
  const invalidParams = new URLSearchParams(params);
  invalidParams.set("sig", "invalid");
  const invalid = await app.inject({ url: `/api/img-proxy?${invalidParams}` });
  assert.equal(invalid.statusCode, 403);
  assert.equal(imageHits, before);
  const first = await app.inject({ url: `/api/img-proxy?${params}`, headers: { accept: "image/avif" } });
  const second = await app.inject({ url: `/api/img-proxy?${params}`, headers: { accept: "image/webp" } });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["content-type"], "image/webp");
  assert.deepEqual(first.rawPayload, second.rawPayload);
  // An address without a mode (signed before 2026-09-30, all expired by 2026-11-01) is no longer read.
  const modeless = new URLSearchParams({ u: url, exp, sig: signature(url, "default", exp) });
  assert.notEqual((await app.inject({ url: `/api/img-proxy?${modeless}` })).statusCode, 200);
  // URLs carry 16 hex digits; a wrong one is refused.
  const { proxiedImage } = await import("@aihot/backend/media/imgproxy");
  const short = proxiedImage(url, "card")!;
  assert.match(short, /&sig=[0-9a-f]{16}$/);
  assert.equal((await app.inject({ url: short })).statusCode, 200);
  assert.equal((await app.inject({ url: short.replace(/sig=(.)/, (_m, c: string) => `sig=${c === "0" ? "1" : "0"}`) })).statusCode, 403);
  await app.close();
});

// Protocol failures to prevent: validators bypassing signature checks, unchanged bytes downloading
// again, old validators hiding an animation replacement, and failures outliving a short signature.
test("image validators save unchanged bytes only after signature verification", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  const url = `${base}/validated-image`;
  const exp = String(Math.ceil(Date.now() / 1000) + 3600);
  const params = new URLSearchParams({ u: url, mode: "card", exp, sig: signature(url, "card", exp) });
  try {
    const first = await app.inject({ url: `/api/img-proxy?${params}` });
    const etag = String(first.headers.etag);
    assert.match(etag, /^"[a-f0-9]+"$/, "image validators describe the actual representation with a strong tag");
    assert.equal(first.headers["x-img-proxy-sig"], "valid");
    const before = imageHits;
    for (const validator of [etag, `"different", W/${etag}`, "*"]) {
      const cached = await app.inject({ url: `/api/img-proxy?${params}`, headers: { "if-none-match": validator } });
      assert.equal(cached.statusCode, 304);
      assert.equal(cached.rawPayload.length, 0);
      assert.equal(cached.headers.etag, etag);
      assert.match(String(cached.headers["cache-control"]), /max-age=/);
    }
    const changed = await app.inject({ url: `/api/img-proxy?${params}`, headers: { "if-none-match": '"different"' } });
    assert.equal(changed.statusCode, 200);
    assert.deepEqual(changed.rawPayload, first.rawPayload);
    assert.equal(imageHits, before, "conditional reads keep using the prepared disk image");
    const bad = new URLSearchParams(params);
    bad.set("sig", "0".repeat(16));
    const expired = new URLSearchParams(params);
    expired.set("exp", String(Math.floor(Date.now() / 1000) - 1));
    expired.set("sig", signature(url, "card", expired.get("exp")!));
    for (const query of [bad, expired]) {
      const denied = await app.inject({ url: `/api/img-proxy?${query}`, headers: { "if-none-match": etag } });
      assert.equal(denied.statusCode, 403);
      assert.equal(denied.headers["cache-control"], query === expired ? "public, max-age=86400, s-maxage=86400" : "public, max-age=300, s-maxage=300");
      assert.equal(denied.headers.etag, undefined);
      assert.equal(denied.headers["x-img-proxy-sig"], query === expired ? "expired" : "invalid");
    }
    const head = await app.inject({ method: "HEAD", url: `/api/img-proxy?${params}`, headers: { "if-none-match": etag } });
    assert.equal(head.statusCode, 304, "a HEAD revalidates like a GET");
    assert.equal(head.headers.etag, etag);
    assert.equal(head.headers["x-accel-expires"], undefined);
    const missing = await app.inject({ url: "/api/img-proxy", headers: { "if-none-match": "*" } });
    assert.equal(missing.statusCode, 400, "a malformed query is the client's error");
    assert.equal(missing.headers["x-img-proxy-sig"], "invalid");
    assert.equal(missing.headers["cache-control"], "public, max-age=300, s-maxage=300");
  } finally {
    await app.close();
  }
});

test("an image server's own errors are cached for at most a minute and never beyond the signature", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  try {
    for (const lifetime of [3600, 15]) {
      const url = `${base}/fail`;
      const signedAt = Date.now();
      const exp = String(Math.floor(signedAt / 1000) + lifetime);
      const params = new URLSearchParams({ u: url, mode: "card", exp, sig: signature(url, "card", exp) });
      // A VM's wall clock steps back when it syncs with its host (on the CI VMs by as much as 0.4 s): this read runs a second behind the signing.
      const readAt = signedAt - 1000;
      t.mock.timers.enable({ apis: ["Date"], now: readAt });
      const failed = await app.inject({ url: `/api/img-proxy?${params}`, headers: { "if-none-match": "*" } });
      t.mock.timers.reset();
      assert.equal(failed.statusCode, 502);
      const cache = String(failed.headers["cache-control"]);
      const seconds = Number(/(?:^|[, ])max-age=(\d+)/.exec(cache)?.[1]);
      assert.equal(seconds, Math.min(60, Number(exp) - Math.floor(readAt / 1000)), cache);
      assert.match(cache, new RegExp(`s-maxage=${seconds}(?:,|$)`));
      assert.equal(failed.headers.etag, undefined);
    }
  } finally {
    await app.close();
  }
});

// 10-20..10-28 three images openai.com refused (403) were fetched about 1,400 times each and missing goodfire.com
// ones 4,352 times: a minute's failure is asked for again by every edge node, every minute readers open the page.
test("an image its server refuses or no longer has is not asked for again for hours", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  try {
    for (const url of [`${base}/gone`, `${base}/refused`]) {
      const exp = String(Math.floor(Date.now() / 1000) + 86400);
      const request = `/api/img-proxy?${new URLSearchParams({ u: url, mode: "card", exp, sig: signature(url, "card", exp) })}`;
      const hits = refusalHits;
      const failed = await app.inject({ url: request });
      assert.equal(failed.statusCode, 502);
      assert.match(String(failed.headers["cache-control"]), /(?:^|[, ])max-age=21600, s-maxage=21600$/);
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 3600_000 });
      assert.equal((await app.inject({ url: request })).statusCode, 502);
      t.mock.timers.reset();
      assert.equal(refusalHits, hits + 1, `${url} is fetched once within the hours its failure is kept`);
    }
  } finally {
    t.mock.timers.reset();
    await app.close();
  }
});

test("pending animations expire at caches, then publish the prepared disk rendition without refetching", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature } = await import("@aihot/backend/media/imgproxy");
  const { convertAnimated } = await import("@aihot/backend/media/images");
  const { getBoss, QUEUES } = await import("@aihot/backend/jobs/queue");
  const { sql } = await import("@aihot/backend/db");
  const app = Fastify();
  registerMedia(app);
  const url = `${base}/anim.gif`;
  const signedAt = Date.now();
  const exp = String(Math.ceil(signedAt / 1000) + 3600);
  const params = new URLSearchParams({ u: url, mode: "thumb", exp, sig: signature(url, "thumb", exp) });
  const first = await app.inject({ url: `/api/img-proxy?${params}` });
  assert.equal(first.statusCode, 200);
  assert.match(String(first.headers["cache-control"]), /max-age=60, s-maxage=60/);
  assert.match(String(first.headers.etag), /^"[a-f0-9]+"$/);
  const again = await app.inject({ url: `/api/img-proxy?${params}` });
  assert.deepEqual(again.rawPayload, first.rawPayload);
  const fetched = animationHits;
  const boss = await getBoss();
  // Queued a minute ago: the fetch's `start_after <= now` holds even when the VM's clock steps back (on the CI VMs by as much as 0.4 s).
  await sql`UPDATE pgboss.job SET start_after = start_after - interval '1 minute' WHERE name = ${QUEUES.prepareMedia} AND state = 'created'`;
  const jobs = await boss.fetch<{ url: string; mode: string }>(QUEUES.prepareMedia);
  assert.equal(jobs.length, 1);
  const saved = await convertAnimated(jobs[0]!.data.url, jobs[0]!.data.mode);
  assert.ok(saved > 0);
  await boss.complete(QUEUES.prepareMedia, jobs[0]!.id);
  // A VM's wall clock steps back when it syncs with its host (on the CI VMs by as much as 0.4 s): this read runs a second behind the signing.
  const readAt = signedAt - 1000;
  t.mock.timers.enable({ apis: ["Date"], now: readAt });
  const prepared = await app.inject({ url: `/api/img-proxy?${params}`, headers: { "if-none-match": String(first.headers.etag) } });
  t.mock.timers.reset();
  assert.equal(prepared.statusCode, 200, "a cached original GIF must not hide the prepared WebP");
  assert.notEqual(prepared.headers.etag, first.headers.etag);
  assert.equal(prepared.headers["content-type"], "image/webp");
  const ttl = Number(/s-maxage=(\d+)/.exec(String(prepared.headers["cache-control"]))?.[1]);
  assert.equal(ttl, Number(exp) - Math.floor(readAt / 1000), "the signature's remaining hour at the reader's clock, never the seven-day ceiling");
  assert.equal(animationHits, fetched);
  const unchanged = await produceImage(`${base}/tiny.gif`, "thumb");
  assert.equal(unchanged.pendingAnimation, true);
  assert.equal(await convertAnimated(`${base}/tiny.gif`, "thumb"), 0);
  const ready = await produceImage(`${base}/tiny.gif`, "thumb");
  assert.deepEqual(ready.body, tinyGif);
  assert.equal(ready.pendingAnimation, undefined);
  const unsupported = await produceImage(`${base}/over-budget.gif`, "thumb");
  assert.deepEqual(unsupported.body, overBudgetGif);
  assert.equal(unsupported.pendingAnimation, undefined);
  assert.equal(await convertAnimated(`${base}/over-budget.gif`, "thumb"), 0);
  await app.close();
});

test("binary-labelled real images work, but binary-labelled error pages still return 502", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { proxiedImage } = await import("@aihot/backend/media/imgproxy");
  const app = Fastify();
  registerMedia(app);
  const image = await app.inject({ url: proxiedImage(`${base}/binary-image`, "card")! });
  assert.equal(image.statusCode, 200);
  assert.equal(image.headers["content-type"], "image/webp");
  assert.equal((await sharp(image.rawPayload).metadata()).width, 336);
  const error = await app.inject({ url: proxiedImage(`${base}/binary-error`, "card")! });
  assert.equal(error.statusCode, 502);
  // Arduino's CDN serves real JPEG/PNG bytes under this generic MIME alias. A 200 HTML error with
  // the same label must still fail; accepting the label alone would disguise an upstream failure.
  const alias = await app.inject({ url: proxiedImage(`${base}/binary-alias`, "card")! });
  assert.equal(alias.statusCode, 200);
  assert.equal((await sharp(alias.rawPayload).metadata()).width, 336);
  const aliasError = await app.inject({ url: proxiedImage(`${base}/binary-alias-error`, "card")! });
  assert.equal(aliasError.statusCode, 502);
  await app.close();
});

test("tracking pixels are omitted from old and new bodies without removing article illustrations", async () => {
  const { sanitizeBody } = await import("@aihot/backend/content/sanitize");
  const { proxyBodyImages } = await import("@aihot/backend/media/imgproxy");
  const html = '<p>Article</p><img src="https://ids4.ad.gt/api/v1/ip_match?id=example"><img src="https://secure.adnxs.com/getuid?x=1"><img src="https://example.org/pixel" width="1" height="1"><img src="https://example.org/chart.png" width="800" height="400">';
  for (const body of [sanitizeBody(html), proxyBodyImages(html)]) {
    assert.doesNotMatch(body, /ids4|adnxs|example.org\/pixel/);
    assert.equal((body.match(/<img\b/g) ?? []).length, 1);
    assert.match(decodeURIComponent(body), /example.org\/chart.png/);
  }
});

// Extracted Markdown can mislabel a video page as an image. New ingestion and previously saved
// bodies must both stop signing those pages; RSS, Markdown, responsive media and posters must agree.
// Real thumbnails/icons and existing video links or video elements must keep working.
test("video pages mislabeled as images are excluded across ingestion and public image outputs", async () => {
  const { sanitizeBody } = await import("@aihot/backend/content/sanitize");
  const { markdownBody, bodyToMarkdown } = await import("@aihot/backend/content/markdown");
  const { proxiedImage, proxiedImageSet, proxyBodyImages } = await import("@aihot/backend/media/imgproxy");
  const pages = [
    "https://www.youtube.com/watch?v=example&t=1",
    "https://youtube.com/shorts/example",
    "https://m.youtube.com/watch?v=example",
    "https://www.youtube.com/shorts/example",
  ];
  const pictures = [
    "https://www.youtube.com/s/desktop/example/favicon_32x32.png",
    "https://i.ytimg.com/vi/example/hqdefault.jpg",
    "https://example.org/watch.png",
    "https://youtube.com.example.org/watch?v=example",
  ];
  const stored = [...pages, ...pictures].map((url) => `<img src="${url.replaceAll("&", "&amp;")}" alt="Image" width="800" height="400">`).join("");
  const markdown = [...pages, ...pictures].map((url) => `![Image](${url})`).join("\n\n");
  for (const html of [sanitizeBody(stored), markdownBody(markdown, "https://example.org/post"), proxyBodyImages(stored), proxyBodyImages(stored, true)]) {
    assert.equal((html.match(/<img\b/g) ?? []).length, pictures.length, html);
    assert.doesNotMatch(decodeURIComponent(html), /https:\/\/(?:www\.|m\.)?youtube\.com\/(?:watch|shorts)/);
  }
  assert.equal((bodyToMarkdown(stored).match(/!\[/g) ?? []).length, pictures.length);
  for (const url of pages) {
    assert.equal(proxiedImage(url, "full"), null);
    assert.equal(proxiedImageSet(url, "hero"), null);
    assert.equal(xView({ zh_text: null, x_post: { media: [{ url }] } }, true)!.media.length, 0);
  }
  for (const url of pictures) {
    assert.ok(proxiedImage(url, "full"));
    assert.ok(proxiedImageSet(url, "hero"));
  }
  const video = `<a href="${pages[0]!.replaceAll("&", "&amp;")}">Watch video</a><video src="https://example.org/video.mp4" poster="${pictures[1]}"></video>`;
  for (const html of [sanitizeBody(video), proxyBodyImages(video), proxyBodyImages(video, true)]) {
    assert.match(html, /<a href="https:\/\/www\.youtube\.com\/watch/);
    assert.match(html, /<video src="https:\/\/example\.org\/video\.mp4"/);
    assert.match(decodeURIComponent(html), /i\.ytimg\.com\/vi\/example\/hqdefault\.jpg/);
  }
  assert.doesNotMatch(proxyBodyImages(`<video src="https://example.org/video.mp4" poster="${pages[1]}"></video>`), /poster=/);
});

// Legacy -avif URLs remain valid without 404/403, silently serving the base rendition at full TTL
// with no background AVIF queue, while legacy image-1200 shares the 1200px reading disk file.
test("legacy -avif URLs silently fall back to their base rendition at full TTL and image-1200 shares reading", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature, proxiedImageSet } = await import("@aihot/backend/media/imgproxy");
  const { QUEUES } = await import("@aihot/backend/jobs/queue");
  const { sql } = await import("@aihot/backend/db");
  const app = Fastify();
  registerMedia(app);
  try {
    const url = `${base}/photo.jpg`;
    const exp = String(Math.ceil(Date.now() / 1000) + 3600);
    const sig = signature(url, "thumb", exp);
    const variant = `/api/img-proxy?${new URLSearchParams({ u: url, mode: "thumb-avif", exp, sig })}`;
    assert.equal((await app.inject({ url: `/api/img-proxy?${new URLSearchParams({ u: url, mode: "card-avif", exp, sig })}` })).statusCode, 403);
    assert.equal((await app.inject({ url: `/api/img-proxy?${new URLSearchParams({ u: url, mode: "avatar-avif", exp, sig: signature(url, "avatar", exp) })}` })).statusCode, 403,
      "only legacy AVIF-eligible renditions accept -avif");
    const rendition = await app.inject({ url: `/api/img-proxy?${new URLSearchParams({ u: url, mode: "thumb", exp, sig })}` });
    assert.equal(rendition.headers["content-type"], "image/jpeg");
    const fallback = await app.inject({ url: variant });
    assert.equal(fallback.statusCode, 200);
    assert.equal(fallback.headers["content-type"], "image/jpeg");
    assert.deepEqual(fallback.rawPayload, rendition.rawPayload);
    assert.doesNotMatch(String(fallback.headers["cache-control"]), /max-age=60,/);
    const queued = await sql<{ data: Record<string, string> }[]>`SELECT data FROM pgboss.job WHERE name = ${QUEUES.prepareMedia} AND state = 'created' AND data->>'format' = 'avif'`;
    assert.equal(queued.length, 0, "no AVIF transcode jobs are queued");

    // Hero responsive candidates now emit reading instead of duplicate image-1200, while legacy image-1200 URLs keep working.
    const heroSet = proxiedImageSet(url, "hero")!;
    assert.match(heroSet, /mode=reading&/);
    assert.doesNotMatch(heroSet, /mode=image-1200&/);
    const legacy1200 = await app.inject({ url: `/api/img-proxy?${new URLSearchParams({ u: url, mode: "image-1200", exp, sig: signature(url, "image-1200", exp) })}` });
    const readingRes = await app.inject({ url: `/api/img-proxy?${new URLSearchParams({ u: url, mode: "reading", exp, sig: signature(url, "reading", exp) })}` });
    assert.equal(legacy1200.statusCode, 200);
    assert.equal(readingRes.statusCode, 200);
    assert.deepEqual(legacy1200.rawPayload, readingRes.rawPayload, "legacy image-1200 and reading serve the same 1200px WebP rendition");
    assert.equal(legacy1200.headers.etag, readingRes.headers.etag);

    // An animation's legacy -avif URL still serves the animation without error.
    const gif = `${base}/tiny.gif`;
    const gifVariant = await app.inject({ url: `/api/img-proxy?${new URLSearchParams({ u: gif, mode: "thumb-avif", exp, sig: signature(gif, "thumb", exp) })}` });
    assert.deepEqual(gifVariant.rawPayload, tinyGif);
  } finally {
    await app.close();
  }
});

test("GIF fetches negotiate image/gif, non-GIF .gif URLs skip MP4 queueing, X-Accel-Redirect and Range streaming avoid full reads, and surgical revocation keeps unrelated hot images", async () => {
  const { default: Fastify } = await import("fastify");
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature, GIF_VIDEO_MODE } = await import("@aihot/backend/media/imgproxy");
  const { evictHotMediaByHashes, prepareGifVideo, prepareMediaFile } = await import("@aihot/backend/media/images");
  const { mediaUrlHash } = await import("@aihot/backend/media/revocations");
  const { QUEUES } = await import("@aihot/backend/jobs/queue");
  const { sql } = await import("@aihot/backend/db");

  // 1. Auto-format CDN serving WebP when Accept includes image/webp receives Accept: image/gif for .gif URLs.
  const negotiated = `${base}/negotiated.gif`;
  const negotiatedReading = await produceImage(negotiated, "reading");
  assert.equal(negotiatedReading.type, "image/webp");
  assert.equal(negotiatedReading.pendingVideo, true, "real GIF negotiated via Accept: image/gif queues MP4");

  // 2. A static PNG masquerading at a .gif URL marks gif-video unavailable immediately without queueing media.prepare.
  const fakeGif = `${base}/actually-png.gif`;
  const fakeReading = await produceImage(fakeGif, "reading");
  assert.equal(fakeReading.type, "image/webp");
  assert.equal(fakeReading.pendingVideo, undefined, "non-GIF .gif URL must not queue MP4 transcode");
  await prepareGifVideo(fakeGif); // idempotent no-op when already marked unavailable
  const fakeQueued = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pgboss.job WHERE name = ${QUEUES.prepareMedia} AND state = 'created' AND data->>'url' = ${fakeGif}`;
  assert.equal(fakeQueued[0]!.n, 0);

  const app = Fastify();
  registerMedia(app);
  const prevAccel = process.env.MEDIA_ACCEL_REDIRECT;
  try {
    const exp = String(Math.floor(Date.now() / 1000) + 3600);
    // Requesting gif-video for an unavailable non-GIF returns cacheable 404 (stopping infinite 202 loops).
    const fakeVideoUrl = `/api/img-proxy?${new URLSearchParams({ u: fakeGif, mode: GIF_VIDEO_MODE, exp, sig: signature(fakeGif, GIF_VIDEO_MODE, exp) })}`;
    const fakeVideoRes = await app.inject({ url: fakeVideoUrl });
    assert.equal(fakeVideoRes.statusCode, 404);
    assert.match(String(fakeVideoRes.headers["cache-control"]), /^public, max-age=35\d\d|max-age=3600/);

    // 3. X-Accel-Redirect fires only when MEDIA_ACCEL_REDIRECT=1 + X-Aihot-Accel: 1 + loopback peer,
    // and disk-only hits never read the image bytes back into V8 heap.
    const urlA = `${base}/accel-a.png`;
    const urlB = `${base}/accel-b.png`;
    const reqA = `/api/img-proxy?${new URLSearchParams({ u: urlA, mode: "card", exp, sig: signature(urlA, "card", exp) })}`;
    const reqB = `/api/img-proxy?${new URLSearchParams({ u: urlB, mode: "card", exp, sig: signature(urlB, "card", exp) })}`;
    // Populate both into disk & hot RAM caches without accel.
    delete process.env.MEDIA_ACCEL_REDIRECT;
    const directA = await app.inject({ url: reqA, headers: { "x-aihot-accel": "1" } });
    assert.equal(directA.statusCode, 200);
    assert.equal(directA.headers["x-accel-redirect"], undefined, "spoofed header ignored when MEDIA_ACCEL_REDIRECT is unset");
    assert.ok(directA.rawPayload.length > 0);
    const directB = await app.inject({ url: reqB });
    assert.equal(directB.statusCode, 200);

    // Enable MEDIA_ACCEL_REDIRECT=1: X-Aihot-Accel: 1 returns X-Accel-Redirect; missing header or non-loopback falls back to body.
    process.env.MEDIA_ACCEL_REDIRECT = "1";
    const accelA = await app.inject({ url: reqA, headers: { "x-aihot-accel": "1" } });
    assert.equal(accelA.statusCode, 200);
    const keyA = createHash("sha256").update(`card|${urlA}`).digest("hex");
    assert.equal(accelA.headers["x-accel-redirect"], `/_internal_imgcache/${keyA.slice(0, 2)}/${keyA}`);
    assert.equal(accelA.rawPayload.length, 0);
    assert.equal(accelA.headers.etag, directA.headers.etag);
    const nonLoopback = await app.inject({ url: reqA, headers: { "x-aihot-accel": "1" }, remoteAddress: "203.0.113.5" });
    assert.equal(nonLoopback.headers["x-accel-redirect"], undefined, "non-loopback peer cannot trigger X-Accel-Redirect");
    assert.deepEqual(nonLoopback.rawPayload, directA.rawPayload);

    // 4. Surgical revocation evicts only urlA from hot RAM cache while keeping urlB warm in RAM,
    // and disk-only prepareMediaFile returns body=undefined (no V8 heap read).
    delete process.env.MEDIA_ACCEL_REDIRECT;
    const hitsBefore = imageHits;
    const keyAFile = path.join(dir, "imgcache", keyA.slice(0, 2), keyA);
    evictHotMediaByHashes([mediaUrlHash(urlA)]);
    const diskOnlyA = await prepareMediaFile(urlA, "card");
    assert.equal(diskOnlyA.body, undefined, "disk-only finalized hit must not load file bytes into V8 heap");
    const warmB = await prepareMediaFile(urlB, "card");
    assert.ok(Buffer.isBuffer(warmB.body), "unrelated image B must remain in hot RAM cache after revoking A");
    assert.equal(imageHits, hitsBefore, "neither disk-only A nor warm B refetched upstream");
    await rm(keyAFile, { force: true });
    await rm(`${keyAFile}.type`, { force: true });
    await rm(`${keyAFile}.etag`, { force: true });
    const afterA = await app.inject({ url: reqA });
    assert.equal(afterA.statusCode, 200);
    assert.equal(imageHits, hitsBefore + 1, "evicted image A was removed and refetched");

    // 5. Legacy -avif and image-1200 URLs reuse existing legacy disk files when canonical renditions are absent and upstream is gone.
    for (const [legacyMode, sigMode, urlPath, mime, payload] of [
      ["card-avif", "card", "/gone?legacy=avif", "image/avif", Buffer.from("legacy-avif-bytes")],
      ["image-1200", "image-1200", "/gone?legacy=1200", "image/gif", tinyGif],
    ] as const) {
      const deadUrl = `${base}${urlPath}`;
      const legacyKey = createHash("sha256").update(`${legacyMode}|${deadUrl}`).digest("hex");
      const legacyDir = path.join(dir, "imgcache", legacyKey.slice(0, 2));
      const legacyFile = path.join(legacyDir, legacyKey);
      await mkdir(legacyDir, { recursive: true });
      await writeFile(legacyFile, payload);
      await writeFile(`${legacyFile}.type`, mime);
      const legacyRes = await app.inject({
        url: `/api/img-proxy?${new URLSearchParams({ u: deadUrl, mode: legacyMode, exp, sig: signature(deadUrl, sigMode, exp) })}`,
      });
      assert.equal(legacyRes.statusCode, 200, `${legacyMode} must serve pre-existing legacy disk file even when upstream is 404`);
      assert.equal(legacyRes.headers["content-type"], mime);
      assert.deepEqual(legacyRes.rawPayload, payload);
    }

    // 6. Mid-rename stale metadata (WebP bytes paired with stale image/svg+xml .type and old-size .etag)
    // must bypass the zero-copy fast path and sniff actual WebP magic bytes instead of caching image/svg+xml.
    const raceUrl = `${base}/svg-to-webp-race.svg`;
    const raceKey = createHash("sha256").update(`card|${raceUrl}`).digest("hex");
    const raceDir = path.join(dir, "imgcache", raceKey.slice(0, 2));
    const raceFile = path.join(raceDir, raceKey);
    const raceWebp = await sharp(png).resize({ width: 336 }).webp().toBuffer();
    await mkdir(raceDir, { recursive: true });
    await writeFile(raceFile, raceWebp);
    await writeFile(`${raceFile}.type`, "image/svg+xml");
    await writeFile(`${raceFile}.etag`, `${raceWebp.length + 1024}\timage/svg+xml\t"stale-svg-etag"`);
    const raceHit = await prepareMediaFile(raceUrl, "card");
    assert.equal(raceHit.type, "image/webp", "mismatched .etag sidecar must not cache stale image/svg+xml for WebP bytes");
  } finally {
    if (prevAccel === undefined) delete process.env.MEDIA_ACCEL_REDIRECT;
    else process.env.MEDIA_ACCEL_REDIRECT = prevAccel;
    await app.close();
  }
});

test("body GIFs load only their poster until playback; full feeds and publisher links keep their target", async () => {
  const { proxyBodyImages, verifyProxyRequest } = await import("@aihot/backend/media/imgproxy");
  const { load } = await import("cheerio");
  const html = '<figure><picture><img src="https://example.org/demo.gif" alt="Demo" width="800"></picture><figcaption>Caption</figcaption></figure>';
  const page = load(proxyBodyImages(html));
  const player = page("video");
  assert.equal(player.attr("preload"), "none");
  assert.equal(player.attr("aria-label"), "Demo");
  assert.equal(page("figcaption").text(), "Caption");
  for (const [attr, mode] of [["poster", "reading"], ["src", "gif-video"]] as const) {
    const query = Object.fromEntries(new URL(player.attr(attr)!, "https://example.test").searchParams);
    assert.equal(query.mode, mode);
    assert.equal(verifyProxyRequest(query).ok, true);
  }
  const full = new URL(player.attr("poster")!, "https://example.test");
  full.searchParams.set("mode", "full");
  full.searchParams.set("sig", player.attr("data-full-sig")!);
  assert.equal(verifyProxyRequest(Object.fromEntries(full.searchParams)).ok, true);
  assert.match(proxyBodyImages(html, true), /<img[^>]+mode=full/);
  assert.doesNotMatch(proxyBodyImages(html, true), /<video|data-full-sig|mode=reading/);
  const link = proxyBodyImages('<a href="https://example.org/visit"><img src="https://example.org/demo.gif"></a>');
  assert.match(link, /<a href="https:\/\/example.org\/visit"><img/);
  assert.doesNotMatch(link, /<video/);
});

test("the reading image is a still, and a prepared GIF movie supports the player's byte range", async () => {
  const { registerMedia } = await import("../apps/api/src/routes/media.ts");
  const { signature, GIF_VIDEO_MODE } = await import("@aihot/backend/media/imgproxy");
  const { default: Fastify } = await import("fastify");
  const url = base + "/anim.gif";
  const preview = await produceImage(url, "reading");
  const meta = await sharp(preview.body).metadata();
  assert.equal(meta.format, "webp");
  assert.equal(meta.pages ?? 1, 1);
  const exp = String(Math.ceil(Date.now() / 1000) + 3600);
  const address = "/api/img-proxy?" + new URLSearchParams({ u: url, exp, mode: GIF_VIDEO_MODE, sig: signature(url, GIF_VIDEO_MODE, exp) });
  const app = Fastify();
  registerMedia(app);
  try {
    const pending = await app.inject({ url: address });
    assert.equal(pending.statusCode, 202);
    assert.equal(pending.headers["cache-control"], "no-store");
    const file = createHash("sha256").update(GIF_VIDEO_MODE + "|" + url).digest("hex");
    const folder = path.join(dir, "imgcache", file.slice(0, 2));
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, file), Buffer.from("prepared video bytes"));
    const range = await app.inject({ url: address, headers: { range: "bytes=0-1" } });
    assert.equal(range.statusCode, 206);
    assert.equal(range.headers["content-type"], "video/mp4");
    assert.equal(range.body, "pr");
  } finally {
    await app.close();
  }
});


test("a large GIF can become a reading preview while its raw bytes remain over the public image limit", async () => {
  const url = base + "/large-source.gif";
  await assert.rejects(produceImage(url, "full"), /Response too large/);
  const preview = await produceImage(url, "reading");
  assert.equal(preview.type, "image/webp");
  assert.ok(preview.body.length < 30_000);
  assert.equal(preview.pendingVideo, true);
  await assert.rejects(produceImage(url, "full"), /Response too large/);
});

test("GIFs beyond the conversion budget become unavailable while temporary upstream failures remain retryable", async () => {
  const { locateGifVideo, prepareGifVideo, prepareMediaFile } = await import("@aihot/backend/media/images");
  const oversized = base + "/oversized-source.gif";
  assert.equal((await locateGifVideo(oversized)).status, "pending");
  await prepareGifVideo(oversized);
  assert.equal((await locateGifVideo(oversized)).status, "unavailable");
  await prepareGifVideo(oversized);
  await assert.rejects(prepareMediaFile(oversized, "full"), /Response too large/);

  const temporary = base + "/oversized-error.gif";
  await assert.rejects(prepareGifVideo(temporary), /Response too large/);
  assert.equal((await locateGifVideo(temporary)).status, "pending");
});

test("still images above IMAGE_MAX_PIXELS and truncated GIFs are rejected, cached GIF reading posters keep pendingVideo, and prepareArticleMedia defers AVIF and extra body images", async () => {
  const { IMAGE_MAX_PIXELS, resizeImage } = await import("@aihot/backend/media/images");
  const { prepareArticleMedia } = await import("@aihot/backend/jobs/media");
  const { upsertMaterial } = await import("@aihot/backend/content/materials");
  const { publishArticle } = await import("@aihot/backend/publication/publish");
  const { QUEUES } = await import("@aihot/backend/jobs/queue");
  const { sql } = await import("@aihot/backend/db");
  const { CATEGORY_KEYS } = await import("@aihot/contracts/taxonomy");

  // Patch only the PNG IHDR width/height to 10000×10000 (100M > 64M pixels) so libvips refuses before allocating.
  const hugePng = Buffer.from(await sharp({ create: { width: 1, height: 1, channels: 3, background: "#000" } }).png().toBuffer());
  hugePng.writeUInt32BE(10_000, 16);
  hugePng.writeUInt32BE(10_000, 20);
  hugePng.writeUInt32BE(crc32(hugePng.subarray(12, 29)) >>> 0, 29);
  assert.ok(10_000 * 10_000 > IMAGE_MAX_PIXELS);
  await assert.rejects(resizeImage(hugePng, "image/png", "full"), /pixel limit/i);

  // A truncated GIF carrying a valid 13+ byte GIF89a header must still fail validation rather than cache corrupt bytes.
  await assert.rejects(resizeImage(tinyGif.subarray(0, 20), "image/gif", "thumb"), /corrupt|gif/i);

  // Cached reading preview for a GIF still reports pendingVideo until its MP4 exists on disk, then clears once built.
  const gifUrl = `${base}/anim.gif?cached-pending=1`;
  const firstReading = await produceImage(gifUrl, "reading");
  assert.equal(firstReading.pendingVideo, true);
  const cachedReading = await produceImage(gifUrl, "reading");
  assert.equal(cachedReading.pendingVideo, true, "disk-cached GIF reading poster keeps pendingVideo until MP4 is built");
  const builtReading = await produceImage(`${base}/anim.gif`, "reading");
  assert.equal(builtReading.pendingVideo, undefined, "once MP4 exists on disk, cached reading poster clears pendingVideo");

  // If the upstream GIF disappears permanently (404) before MP4 encoding, prepareGifVideo marks it unavailable
  // so subsequent cached reading hits stop re-queueing doomed transcode jobs.
  const { clearHotMediaCaches, prepareGifVideo } = await import("@aihot/backend/media/images");
  const goneGifUrl = `${base}/gone-after-reading.gif`;
  assert.equal((await produceImage(goneGifUrl, "reading")).pendingVideo, true);
  clearHotMediaCaches();
  await prepareGifVideo(goneGifUrl);
  assert.equal((await produceImage(goneGifUrl, "reading")).pendingVideo, undefined, "permanently unavailable GIF stops re-queueing mp4 transcodes");

  const src = `media-lazy-${randomBytes(4).toString("hex")}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext)
    VALUES (${src}, 'Lazy media', 'rss', 'T1', 'editorial', true, true)`;
  const xSrc = `media-lazy-x-${randomBytes(4).toString("hex")}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext)
    VALUES (${xSrc}, 'Lazy X media', 'x_search', 'T1', 'editorial', true, true)`;
  const cardPhoto = `${base}/photo.jpg?lazy=card`;
  const leadGif = `${base}/anim.gif?lazy=lead`;
  const secondUrl = `${base}/second-body.jpg`;
  const key = (m: string, u: string) => {
    const h = createHash("sha256").update(`${m}|${u}`).digest("hex");
    return path.join(dir, "imgcache", h.slice(0, 2), h);
  };

  // 1. AVIF-eligible feed photo (thumb/card): warms JPEG/WebP renditions without eager AVIF encoding.
  const { articleId: xArticleId } = await upsertMaterial({
    sourceId: xSrc, url: `https://x.com/lazy/status/${randomBytes(4).toString("hex")}`, title: "Lazy X photo",
    bodyText: "Post with photo",
    xPost: {
      tweetId: "999001", handle: "lazy", authorName: "Lazy", text: "Post with photo",
      media: [{ kind: "image", url: cardPhoto, width: 1600, height: 900 }],
    },
    bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 60_000),
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
    VALUES (${xArticleId}, 1, 'rule', 'pass', ${CATEGORY_KEYS[0]!}, '延迟 AVIF 卡片', '摘要', 90, true)`;
  await publishArticle(xArticleId, { releasedAt: new Date(Date.now() - 60_000) });
  const warmedX = await prepareArticleMedia(xArticleId);
  assert.equal(warmedX.failed, 0);
  assert.equal(warmedX.avifSaved, 0);
  assert.ok(await readFile(key("thumb", cardPhoto)).then(() => true, () => false), "AVIF-eligible thumb rendition is warmed");
  assert.equal(await readFile(key("thumb-avif", cardPhoto)).then(() => true, () => false), false, "thumb-avif is deferred until first reader request");

  // 2. Article body with lead GIF + second image: warms only lead reading poster, queues async mp4, defers second image.
  const { articleId } = await upsertMaterial({
    sourceId: src, url: `https://example.org/${src}`, title: "Lazy media article",
    bodyText: "Lead and second body images.",
    bodyHtml: `<figure><img src="${leadGif}" width="800" height="400"></figure><figure><img src="${secondUrl}" width="800" height="400"></figure>`,
    bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 60_000),
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
    VALUES (${articleId}, 1, 'rule', 'pass', ${CATEGORY_KEYS[0]!}, '延迟 AVIF 验证', '摘要', 90, true)`;
  await publishArticle(articleId, { releasedAt: new Date(Date.now() - 60_000) });

  const warmed = await prepareArticleMedia(articleId);
  assert.equal(warmed.renditions, 1, "only the lead reading image is warmed on the worker");
  assert.equal(warmed.failed, 0);
  assert.equal(warmed.avifSaved, 0);
  assert.ok(await readFile(key("reading", leadGif)).then(() => true, () => false), "lead GIF reading poster is warmed");
  assert.equal(await readFile(key("reading", secondUrl)).then(() => true, () => false), false, "subsequent body images wait for first reader");
  const queuedMp4 = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pgboss.job WHERE name = ${QUEUES.prepareMedia} AND state = 'created' AND data->>'format' = 'mp4' AND data->>'url' = ${leadGif}`;
  assert.equal(queuedMp4[0]!.n, 1, "lead GIF poster warming queues async mp4 transcoding");
});
