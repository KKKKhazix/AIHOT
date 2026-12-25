import assert from "node:assert/strict";
import { test } from "node:test";
import { figureProblems, onlyMended, originalFigures } from "@aihot/backend/editorial/figures";
import { looksZh } from "@aihot/backend/editorial/writing";
import { isChineseBody, exportTranslation } from "@aihot/backend/publication/items";
import { htmlBlockText, stripTags } from "@aihot/backend/lib/text";
import { displayTag } from "@aihot/contracts/taxonomy";

// Regression coverage for HTML attributes that contain `>` in real source pages.
test("stripTags ignores > inside quoted HTML attributes", () => {
  assert.equal(
    stripTags('<a title="Platforms > Xbox [11,780 articles]" href="/xbox">Xbox</a>'),
    "Xbox",
  );
  assert.equal(stripTags("<a title='Platforms > Xbox' href='/xbox'>A > B</a>"), "A > B");
  assert.equal(stripTags(`<a title = "don't > do" href = '/xbox'>Xbox</a>`), "Xbox");
  assert.equal(stripTags(`<a\ttitle\n=\f"Platforms > Xbox" href='/xbox'>Xbox</a>`), "Xbox");
});

test("htmlBlockText ignores > inside quoted HTML attributes, and block tags still break lines", () => {
  assert.equal(htmlBlockText('<div title="Platforms > Xbox"><p class="[&>a]:underline">One</p><p data-if=\'a > b\'>Two</p></div>'), "One\nTwo");
  assert.equal(htmlBlockText('<p title=it\'s>One<br>Two <a title="x > y">link</a></p><!-- <p>no</p> -->'), "One\nTwo link");
  assert.equal(htmlBlockText("<p>I <3 AI</p><p>a < b</p>"), "I <3 AI\na < b");
});

test("stripTags does not pair quotes inside unquoted attribute values", () => {
  assert.equal(stripTags("<a title=don't>Xbox</a><p>next paragraph</p>"), "Xbox next paragraph");
  assert.equal(stripTags("<a title=don't>Xbox</a><p title=it's>next paragraph</p>"), "Xbox next paragraph");
  assert.equal(stripTags(`<a data-note=a='b title="Platforms > Xbox">Xbox</a>`), "Xbox");
});

test("stripTags keeps existing comment handling without swallowing following text", () => {
  for (const comment of ["<!-- note -->", "<!-->", "<!--->", "<!-- note --!>", "<!-- don't -->"]) {
    assert.equal(stripTags(`${comment}<p>visible article</p>`), "visible article");
  }
});

test("a comment that holds a tag ends at its own close, and its tail is not text", () => {
  // A feed escapes the markup it means to keep out of the page: the comment carries an image, so its body has a `>`.
  assert.equal(stripTags('<!-- <img src="a"> -->hello'), "hello");
  assert.equal(stripTags('<p>x</p><!-- <img src="a"> --><p>y</p>'), "x y");
  // A comment that never closes keeps the old first-`>` behavior, so its tail still shows.
  assert.equal(stripTags("a<!-- b > c"), "a c");
  // The other close a comment may carry: `--!>` ends it too, even with a tag before it.
  assert.equal(stripTags("<!-- a > b --!>tail"), "tail");
  // An empty comment closes at once, so a later comment's close does not take the text between them.
  assert.equal(stripTags("<!-->abc<!-- c -->d"), "abc d");
  assert.equal(stripTags("<!--->abc<!-- c -->d"), "abc d");
  // Each comment's close is found in one pass, so a long page of comments is not read again per comment.
  const page = Array.from({ length: 5000 }, (_, i) => `<!-- wp:paragraph --><p>Paragraph ${i}.</p><!-- /wp:paragraph -->`).join("");
  const begun = performance.now();
  assert.equal(stripTags(page).split(" ").length, 10000);
  assert.ok(performance.now() - begun < 500, "comments are stripped in one pass");
  // Comments that never close are not searched to the end again one by one either.
  const unclosed = Array.from({ length: 5000 }, (_, i) => `<!-- <img src="${i}.png"> caption ${i}`).join(" ");
  const started = performance.now();
  assert.equal(stripTags(unclosed).split(" ").length, 10000);
  assert.ok(performance.now() - started < 500, "unclosed comments are stripped in one pass");
});

test("stripTags preserves existing spacing, entities, and hidden-content handling", () => {
  assert.equal(stripTags("<p>one</p><p>two</p>"), "one two");
  assert.equal(stripTags("a<br>b"), "a b");
  assert.equal(stripTags("<script>hidden</script><style>hidden</style><noscript>hidden</noscript>visible"), "visible");
  assert.equal(stripTags("&nbsp;&amp; &lt;code&gt; &quot;text&quot; &#39;one&apos;"), '& <code> "text" \'one\'');
});

test("stripTags keeps existing handling of incomplete tags and unclosed attribute quotes", () => {
  assert.equal(stripTags('text <a title="unfinished'), 'text <a title="unfinished');
  assert.equal(stripTags('text <a title="unfinished>visible'), "text");
  assert.equal(stripTags('<a ="unfinished>y">tail'), 'y">tail');
});

// Feeds escape text twice, so a title arrives as "AI&#8217;s leaders" and code as "mtime:&amp;lt;7d":
// character references are text too, and the text meant is what a reader expects.
test("stripTags decodes character references, also when a feed escaped them twice", () => {
  assert.equal(stripTags("AI&#8217;s leaders, AT&#038;T &#x2014; done&#8230;"), "AI’s leaders, AT&T — done…");
  assert.equal(stripTags("AI&amp;#8217;s &amp;lt;7d&gt;"), "AI’s <7d>");
  assert.equal(stripTags("Gemini &mdash; &ldquo;fast&rdquo; &amp;hellip; caf&eacute; 5&times;"), "Gemini — “fast” … café 5×");
  // Only references that end in a semicolon: an address keeps "&copy=" and an unknown name stays as written.
  assert.equal(stripTags("?a=1&copy=2 &unknown; AT&T"), "?a=1&copy=2 &unknown; AT&T");
});

test("writing and public reading agree about Chinese, including Japanese with kanji", () => {
  for (const body_text of ["新しい人工知能モデルを公開しました。", "人工知能 모델을 공개했습니다."]) {
    assert.equal(looksZh(body_text), false);
    for (const language of [null, "ja", "ko"]) {
      assert.equal(isChineseBody({ language, body_text }), false);
      assert.equal(exportTranslation({ language, body_text, tr_html: "<p>发布了新模型。</p>", tr_complete: true }), "<p>发布了新模型。</p>");
    }
  }
  assert.equal(isChineseBody({ language: "ja", body_text: "人工知能研究開発" }), false);
  assert.equal(isChineseBody({ language: null, body_text: "新的人工智能模型发布了。" }), true);
  assert.equal(isChineseBody({ language: "zh-Hans", body_text: "API" }), true);
  assert.equal(isChineseBody({ language: "en", body_text: "An English article quoting 人工智能." }), false);
});

// Issue #478: an English body that merely links to 「简体中文」 was read as Chinese, so its translation was
// skipped and no exit showed one. Long texts need a real share of Han; short strings keep the presence test.
test("a few Han characters in a long English body do not make it Chinese", () => {
  const english = "Let AI use your phone, fully offline. ".repeat(400);
  for (const body_text of [english + "简体中文", "This article has been translated to Chinese 简体中文. " + english]) {
    assert.equal(isChineseBody({ language: null, body_text }), false);
    assert.equal(exportTranslation({ language: null, body_text, tr_html: "<p>译文</p>", tr_complete: true }), "<p>译文</p>");
  }
  assert.equal(isChineseBody({ language: null, body_text: "这是一段真正用中文写成的长正文，讲的是模型与智能体。".repeat(120) }), true);
  // Chinese news full of product names and a link is about a quarter Han, and is still Chinese.
  const news = "10 月 1 日消息，昨日推送 26H2 更新后，微软在官网公布了 Windows 11 ISO 下载镜像，支持全新安装与升级。下载地址：https://www.microsoft.com/en-us/software-download/windows11?utm_source=feed&utm_medium=rss 。Microsoft Windows Insider Program 同步更新 Release Preview Channel。";
  assert.equal(isChineseBody({ language: null, body_text: news.repeat(2) }), true);
  assert.equal(isChineseBody({ language: "en", body_text: "这是一段真正用中文写成的长正文。".repeat(120) }), false);
  assert.equal(isChineseBody({ language: "zh", body_text: english }), true);
  assert.equal(isChineseBody({ language: null, body_text: "これはテストの文章です。".repeat(300) }), false);
  assert.equal(looksZh("BLA 开源发布"), true);
  assert.equal(looksZh("Hello 世界"), true);
});

test("displayTag maps slash tags to clean labels, hides internal filter tags, and keeps ordinary tags", () => {
  assert.equal(displayTag("开源/仓库"), "开源");
  assert.equal(displayTag("部署/工程"), "工程部署");
  assert.equal(displayTag("非AI/通用工具"), null);
  assert.equal(displayTag("OpenAI"), "OpenAI");
});

test("numbers of written copy are held against the original in either language, unit and spelling", () => {
  const problems = (original: string, titleZh: string, summaryZh = "", selected = true) =>
    figureProblems({ titleZh, summaryZh, reasonZh: null }, originalFigures(original), selected).map((p) => p.digits);
  // Read from an amount in the original.
  for (const [original, copy] of [
    ["raise $80–100 billion", "募资 800–1000 亿美元"],
    ["$1.4 trillion valuation, up from 965bn", "估值从 9650 亿升至 1.4 万亿美元"],
    ["revenue of 7.24 billion", "营收约 72 亿美元"],
    ["a half-trillion run rate", "年化 5000 亿美元"],
    ["about six billion people, another one to two billion", "60 亿人，另有 10-20 亿人"],
    ["models with 100-plus billion parameters", "1000 亿以上参数的模型"],
    ["investors doubt a listing https://example.com/can-reach-1-5-trillion-valuation-ca96", "估值 1.5 万亿美元存疑"],
    ["估值 1.2 万亿元，融资 12,000,000,000 元", "估值 1.2 万亿元，融资 120 亿元"],
  ]) assert.deepEqual(problems(original!, copy!, copy), [], copy);
  // A unit slipped, in any field.
  assert.deepEqual(problems("a $20 billion round, once $30 billion", "2000 亿美元融资", "目标从 3000 亿美元下调到 200 亿"), ["2000", "3000"]);
  assert.match(figureProblems({ titleZh: "标题", summaryZh: "摘要", reasonZh: "净亏 80.7 亿美元" }, originalFigures("an $80.7 billion net loss"), true)[0]!.text, /原文写的是“80.7 billion”，即 807 亿/);
  // Numbers of the title: also in an address or without trailing zeros; months are words in English, 万 is a rendering.
  assert.deepEqual(problems("wave demo https://example.com/introducing-gpt-5-2/", "GPT-5.2 波浪演示"), []);
  assert.deepEqual(problems("a score of 63.2% on 12,500 tasks, out November 6", "12500 项任务得分 63.20%，11 月 6 日发布，约 10 万人用过"), []);
  for (const other of ["grew in 2017", "17.5 times", "0.17% more"]) assert.deepEqual(problems(other, "增长 17 倍", "增长 17 倍"), ["17"], "part of another number is not it; the summary's plain numbers are not checked");
  assert.deepEqual(problems("Tor Browser 15.0.22, Codex rust-v0.176.1", "Tor Browser 15.0.22 和 Codex 0.176.1"), []);
  // Written twice in a row: any title. The rest is for selected candidates.
  assert.deepEqual(problems("17 times faster", "快 17 17 倍", "", false), ["17"]);
  assert.deepEqual(problems("a $20 billion round", "2000 亿美元融资，GPT-5 5 倍提速，10 100 次", "", false), []);
});

test("a mended copy may change only the numbers it was asked to, to the original's", () => {
  const original = originalFigures("a $20 billion round after a $13.5 billion loss, with 14 backers");
  const before = { titleZh: "2000 亿美元融资", summaryZh: "上季亏损 135 亿美元，有 14 家投资方。", reasonZh: null };
  const problems = figureProblems(before, original, true);
  const after = (titleZh: string, summaryZh = before.summaryZh) => onlyMended(before, { titleZh, summaryZh, reasonZh: null }, problems, original);
  assert.equal(after("200 亿美元融资"), true);
  assert.equal(after("融资受阻"), true, "or leave it out");
  assert.equal(after("300 亿美元融资"), false, "a number the original does not have");
  assert.equal(after("200 亿美元融资", "上季亏损 13.5 亿美元，有 14 家投资方。"), false, "another amount changed");
  assert.equal(after("200 亿美元融资", "上季亏损 135 亿美元。"), false, "another number dropped");
  assert.equal(after("135 亿美元融资", "上季亏损 200 亿美元，有 14 家投资方。"), false, "the original's numbers in each other's place");
  const twice = { ...before, summaryZh: "有 2000 家投资方，亏损 135 亿美元。" };
  assert.equal(onlyMended(twice, { titleZh: "200 亿美元融资", summaryZh: "有 14 家投资方，亏损 135 亿美元。", reasonZh: null }, problems, original), false, "the same digits elsewhere were not asked about");
});
