// An image the server rendered that fails before the page hydrates must still fall back: React attaches onError
// only at hydration, so without the mount check the broken-image box stayed on every full page load (open-source
// #674). An SVG with no size of its own, which loads fine but reports width 0, must keep its image, and an avatar
// below the fold must still wait to load until it is scrolled to, and keep its image then.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, webkit, expect, type Browser } from "@playwright/test";
import { FIXTURE_AT as at, fakeApi, feedItem, startWebServer, visit, type WebServer } from "./web-server.ts";

const post = (id: string, authorName: string, avatarUrl: string) => {
  const item = feedItem({ id, title: `${authorName} 的帖子`, channel: "x", x: { authorName, handle: id, avatarUrl, media: [], article: false, quoted: null } });
  return { key: id, anchorAt: at, item, group: null };
};

const api = fakeApi((url, res) => {
  const p = url.pathname;
  if (p === "/api/site/topics") return { groups: [], topics: [] };
  if (p === "/api/site/hot") return { computedAt: at, windowHours: 48, entries: [] };
  if (p === "/api/site/timeline") {
    return { filters: { channel: "all", category: null, tag: null }, cards: [
      post("broken", "Broken", "/api/img-proxy/broken.png"), post("plain", "Plain", "/api/img-proxy/plain.svg"),
      ...Array.from({ length: 30 }, (_, i) => ({ key: `n${i}`, anchorAt: at, item: feedItem({ id: `n${i}`, title: `占位文章 ${i}` }), group: null })),
      post("below", "Lower", "/api/img-proxy/below.svg"),
    ], nextCursor: null, hot: null, dayCounts: { "2026-10-04": 33 } };
  }
  if (p === "/api/img-proxy/broken.png") { res.statusCode = 502; return { code: "upstream" }; }
  if (p === "/api/img-proxy/plain.svg" || p === "/api/img-proxy/below.svg") {
    res.setHeader("Content-Type", "image/svg+xml");
    return void res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="teal"/></svg>');
  }
});

let web: WebServer;
let chrome: Browser;
let safari: Browser;
before(async () => {
  [web, chrome, safari] = await Promise.all([startWebServer(api), chromium.launch({ channel: "chromium" }), webkit.launch()]);
});
after(async () => { await chrome?.close(); await safari?.close(); await web?.stop(); });

for (const engine of ["Chromium", "WebKit"] as const) test(`${engine}: an avatar that failed before hydration shows the initial; images that load keep theirs`, async () => {
  const context = await (engine === "Chromium" ? chrome : safari).newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    // Hold the page's scripts until both images are done (loaded or broken), so they finish before React can listen.
    await page.route(/\.js(\?|$)/, async (route) => {
      await page.waitForFunction(() => ["broken.png", "plain.svg"].every((name) => [...document.images].some((img) => img.src.endsWith(name) && img.complete)));
      await route.continue();
    });
    await visit(page, `${web.origin}/`);
    await expect(page.locator('img[src$="broken.png"]')).toHaveCount(0);
    await expect(page.locator("span[aria-hidden]", { hasText: /^B$/ })).toBeVisible();
    const plain = page.locator('img[src$="plain.svg"]');
    await expect(plain).toBeVisible();
    assert.equal(await page.locator("span[aria-hidden]", { hasText: /^P$/ }).count(), 0);
    const requested = (name: string) => page.evaluate((name) => performance.getEntriesByType("resource").some((e) => e.name.endsWith(name)), name);
    assert.equal(await requested("below.svg"), false, "the avatar below the fold has not loaded yet");
    const below = page.locator('img[src$="below.svg"]');
    await below.scrollIntoViewIfNeeded();
    await expect.poll(() => requested("below.svg")).toBe(true);
    await expect(below).toBeVisible();
    assert.equal(await page.locator("span[aria-hidden]", { hasText: /^L$/ }).count(), 0);
  } finally {
    await context.close();
  }
});
