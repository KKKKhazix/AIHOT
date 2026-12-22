// The feedback page keeps what the reader has filled in while they look at another page. The text and email are
// stored; the screenshot, a file, once disappeared on the way back.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, expect, type Browser } from "@playwright/test";
import { fakeApi, startWebServer, visit, type WebServer } from "./web-server.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const sent: string[] = [];
/** Holds the answer to a sent report back. */
let answering: Promise<void> | null = null;
const api = fakeApi(async (url, _res, req) => {
  if (url.pathname !== "/api/site/feedback") return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  sent.push(Buffer.concat(chunks).toString("latin1"));
  await answering;
  return { id: 7 };
});

let web: WebServer;
let chrome: Browser;
before(async () => { [web, chrome] = await Promise.all([startWebServer(api), chromium.launch({ channel: "chromium" })]); });
after(async () => { await chrome?.close(); await web?.stop(); });

test("a chosen screenshot is still there after a look at another page, until it is removed or sent", async () => {
  const context = await chrome.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const preview = page.getByRole("img", { name: "截图预览" });
    const choose = () => page.locator('input[type="file"]').setInputFiles({ name: "problem.png", mimeType: "image/png", buffer: PNG });
    const lookAway = async () => {
      await page.locator("aside").getByRole("link", { name: "Agent 接入", exact: true }).click();
      await expect(page).toHaveURL(/\/agent$/);
      await page.locator("aside").getByRole("link", { name: "反馈", exact: true }).click();
      await expect(page.locator("#fb-content")).toHaveValue("按钮点了没反应");
    };
    await visit(page, `${web.origin}/feedback`);
    await page.locator("#fb-content").fill("按钮点了没反应");
    await choose();
    await lookAway();
    await expect(page.getByText("problem.png", { exact: true })).toBeVisible();
    await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);

    await page.getByRole("button", { name: "移除截图" }).click();
    await lookAway();
    await expect(preview).toHaveCount(0);

    await choose();
    await lookAway();
    await page.getByRole("button", { name: "发送反馈" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("收到了，谢谢你");
    assert.match(sent[0]!, /filename="problem\.png"/);
    await page.locator("aside").getByRole("link", { name: "反馈", exact: true }).click();
    await expect(page.locator("#fb-content")).toHaveValue("");
    await expect(preview).toHaveCount(0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a report answered after the reader came back and chose another screenshot leaves that one", async () => {
  const context = await chrome.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  const { promise, resolve } = Promise.withResolvers<void>();
  answering = promise;
  try {
    const page = await context.newPage();
    const choose = (name: string) => page.locator('input[type="file"]').setInputFiles({ name, mimeType: "image/png", buffer: PNG });
    const lookAway = async () => {
      await page.locator("aside").getByRole("link", { name: "Agent 接入", exact: true }).click();
      await expect(page).toHaveURL(/\/agent$/);
      await page.locator("aside").getByRole("link", { name: "反馈", exact: true }).click();
      await expect(page.locator("#fb-content")).toBeVisible();
    };
    await visit(page, `${web.origin}/feedback`);
    await page.locator("#fb-content").fill("按钮点了没反应");
    await choose("first.png");
    const answered = page.waitForResponse((res) => res.url().endsWith("/api/site/feedback"));
    await page.getByRole("button", { name: "发送反馈" }).click();
    await lookAway();
    await choose("second.png");
    resolve();
    await (await answered).finished();
    await lookAway();
    await expect(page.getByText("second.png", { exact: true })).toBeVisible();
  } finally {
    resolve();
    answering = null;
    await context.close();
  }
});
