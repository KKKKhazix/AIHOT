import assert from "node:assert/strict";
import { test } from "node:test";
import { isNonArticleImage, originalImageSource } from "../packages/backend/src/lib/image-url.ts";
import { readable } from "../packages/backend/src/content/readable.ts";
import { sanitizeBody, widestCandidate } from "../packages/backend/src/content/sanitize.ts";
import { proxiedImage, proxyBodyImages } from "../packages/backend/src/media/imgproxy.ts";

test("Baseten diagrams use the declared picture without treating other optimizers as redirects", () => {
  const asset = "https://www.datocms-assets.com/104802/1789514247-hosted-tools_diagram-1_updated.png?auto=format&w=1200";
  const wrap = (src: string) => `https://www.baseten.co/_next/image/?url=${encodeURIComponent(src)}&w=3840&q=75`;
  const url = wrap(asset);
  assert.equal(originalImageSource(url), asset);
  for (const other of [
    url.replace("baseten.co", "example.org"), url + "&url=second", url.replace("3840", "640"),
    wrap(asset.replace("104802", "104803")), wrap(asset.replace("www.datocms-assets.com", "example.org")),
    wrap(asset + "&crop=faces"), wrap(encodeURIComponent(asset)), asset,
  ]) assert.equal(originalImageSource(other), other);
});

test("YouTube embed, /v/, and youtu.be pages are not article images", () => {
  assert.equal(isNonArticleImage("https://www.youtube.com/embed/dQw4w9WgXcQ"), true);
  assert.equal(isNonArticleImage("https://www.youtube.com/v/dQw4w9WgXcQ"), true);
  assert.equal(isNonArticleImage("https://youtu.be/dQw4w9WgXcQ"), true);
});

test("Vimeo watch and player pages are not article images", () => {
  assert.equal(isNonArticleImage("https://vimeo.com/123456789"), true);
  assert.equal(isNonArticleImage("https://player.vimeo.com/video/123456789"), true);
});

test("inline images retain image MIME types and reject documents across ingestion and reads", () => {
  const base = "https://example.org/article";
  for (const src of ["data:text/html,probe", "data:application/javascript,probe", "data:,probe", "data:image/png"]) {
    assert.equal(isNonArticleImage(src), true, src);
    assert.equal(proxiedImage(src, "full"), null, src);
    assert.equal(proxyBodyImages(`<p>Before<img src="${src}">After</p>`), "<p>BeforeAfter</p>");
    for (const attr of ["src", "data-src", "data-original"]) {
      const cleaned = sanitizeBody(`<p>Before</p><p><img ${attr}="${src}"></p><p>After</p>`, base);
      assert.equal(cleaned, "<p>Before</p><p>After</p>", `${attr}: ${src}`);
      assert.equal(sanitizeBody(cleaned, base), cleaned);
    }
  }
  for (const src of ["data:image/png;base64,AAAA", "data:image/jpeg;base64,AAAA", "data:image/svg+xml,%3Csvg%3E%3C/svg%3E", "https://example.org/image.png"]) {
    assert.equal(isNonArticleImage(src), false, src);
    const cleaned = sanitizeBody(`<p><img data-src="${src}" alt="Chart"></p>`, base);
    assert.ok(cleaned.includes(`src="${src}"`), src);
    assert.equal(sanitizeBody(cleaned, base), cleaned);
  }
});

// A picture swapped in by script names its files only in data-srcset; its src is a blurred placeholder
// (blog.google, 2026-12-09: the daily's lead picture was the 200px placeholder stretched to 760px; a reader reported it).
test("a script-swapped picture keeps the widest file of its data-srcset, not the blurred placeholder", () => {
  const cdn = "https://storage.googleapis.com/gweb-uniblog-publish-prod/images";
  const hero = `<img alt="an illustration of a person standing on a landscape" class="uni-article-hero__image uni-progressive-image--blur" data-component="uni-progressive-image" fetchpriority="high" src="${cdn}/header.width-200.format-webp.webp" data-sizes="(max-width: 1023px) 100vw, 1408px" data-srcset="${cdn}/header.width-450.format-webp.webp 450w, ${cdn}/header.width-900.format-webp.webp 900w, ${cdn}/header-cut.width-2200.format-webp.webp 2200w, ${cdn}/header-cut.width-1200.format-webp.webp 1200w">`;
  const prose = "Today we are introducing a new image model built to give people more precision and control over their work. ".repeat(6);
  const body = readable(`<html><head><title>Model</title></head><body><article><h1>Model</h1><div class="uni-article-hero__image-wrapper">${hero}</div><p>${prose}</p><p>${prose}</p></article></body></html>`, "https://blog.google/models/new-model/");
  assert.ok(body);
  assert.equal(body.images[0]?.url, `${cdn}/header-cut.width-2200.format-webp.webp`);
  assert.ok(!body.html.includes("width-200"));
  // Commas inside an address stay part of it; an address without a descriptor counts as 1x.
  assert.equal(widestCandidate("https://cdn.example/w_400,h_300/a.jpg 400w,https://cdn.example/w_800,h_600/a.jpg 800w"), "https://cdn.example/w_800,h_600/a.jpg");
  assert.equal(widestCandidate("https://cdn.example/a.jpg, https://cdn.example/a@2x.jpg 2x"), "https://cdn.example/a@2x.jpg");
  assert.equal(widestCandidate(undefined), "");
});

test("a noscript picture and its script-swapped copy are one picture even when the address holds commas", () => {
  const file = "https://cdn.example/w_800,h_600/chart.jpg";
  const prose = "The report compares measured throughput across several hardware generations and explains the method. ".repeat(6);
  const body = readable(`<html><head><title>Report</title></head><body><article><h1>Report</h1><p>${prose}</p><figure><noscript><img src="${file}" alt="Chart"></noscript><img class="lazyload" alt="Chart" data-srcset="https://cdn.example/w_400,h_300/chart.jpg 400w, ${file} 800w"></figure><p>${prose}</p></article></body></html>`, "https://publisher.example/report");
  assert.ok(body);
  assert.deepEqual(body.images.map((i) => i.url), [file]);
});
