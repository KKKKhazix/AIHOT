// The "Prefer English?" bar floats over the foot of a Chinese page. While it shows, --english-hint-cover on the root
// is how far up from the window's foot it reaches, so a page that keeps something at the foot can keep clear of it
// (open-source #593); 0 when it is not there, including after it is closed. A site without an English edition has no bar.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, expect, type Browser, type Page } from "@playwright/test";
import { ENGLISH } from "@aihot/contracts/english";
import type { ReportDetail } from "@aihot/contracts/reports";
import { fakeApi, startWebServer, visit, type WebServer } from "./web-server.ts";

const report: ReportDetail = {
  kind: "daily", key: "2026-10-15", issueNumber: 1, title: "固定日报", generatedAt: "2026-10-15T00:00:00Z",
  lead: { title: "今日头条", leadParagraph: "固定导语。" }, leadItemId: "fixture", overview: "固定概览。",
  highlights: [], sections: [], flashes: [], cover: null, metrics: {}, readingMinutes: 1, prev: null, next: null, mentions: [],
};
const api = fakeApi((url) => {
  if (/^\/api\/site(\/en)?\/reports\/daily\/latest-page$/.test(url.pathname)) return { index: [{ key: report.key, issueNumber: 1 }], report };
});
let web: WebServer;
let browser: Browser;
before(async () => {
  web = await startWebServer(api);
  browser = await chromium.launch({ channel: "chromium" });
});
after(async () => { await browser?.close(); await web?.stop(); });

/** --english-hint-cover as a length in pixels. */
const cover = (page: Page) => page.evaluate(() => {
  const probe = document.body.appendChild(document.createElement("div"));
  probe.style.cssText = "position:absolute;width:1px;height:var(--english-hint-cover)";
  const height = probe.getBoundingClientRect().height;
  probe.remove();
  return height;
});

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  test(`at ${viewport.width}px the cover is the bar's reach while it shows, and 0 once it is closed`, { skip: ENGLISH === null }, async () => {
    const context = await browser.newContext({ viewport, locale: "en-US" });
    try {
      const page = await context.newPage();
      await visit(page, `${web.origin}/daily`);
      const bar = page.getByRole("region", { name: "English edition" });
      await expect(bar).toBeVisible();
      // The bar's place in the layout (its entrance moves it only by a transform, which does not change this).
      const reach = await bar.evaluate((el) => window.innerHeight - el.parentElement!.closest(".fixed")!.getBoundingClientRect().top);
      assert.equal(await cover(page), reach);
      assert.ok(reach > 44);
      await bar.getByRole("button", { name: "Dismiss" }).click();
      await expect(bar).toBeHidden();
      assert.equal(await page.evaluate(() => "englishHint" in document.documentElement.dataset), false);
      assert.equal(await cover(page), 0);
    } finally {
      await context.close();
    }
  });
}

test("a browser that reads Chinese gets no bar and no cover", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN" });
  try {
    const page = await context.newPage();
    await visit(page, `${web.origin}/daily`);
    await expect(page.getByRole("heading", { name: "今日头条", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "English edition" })).toHaveCount(0);
    assert.equal(await cover(page), 0);
  } finally {
    await context.close();
  }
});
