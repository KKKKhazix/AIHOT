// Story sharing keeps the language and the public story id, without any local navigation or filters.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { chromium, expect, type Browser } from "@playwright/test";
import { ENGLISH } from "@aihot/contracts/english";
import type { StoryDetail } from "@aihot/contracts/site";
import { heatTrend } from "../app/features/hot/curve.ts";
import { fakeApi, FIXTURE_AT, startWebServer, visit, type WebServer } from "./web-server.ts";

const hourly = [155, 178.8, 189.8].map((heat, i) => ({ hour: `2026-10-04T0${i}:00:00Z`, heat, participants: 25 }));
const cached = { hour: "2026-10-04T02:15:00Z", heat: 198.4, participants: 26 };
const peak = { hour: "2026-10-04T02:20:00Z", heat: 207.9, participants: 27, reconstructed: true };
const replay = { hour: "2026-10-04T02:25:00Z", heat: 207.4, participants: 27, reconstructed: true };
const clicked = { hour: "2026-10-04T02:35:00Z", heat: 206.4, participants: 27, sampled: true };
const boardHistory = [...hourly, cached, peak, replay, clicked];
const newer = { hour: "2026-10-04T02:55:00Z", heat: 215.1, participants: 28, sampled: true };
const story: StoryDetail = {
  publicId: "share-event", title: "事件标题", digest: "事件综述。", status: "active", sourceCount: 1, reportCount: 1,
  firstReportAt: FIXTURE_AT, latestAt: FIXTURE_AT, digestUpdatedAt: FIXTURE_AT, summary: null, excerpt: null, latest: null, latestReport: null,
  whyHot: { participants48h: 26, newParticipants6h: 1, recentReports24h: 1, observationComplete: true, rank: 2, rankingHeat: { heat: cached.heat, computedAt: cached.hour } },
  timeline: [{ id: "article", title: "单篇报道", summary: null, publishedAt: FIXTURE_AT, source: { name: "Source", firstParty: true }, selected: false }],
  developments: [], officialReports: [], topics: [], heat: hourly, heatHistory: [...hourly, cached], related: [], mentions: [],
};
const path = `/story/${story.publicId}`;
const image = `/stories/posters/${story.publicId}.png`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
let web: WebServer;
let browser: Browser;
before(async () => {
  web = await startWebServer(fakeApi((url, res) => {
    const route = url.pathname.replace("/api/site/en/", "/api/site/");
    const computedAt = clicked.hour;
    const entry = { rank: 1, heat: clicked.heat, trend: "up", participantCount: clicked.participants, participants: [] };
    if (route === "/api/site/hot") {
      const lead = {
        ...entry, story: { publicId: story.publicId, title: story.title }, trendPct: 46, badges: ["rising"], sourceCount: 1, sourceNames: ["Source"],
        spark: hourly.map(p => p.heat), heatHistory: boardHistory, cover: null,
      };
      return { computedAt, windowHours: 48, entries: [
        lead,
        { ...lead, rank: 2, story: { publicId: "small", title: "Small change" }, badges: [], trend: "flat", trendPct: -0.6 },
        { ...lead, rank: 3, story: { publicId: "recent", title: "Recent report" }, badges: ["new"], trend: "new", trendPct: null },
        { ...lead, rank: 4, story: { publicId: "delayed", title: "Delayed data" }, badges: [], trend: "unknown", trendPct: null },
      ] };
    }
    if (route === "/api/site/timeline") return {
      filters: { channel: "all", category: null, tag: null }, cards: [], nextCursor: null, dayCounts: {},
      hot: [
        { ...entry, trend: "new", computedAt, heatHistory: boardHistory, storyPublicId: story.publicId, title: story.title },
        { ...entry, rank: 2, trend: "flat", computedAt, storyPublicId: "small", title: "Small change" },
      ],
    };
    if (route === "/api/site/stories/active") return {
      ...story, publicId: "active", whyHot: { ...story.whyHot, rank: null, rankingHeat: undefined },
      heatHistory: Array.from({ length: 7 * 24 * 12 }, (_, i) => {
        const minutesAgo = 7 * 24 * 60 - (i + 1) * 5;
        const hour = new Date(Date.parse(clicked.hour) - minutesAgo * 60_000).toISOString();
        if (minutesAgo === 12 * 60) return { ...replay, hour, heat: 230.2 };
        if (minutesAgo === 12 * 60 - 5) return { ...clicked, hour, heat: 218.7 };
        if (minutesAgo === 24 * 60 || minutesAgo === 0) return { ...replay, hour, heat: 206.4 };
        return { ...clicked, hour, heat: i === 0 ? 256.4 : 206.4 };
      }),
    };
    // Exercise both cache orders: the Chinese detail predates the peak, the English one has a later, higher peak.
    if (url.pathname === `/api/site/stories/${story.publicId}`) return story;
    if (url.pathname === `/api/site/en/stories/${story.publicId}`) return {
      ...story, title: "Story title", heatHistory: [...boardHistory, newer],
      whyHot: { ...story.whyHot, participants48h: newer.participants, rankingHeat: { heat: newer.heat, computedAt: newer.hour } },
    };
    if (url.pathname === `/og${image}` || url.pathname === `/og/en${image}`) {
      res.setHeader("content-type", "image/png");
      res.end(png);
    }
  }));
  browser = await chromium.launch({ channel: "chromium" });
});
after(async () => { await browser?.close(); await web?.stop(); });

test("desktop copies the clean story link, then loads and saves the poster only on request", async (t) => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  t.after(() => page.close());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { document.body.dataset.copied = text; } } });
  });
  const requests: string[] = [];
  page.on("request", (req) => { if (req.url().includes("/posters/")) requests.push(req.url()); });
  await visit(page, web.origin + path + "?ref=hot#event-reports");
  const trigger = page.getByRole("button", { name: "分享", exact: true });
  await trigger.click();
  await page.getByRole("menuitem", { name: "复制链接" }).click();
  await expect(page.getByRole("status")).toHaveText("链接已复制");
  assert.equal(await page.evaluate(() => document.body.dataset.copied), `${web.origin}${path}`);
  assert.deepEqual(requests, []);
  await trigger.press("Enter");
  await page.getByRole("menuitem", { name: "生成分享海报" }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "分享海报" });
  const save = dialog.getByRole("link", { name: "保存图片" });
  await expect(save).toHaveAttribute("href", `/og${image}`);
  assert.deepEqual(requests, [web.origin + "/og" + image]);
  await expect(dialog.getByRole("img")).toBeInViewport({ ratio: 0.99 });
  await expect(save).toBeInViewport({ ratio: 0.99 });
  const download = page.waitForEvent("download");
  await save.click();
  assert.deepEqual(await readFile(await (await download).path()), png);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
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
  const trigger = page.getByRole("button", { name: "Share", exact: true });
  await trigger.tap();
  await page.getByRole("button", { name: "Share link", exact: true }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-share", JSON.stringify({ title: "Story title", url: web.origin + "/en" + path }));
  await trigger.tap();
  await page.getByRole("button", { name: "Share as image" }).tap();
  const dialog = page.getByRole("dialog", { name: "Share as image" });
  await expect(dialog.getByRole("img")).toHaveAttribute("src", `/og/en${image}`);
  for (const viewport of [{ width: 320, height: 568 }, { width: 568, height: 320 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await expect(dialog.getByRole("img")).toBeInViewport({ ratio: 0.99 });
    await expect(dialog.getByRole("link", { name: "Save image" })).toBeInViewport({ ratio: 0.99 });
    await expect(dialog.getByRole("button", { name: "Share", exact: true })).toBeInViewport({ ratio: 0.99 });
  }
  await dialog.getByRole("button", { name: "Share", exact: true }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-share", JSON.stringify({ title: "Story title", bytes: png.length }));
});

test("hot links keep the clicked ranking across a mismatched story cache without changing the shared URL", async (t) => {
  for (const prefix of ENGLISH ? ["", "/en"] : [""]) {
    const page = await browser.newPage({ viewport: { width: prefix ? 320 : 1366, height: 800 } });
    t.after(() => page.close());
    for (const from of ["/hot", "/"]) {
      await visit(page, web.origin + prefix + from);
      if (from === "/hot") {
        const lead = page.locator("main article").first();
        await expect(lead).toContainText("208");
        await expect(lead.getByRole("img")).toHaveAttribute("aria-label", /missing|缺少数据/);
        await expect(lead.getByRole("img")).not.toHaveAttribute("aria-label", /回算|Recalculated/);
        await expect(lead).not.toContainText(/回算|Recalculated/);
        await expect(lead).toContainText("↑ 46%");
        await expect(page.locator("main article").nth(1)).toContainText("↓ 0.6%");
        await expect(page.locator("main article").nth(2)).toContainText(prefix ? "Just in" : "新");
        await expect(page.locator("main")).toContainText(prefix ? "Not comparable" : "暂不比较");
        await expect(page.locator("main")).not.toContainText(/发酵中|Heating up|新上榜|\bNew\b/);
      } else {
        await expect(page.locator(`main a[href="${prefix}${path}"]`)).not.toContainText(/新|\bNew\b/);
        await expect(page.getByRole("img", { name: prefix ? "Heat changed by 10% or less" : "热度变化不超过 10%" })).toBeVisible();
      }
      await page.locator(`main a[href="${prefix}${path}"]`).first().click({ timeout: 5000 });
      await expect(page).toHaveURL(web.origin + prefix + path);
      await expect(page.locator("#event-overview h2")).toHaveText(prefix ? "AI summary" : "AI 综述");
      await expect(page.locator("main header:has(h1)")).not.toContainText(/热点事件|持续更新|Trending story|Developing/);
      const stat = page.locator("#event-heat dd").first();
      await expect(stat).toContainText("206");
      await expect(stat).toContainText("10:35");
      const chart = page.locator("#event-heat [role=img]");
      await expect(chart).toHaveAttribute("aria-label", /206/);
      // The missed 10:30 reading must leave a gap between 10:25 and 10:35.
      await expect(chart.locator('path[fill="none"]')).toHaveAttribute("d", /M.+M/);
      await chart.press("ArrowRight");
      await expect(chart).toContainText("206.4");
      await expect(chart).toContainText("27");
      const high = page.locator("#event-heat dd").nth(1);
      await expect(high).toContainText("208");
      await expect(high).toContainText("10:20");
      await chart.press("ArrowLeft");
      await expect(chart).toContainText("207.4");
      await expect(chart).toContainText("10:25");
      await expect(page.locator("#event-heat")).not.toContainText(/回算|Recalculated/);
      await expect(chart).not.toHaveAttribute("aria-label", /回算|Recalculated/);
      await chart.press("ArrowLeft");
      await expect(chart).toContainText("207.9");
      await expect(chart).toContainText("10:20");
      await page.reload();
      await expect(stat).toContainText(prefix ? "215" : "198");
      await expect(stat).toContainText(prefix ? "10:55" : "10:15");
      await expect(chart).toHaveAttribute("aria-label", prefix ? /215/ : /198/);
    }
  }
});

test("the trend rounds a sudden rise but keeps the peak and latest reading at their original times", () => {
  const readings = [100, 100, 100, 140, 140, 140, 180, 179, 178].map((heat, i) => ({
    ...clicked, heat, hour: new Date(Date.parse(clicked.hour) + i * 300_000).toISOString(),
  }));
  for (const width of [92, 620]) {
    const { yAt } = heatTrend(readings, width, 200);
    const heatAt = (i: number) => 200 * (1 - yAt(i / 8 * 100) / 100);
    assert.ok(100 < heatAt(2) && heatAt(2) < heatAt(3) && heatAt(3) < 140);
    assert.equal(heatAt(6), 180);
    assert.ok(heatAt(7) > 178 && heatAt(7) <= 180);
    assert.equal(heatAt(8), 178);
    assert.equal(readings[2].heat, 100);
  }
});

test("a phone can inspect five-minute readings across a full week off the list", async t => {
  const page = await browser.newPage({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true });
  t.after(() => page.close());
  await visit(page, web.origin + "/story/active");
  const panel = page.locator("#event-heat");
  const chart = panel.getByRole("img");
  await expect(chart).toHaveAttribute("aria-label", "热度走势：最近一次 206，区间峰值 230");
  await expect(panel.locator("dd").nth(1)).toContainText("22:35");
  await chart.tap();
  await expect(chart).toContainText("22:35");
  await expect(chart).toContainText("230.2");
  await expect(panel).not.toContainText(/回算|Recalculated/);
  await chart.press("ArrowRight");
  await expect(chart).toContainText("22:40");
  await expect(chart).toContainText("218.7");
  await panel.getByRole("tab", { name: "7 天" }).tap();
  const weekly = "热度走势：最近一次 206，区间峰值 256";
  await expect(chart).toHaveAttribute("aria-label", weekly);
  await chart.press("ArrowRight");
  await expect(chart).toContainText("10:35");
  await expect(chart).toContainText("206.4");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const segments = async () => (await chart.locator('path[fill="none"]').getAttribute("d"))!.match(/[CL]/g)?.length ?? 0;
  const narrow = await segments();
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect.poll(segments).toBeGreaterThan(narrow);
  await expect(chart).toHaveAttribute("aria-label", weekly);
});

test("dismissing system share is silent, other failures fall back to the clean link", async t => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => page.close());
  await page.addInitScript(() => {
    Object.defineProperties(navigator, {
      clipboard: { value: { writeText: async (text: string) => { document.body.dataset.copied = text; } } },
      share: { value: async () => { throw new DOMException("Canceled", document.body.dataset.error || "AbortError"); } },
    });
  });
  await visit(page, web.origin + path + "?ref=hot");
  const press = async () => {
    const trigger = page.getByRole("button", { name: "分享", exact: true });
    await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    await trigger.tap();
    await page.getByRole("button", { name: "分享链接", exact: true }).tap();
    await expect(page.getByRole("dialog", { name: "分享", exact: true })).toHaveCount(0);
  };
  await press();
  await expect(page.getByRole("status")).toHaveCount(0);
  assert.equal(await page.locator("body").getAttribute("data-copied"), null);
  await page.evaluate(() => { document.body.dataset.error = "NotAllowedError"; });
  await press();
  await expect(page.locator("body")).toHaveAttribute("data-copied", web.origin + path);
});

test("WeChat offers long-press sharing instead of a broken image download", async t => {
  const page = await browser.newPage({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, userAgent: "Mobile MicroMessenger/8.0" });
  t.after(() => page.close());
  await visit(page, web.origin + path);
  await page.getByRole("button", { name: "分享", exact: true }).tap();
  await page.getByRole("button", { name: "生成分享海报" }).tap();
  const preview = page.getByRole("dialog", { name: "分享海报" });
  await expect(preview.getByRole("img")).toHaveAttribute("src", "/og" + image);
  await expect(preview).toContainText("长按图片保存或分享");
  await expect(preview.locator("[download]")).toHaveCount(0);
});

test("a browser blocking both clipboard methods still offers a selectable link", async t => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  t.after(() => page.close());
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined });
    document.execCommand = () => false;
  });
  await visit(page, web.origin + path + "?ref=hot");
  await page.getByRole("button", { name: "分享", exact: true }).click();
  await page.getByRole("menuitem", { name: "复制链接" }).click();
  const input = page.getByRole("dialog", { name: "复制链接" }).getByRole("textbox");
  await expect(input).toHaveValue(web.origin + path);
  await input.click();
  assert.equal(await input.evaluate(el => (el as HTMLInputElement).selectionEnd), (web.origin + path).length);
});
