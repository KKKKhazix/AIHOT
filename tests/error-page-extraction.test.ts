// Observed failures: a paid Reader response is HTTP 200 for a missing or challenged target;
// stripping its title hides the error and a long navigation/footer passes the body length check.
// Native soft errors can also pollute detail metadata. Real articles about errors and benign
// Reader warnings must remain usable; rejecting a paid page must retain and reuse its receipt.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import http from "node:http";
import { after, before, test } from "node:test";
import { config } from "@aihot/backend/config";
import { DEPLOYMENT } from "@aihot/site";
import { closeDb, sql } from "@aihot/backend/db";
import { extractArticleBody, extractFromUrl, isSignInRedirect, isSignInUrl, readable, resetJinaFallbackCircuit } from "@aihot/backend/content/extract";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { jinaRead } from "@aihot/backend/providers/jina";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { collectSource } from "@aihot/backend/sources/collect";
import { fetchDetail, fetchWebList } from "@aihot/backend/sources/web-list";

const T = tag();
const sourceId = `error-page-${T}`;
const navigation = "Tech Reviews Science Entertainment AI Policy Subscribe Contact Privacy Terms of Use. ".repeat(8);
const missing = "We couldn't find the page you were looking for. This is either because: There is an error in the URL entered into your web browser. Please check the URL and try again. The page you are looking for has been moved or deleted. You can return to our homepage by clicking here, or you can try searching for the content you are seeking.";
const challenge = "example.org Performing security verification This website uses a security service to protect against malicious bots. This page is displayed while the website verifies you are not a bot. Verification successful. Waiting for example.org to respond. Performance and Security by Cloudflare.";
const prose = "A real report explains why a service returned 404 and how CAPTCHA verification affects its users. ".repeat(8);
const html = (title: string, text: string) => `<html><head><title>${title}</title><meta name="description" content="False description"></head><body><article><h1>${title}</h1><p>${text}</p><a href="/news/post">Navigation item</a></article></body></html>`;
// A page with hardly any text of its own: its longest text is the site's menu.
const menuItems = ["Actions", "Packages", "Security", "Codespaces", "Issues", "Discussions"].map((name) => `<li><a href="/features/${name}"><span>${name}</span><span>Everything your team needs for ${name.toLowerCase()}, in one place</span></a></li>`).join("");
const tagPage = (content = "") => `<html><head><title>v2.0</title></head><body><a href="#main">Skip to content</a>
  <header role="banner"><h2>Navigation Menu</h2><nav aria-label="Global"><ul>${menuItems}</ul></nav></header>
  <main id="main"><h1>v2.0</h1><div>dev tagged this <time datetime="2026-12-10T15:48:00Z">10 Dec</time></div>${content}</main></body></html>`;
let releaseEntry = { title: "", content: "" };
const signInPage = html("Sign in to Example", "Sign in to your account. Enter your email address and password to continue. ".repeat(6));
const autofill = "A real report explains how password managers fill a sign-in form and why autofill is safer than typing. ".repeat(4);
const consent = "Manage your consent preferences. These cookies are necessary. Confirm My Choices. Reject All. Accept All.";
let readerHits = 0;
const readerPages: Record<string, string> = {
  missing: `Title: 404 Not Found | Example\n\nMarkdown Content:\n${navigation}\n404 Page Not Found\nThat page does not exist.\n${navigation}`,
  status: `Title: Build software better, together\nWarning: Target URL returned error 404: Not Found\n\nMarkdown Content:\n${navigation}`,
  captcha: `Title: example.org\nWarning: This page maybe requiring CAPTCHA, please make sure you are authorized to access this page.\n\nMarkdown Content:\n${challenge}`,
  html: html("Just a moment...", challenge),
  valid: `Title: Why 404 errors happen\nWarning: This is a cached snapshot of the original page.\n\nMarkdown Content:\n${prose}\n\nWarning: Target URL returned error 404: Not Found`,
};
const server = http.createServer((req, res) => {
  // The redirect has to answer before the default headers: a source URL the site sends to its sign-in form.
  if (req.url === "/redirect") { res.writeHead(302, { location: "/login" }); return void res.end(); }
  if (req.url === "/gone-410") { res.writeHead(410, { "content-type": "text/html" }); return void res.end("Gone"); }
  if (req.url === "/brand/register") { res.writeHead(301, { location: "/brand/register/" }); return void res.end(); }
  if (req.url === "/native-md") {
    // Like servers that convert whole pages to Markdown on request: YAML metadata, then the page's menus.
    const markdownFirst = /^\s*text\/markdown\b/i.test(req.headers.accept ?? "");
    res.writeHead(200, { "content-type": markdownFirst ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8" });
    return void res.end(markdownFirst
      ? `---\ntitle: "Markdown Launch Notes"\nagent:\n  instructions: "Use the search API"\n---\n\nSkip to content\n\n- [Home](/)\n- [Pricing](/pricing)\n\n# Markdown Launch Notes\n\n${prose}\n`
      : `<html><head><title>Markdown Launch Notes</title><meta property="article:published_time" content="2026-12-03T08:00:00Z"></head><body><nav><a href="/">Home</a> <a href="/pricing">Pricing</a></nav><article><h1>Markdown Launch Notes</h1><p>${prose}</p><img src="/chart.png" alt="Launch chart"></article></body></html>`);
  }
  if (req.url === "/releases.atom") {
    res.writeHead(200, { "content-type": "application/atom+xml" });
    return void res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>release-2</id><link rel="alternate" href="${base}/tag/v2.0"/><title>${releaseEntry.title}</title><content type="html"><![CDATA[${releaseEntry.content}]]></content></entry></feed>`);
  }
  if (req.url === "/front-matter.md") {
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    return void res.end(`---\n\n# generated\ntitle: "Front Matter Story"\nagent:\n  instructions: "Use the search API"\ntags:\n- ai\n---\n\n# Front Matter Story\n\n${prose}\n`);
  }
  if (req.url === "/ruled-intro.md") {
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    return void res.end(`---\nNote: this post was updated on Friday.\n\n\`\`\`sh\nnpm install\n\`\`\`\n---\n\n${prose}\n`);
  }
  if (req.url === "/alt-md-blocked.md") {
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    return void res.end("Please verify you are a human before accessing this page.");
  }
  if (req.url === "/alt-md-login.md") {
    res.writeHead(302, { location: "/login" });
    return void res.end();
  }
  if (req.url === "/alt-md-html-captcha.md") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return void res.end("<html><head><title>Security Verification</title></head><body><p>Please verify you are human.</p></body></html>");
  }
  if (req.url === "/alt-md-451.md") {
    res.writeHead(451, { "content-type": "text/plain; charset=utf-8" });
    return void res.end("Unavailable for legal reasons in your region");
  }
  if (req.url === "/alt-md-page.md") {
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    return void res.end(`# Alternate Markdown Story\n\n${prose}\n`);
  }
  if (req.url === "/md-listing") {
    const acceptsMd = (req.headers.accept ?? "").includes("text/markdown");
    res.writeHead(200, { "content-type": acceptsMd ? "text/markdown; charset=utf-8" : "text/html" });
    return void res.end(acceptsMd
      ? `# Releases\n\n- [Markdown negotiated release headline](/native-md)\n`
      : `<html><body><p>HTML fallback without items</p></body></html>`);
  }
  if (req.url === "/news-turnstile-md") {
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    return void res.end(`# Cloudflare Turnstile Adoption Report\n\nCloudflare expanded Turnstile deployment across major developer portals this week. ${prose}\n`);
  }
  res.writeHead(200, { "content-type": req.url?.startsWith("/reader/") ? "text/plain" : "text/html", "x-usage-tokens": "100" });
  if (req.url?.startsWith("/reader/")) {
    readerHits++;
    // Like the real reader: what the request names to leave out never reaches the answer.
    if (req.url.endsWith("/split-article")) {
      const { document } = parseHTML(`<html><body><a href="#main" class="reader-chrome">Skip to content</a>
        <main id="main"><article><header><h1 class="reader-chrome">Publisher headline</h1>
          <div><a href="/photo"><img src="/photo.jpg"></a><p>Lead photo credit</p></div>
        </header><div class="reader-chrome">Text settings</div>
        <div><p>The opening paragraph. ${prose}</p></div>
        <div class="reader-chrome">Advertisement</div>
        <div><p>The ending paragraph. ${prose}</p>
          <div class="reader-chrome">Log in to comment</div></div></article><div class="reader-chrome">Prev story</div></main></body></html>`);
      for (const el of document.querySelectorAll(String(req.headers["x-remove-selector"]))) el.remove();
      return void res.end(`Title: Publisher headline\n\nMarkdown Content:\n${document.body.innerHTML}`);
    }
    if (req.url.endsWith("/with-chrome")) {
      const banner = req.headers["x-remove-selector"]?.toString().includes("[role=alertdialog]") ? "" : `${consent}\n\n`;
      return void res.end(`Title: A page behind a consent banner\n\nMarkdown Content:\n${banner}${prose}`);
    }
    return void res.end(readerPages[req.url.split("/").at(-1)!] ?? readerPages.missing);
  }
  // The form itself is long enough to be mistaken for a body by the length and density checks.
  if (req.url === "/article") return void res.end(html("Password autofill in browsers", autofill));
  if (req.url === "/login") return void res.end(signInPage);
  if (req.url === "/brand/register/") return void res.end(html("The certified products register", prose));
  if (req.url === "/alt-md-page") {
    return void res.end(`<html><head><title>Alt MD Story</title><meta property="article:published_time" content="2026-12-01T08:00:00Z"><meta property="og:image" content="${base}/cover.png"><link rel="alternate" type="text/markdown" href="/alt-md-page.md"></head><body><main><p>Short shell</p></main></body></html>`);
  }
  if (req.url === "/alt-md-blocked") {
    return void res.end(`<html><head><title>Alt MD Blocked Shell</title><link rel="alternate" type="text/markdown" href="/alt-md-blocked.md"></head><body><main><p>Short shell</p></main></body></html>`);
  }
  if (req.url === "/alt-md-login") {
    return void res.end(`<html><head><title>Alt MD Login Shell</title><link rel="alternate" type="text/markdown" href="/alt-md-login.md"></head><body><main><p>Short shell</p></main></body></html>`);
  }
  if (req.url === "/alt-md-html-captcha") {
    return void res.end(`<html><head><title>Alt MD HTML Challenge Shell</title><link rel="alternate" type="text/markdown" href="/alt-md-html-captcha.md"></head><body><main><p>Short shell</p></main></body></html>`);
  }
  if (req.url === "/alt-md-451") {
    return void res.end(`<html><head><title>Alt MD Geo 451 Shell</title><link rel="alternate" type="text/markdown" href="/alt-md-451.md"></head><body><main><p>Short shell</p></main></body></html>`);
  }
  if (req.url === "/cdn-tail-captcha") {
    return void res.end(`<html><head><title>Cloud CDN - Security Verification</title></head><body><p>Checking your browser before accessing this site.</p></body></html>`);
  }
  if (req.url === "/access-denied-geoblock") {
    return void res.end(`<html><head><title>Access Denied</title></head><body><p>Access denied: this service is geo-blocked in your country.</p></body></html>`);
  }
  if (req.url?.startsWith("/tag/")) return void res.end(tagPage());
  if (req.url === "/rsc-page" || req.url === "/rsc-page-with-menu") {
    const rscBody = `RSC Launch Report: ${prose}`;
    const lenHex = Buffer.byteLength(rscBody, "utf8").toString(16);
    const chunk = JSON.stringify(`1:T${lenHex},${rscBody}\n`);
    return void res.end(`<html><head><title>RSC Story</title><meta property="article:published_time" content="2026-12-02T09:00:00Z"></head><body>${req.url === "/rsc-page" ? "" : `<nav><ul>${menuItems}</ul></nav>`}<div id="__next"></div><script>self.__next_f.push([1,${chunk}])</script></body></html>`);
  }
  if (req.url === "/fake-200-captcha") {
    return void res.end(`<html><head><title>Security Verification</title></head><body><div class="cf-turnstile"></div><p>Please verify you are a human before continuing.</p></body></html>`);
  }
  if (req.url === "/rsc-svg") {
    const svgPath = "m.875 157.2-.806-.592-.194.264v.328zm110.4-150.4v-1h-.506l-.3.408zm61.6 0h1v-1h-1z ".repeat(40);
    const lenHex = Buffer.byteLength(svgPath, "utf8").toString(16);
    const chunk = JSON.stringify(`1:T${lenHex},${svgPath}\n`);
    return void res.end(`<html><head><title>HAI SVG Shell</title></head><body><div id="__next"></div><script>self.__next_f.push([1,${chunk}])</script></body></html>`);
  }
  if (req.url === "/rsc-js-css-json") {
    const payloads = [
      `(function(){var root=document.documentElement;window.dataLayer=window.dataLayer||[];${"window.dataLayer.push({event:'view'});".repeat(15)}})()`,
      `const{Fragment:e,jsx:n,jsxs:i}=arguments[0];function _createMdxContent(t){return n("div",{children:"ok"});}${"/*pad*/".repeat(50)}`,
      `@font-face{font-family:abcNormal;src:url(/font.woff2)format("woff2");font-weight:400;font-style:normal;}${"body{color:#000;margin:0;}".repeat(20)}`,
      `[&_img]:w_[unset] [&_img]:h_[unset] [&_a]:[&:has(img[width])]:d_block [&_a]:m_[0_auto] hover:bg-neutral-100 dark:text-white `.repeat(10),
      JSON.stringify({ "@context": "https://schema.org", "@graph": [{ "@type": "BlogPosting", headline: "Structured metadata only", description: "Metadata ".repeat(40) }] }),
    ];
    const flight = payloads.map((p, idx) => `${idx + 1}:T${Buffer.byteLength(p, "utf8").toString(16)},${p}\n`).join("");
    return void res.end(`<html><head><title>Asset Shell</title></head><body><div id="__next"></div><script>self.__next_f.push([1,${JSON.stringify(flight)}])</script></body></html>`);
  }
  if (req.url === "/news-turnstile-html") {
    return void res.end(html("Cloudflare expands Turnstile checks", `Cloudflare introduced new Turnstile telemetry for publishers this quarter. ${prose}`));
  }
  if (req.url === "/news-geoblock-html") {
    return void res.end(html("AI assistant regional rollout update", `Analysts noted the AI assistant remains geo-blocked and displays "not available in your region" or 暂不支持当前地区 for several markets while regulators review compliance. ${prose}`));
  }
  if (req.url === "/listing-turnstile-footer") {
    return void res.end(`<html><head><title>Minimal Engineering Blog</title></head><body>
      <main>
        <article><a href="/article">Password autofill in browsers</a><p>Detailed engineering writeup on browser security architecture and autofill heuristics.</p></article>
        <article><a href="/native-md">Markdown Launch Notes</a><p>Quarterly summary of newly certified hardware and software products across teams.</p></article>
      </main>
      <footer>
        <form><p>Subscribe to our monthly engineering digest for release updates and benchmarks.</p><div class="cf-turnstile"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></form>
      </footer>
    </body></html>`);
  }
  if (req.url === "/listing-turnstile-ul") {
    return void res.end(`<html><head><title>Plain List Engineering Notes</title></head><body>
      <main>
        <ul>
          <li><a href="/article">Password autofill in browsers</a><p>Deep technical engineering analysis of modern password managers, autofill forms, and browser security heuristics across platforms.</p></li>
          <li><a href="/native-md">Markdown Launch Notes</a><p>Comprehensive quarterly release notes covering latency benchmarks, inference kernels, memory footprint reductions, and native Markdown publishing.</p></li>
          <li><p>Archive summary of production rollouts, telemetry diagnostics, and compiler optimizations published by our systems team over the past quarter.</p></li>
        </ul>
      </main>
      <footer>
        <form><p>Subscribe via email for weekly release updates.</p><div class="cf-turnstile"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></form>
      </footer>
    </body></html>`);
  }
  if (req.url === "/listing") return void res.end(`<html><body>
    <article><a href="/article">Password autofill in browsers</a></article>
    <nav><a href="/login">Log in</a><a href="/signup">Sign up</a></nav>
  </body></html>`);
  res.end(html("404 Not Found | Example", navigation));
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
process.env.JINA_API_KEY = "test-key";
process.env.JINA_BASE_URL = `${base}/reader`;
config.allowPrivateNetworkFetch = true;
before(async () => {
  await sql`INSERT INTO sources(id,name,kind) VALUES (${sourceId},'Error page regression','rss')`;
  await sql`UPDATE budgets SET per_minute=1000,per_hour=1000,per_day=1000 WHERE service='jina'`;
});
after(async () => { server.close(); await stopBoss(); await closeDb(); });

test("soft 404 and security interstitials cannot become native article bodies", () => {
  for (const page of [html("404 Not Found | Example", navigation), html("Just a moment...", challenge),
    html("Example", missing), html("Example", challenge), html("Example", navigation).replace("<h1>Example</h1>", "<h1>Page Not Found</h1>")]) {
    assert.equal(readable(page, `${base}/missing`), null);
  }
  assert.ok(readable(html("Why 404 errors happen", prose), `${base}/valid`)?.text.includes(prose.trim()));
});

test("a page whose longest text is the site's menu has no body and buys no rendering of it", async () => {
  assert.equal(readable(tagPage(), `${base}/tag/v2.0`), null);
  assert.equal(readable(tagPage("<p>Assets 2</p><p>15 people reacted</p>"), `${base}/tag/v2.0`), null, "a few words beside the menu are no article");
  assert.ok(readable(tagPage(`<article><p>${prose}</p></article>`), `${base}/tag/v2.0`)?.text.includes(prose.trim()), "the same menu beside an article");
  const listed = readable(tagPage(`<article><ul>${menuItems}</ul><p>${prose}</p></article>`), `${base}/tag/v2.0`);
  assert.match(listed?.text ?? "", /Everything your team needs/, "an article repeating the menu's words keeps them");
  const hits = readerHits;
  assert.equal(await extractFromUrl(`${base}/tag/v2.0`, `article:${T}:tag`), null);
  assert.equal(readerHits, hits);
  assert.match((await extractFromUrl(`${base}/rsc-page-with-menu`, `article:${T}:rsc-menu`))?.text ?? "", /RSC Launch Report/, "the article in the page's data is still read");
});

test("a release listed as a bare tag never gets the site's menu, and takes its notes once the feed has them", async () => {
  const detail = { maxFetches: 5, publishedAtSelector: "time[datetime]", publishedAtAuthoritative: true };
  for (const whole of [true, false]) {
    const id = `${sourceId}-releases-${whole}`;
    await sql`INSERT INTO sources(id,name,kind,config,participation_mode) VALUES (${id},'Releases','rss',${sql.json({ feedUrl: `${base}/releases.atom`, detail, ...(whole ? { summaryIsBody: true } : {}) })},'editorial')`;
    const stored = async () => {
      await collectSource(id, { force: true });
      const [a] = await sql<{ id: string; title: string; body_text: string | null; body_status: string; processing_state: string; dated: boolean }[]>`
        SELECT id, title, body_text, body_status, processing_state, published_at IS NOT NULL AS dated FROM articles WHERE source_id = ${id}`;
      return a!;
    };
    releaseEntry = { title: "v2.0", content: "<p>Cut the 2.0 branch</p>" };
    const { id: articleId, ...tagged } = await stored();
    assert.deepEqual(tagged, { title: "v2.0", body_text: whole ? "Cut the 2.0 branch" : null, body_status: whole ? "ok" : "pending", processing_state: "new", dated: true });
    const hits = readerHits;
    if (!whole) assert.equal(await extractArticleBody(articleId), "unconfirmed");
    assert.equal(readerHits, hits);
    // A source that declares its feed whole takes notes of any length; otherwise a short text counts as a summary.
    const notes = whole ? "Full Changelog: v1.9...v2.0" : prose.trim();
    releaseEntry = { title: "Release 2.0", content: `<p>${notes}</p>` };
    await sql`UPDATE articles SET processing_state = 'failed' WHERE id = ${articleId}`;
    const { id: _, ...released } = await stored();
    assert.deepEqual(released, { title: "Release 2.0", body_text: notes, body_status: "ok", processing_state: "new", dated: true });
    await sql`DELETE FROM articles WHERE id = ${articleId}`;
  }
});

test("a missing target stays unconfirmed and its paid response is reused, not bought again", async () => {
  const excerpt = "The publisher's actual feed description remains available.";
  const { articleId } = await upsertMaterial({ sourceId, url: `${base}/${T}/missing`, title: "A real headline", excerpt, via: "fetch" });
  const hits = readerHits;
  assert.equal(await extractArticleBody(articleId), "unconfirmed");
  assert.equal(await extractArticleBody(articleId), "unconfirmed");
  assert.equal(readerHits, hits + 1);
  const [article] = await sql`SELECT body_status,body_text,body_html,excerpt FROM articles WHERE id=${articleId}`;
  assert.deepEqual({ ...article }, { body_status: "unconfirmed", body_text: null, body_html: null, excerpt });
  const [receipt] = await sql`SELECT status,attempts,usage FROM receipts WHERE subject=${`article:${articleId}`}`;
  assert.equal(receipt!.status, "received");
  assert.equal(receipt!.attempts, 1);
  assert.equal(receipt!.usage.tokens, 100);
});

test("a body read through the reader leaves out the page's consent banner", async () => {
  const { articleId } = await upsertMaterial({ sourceId, url: `${base}/${T}/with-chrome`, title: "A page behind a consent banner", via: "fetch" });
  assert.equal(await extractArticleBody(articleId), "ok");
  const [article] = await sql<{ body_text: string }[]>`SELECT body_text FROM articles WHERE id=${articleId}`;
  assert.ok(!article!.body_text.includes("Manage your consent preferences"));
  assert.ok(article!.body_text.includes("CAPTCHA verification"));
});

test("Reader target failures and rendered HTML challenges reject before listing or detail parsing", async () => {
  for (const name of ["missing", "status", "captcha", "html"]) {
    await assert.rejects(jinaRead(`https://example.org/${T}/${name}`, { purpose: "source_detail", subject: sourceId, ...(name === "html" ? { format: "html" as const } : {}) }), /unavailable page/i);
  }
  const valid = await jinaRead(`https://example.org/${T}/valid`, { purpose: "source_detail", subject: sourceId });
  assert.ok(valid.markdown.includes(prose), "only the Reader header is protocol metadata; warnings quoted in an article are prose");
});

test("a native soft error supplies neither listing items nor detail title, date or summary", async () => {
  const source = { id: sourceId, config: { url: `${base}/missing`, parseMode: "html", itemSelector: "article", titleSelector: "h1", detail: { titleSelector: "h1", summarySelector: 'meta[name="description"]' } } } as never;
  await assert.rejects(fetchWebList(source), /unavailable page/i);
  await assert.rejects(fetchDetail(`${base}/missing`, source, { title: true, date: true, summary: true, body: true }), /unavailable page/i);
});

// A redirect to the site's sign-in form is an error page too: the form's length and density pass the
// body checks, and a source that builds arxiv.org URLs once stored HuggingFace's login page as the
// article body (its navigation changed between fetches, so it became 26 revisions of a title "220").
test("a redirect to a sign-in form cannot become the body", async () => {
  // Without the redirect check this page is accepted: it is long enough and reads like an article.
  assert.ok(readable(signInPage, `${base}/login`), "the sign-in form passes the body checks — that is the trap");
  assert.equal(await extractFromUrl(`${base}/redirect`, `article:${T}:signin`, {}, { paidFallback: false }), null);
  // An article that merely mentions signing in and passwords is still an article.
  const got = await extractFromUrl(`${base}/article`, `article:${T}:autofill`, {}, { paidFallback: false });
  assert.ok(got?.text.includes("password managers"), "text about sign-in forms is not a sign-in redirect");
  // A page that is itself on such a path and only gains a trailing slash was not sent to sign in.
  const registry = await extractFromUrl(`${base}/brand/register`, `article:${T}:registry`, {}, { paidFallback: false });
  assert.ok(registry?.text.includes("real report"), "a redirect between two addresses of the same page is no sign-in redirect");
  // A listing's detail read is the other way in: the sign-in form supplies no title, date, summary or body.
  const source = { id: sourceId, config: { url: `${base}/listing`, parseMode: "html" } } as never;
  await assert.rejects(fetchDetail(`${base}/redirect`, source, { title: true, date: true, summary: true, body: true }), /unavailable page/i);
});

// A listing's navigation links to the site's sign-in and registration pages; they are not posts.
test("a listing's sign-in links are not articles", async () => {
  const source = { id: sourceId, config: { url: `${base}/listing`, parseMode: "html", itemSelector: "a[href]", linkSelector: "a[href]" } } as never;
  const candidates = await fetchWebList(source);
  assert.deepEqual(candidates.map((c) => c.url).sort(), [`${base}/article`]);
});

// Devise answers /users/sign_in and WordPress /wp-login.php: real sign-in forms that were not on the path
// list, so a redirect to one passed the length test and became the body (KKKKhazix/AIHOT#275).
test("the sign-in paths common sites use are sign-in paths; pages that only carry an auth word are not", () => {
  for (const path of ["/users/sign_in", "/users/sign_up", "/wp-login.php", "/member/login.php", "/en/register.html", "/login"]) {
    assert.equal(isSignInUrl(`https://x.com${path}`), true, path);
  }
  assert.equal(isSignInRedirect("https://x.com/post/1", "https://x.com/users/sign_in"), true);
  assert.equal(isSignInRedirect("https://x.com/post/1", "https://x.com/wp-login.php?redirect_to=https%3A%2F%2Fx.com%2Fpost%2F1"), true);
  assert.equal(isSignInRedirect("https://x.com/post/1", "https://x.com/member/login.php"), true);
  for (const path of ["/authorized-retailer", "/authors", "/sso-products", "/login.company"]) assert.equal(isSignInUrl(`https://x.com${path}`), false, path);
  assert.equal(isSignInRedirect("https://x.com/users/sign_in", "https://x.com/users/sign_in/"), false);
});


test("a rendered article uses only its host's extra chrome selector and keeps the article's sections and photo", async () => {
  const edition = DEPLOYMENT as { renderedArticleRemoveSelectors?: Record<string, string> };
  const previous = edition.renderedArticleRemoveSelectors;
  try {
    const url = `${base}/${T}/split-article`;
    const subject = `probe:${T}:split-article`;
    edition.renderedArticleRemoveSelectors = { "other.example": ".reader-chrome" };
    const unmatched = await extractFromUrl(url, subject);
    assert.match(unmatched!.text, /Prev story/, "another host's rule does not apply");
    edition.renderedArticleRemoveSelectors = { "127.0.0.1": ".reader-chrome" };
    const got = await extractFromUrl(url, subject);
    assert.equal(got?.via, "jina");
    assert.match(got!.text, /The opening paragraph/);
    assert.match(got!.text, /The ending paragraph/);
    assert.match(got!.text, /Lead photo credit/);
    assert.match(got!.html, /photo\.jpg/);
    assert.doesNotMatch(got!.text, /Publisher headline|Skip to content|Text settings|Advertisement|Log in|Prev story/);
  } finally {
    edition.renderedArticleRemoveSelectors = previous;
  }
});

test("HTTP 410 skips paid Jina fallback, and repeated distinct-URL Jina failures within 30m trip a per-host circuit breaker without in-flight resets", async (t) => {
  resetJinaFallbackCircuit();
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  try {
    const before410 = readerHits;
    assert.equal(await extractFromUrl(`${base}/gone-410`, `article:${T}:gone-410`), null);
    assert.equal(readerHits, before410, "410 Gone never falls through to paid Jina");

    // Failures at 0m, 25m and 50m never have 3 distinct URLs inside any 30m window, so the host stays closed.
    const beforeWindow = readerHits;
    assert.equal(await extractFromUrl(`${base}/${T}/win-1/missing`, `article:${T}:win-1`), null);
    t.mock.timers.setTime(start + 25 * 60_000);
    assert.equal(await extractFromUrl(`${base}/${T}/win-2/missing`, `article:${T}:win-2`), null);
    t.mock.timers.setTime(start + 50 * 60_000);
    assert.equal(await extractFromUrl(`${base}/${T}/win-3/missing`, `article:${T}:win-3`), null);
    assert.equal(readerHits, beforeWindow + 3);

    // Retrying the same failing URL 3 times (reusing its receipt) does not count as extra distinct URLs.
    for (let i = 0; i < 3; i++) {
      assert.equal(await extractFromUrl(`${base}/${T}/win-3/missing`, `article:${T}:win-3`), null);
    }
    assert.equal(readerHits, beforeWindow + 3, "retrying one failing URL reuses its receipt");

    // One more distinct failing URL at 50m (win-2 @ 25m + win-3 @ 50m + win-4 @ 50m = 3 within 30m) trips the circuit.
    // Run two concurrent requests to verify an in-flight failure never clears an already-open cooldown.
    await Promise.all([
      extractFromUrl(`${base}/${T}/win-4/missing`, `article:${T}:win-4`),
      extractFromUrl(`${base}/${T}/win-5/missing`, `article:${T}:win-5`),
    ]);
    const hitsAtTrip = readerHits;
    assert.equal(await extractFromUrl(`${base}/${T}/win-6/missing`, `article:${T}:win-6`), null);
    assert.equal(readerHits, hitsAtTrip, "open circuit stays open after concurrent in-flight failure and skips paid Jina");

    // Another hostname stays unaffected while 127.0.0.1 is cooling down.
    const altBase = base.replace("127.0.0.1", "localhost");
    const other = await extractFromUrl(`${altBase}/${T}/valid`, `article:${T}:circuit-other`);
    assert.equal(other?.via, "jina");
    assert.equal(readerHits, hitsAtTrip + 1);
  } finally {
    t.mock.timers.reset();
    resetJinaFallbackCircuit();
  }
});

test("extractFromUrl reads article pages as HTML, web-list negotiates Markdown, both follow alternate MD, extract Next.js RSC, and reject fake-200 CAPTCHA without calling Jina", async () => {
  // 1. An article page is asked for as HTML, so a server that converts whole pages to Markdown on request
  // still gives the page's own article, date and images, not its YAML metadata and menus.
  const nativeMd = await extractFromUrl(`${base}/native-md`, `article:${T}:native-md`, {}, { paidFallback: false });
  assert.ok(nativeMd);
  assert.equal(nativeMd.via, "readability");
  assert.doesNotMatch(nativeMd.text, /title:|instructions|Skip to content|Pricing/);
  assert.equal(nativeMd.publicationTime, "2026-12-03T08:00:00.000Z");
  assert.equal(nativeMd.images.length, 1);
  assert.equal(nativeMd.images[0]!.url, `${base}/chart.png`);

  // 1b. A URL that is a Markdown file still renders via markdownBody (never wrapped in <pre>), without its YAML metadata.
  const mdFile = await extractFromUrl(`${base}/front-matter.md`, `article:${T}:front-matter`, {}, { paidFallback: false });
  assert.ok(mdFile);
  assert.equal(mdFile.via, "markdown");
  assert.doesNotMatch(mdFile.html, /^<pre>|<hr|title:|instructions|generated/);
  assert.match(mdFile.html, /<h2>Front Matter Story<\/h2>/);
  // An article that opens with a rule, a note and a code block keeps them: they are not YAML metadata.
  const ruled = await extractFromUrl(`${base}/ruled-intro.md`, `article:${T}:ruled-intro`, {}, { paidFallback: false });
  assert.ok(ruled);
  assert.match(ruled.text, /this post was updated on Friday/);
  assert.match(ruled.text, /npm install/);

  // 2. HTML declaring <link rel="alternate" type="text/markdown"> fetches the Markdown body while keeping HTML publication date.
  const altMd = await extractFromUrl(`${base}/alt-md-page`, `article:${T}:alt-md`, {}, { paidFallback: false });
  assert.ok(altMd);
  assert.equal(altMd.via, "markdown");
  assert.match(altMd.html, /<h2>Alternate Markdown Story<\/h2>/);
  assert.equal(altMd.publicationTime, "2026-12-01T08:00:00.000Z");

  // 3. Next.js App Router Flight payload (self.__next_f.push) is extracted when Readability finds an empty DOM shell.
  const rsc = await extractFromUrl(`${base}/rsc-page`, `article:${T}:rsc`, {}, { paidFallback: false });
  assert.ok(rsc);
  assert.match(rsc.text, /RSC Launch Report/);
  assert.equal(rsc.publicationTime, "2026-12-02T09:00:00.000Z");

  // 4. Fake-200 CAPTCHA wall, blocked alternate MD (markdown CAPTCHA, login redirect, HTML CAPTCHA, HTTP 451), CDN tail-title challenge, and Access Denied geo-block never fall through to paid Jina.
  const beforeCaptcha = readerHits;
  assert.equal(await extractFromUrl(`${base}/fake-200-captcha`, `article:${T}:captcha`), null);
  assert.equal(await extractFromUrl(`${base}/alt-md-blocked`, `article:${T}:alt-md-blocked`), null);
  assert.equal(await extractFromUrl(`${base}/alt-md-login`, `article:${T}:alt-md-login`), null);
  assert.equal(await extractFromUrl(`${base}/alt-md-html-captcha`, `article:${T}:alt-md-html-captcha`), null);
  assert.equal(await extractFromUrl(`${base}/alt-md-451`, `article:${T}:alt-md-451`), null);
  assert.equal(await extractFromUrl(`${base}/cdn-tail-captcha`, `article:${T}:cdn-tail`), null);
  assert.equal(await extractFromUrl(`${base}/access-denied-geoblock`, `article:${T}:access-geo`), null);
  assert.equal(readerHits, beforeCaptcha, "direct/alternate fake-200 CAPTCHA, login redirect, and geo-block never trigger paid Jina bypass");

  // 5. web-list negotiates Markdown when parseMode is markdown, rejects fake-200 CAPTCHA, and falls back to alternate MD/RSC in fetchDetail.
  const mdSource = { id: sourceId, config: { url: `${base}/md-listing`, parseMode: "markdown" } } as never;
  const listed = await fetchWebList(mdSource);
  assert.deepEqual(listed.map((c) => c.url), [`${base}/native-md`]);

  const captchaSource = { id: sourceId, config: { url: `${base}/fake-200-captcha`, parseMode: "html" } } as never;
  await assert.rejects(fetchWebList(captchaSource), /unavailable page/i);
  await assert.rejects(fetchDetail(`${base}/fake-200-captcha`, captchaSource, { title: true, date: false, summary: false, body: true }), /unavailable page/i);

  const detailAlt = await fetchDetail(`${base}/alt-md-page`, mdSource, { title: false, date: true, summary: false, body: true });
  assert.equal(detailAlt.body?.via, "markdown");
  assert.equal(detailAlt.publicationTime, "2026-12-01T08:00:00.000Z");

  const detailRsc = await fetchDetail(`${base}/rsc-page`, mdSource, { title: false, date: true, summary: false, body: true });
  assert.match(detailRsc.body?.text ?? "", /RSC Launch Report/);
});

test("RSC extractor rejects non-prose Flight T payloads (SVG/JS/CSS/Tailwind/JSON-LD) and block detector never false-positives on news prose or Turnstile blog footers", async () => {
  // 1. Flight T chunks containing SVG paths, inline JS/MDX, CSS, Tailwind, or JSON-LD never become article bodies.
  assert.equal(await extractFromUrl(`${base}/rsc-svg`, `article:${T}:rsc-svg`, {}, { paidFallback: false }), null);
  assert.equal(await extractFromUrl(`${base}/rsc-js-css-json`, `article:${T}:rsc-assets`, {}, { paidFallback: false }), null);

  // 2. Short news reports discussing Cloudflare Turnstile (HTML & Markdown) or regional geo-blocks extract normally.
  const turnstileHtml = await extractFromUrl(`${base}/news-turnstile-html`, `article:${T}:news-turnstile-html`, {}, { paidFallback: false });
  assert.ok(turnstileHtml && turnstileHtml.text.includes("Turnstile telemetry"));

  const turnstileMd = await extractFromUrl(`${base}/news-turnstile-md`, `article:${T}:news-turnstile-md`, {}, { paidFallback: false });
  assert.ok(turnstileMd && turnstileMd.via === "markdown" && turnstileMd.text.includes("Turnstile deployment"));

  const geoNews = await extractFromUrl(`${base}/news-geoblock-html`, `article:${T}:news-geoblock`, {}, { paidFallback: false });
  assert.ok(geoNews && geoNews.text.includes("geo-blocked"));

  // 3. Minimal blog listing pages (both <article> cards and <ul><li> ~600-char list) with embedded Turnstile footer list normally.
  const footerSource = { id: sourceId, config: { url: `${base}/listing-turnstile-footer`, parseMode: "html" } } as never;
  const listed = await fetchWebList(footerSource);
  assert.deepEqual(listed.map((c) => c.url), [`${base}/article`, `${base}/native-md`]);

  const ulSource = { id: sourceId, config: { url: `${base}/listing-turnstile-ul`, parseMode: "html" } } as never;
  const listedUl = await fetchWebList(ulSource);
  assert.deepEqual(listedUl.map((c) => c.url), [`${base}/article`, `${base}/native-md`]);
});
