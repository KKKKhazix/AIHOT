import assert from "node:assert/strict";
import { test } from "node:test";
import { looksZh } from "@aihot/backend/editorial/writing";
import { isChineseBody, exportTranslation } from "@aihot/backend/publication/items";
import { stripTags } from "@aihot/backend/lib/text";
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
