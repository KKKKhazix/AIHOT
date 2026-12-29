// The latest issue and a live ranking have different promises. The issue link is permanent,
// whereas the timestamp on a ranking belongs to its snapshot only.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, expect, type Browser, type Page } from "@playwright/test";
import { ENGLISH } from "@aihot/contracts/english";
import type { ReportKind } from "@aihot/contracts/reports";
import { fakeApi, feedItem, FIXTURE_AT, startWebServer, visit, type WebServer } from "./web-server.ts";

const issues = { daily: "2026-10-04", weekly: "2026-W53", monthly: "2026-09" };
let web: WebServer;
let browser: Browser;

before(async () => {
  web = await startWebServer(fakeApi(url => {
    const path = url.pathname.replace(/^\/api\/site\/(en\/)?/, "/");
    const page = Number(url.searchParams.get("page") ?? 1);
    const filters = { channel: url.searchParams.get("channel") ?? "all", category: null, tag: null };
    if (path === "/timeline") return { filters, cards: [], nextCursor: null, dayCounts: {} };
    if (path === "/pool") {
      const empty = filters.channel === "firstParty";
      return {
        filters: { ...filters, q: url.searchParams.get("q"), tab: "time" }, page, pageCount: empty ? 1 : 3, total: empty ? 0 : 60,
        items: empty ? [] : [feedItem({ id: "news", title: "Public news" })], tagTopics: {}, todayCount: empty ? 0 : 1, freshness: FIXTURE_AT,
      };
    }
    if (path === "/stories") return { entries: [], page, pageCount: 3, pageSize: 20, total: 60, latestAt: FIXTURE_AT };
    if (path === "/topics") return { groups: [], topics: [] };
    if (path === "/hot") return {
      computedAt: FIXTURE_AT, windowHours: 48,
      entries: Array.from({ length: 10 }, (_, i) => ({
        rank: i + 1, story: { publicId: `story-${i}`, title: `热点事件 ${i + 1}` }, heat: 123456,
        trend: "flat", badges: [], sourceCount: 1, sourceNames: ["Source"], participantCount: 1, participants: [], spark: [],
      })),
    };
    if (path === "/topics/example") {
      const first = { title: "First public release", date: "2026-01", stage: "Launch", major: true, links: [] };
      const last = { title: "Latest milestone", date: "2026-03", stage: "Launch", links: [] };
      return {
        topic: { name: "Example", slug: "example", group: "company", history: { name: "Example", type: "company", aliases: [], first, last }, total: 1 },
        history: { intro: "About Example", related: [], events: [first, last] },
        items: [feedItem({ id: "entry", title: "A new release" })], modules: {}, page: 1, pageCount: 1, pageSize: 20,
      };
    }
    if (path === "/reports/daily") return { kind: "daily", items: [{ key: issues.daily, issueNumber: 3, title: "Issue", count: 1 }] };
    const match = /^\/reports\/(daily|weekly|monthly)\/(.*)$/.exec(path);
    if (!match) return;
    const kind = match[1] as ReportKind;
    const key = issues[kind];
    const index = [{ key, issueNumber: 3 }];
    if (match[2]!.startsWith("navigation/")) return { items: index };
    const paragraph = "Headline. A complete detail. " + "Extra context ".repeat(50) + "ends here.";
    const items = ["Headline", "Withdrawn", "Another highlight"].map((title, i) => ({
      itemId: String(i), title, available: i !== 1, sourceName: "Source", sourceUrl: "https://example.org", summary: i === 0 ? paragraph : null,
    }));
    const report = {
      ...index[0], kind, title: "Issue", generatedAt: FIXTURE_AT, leadItemId: "0", lead: { title: "Headline", leadParagraph: paragraph },
      highlights: items, sections: [{ label: "News", items }], flashes: [], metrics: {}, readingMinutes: 1, mentions: [],
    };
    return match[2] === "latest-page" ? { report, index } : report;
  }));
  browser = await chromium.launch({ channel: "chromium" });
});
after(async () => { await browser?.close(); await web?.stop(); });

async function captureLink(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "share", { value: undefined });
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { document.body.dataset.link = text; } } });
  });
}

test("the daily archive shares only its localized address on phone and desktop", async t => {
  for (const mobile of [true, false]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 320 : 1366, height: 800 }, isMobile: mobile, hasTouch: mobile });
    t.after(() => page.close());
    await captureLink(page);
    for (const prefix of ENGLISH ? ["", "/en"] : [""]) {
      const url = web.origin + prefix + "/daily/archive";
      await visit(page, url + "?ref=private#m-2026-10");
      const share = page.getByRole("button", { name: prefix ? "Share" : "分享", exact: true });
      await expect(share).toBeInViewport();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), page.viewportSize()!.width);
      await share.click();
      await expect(page.locator("body")).toHaveAttribute("data-link", url);
    }
  }
});

test("lists share public filters, pages and agent tabs without sending queries or private parameters", async t => {
  const page = await browser.newPage({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true });
  t.after(() => page.close());
  await captureLink(page);
  const share = page.getByRole("button", { name: "分享", exact: true });
  for (const [from, to] of [
    ["/?channel=firstParty&ref=private", "/?channel=firstParty"],
    ["/all?page=2&ref=private", "/all?page=2"],
    ["/all?channel=firstParty&ref=private", "/all?channel=firstParty"],
    ["/stories/page/2?ref=private", "/stories/page/2"],
    ["/agent?tab=api&tag=private", "/agent?tab=api"],
    ["/agent?tab=private", "/agent"],
    ["/topics?ref=private", "/topics"],
  ]) {
    await visit(page, web.origin + from);
    await share.click();
    await expect(page.locator("body")).toHaveAttribute("data-link", web.origin + to);
  }
  await page.getByRole("searchbox", { name: "搜索主题" }).fill("private");
  await expect(share).toHaveCount(0);
  for (const query of ["q=private", "q=private&channel=firstParty"]) {
    await visit(page, web.origin + "/all?" + query);
    await expect(share).toHaveCount(0);
  }
});

async function check(page: Page, from: string, to: string, phone: boolean) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { document.body.dataset.link = text; } } });
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      if (this.canvas.width === 1080) document.body.dataset.poster = (document.body.dataset.poster || "") + args[0] + "\n";
      fill.apply(this, args);
    };
  });
  await visit(page, web.origin + from);
  const en = from.startsWith("/en/");
  const button = page.getByRole("button", { name: en ? "Share" : "分享", exact: true });
  const role = phone ? "button" : "menuitem";
  await button.click();
  await page.getByRole(role, { name: en ? "Copy link" : "复制链接", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-link", web.origin + to);
  await expect(page.locator("body")).not.toHaveAttribute("data-poster");
  assert.equal(await page.evaluate(() => performance.getEntriesByType("resource").some(r => r.name.includes("poster-canvas"))), false);
  await button.click();
  await page.getByRole(role, { name: en ? "Share as image" : "生成分享海报", exact: true }).click();
  const preview = page.getByRole("dialog", { name: en ? "Share as image" : "分享海报" });
  await expect(preview.getByRole("link", { name: en ? "Save image" : "保存图片" })).toHaveAttribute("href", /^blob:/);
  return (await page.locator("body").getAttribute("data-poster"))!.split("\n");
}

test("hot poster preserves all ten titles and the time of the ranking without exposing heat values", async t => {
  const page = await browser.newPage({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true });
  t.after(() => page.close());
  const lines = await check(page, "/hot?ref=home#hot-method", "/hot", true);
  assert.deepEqual(lines.filter(s => s.startsWith("热点事件")), Array.from({ length: 10 }, (_, i) => `热点事件 ${i + 1}`));
  assert.match(lines.join(" "), /2026-10-04 +16:00/);
  assert.doesNotMatch(lines.join(" "), /123,?456|点进事件/);
  assert.ok(lines.includes("扫码查看最新热点榜"));
});

for (const [kind, key] of Object.entries(issues)) {
  test(`${kind} shares the dated issue and skips repeated and withdrawn headlines`, async t => {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    t.after(() => page.close());
    const path = (kind === "weekly" && ENGLISH ? "/en/" : "/") + kind;
    const lines = await check(page, (kind === "monthly" ? path + "/" + key : path) + "?ref=home", path + "/" + key, false);
    assert.deepEqual(lines.filter(s => ["Headline", "Withdrawn", "Another highlight"].includes(s)), ["Headline", "Another highlight"]);
    assert.ok(lines.includes("A complete detail."));
    assert.doesNotMatch(lines.join(" "), /Headline\.|Extra context|…/);
  });
}

test("the topic poster puts the latest milestone first, matching the default timeline", async t => {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  t.after(() => page.close());
  const path = "/topics/example";
  const lines = await check(page, path, path, false);
  assert.doesNotMatch(lines.join(" "), /共 1 条精选/);
  assert.deepEqual(lines.filter(s => ["Latest milestone", "First public release"].includes(s)), ["Latest milestone", "First public release"]);
});

test("the topic preserves its public tab without copying the query or showing timeline items in the archive poster", async t => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => page.close());
  const path = (ENGLISH ? "/en" : "") + "/topics/example";
  const lines = await check(page, path + "?q=private#archive", path + "#archive", true);
  assert.ok(lines.includes("A new release"));
  assert.match(lines.join(" "), ENGLISH ? /1 top pick/ : /共 1 条精选/);
  assert.ok(!lines.includes("First public release"));
});
