import assert from "node:assert/strict";
import { test } from "node:test";
import { relocatedImage } from "../packages/backend/src/media/relocated.ts";

const noPage = async (): Promise<never> => assert.fail("must not request a page");
const noOwners = async (): Promise<never> => assert.fail("must not query media owners");

test("moved publisher assets retain their original file key, never an arbitrary destination", async () => {
  for (const path of ["/file/ueditor/php/upload/image/20260930/1790740255282899.png", "/public/uploads/images/20260703/cafe.png", "/public/static/index/images/index2/new-logo.png"]) {
    assert.equal(await relocatedImage("https://www.agibot.com.cn" + path, noPage, noOwners), "https://cms-tos.agibot.com/legacy/cn" + path);
  }
  for (const key of ["1*YfJ0JeMgTDh3BQFIIV9sQA.png", "0*Vyqc1eqUdU2rtH8A"]) {
    assert.equal(await relocatedImage("https://www.llamaindex.ai/blog/images/" + key, noPage, noOwners), "https://miro.medium.com/v2/" + key);
  }
  for (const file of ["free-llm-apis-compared.png", "battle-royale/dots/A.svg", "battle-royale/opus-4.7-pricing.png"]) {
    assert.equal(await relocatedImage("https://openrouter.ai/blog/images/blog/" + file, noPage, noOwners), "https://openrouter.ai/blog/images/" + file);
  }
  assert.equal(await relocatedImage("https://research.beingbeyond.com/sketch/images/paper-method.webp", noPage, noOwners),
    "https://beingbeyond.com/media/research/sketch/images/paper-method.webp");
  for (const url of [
    "https://www.agibot.com.cn/public/uploads/images/../private.png",
    "https://www.agibot.com.cn/public/uploads/images/logo.png?next=x",
    "https://www.agibot.com.cn.evil.example/public/uploads/images/logo.png",
    "https://www.llamaindex.ai/blog/images/sample.png",
    "https://research.beingbeyond.com/../images/sample.jpg",
    "https://openrouter.ai/blog/images/blog/%2fsecret.png",
    "https://openrouter.ai/blog/images/blog/other.svg",
    "https://unrelated.example/post/old.jpg",
  ]) assert.equal(await relocatedImage(url, noPage, noOwners), undefined);
});

test("slashless imports only recover a relative image under the one displaying post", async () => {
  for (const [base, slug, file] of [
    ["https://lilianweng.github.io/posts/", "2023-06-23-agent", "react.png"],
    ["https://rdi.berkeley.edu/blog/", "exploitgym", "images/overview.png"],
    ["https://rdi.berkeley.edu/blog/", "auto-software-dev", "six-shifts-poster.svg"],
    ["https://rdi.berkeley.edu/blog/", "sagectf", "figures/model.png"],
  ] as const) {
    const page = base + slug;
    const url = base + file;
    assert.equal(await relocatedImage(url, noPage, async () => [page]), page + "/" + file);
    for (const pages of [[], [page, base + "other"], ["https://unrelated.example/post"], [page + "/sub"], [page + "?next=x"]]) {
      assert.equal(await relocatedImage(url, noPage, async () => pages), undefined);
    }
    assert.equal(await relocatedImage(page + "/" + file, noPage, async () => [page]), undefined);
  }
});

test("a changed build hash needs one matching same-origin illustration in the article", async () => {
  const old = "https://mistral.ai/_astro/logo-workflows_QKaXK.webp?dpl=123";
  const owners = async () => ["https://mistral.ai/news/workflows"];
  const tag = '<img src="/_astro/logo-workflows_Z1yHMaV.webp">';
  assert.equal(await relocatedImage(old, async () => tag + tag, owners), "https://mistral.ai/_astro/logo-workflows_Z1yHMaV.webp");
  for (const html of [undefined, tag + tag.replace("Z1yHMaV", "other"), tag.replace("logo-", "white-logo-"),
    tag.replace("/_astro", "//unrelated.example/_astro"), '<img src="' + old + '">']) {
    assert.equal(await relocatedImage(old, async () => html, owners), undefined);
  }
  assert.equal(await relocatedImage(old, noPage, async () => ["https://mistral.ai.evil.example/news/workflows"]), undefined);
});

test("publisher file extension changes and dot-separated build hashes remain scoped", async () => {
  const cover = "https://eugeneyan.com/assets/og_image/conf-lessons";
  assert.equal(await relocatedImage(cover + ".png", noPage, noOwners), cover + ".jpg");
  const old = "https://www.goodfire.com/_astro/method-attribution.CiQ-zMSQ.png";
  const src = "/_astro/method-attribution.CokiHdlz.png";
  const resolve = (path: string) => relocatedImage(old, async () => '<img src="' + path + '">', async () => ["https://www.goodfire.com/research/neuron-communities"]);
  assert.equal(await resolve(src), "https://www.goodfire.com" + src);
  assert.equal(await resolve(src.replace(".png", ".webp")), undefined);
  assert.equal(await resolve("https://mistral.ai/_astro/method-attribution.png_Y234.webp"), undefined);
});

test("article illustrations include posters but never video sources or ambiguous variants", async () => {
  const base = "https://www.goodfire.com/_astro/";
  const old = base + "7-shaping_outcomes_grid-poster.B1XPrUg0.webp";
  const next = old.replace("B1XPrUg0", "CbNl1wbR");
  const page = async () => ["https://www.goodfire.com/research/mechanistic-shaping"];
  const poster = '<video src="/video.mp4" poster="' + next + '"></video>';
  assert.equal(await relocatedImage(old, async () => poster, page), next);
  assert.equal(await relocatedImage(old, async () => '<video src="' + next + '"></video>', page), undefined);
  assert.equal(await relocatedImage(old, async () => poster + '<img src="' + old + '">', page), undefined);
  const diagram = base + "damage-restored-2026-11-09.LGEHG02W_FRx99.webp";
  const newDiagram = diagram.replace("LGEHG02W_FRx99", "D9LYsll0_Z1Rpmod");
  assert.equal(await relocatedImage(diagram, async () => '<img src="' + newDiagram + '">', page), newDiagram);
  for (const stem of ["scicode-verified-pass@1-(n_6)-alt", "ml4-vs-glm-5.3-%E2%80%94-stem-win-rate-breakdown%201"]) {
    const url = "https://mistral.ai/_astro/" + stem + "_ZYLgs8.webp";
    const current = url.replace("_ZYLgs8", "_Z1GKBXX");
    assert.equal(await relocatedImage(url, async () => '<img src="' + current + '">', async () => ["https://mistral.ai/news/mistral-large-4/"]), current);
  }
});
