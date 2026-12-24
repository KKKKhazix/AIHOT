// Failures: an unbroken URL in a report's lead widened the phone layout and pushed the fifth tab off
// screen; an open "另外 N 家也报道了" took its longest title's width and scrolled a narrow desktop window
// sideways (2026-10-16). Pages must fit the window at phone, narrow-phone, unfolded-foldable (669 upright,
// 711 for an Android foldable, which reads the desktop pages beside the rail) and full-sidebar (941) widths.
// Narrow desktops read in one column (2026-10-30): what a side column holds there (an article's reason,
// topics, original and outline; the switch between reports) must stay within reach.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, webkit, expect, type Browser, type Page } from "@playwright/test";
import { ENGLISH } from "@aihot/contracts/english";
import type { ReportDetail, ReportKind } from "@aihot/contracts/reports";
import { FIXTURE_AT as at, fakeApi, feedItem, itemDetail, startWebServer, visit, type WebServer } from "./web-server.ts";

/** The report pages' lead picture; each picture is drawn at the size in its address. */
let cover: ReportDetail["cover"] = null;
const longText = "查看完整说明 https://example.org/announcements/" + "a".repeat(100) + "。";
const longTitle = "一条很长的标题".repeat(30);
const keys = { daily: "2026-10-15", weekly: "2026-W42", monthly: "2026-10" };
const groupCard = { key: "g1", anchorAt: at, item: feedItem({ id: "rep-1", title: "代表文章" }), group: { factId: "f1", additionalSourceCount: 1, reportCount: 2, memberIds: ["rep-1"] } };
const outline = Array.from({ length: 4 }, (_, i) => ({ id: `part-${i}`, level: 2, text: `第${i + 1}部分` }));
const article = itemDetail({
  id: "fit", title: "宽度检查文章", topics: [{ slug: "fixture-topic", name: "固定主题" }], outline,
  body: { zh: outline.map((o) => `<h2 id="${o.id}">${o.text}</h2><p>${"固定正文。".repeat(40)}</p>`).join(""), original: null, zhKind: "original", complete: true },
});

const api = fakeApi((url, res) => {
  const path = url.pathname;
  const drawn = /^\/api\/img-proxy\/(\d+)x(\d+)\.svg$/.exec(path);
  if (drawn) {
    res.setHeader("Content-Type", "image/svg+xml");
    return void res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="${drawn[1]}" height="${drawn[2]}"><rect width="100%" height="100%" fill="teal"/></svg>`);
  }
  if (path === "/api/site/items/fit") return article;
  if (/^\/api\/site(\/en)?\/topics$/.test(path)) return { groups: [], topics: [] };
  if (/^\/api\/site(\/en)?\/hot$/.test(path)) return { computedAt: at, windowHours: 48, entries: [] };
  if (/^\/api\/site(\/en)?\/pool$/.test(path)) return { filters: { channel: "all", category: null, tag: null, q: null, tab: null }, items: [feedItem({ id: "pool-1", title: "全部动态文章" })], tagTopics: {}, page: 1, pageCount: 1, total: 1, todayCount: 1, freshness: at };
  if (/^\/api\/site(\/en)?\/timeline$/.test(path)) return { filters: { channel: "all", category: null, tag: null }, cards: [groupCard], nextCursor: null, hot: null, dayCounts: { "2026-10-04": 1 } };
  if (path === "/api/site/groups/f1/reports") {
    return { factId: "f1", reports: [
      { id: "rep-1", title: "代表文章", source: { name: "Fixture" }, timelineAt: at, originalUrl: "https://example.org/1" },
      { id: "other-2", title: longTitle, source: { name: "Fixture" }, timelineAt: at, originalUrl: "https://example.org/2" },
    ] };
  }
  const match = /^\/api\/site(?:\/en)?\/reports\/(daily|weekly|monthly)\/latest-page$/.exec(path);
  if (match) {
    const kind = match[1] as ReportKind;
    const report: ReportDetail = {
      kind, key: keys[kind], issueNumber: 1, title: "报告宽度", generatedAt: "2026-10-15T00:00:00Z",
      lead: { title: "今日头条", leadParagraph: longText }, leadItemId: "fixture", overview: longText,
      highlights: [], sections: [{ label: "动态", summary: null, items: [{ itemId: "fixture", title: "今日头条", summary: longText, sourceName: "Fixture", sourceUrl: "https://example.org/article", sourceIconUrl: null, firstParty: true, publishedAt: null, available: true }] }],
      flashes: [], cover, metrics: {}, readingMinutes: 1, prev: null, next: null, mentions: [],
    };
    return { index: [{ key: report.key, issueNumber: 1 }], report };
  }
});
let web: WebServer;
let chrome: Browser;
let safari: Browser;
before(async () => {
  web = await startWebServer(api);
  chrome = await chromium.launch({ channel: "chromium" });
  safari = await webkit.launch();
});
after(async () => { await chrome?.close(); await safari?.close(); await web?.stop(); });

/** Each page with what widened it: a report's long lead, and the home list with its reading group open. */
const PAGES: Array<{ path: string; ready: (page: Page, width: number) => Promise<void> }> = [
  ...["daily", "weekly", "monthly"].map((kind) => ({
    path: `/${kind}`,
    ready: async (page: Page) => {
      await expect(page.getByRole("heading", { name: "今日头条", exact: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "周报", exact: true }).filter({ visible: true })).toBeVisible();
    },
  })),
  {
    path: "/items/fit",
    ready: async (page: Page) => {
      await expect(page.getByText("固定推荐理由", { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "固定主题" }).filter({ visible: true })).toBeVisible();
      await expect(page.getByRole("link", { name: /原文/ }).filter({ visible: true }).first()).toBeVisible();
      await page.getByRole("button", { name: "目录", exact: true }).filter({ visible: true }).click();
      await expect(page.getByRole("dialog", { name: "目录" }).getByRole("link", { name: "第4部分" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "目录" })).toBeHidden();
    },
  },
  {
    path: "/",
    ready: async (page: Page, width: number) => {
      // Desktop opens the group in place; phones open it in a sheet.
      if (width < 700) return expect(page.getByRole("link", { name: "代表文章", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "另外 1 家也报道了" }).filter({ visible: true }).click();
      await expect(page.getByRole("link", { name: longTitle })).toBeVisible();
    },
  },
];

/**
 * What reaches past the screen's right edge: the page's own scrolling width (overflowing text), and boxes
 * drawn past it outside the ones that scroll or clip their content sideways.
 */
function pastEdge(width: number): string[] {
  const clipped = (el: Element) => {
    for (let box = el.parentElement; box; box = box.parentElement) if (getComputedStyle(box).overflowX !== "visible") return true;
    return false;
  };
  const page = document.documentElement.scrollWidth;
  return [
    ...(page > width + 1 ? [`the page scrolls to ${page}px`] : []),
    ...[...document.body.querySelectorAll("*")].flatMap((el) => {
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.right > width + 1 && !clipped(el) ? [`${el.tagName.toLowerCase()} "${el.textContent!.slice(0, 20)}" ends at ${Math.round(box.right)}px`] : [];
    }),
  ];
}

/** The boxes around the open 更多 panel, below the page itself, that clip what they hold or keep a fixed box inside them. */
function confiners(): string[] {
  const panel = document.querySelector('[role="dialog"][aria-label="更多"]')!;
  const out: string[] = [];
  for (let box = panel.parentElement; box && box !== document.body; box = box.parentElement) {
    const s = getComputedStyle(box);
    const holds = [
      s.overflowX !== "visible" || s.overflowY !== "visible" ? `overflow ${s.overflowX}/${s.overflowY}` : "",
      ...["transform", "translate", "scale", "rotate", "perspective", "filter", "backdrop-filter", "contain"]
        .map((p) => (s.getPropertyValue(p) || "none") !== "none" ? `${p} ${s.getPropertyValue(p)}` : ""),
      /transform|filter|contain/.test(s.getPropertyValue("will-change")) ? "will-change" : "",
      (s.getPropertyValue("container-type") || "normal") !== "normal" ? "container-type" : "",
    ].filter(Boolean);
    if (holds.length) out.push(`<${box.tagName.toLowerCase()} class="${box.className}"> ${holds.join(", ")}`);
  }
  return out;
}

// An unfolded foldable (2026-12-11): in a window short enough that the full sidebar scrolls, the reader's touch
// browser cut the sidebar's 更多 panel at the sidebar's edge, though the panel is fixed. Desktop engines draw it
// whole either way, so the check is on the structure: nothing between the panel and the page may clip it or hold
// it inside itself. It also covers the timeline, whose times once drew over the panel.
for (const engine of ["Chromium", "WebKit"] as const) test(`${engine}: the sidebar's 更多 panel opens whole over the page in a short window`, async () => {
  const context = await (engine === "Chromium" ? chrome : safari).newContext({ viewport: { width: 950, height: 620 }, hasTouch: true, reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    await visit(page, web.origin + "/");
    await expect(page.getByRole("link", { name: "代表文章", exact: true })).toBeVisible();
    const sidebar = page.locator("aside").filter({ has: page.getByRole("button", { name: "更多", exact: true }) });
    assert.equal(await sidebar.evaluate((el) => getComputedStyle(el).overflowY), "auto", "the sidebar scrolls in this window");
    // The reader scrolls down to 更多 first; a scroll after the tap would close the panel again.
    await sidebar.evaluate((el) => new Promise((done) => { el.scrollTop = el.scrollHeight; requestAnimationFrame(() => requestAnimationFrame(done)); }));
    await page.getByRole("button", { name: "更多", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "更多" });
    await expect(panel).toBeVisible();
    assert.deepEqual(await page.evaluate(confiners), []);
    const box = (await panel.boundingBox())!;
    const edge = (await sidebar.boundingBox())!;
    assert.ok(box.x + box.width > edge.x + edge.width, "the panel reaches past the sidebar");
    for (const y of [box.y + 8, box.y + box.height / 2, box.y + box.height - 8]) {
      assert.ok(await panel.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [box.x + box.width - 6, y]), `topmost at its right edge, ${Math.round(y)}px down`);
    }
  } finally { await context.close(); }
});

for (const engine of ["Chromium", "WebKit"] as const) test(`${engine}: pages stay within the screen at 320, 393, 669, 711 and 941 pixels`, async () => {
  for (const width of [393, 320, 669, 711, 941]) {
    const context = await (engine === "Chromium" ? chrome : safari).newContext({ viewport: { width, height: 873 }, isMobile: width < 941, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      for (const { path, ready } of PAGES) {
        await visit(page, web.origin + path);
        await ready(page, width);
        assert.deepEqual(await page.evaluate(pastEdge, width), [], `${path} at ${width}px`);
      }
    } finally { await context.close(); }
  }
});

// Narrow screens (open-source #675): below 360px the home top bar's 精选 | 全部 switch ran under the wordmark and
// the filter and search buttons (280px, a folded Galaxy Z Fold; English also at 320px), and on the icon rail of an
// upright tablet the selected English label was cut to "Top Pic…". A bar's controls must not overlap or leave the
// screen, the tab bar's labels stay on one line, and every rail label shows whole, in a short window too.
const homes = ["/", "/all", "/daily"].flatMap((path) => (ENGLISH ? [path, `/en${path === "/" ? "" : path}`] : [path]));
test("top bars with a switch keep their controls apart below 360px", async () => {
  for (const width of [280, 300, 320, 359]) {
    const context = await chrome.newContext({ viewport: { width, height: 700 }, isMobile: true, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      for (const home of homes) {
        await visit(page, web.origin + home);
        const clashes = await page.evaluate((width) => {
          const bar = document.querySelector("header[data-phone-bar]");
          if (!bar) return [`no top bar: ${document.title}`];
          const controls = [...bar.querySelectorAll("a, button")].filter((el) => el.getBoundingClientRect().width > 0 && !el.querySelector("a, button"));
          const boxes = controls.map((el) => ({ name: (el.getAttribute("aria-label") || el.textContent || "").trim(), box: el.getBoundingClientRect() }));
          const out = boxes.filter(({ box }) => box.left < -0.5 || box.right > width + 0.5).map(({ name }) => `${name} leaves the screen`);
          for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
            if (a.box.left < b.box.right - 0.5 && b.box.left < a.box.right - 0.5) out.push(`${a.name} overlaps ${b.name}`);
          }
          const labels = [...document.querySelectorAll('nav[aria-label="底部导航"] a > span:not([aria-label]), nav[aria-label="Tabs"] a > span:not([aria-label])')]
            .filter((s) => !s.querySelector("svg") && s.getBoundingClientRect().height > 0);
          const lines = labels.map((s) => s.getBoundingClientRect().height);
          if (Math.max(...lines) - Math.min(...lines) > 1) out.push(`tab bar labels wrap: ${labels.map((s) => s.textContent).join(" / ")}`);
          return boxes.length >= 3 && labels.length >= 4 ? out : [`only ${boxes.length} bar controls and ${labels.length} tab labels`];
        }, width);
        assert.deepEqual(clashes, [], `${home} at ${width}px`);
      }
    } finally { await context.close(); }
  }
});

test("every rail label shows whole on upright tablets, in a short window too", async () => {
  for (const viewport of [720, 820, 932].flatMap((width) => [{ width, height: 1000 }, { width, height: 640 }])) {
    const context = await chrome.newContext({ viewport, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      for (const home of homes) {
        await visit(page, web.origin + home);
        const rail = page.locator("aside").getByRole("navigation");
        await expect(rail).toBeVisible();
        // Where the label's text is laid out: at most two lines, each within the label's width.
        const cut = await rail.evaluate((nav) => [...nav.querySelectorAll("a > span:last-of-type")].flatMap((label) => {
          const box = label.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(label);
          const runs = [...range.getClientRects()].filter((r) => r.width > 0);
          const lines = new Set(runs.map((r) => Math.round(r.top))).size;
          const outside = runs.filter((r) => r.left < box.left - 0.5 || r.right > box.right + 0.5);
          return lines > 2 || outside.length ? [`${label.textContent}: ${lines} lines, ${runs.map((r) => `${Math.round(r.left)}–${Math.round(r.right)}`).join(" ")} in ${Math.round(box.left)}–${Math.round(box.right)}`] : [];
        }));
        assert.deepEqual(cut, [], `${home} at ${viewport.width}×${viewport.height}`);
      }
    } finally { await context.close(); }
  }
});

// A lead picture wider than 2:1 lost the words at its left and right edges, and so did a wide one whose size the
// article does not give. Taller pictures keep the crop that leaves the headline on the first screen.
for (const engine of ["Chromium", "WebKit"] as const) test(`${engine}: a report's wide lead picture shows whole`, async () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    for (const [width, height, sized, shown] of [[2600, 1000, true, 2.6], [2600, 1000, false, 2.6], [1600, 900, true, 16 / 9], [1300, 1000, true, 1.6], [1300, 1000, false, 16 / 9]] as const) {
      cover = { url: `/api/img-proxy/${width}x${height}.svg`, width: sized ? width : null, height: sized ? height : null, caption: null };
      // A context each: a browser keeps the page it was served.
      const context = await (engine === "Chromium" ? chrome : safari).newContext({ viewport, reducedMotion: "reduce" });
      try {
        const page = await context.newPage();
        await visit(page, `${web.origin}/daily`);
        const picture = page.locator("figure img");
        await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(width);
        const [img, frame] = await picture.evaluate((img) => [img, img.parentElement!].map((el) => { const box = el.getBoundingClientRect(); return [box.width, box.height] as const; }));
        assert.ok(Math.abs(img![0] / img![1] - shown) < 0.02, `${width}×${height}${sized ? "" : ", size not given"}: drawn ${img!.join("×")} at ${viewport.width}px`);
        assert.ok(Math.abs(img![1] - frame![1]) < 1, "the frame fits the picture");
      } finally {
        cover = null;
        await context.close();
      }
    }
  }
});

// In a window shorter than a reading page's side column, the column's lower cards came into view only at the
// page's very end.
for (const engine of ["Chromium", "WebKit"] as const) test(`${engine}: a reading page's side column taller than the window scrolls on its own`, async () => {
  const context = await (engine === "Chromium" ? chrome : safari).newContext({ viewport: { width: 1366, height: 500 }, reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    await visit(page, `${web.origin}/agent`);
    const last = page.locator("main aside section").last();
    const bottom = () => last.evaluate((el) => el.getBoundingClientRect().bottom);
    assert.ok(await bottom() > 500, "the column is taller than the window");
    await page.locator("main aside section").first().hover();
    await page.mouse.wheel(0, 2000);
    await expect.poll(bottom).toBeLessThanOrEqual(500);
    assert.equal(await page.evaluate(() => scrollY), 0, "the page stays where it was");
    // Where the column follows the text, it is laid out whole.
    await page.setViewportSize({ width: 1000, height: 500 });
    await expect.poll(() => page.locator("main aside").last().evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
  } finally { await context.close(); }
});

// A side column's thin scrollbar stood beside it all the time, like a rule (2026-12-25): it is drawn while the
// column moves, and a moment after.
test("a side column's scrollbar is drawn only while the column moves", async () => {
  const context = await chrome.newContext({ viewport: { width: 1366, height: 500 }, reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    await visit(page, `${web.origin}/agent`);
    const column = page.locator("main aside.scrollbar-thin");
    const thumb = () => column.evaluate((el) => getComputedStyle(el).scrollbarColor.split(") ")[0] + ")");
    assert.ok(await column.evaluate((el) => el.scrollHeight > el.clientHeight), "the column is taller than the window");
    assert.equal(await thumb(), "rgba(0, 0, 0, 0)", "at rest it is not drawn");
    await column.hover();
    await page.mouse.wheel(0, 200);
    await expect.poll(thumb).not.toBe("rgba(0, 0, 0, 0)");
    await expect.poll(thumb, { timeout: 5_000 }).toBe("rgba(0, 0, 0, 0)");
  } finally { await context.close(); }
});

// A browser that draws no text smaller than a size its reader sets pushed the filing numbers under the sidebar's
// buttons past its edge.
test("the sidebar's foot stays inside it at a browser's larger minimum font sizes", async () => {
  for (const size of [12, 16, 24]) {
    const browser = await chromium.launch({ channel: "chromium", args: [`--blink-settings=minimumFontSize=${size}`] });
    try {
      const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
      await visit(page, `${web.origin}/agent`);
      const sidebar = page.locator("aside").filter({ has: page.getByRole("button", { name: "更多", exact: true }) });
      assert.equal(await page.evaluate(() => {
        const text = document.body.appendChild(document.createElement("span"));
        text.style.fontSize = "1px";
        return parseFloat(getComputedStyle(text).fontSize);
      }), size, "the browser enlarges small text");
      // Which links the foot has is the site's choice: the filing numbers, GitHub, what the site is powered by.
      const past = await sidebar.evaluate((aside) => {
        const edge = aside.getBoundingClientRect();
        return [...aside.querySelectorAll('a[target="_blank"]')].flatMap((a) => {
          const text = document.createRange();
          text.selectNodeContents(a);
          return [...text.getClientRects()].some((r) => r.left < edge.left || r.right > edge.right) ? [a.textContent] : [];
        });
      });
      assert.deepEqual(past, [], `minimum ${size}px`);
    } finally { await browser.close(); }
  }
});
