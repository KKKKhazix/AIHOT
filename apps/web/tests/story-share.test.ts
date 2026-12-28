// Story sharing keeps the language and the public story id, without any local navigation or filters.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { chromium, expect, type Browser } from "@playwright/test";
import { ENGLISH } from "@aihot/contracts/english";
import type { StoryDetail } from "@aihot/contracts/site";
import { fakeApi, FIXTURE_AT, startWebServer, visit, type WebServer } from "./web-server.ts";

const story: StoryDetail = {
  publicId: "share-event", title: "事件标题", digest: "事件综述。", status: "active", sourceCount: 1, reportCount: 1,
  firstReportAt: FIXTURE_AT, latestAt: FIXTURE_AT, digestUpdatedAt: FIXTURE_AT, summary: null, excerpt: null, latest: null, latestReport: null,
  whyHot: { participants48h: 1, newParticipants6h: 1, recentReports24h: 1, observationComplete: true, rank: 1 },
  timeline: [{ id: "article", title: "单篇报道", summary: null, publishedAt: FIXTURE_AT, source: { name: "Source", firstParty: true }, selected: false }],
  developments: [], officialReports: [], topics: [], heat: [], related: [], mentions: [],
};
const path = `/story/${story.publicId}`;
const image = `/stories/posters/${story.publicId}.png`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
let web: WebServer;
let browser: Browser;
before(async () => {
  web = await startWebServer(fakeApi((url, res) => {
    if (url.pathname === `/api/site/stories/${story.publicId}`) return story;
    if (url.pathname === `/api/site/en/stories/${story.publicId}`) return { ...story, title: "Story title" };
    if (url.pathname === `/og${image}` || url.pathname === `/og/en${image}`) {
      res.setHeader("content-type", "image/png");
      res.end(png);
    }
  }));
  browser = await chromium.launch({ channel: "chromium" });
});
after(async () => { await browser?.close(); await web?.stop(); });

test("desktop copies the story title and link, then loads and saves the poster only on request", async (t) => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  t.after(() => page.close());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { document.body.dataset.copied = text; } } });
  });
  const requests: string[] = [];
  page.on("request", (req) => { if (req.url().includes("/posters/")) requests.push(req.url()); });
  await visit(page, web.origin + path + "?ref=hot#event-reports");
  await page.getByRole("button", { name: "分享", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("链接已复制");
  assert.equal(await page.evaluate(() => document.body.dataset.copied), `${story.title}\n${web.origin}${path}`);
  assert.deepEqual(requests, []);
  const trigger = page.getByRole("button", { name: "生成分享海报" });
  await trigger.press("Enter");
  const dialog = page.getByRole("dialog", { name: "分享海报" });
  const save = dialog.getByRole("link", { name: "保存图片" });
  await expect(save).toHaveAttribute("href", `/og${image}`);
  assert.deepEqual(requests, [web.origin + "/og" + image]);
  const download = page.waitForEvent("download");
  await save.click();
  assert.deepEqual(await readFile(await (await download).path()), png);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("phone shares the English story and its image through the system sheet", { skip: !ENGLISH }, async (t) => {
  const page = await browser.newPage({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true });
  t.after(() => page.close());
  await page.addInitScript(() => {
    Object.defineProperties(navigator, {
      canShare: { value: () => true },
      share: { value: async ({ title, url, files }: ShareData) => {
        document.body.dataset.share = JSON.stringify({ title, url, bytes: files?.[0]?.size });
      } },
    });
  });
  await visit(page, web.origin + "/en" + path);
  await page.getByRole("button", { name: "Share", exact: true }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-share", JSON.stringify({ title: "Story title", url: web.origin + "/en" + path }));
  await page.getByRole("button", { name: "Share as image" }).tap();
  const dialog = page.getByRole("dialog", { name: "Share as image" });
  await expect(dialog.getByRole("img")).toHaveAttribute("src", `/og/en${image}`);
  await dialog.getByRole("button", { name: "Share", exact: true }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-share", JSON.stringify({ title: "Story title", bytes: png.length }));
});
