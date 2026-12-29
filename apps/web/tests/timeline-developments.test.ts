// Failure modes of a row that folds an event's other developments of the day (one row per event):
// - the developments are not offered, or stand open by default and make the row tall again;
// - folded, their pages have no link left on the list for a crawler to follow;
// - "另外 N 家也报道了" opens only the lead fact's reports, not those of the facts folded with it;
// - the list is read again under an open panel, the row folds another fact, and the panel stays open and empty;
// - a phone gets two buttons, or its sheet lists a development twice;
// - back from a development, the list has folded it away again.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, expect, type Browser } from "@playwright/test";
import { FIXTURE_AT as at, fakeApi, feedItem, itemDetail, startWebServer, visit, type WebServer } from "./web-server.ts";

const report = (id: string, title: string, source: string, timelineAt = at) => ({ id, title, source: { name: source }, timelineAt, originalUrl: `https://example.org/${id}` });
const developments = [
  report("dev-listing", "模型上架第三方平台", "平台方", "2026-10-04T10:26:00.000Z"),
  report("dev-search", "模型接入搜索", "官方博客", "2026-10-04T09:07:00.000Z"),
];
const eventCard = {
  key: "s:story-1:2026-10-04", anchorAt: at,
  item: feedItem({ id: "lead-1", title: "官方发布新模型", publishedAt: at, timelineAt: at }),
  group: { factId: "f-lead", alsoFactIds: ["f-listing", "f-search"], additionalSourceCount: 3, reportCount: 5, memberIds: ["lead-1", "dev-listing", "dev-search"] },
  developments,
};
// The same row once the event has one more development: another fact folded, so other reports to read.
const grownCard = {
  ...eventCard,
  group: { ...eventCard.group, alsoFactIds: [...eventCard.group.alsoFactIds, "f-review"], memberIds: [...eventCard.group.memberIds, "dev-review"] },
  developments: [report("dev-review", "模型的第三方评测", "评测方", "2026-10-04T11:00:00.000Z"), ...developments],
};
// A row whose only other report is its development: there is no other report left to offer.
const loneCard = {
  key: "s:story-2:2026-10-04", anchorAt: "2026-10-04T07:30:00.000Z",
  item: feedItem({ id: "lead-2", title: "只有一条进展的事", publishedAt: at, timelineAt: "2026-10-04T07:30:00.000Z" }),
  group: { factId: "f-lone", alsoFactIds: ["f-lone-dev"], additionalSourceCount: 0, reportCount: 1, memberIds: ["lead-2", "dev-lone"] },
  developments: [report("dev-lone", "唯一的后续", "跟进方", "2026-10-04T08:30:00.000Z")],
};
const plainCard = { key: "a-plain", anchorAt: "2026-10-04T07:00:00.000Z", item: feedItem({ id: "plain-1", title: "另一条新闻", publishedAt: at, timelineAt: "2026-10-04T07:00:00.000Z" }), group: null };

let web: WebServer;
let origin: string;
let chrome: Browser;
const reportQueries: string[] = [];
const followupExcludes: string[] = [];
/** The event has gained its third development: what the list answers from then on. */
let grown = false;

const api = fakeApi((url, res) => {
  const p = url.pathname;
  if (p === "/api/site/topics") return { groups: [], topics: [] };
  if (p === "/api/site/hot") return { computedAt: at, windowHours: 48, entries: [] };
  if (p === "/api/site/timeline") {
    return { filters: { channel: "all", category: null, tag: null }, cards: [grown ? grownCard : eventCard, loneCard, plainCard], nextCursor: null, hot: null, dayCounts: { "2026-10-04": 3 } };
  }
  if (p === "/api/site/groups/f-lead/reports") {
    const also = url.searchParams.get("also") ?? "";
    reportQueries.push(also);
    return { factId: "f-lead", reports: [
      report("lead-1", "官方发布新模型", "官方"), ...developments, report("other-1", "媒体跟进报道", "某媒体"), report("other-2", "又一家的报道", "另一家媒体"),
      ...(also.includes("f-review") ? [report("dev-review", "模型的第三方评测", "评测方"), report("other-3", "评测后的新报道", "第三家媒体")] : []),
    ] };
  }
  // The lead's own page reads its row: the same group and developments, under the event it belongs to.
  if (p === "/api/site/items/lead-1") {
    return itemDetail({ id: "lead-1", title: "官方发布新模型", story: { publicId: "story-1", title: "新模型发布", indexable: true }, group: eventCard.group, developments });
  }
  if (p === "/api/site/items/other-1") {
    return itemDetail({
      id: "other-1", title: "媒体跟进报道", sameEvent: { id: "lead-1", title: "官方发布新模型" },
      story: { publicId: "story-1", title: "新模型发布", indexable: true }, followups: { items: [], more: false },
    });
  }
  if (p === "/api/site/stories/story-1/followups") {
    const exclude = (url.searchParams.get("exclude") ?? "").split(",").filter(Boolean);
    followupExcludes.push(exclude.join(","));
    const followup = (factId: string, id: string, title: string, timelineAt: string) => ({ factId, representative: { id, title, source: { name: "官方博客" }, timelineAt } });
    // The same development's fact, picked by another report than the row's: only the fact says it is the same.
    const items = [followup("f-search", "dev-search-other", "模型接入搜索", "2026-10-04T09:07:00.000Z"), followup("f-older", "older-1", "上周的预告", "2026-09-27T09:00:00.000Z")];
    return { items: items.filter((i) => !exclude.includes(i.factId)), more: false };
  }
  if (p.startsWith("/api/site/items/")) {
    const id = p.split("/").at(-1)!;
    return itemDetail({ id, title: `文章 ${id}`, originalTitle: `文章 ${id}` });
  }
  // A topic's rows: the event's day led by a report that arrived after midnight, and a report on its own.
  if (p === "/api/site/topics/zhipu") {
    // A page past the end: the api names the last page, as it does for a merged story.
    if (url.searchParams.get("page") === "3") {
      res.statusCode = 307;
      res.setHeader("Location", "/api/site/topics/zhipu?page=1");
      return { mergedInto: "1" };
    }
    const late = { ...eventCard.item, timelineAt: "2026-10-04T16:30:00.000Z" };
    return {
      topic: { slug: "zhipu", name: "智谱", group: "company", definition: "智谱的动态", brand: null, total: 2, recent: 2, indexable: true, latest: null, groupName: "公司", poolTotal: 5 },
      modules: {}, page: 1, pageCount: 1, pageSize: 20, tagTopics: {},
      items: [late, plainCard.item],
      rows: [{ anchorAt: "2026-10-04T15:30:00.000Z", group: eventCard.group, developments }, { anchorAt: plainCard.anchorAt, group: null }],
    };
  }
});

before(async () => {
  const started = await Promise.allSettled([
    startWebServer(api).then((w) => { web = w; origin = w.origin; }),
    chromium.launch({ channel: "chromium" }).then((b) => { chrome = b; }),
  ]);
  for (const result of started) if (result.status === "rejected") throw result.reason;
});

after(async () => {
  await chrome?.close();
  await web?.stop();
});

test("desktop: the developments stay folded behind one toggle beside the other reports, and both open under the card", async () => {
  const page = await chrome.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await visit(page, `${origin}/`);
    const row = page.locator("article", { has: page.getByRole("heading", { name: "官方发布新模型" }) });
    await expect(row.getByText("精选", { exact: true })).toBeVisible();
    const toggle = row.getByRole("button", { name: "2 条进展" }).filter({ visible: true });
    const sources = row.getByRole("button", { name: "另外 3 家也报道了" }).filter({ visible: true });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    // Folded, the list takes no room and no focus, but its links are in the page for a crawler to follow.
    const folded = row.locator("div[inert]", { has: page.locator("a[href='/items/dev-search']") });
    await expect(folded).toHaveCount(1);
    assert.equal((await folded.boundingBox())!.height, 0, "folded until asked for");
    const [a, b] = [await toggle.boundingBox(), await sources.boundingBox()];
    assert.ok(a && b && Math.abs(a.y - b.y) < 2 && a.x < b.x, "the two toggles share one line");
    assert.equal(await page.locator("article", { has: page.getByRole("heading", { name: "另一条新闻" }) }).getByRole("button", { name: /条进展/ }).count(), 0);

    await toggle.click();
    const listed = row.getByRole("link", { name: /^模型/ }).filter({ visible: true });
    await expect(listed).toHaveText(["模型上架第三方平台", "模型接入搜索"]);
    await expect(row.getByText("18:26", { exact: true })).toBeVisible();
    await expect(listed.first()).toHaveAttribute("href", "/items/dev-listing");

    await sources.click();
    await expect(row.getByRole("link", { name: "媒体跟进报道", exact: true })).toBeVisible();
    assert.deepEqual(reportQueries.splice(0), ["f-listing,f-search"], "the reports of the folded facts are asked for with the lead's");
    assert.equal(await row.getByRole("link", { name: "模型接入搜索", exact: true }).count(), 1, "a development is named once, not again among the other reports");
    // With its development named, a row that has no other report offers none.
    const lone = page.locator("article", { has: page.getByRole("heading", { name: "只有一条进展的事" }) });
    await expect(lone.getByRole("button", { name: "1 条进展" }).filter({ visible: true })).toBeVisible();
    assert.equal(await lone.getByRole("button", { name: /报道/ }).filter({ visible: true }).count(), 0);

    // The list is read again under the open panels and the row folds one more fact: its other reports are
    // read at their new address, not left as an open panel with nothing in it.
    grown = true;
    await page.getByRole("link", { name: /首页$/ }).filter({ visible: true }).first().click();
    await expect(row.getByRole("button", { name: "3 条进展" }).filter({ visible: true })).toHaveAttribute("aria-expanded", "true");
    await expect(row.getByRole("link", { name: "评测后的新报道", exact: true })).toBeVisible();
    assert.deepEqual(reportQueries.splice(0), ["f-listing,f-search,f-review"]);
    assert.equal(await row.getByRole("link", { name: "模型的第三方评测", exact: true }).count(), 1);

    // Into a development and back: the list still shows it open.
    await row.getByRole("link", { name: "模型上架第三方平台", exact: true }).click();
    await page.waitForURL(/\/items\/dev-listing$/);
    await page.goBack();
    await expect(page.locator("article", { has: page.getByRole("heading", { name: "官方发布新模型" }) }).getByRole("link", { name: "模型接入搜索", exact: true })).toBeVisible();
  } finally {
    grown = false;
    await page.close();
  }
});

test("phone: one button opens a sheet with the developments first and the other reports without repeating them", async () => {
  const page = await chrome.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await visit(page, `${origin}/`);
    const row = page.locator("article", { has: page.getByRole("heading", { name: "官方发布新模型" }) });
    await row.getByRole("button", { name: "2 条进展 · 另外 3 家也报道了" }).click();
    // The sheet by its title: the page keeps other dialogs of its own in the document.
    const sheet = page.getByRole("dialog", { name: "这件事的进展和其他报道", exact: true });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("link", { name: /媒体跟进报道/ })).toBeVisible();
    const titles = await sheet.locator("li a[href^='/items/'] span.line-clamp-2").allTextContents();
    assert.deepEqual(titles, ["模型上架第三方平台", "模型接入搜索", "媒体跟进报道", "又一家的报道"]);
    await sheet.getByRole("button", { name: "关闭" }).click();
    await expect(sheet).toHaveCount(0);
    // A row with only its development: the button and the sheet speak of the development alone.
    await page.locator("article", { has: page.getByRole("heading", { name: "只有一条进展的事" }) }).getByRole("button", { name: "1 条进展", exact: true }).click();
    const lone = page.getByRole("dialog", { name: "这件事的进展", exact: true });
    await expect(lone).toBeVisible();
    assert.deepEqual(await lone.locator("li a[href^='/items/'] span.line-clamp-2").allTextContents(), ["唯一的后续"]);
    assert.equal(await lone.getByRole("heading", { level: 3 }).count(), 0, "no heading over a list that is not there");
  } finally {
    await page.close();
  }
});

// Failure cases: the page of a row's lead counting other reports the row does not ("另外 N 家" not
// matching home), leaving the day's developments out, or listing them a second time under 相关报道.
test("the page of a row's lead offers the row's developments and other reports, and 相关报道 does not repeat them", async () => {
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const page = await chrome.newPage({ viewport });
    try {
      await visit(page, `${origin}/items/lead-1`);
      const phone = viewport.width < 768;
      if (phone) {
        await page.getByRole("button", { name: "2 条进展 · 另外 3 家也报道了" }).click();
        const sheet = page.getByRole("dialog", { name: "这件事的进展和其他报道", exact: true });
        await expect(sheet.getByRole("link", { name: /媒体跟进报道/ })).toBeVisible();
        assert.deepEqual(await sheet.locator("li a[href^='/items/'] span.line-clamp-2").allTextContents(), ["模型上架第三方平台", "模型接入搜索", "媒体跟进报道", "又一家的报道"]);
        await sheet.getByRole("button", { name: "关闭" }).click();
      } else {
        await page.getByRole("button", { name: "2 条进展" }).filter({ visible: true }).click();
        await expect(page.getByRole("link", { name: "模型上架第三方平台", exact: true }).filter({ visible: true })).toBeVisible();
        await page.getByRole("button", { name: "另外 3 家也报道了" }).filter({ visible: true }).click();
        await expect(page.getByRole("link", { name: "媒体跟进报道", exact: true })).toBeVisible();
      }
      // 相关报道 keeps the event's earlier developments and leaves out the row's facts listed above, by fact.
      const followups = page.locator("section", { has: page.getByRole("heading", { name: /相关报道/ }) });
      await expect(followups.getByRole("link", { name: /上周的预告/ })).toBeVisible();
      assert.equal(await followups.getByRole("link", { name: /模型接入搜索/ }).count(), 0, "a development of the row is not repeated");
      assert.deepEqual(followupExcludes.splice(0), ["f-lead,f-listing,f-search"], "the page asks to leave out its row's facts");
    } finally {
      await page.close();
    }
  }
});

test("another report links to the actual pick and has a single link to its story when no other developments are listed", async t => {
  const page = await chrome.newPage();
  t.after(() => page.close());
  await visit(page, `${origin}/items/other-1`);
  await expect(page.locator("article a[href='/items/lead-1']")).toHaveText("《官方发布新模型》");
  await expect(page.locator("main").getByText("同事件", { exact: true })).toHaveCount(0);
  await expect(page.locator("article a[href='/story/story-1']")).toHaveText(["新模型发布"]);
});

// Failure cases: a topic page listing an event's day without its developments or other reports, or splitting
// the row onto the next day because its lead arrived after midnight.
test("a topic page shows an event's day as home does: one row, under the day it began", async () => {
  const page = await chrome.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await visit(page, `${origin}/topics/zhipu`);
    const day = page.locator("section[aria-label='2026-10-04']");
    const row = day.locator("article", { has: page.getByRole("heading", { name: "官方发布新模型" }) });
    await expect(row).toHaveCount(1);
    await expect(page.locator("section[aria-label='2026-10-05']")).toHaveCount(0);
    await row.getByRole("button", { name: "2 条进展" }).filter({ visible: true }).click();
    await expect(row.getByRole("link", { name: "模型接入搜索", exact: true }).filter({ visible: true })).toBeVisible();
    await expect(row.getByRole("button", { name: "另外 3 家也报道了" }).filter({ visible: true })).toBeVisible();
    assert.equal(await day.locator("article", { has: page.getByRole("heading", { name: "另一条新闻" }) }).getByRole("button", { name: /条进展|报道/ }).count(), 0,
      "a report standing alone offers neither");
  } finally {
    await page.close();
  }
});

// Failure case: an address of a page that once existed answering 404 after the topic's pages shrank.
test("a topic page past the end leads to the topic's last page, for now", async () => {
  const page = await chrome.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    const res = await page.goto(`${origin}/topics/zhipu/page/3`);
    assert.equal(new URL(page.url()).pathname, "/topics/zhipu");
    assert.equal(res?.status(), 200);
    assert.equal(await res?.request().redirectedFrom()?.response().then((r) => r?.status()), 307, "a page that comes back is not moved for good");
  } finally {
    await page.close();
  }
});
