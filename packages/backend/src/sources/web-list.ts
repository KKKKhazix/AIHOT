// Web list pages: HTML with selectors, Markdown through Jina Reader, and dated changelog sections.
import * as cheerio from "cheerio";
import { marked } from "marked";
import { guardedFetch, languageHeaders, requireOk } from "../lib/http-fetch.ts";
import { contentDocument, UnavailablePageError } from "../lib/page-content.ts";
import { fetchConditionalListing, fetchListing, type ListingRead, type ListingValidator } from "./listing-fetch.ts";
import { identityKeyForUrl, normalizeUrl } from "../lib/url.ts";
import { collapseWhitespace, stripTags } from "../lib/text.ts";
import { isSignInRedirect, isSignInUrl, pagePublicationDate, pageRules, readableDocument, type ExtractedBody } from "../content/readable.ts";
import { sanitizeBody } from "../content/sanitize.ts";
import { articleCover } from "../content/cover.ts";
import {
  detectBlockedBody, extractMarkdownBody, extractRscBody, fetchAlternateMarkdown, htmlPageMeta,
} from "../content/web-page.ts";
import { JINA_PREFIX, jinaRead } from "../providers/jina.ts";
import { articleUtcOffset, readPublicationDate, readRelativeDate, type PublicationDate } from "./dates.ts";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";


/** A date rule names one element; unrelated tooltips must not hide its visible publication date. */
function dateFromElement(datetime: string | null | undefined, content: string | null | undefined, title: string | null | undefined, text: string, utcOffset?: string): PublicationDate {
  for (const value of [datetime, content, title, text]) {
    const date = readPublicationDate(value, utcOffset);
    if (date.publishedAt) return date;
  }
  return readRelativeDate(text, new Date(), utcOffset);
}

/** Prefix rules ignore the scheme: a Jina listing of an http:// address links its posts over http. */
const overHttps = (url: string) => url.replace(/^http:\/\//i, "https://");

export function allowed(url: string, source: SourceRow): boolean {
  const allow: string[] = (source.config.allowUrlPrefixes ?? []).map(overHttps);
  const deny: string[] = (source.config.denyUrlPrefixes ?? []).map(overHttps);
  const target = overHttps(url);
  if (deny.some((p) => target.startsWith(p))) return false;
  return allow.length === 0 || allow.some((p) => target.startsWith(p));
}

/** Query keys that page or filter a listing. Other keys name a post (WordPress /?p=123). */
const LISTING_PARAMS = /^(page|paged|cat|category|categories|tag|tags|label|labels|author|authors)$/i;

/** A link back to the listing page itself (skip links, in-page anchors such as #paper, #blog, ?page=2). */
function listingItself(url: string, listing: string): boolean {
  const bare = (s: string) => {
    const x = new URL(s);
    const query = new URL(normalizeUrl(s) ?? s).searchParams;
    for (const key of [...query.keys()]) if (LISTING_PARAMS.test(key)) query.delete(key);
    return `${x.host}${x.pathname.replace(/\/$/, "")}?${query}`;
  };
  return bare(url) === bare(listing);
}

/**
 * Navigation a listing links to but that is no post: the listing itself, sign-in and registration
 * pages, year archives, and taxonomy, author and pagination pages.
 */
function navigationLink(url: string, listing: string): boolean {
  if (listingItself(url, listing) || isSignInUrl(url)) return true;
  const u = new URL(url);
  return /\/(label|labels|tag|tags|category|categories|author|authors|page)(\/|$)/i.test(u.pathname) || /\/(19|20)\d{2}(\/\d{1,2})?\/?$/.test(u.pathname);
}

/** Absolute http(s) URL; a link to the listing's own https site keeps https. */
function absolute(href: string | undefined, base: string): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const b = new URL(base);
    if (u.protocol === "http:" && b.protocol === "https:" && u.host === b.host) u.protocol = "https:";
    return u.toString();
  } catch {
    return null;
  }
}

async function fetchListingText(source: SourceRow, opts: { force?: boolean } = {}): Promise<{ text: string; document?: ReturnType<typeof contentDocument>; viaJina: boolean; base: string; validator: ListingValidator | null; notModified: boolean }> {
  const url = String(source.config.url ?? "");
  if (!url) throw new FetchError("url missing");
  if (url.startsWith(JINA_PREFIX)) {
    const target = url.slice(JINA_PREFIX.length);
    // A listing parsed with selectors asks Jina for the rendered HTML (a site our resolver cannot reach
    // still gets its dates and titles from the markup); otherwise Jina's Markdown.
    const format = source.config.parseMode === "html" ? "html" : undefined;
    const page = await jinaRead(target, { purpose: "source_listing", subject: `source:${source.id}`, cacheToleranceSeconds: source.config.cacheToleranceSeconds, format, removeSelector: "script,style,svg", perRead: true });
    return { text: page.markdown, viaJina: true, base: source.config.baseUrl ?? target, validator: null, notModified: false };
  }
  const wantsMarkdown = source.config.parseMode === "markdown" || source.config.parseMode === "markdown_changelog";
  const plain = {
    accept: wantsMarkdown
      ? "text/markdown, text/plain;q=0.9, text/html;q=0.8, */*;q=0.5"
      : "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
    ...languageHeaders(source.config.acceptLanguage),
  };
  // The MiMo homepage's validators only cover the shell. Its blog list lives in a separate script.
  const { res, validator, notModified } = source.config.adapter === "mimo_home"
    ? { res: await fetchListing(url, { headers: plain, timeoutMs: 25_000 }), validator: null, notModified: false }
    : await fetchConditionalListing(url, source, plain, { force: opts.force, cursorKey: "listing", timeoutMs: 25_000 });
  if (notModified) return { text: "", viaJina: false, base: source.config.baseUrl ?? res.url, validator, notModified: true };
  requireOk(res);
  const text = res.text();
  const contentType = res.headers.get("content-type") ?? "";
  const blocked = detectBlockedBody(text, contentType, url, res.url || url, res.status);
  if (blocked) throw new UnavailablePageError(blocked.reason);
  const document = contentDocument(text);
  return { text, document, viaJina: false, base: source.config.baseUrl ?? res.url, validator, notModified: false };
}

/** A listing title that is no headline: a label that swallowed its summary, or a call to action. */
export const isCallToActionTitle = (title: string) => /^(read more|read the blog|learn more|continue reading|more|阅读全文|阅读更多|查看详情|了解更多)$/i.test(title.trim());
export const needsTitle = (title: string) => title.length > 100 || isCallToActionTitle(title);

/** Image destinations may contain balanced parentheses, including inside a linked card. */
function withoutImages(md: string): string {
  let text = "", copiedAt = 0;
  for (const match of md.matchAll(/!\[[^\]]*\]\(/g)) {
    if (match.index < copiedAt) continue;
    let depth = 1, end = match.index + match[0].length;
    for (; end < md.length && depth; end++) {
      if (md[end] === "\\") end++;
      else if (md[end] === "(") depth++;
      else if (md[end] === ")") depth--;
    }
    if (depth) continue;
    text += md.slice(copiedAt, match.index);
    copiedAt = end;
  }
  return text + md.slice(copiedAt);
}

export function fromMarkdown(md: string, base: string, source: SourceRow): Candidate[] {
  const seen = new Map<string, Candidate>();
  const out: Candidate[] = [];
  const listing = String(source.config.url ?? base).replace(JINA_PREFIX, "");
  // Card links wrap an image and the text, [![alt](img) ##### Title …](url "Title"): images go first so the
  // link text is plain; a bare image link is then left without a title and skipped, as are nav-length labels.
  const text = withoutImages(md);
  // Listings whose teasers link other articles in their prose ("capping a [chaotic three weeks](…)")
  // take only links that begin their line, after heading, list, quote or emphasis marks and image links.
  const startsLine = (at: number) =>
    /^[\s>#*+_|-]*(?:\d+[.)]\s*)?[\s*_]*$/.test(text.slice(text.lastIndexOf("\n", at - 1) + 1, at).replace(/\[\]\([^)]*\)/g, ""));
  for (const m of text.matchAll(/\[([^\]]{6,1000})\]\((https?:\/\/[^)\s]+|\/[^)\s]*)(?:\s+"([^"]*)")?\)/g)) {
    const url = absolute(m[2], base);
    if (!url || !allowed(url, source)) continue;
    const section = source.config.preserveUrlFragment === true && new URL(url).hash.length > 1 && listingItself(url, listing);
    if (!section && navigationLink(url, listing)) continue;
    if (source.config.linksStartLine === true && !startsLine(m.index!)) continue;
    const label = collapseWhitespace(m[1]!.replace(/[*_`#]/g, ""));
    // A title attribute the card text already contains is the clean title, without dates and blurbs.
    const attr = collapseWhitespace(m[3] ?? "");
    const title = attr.length >= 6 && label.includes(attr) ? attr : label;
    if (title.length < 6) continue;
    const previous = seen.get(url);
    if (previous) {
      if (needsTitle(previous.title) && !needsTitle(title)) previous.title = title;
      continue;
    }
    const candidate = { url, title };
    seen.set(url, candidate);
    out.push(candidate);
  }
  return out;
}

export function fromHtml(html: string, base: string, source: SourceRow, document = contentDocument(html)): Candidate[] {
  const c = source.config;
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const listing = String(c.url ?? base).replace(JINA_PREFIX, "");
  const datePattern = c.publishedAtRegex ? new RegExp(c.publishedAtRegex) : null;
  for (const el of document.querySelectorAll(c.itemSelector ?? "a[href]")) {
    const selector = c.linkSelector ?? "a[href]";
    const link = el.matches(selector) ? el : el.querySelector(selector);
    const url = absolute(link?.getAttribute("href") ?? undefined, base);
    if (!url || seen.has(url) || !allowed(url, source) || isSignInUrl(url)) continue;
    if (!c.preserveUrlFragment && listingItself(url, listing)) continue;
    const heading = c.titleSelector ? (el.matches(c.titleSelector) ? el : el.querySelector(c.titleSelector)) : link;
    const title = collapseWhitespace(heading?.textContent || link?.getAttribute("title") || "");
    if (!title) continue;
    let date: PublicationDate = { publishedAt: null, publicationTime: null };
    if (c.publishedAtSelector) {
      const d = el.querySelector(c.publishedAtSelector);
      date = dateFromElement(d?.getAttribute("datetime"), d?.getAttribute("content"), d?.getAttribute("title"), d?.textContent ?? "", c.publishedAtUtcOffset);
    }
    if (!date.publishedAt && datePattern) {
      date = readPublicationDate(datePattern.exec(el.outerHTML)?.[1], c.publishedAtUtcOffset);
    }
    seen.add(url);
    out.push({ url, title, ...date });
  }
  return out;
}

/** A changelog heading that is only a date, bare or after a short label: "时间: 2026-09-10", "时间：2024-05-17". */
const DATE_HEADING = /^(?:[^\d:：]{1,12}[:：])?\s*(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/;

/** The day a date heading names, at midnight in the source's offset (Date.parse would read "时间: …" in the host's zone). */
function headingDate(title: string, utcOffset = "+08:00"): PublicationDate | undefined {
  const m = DATE_HEADING.exec(title);
  if (!m) return undefined;
  return readPublicationDate(`${m[1]}/${m[2]}/${m[3]}`, utcOffset);
}

/** Intercom renders each date heading and paragraph in sibling blocks, with persistent heading IDs. */
function fromIntercomChangelog(html: string, base: string, source: SourceRow): Candidate[] {
  const $ = cheerio.load(html);
  const out: Candidate[] = [];
  $("article .intercom-interblocks-subheading3:has(h3[id]), article .intercom-interblocks-subheading:has(h2[id])").each((_i, node) => {
    const block = $(node);
    const heading = block.find("h2[id], h3[id]").first();
    const date = readPublicationDate(heading.text(), source.config.publishedAtUtcOffset ?? "+00:00");
    if (!date.publishedAt) return;
    const parts: string[] = [];
    const titles: string[] = [];
    let next = block.next();
    while (next.length && !next.find("h2, h3").length) {
      parts.push($.html(next));
      const paragraph = next.find("p").first();
      const text = collapseWhitespace(paragraph.text());
      if (text && paragraph.children().length === 1 && paragraph.children().first().is("b, strong") && text === collapseWhitespace(paragraph.children().first().text())) titles.push(text);
      next = next.next();
    }
    const bodyHtml = sanitizeBody(parts.join(""), base);
    const bodyText = stripTags(bodyHtml);
    if (!bodyText.trim()) return;
    const url = new URL(base);
    url.hash = heading.attr("id")!;
    if (!allowed(url.toString(), source)) return;
    out.push({
      url: url.toString(), identityKey: identityKeyForUrl(url.toString(), { keepFragment: true })!,
      title: titles.join(" · ") || collapseWhitespace(heading.text()), ...date,
      bodyHtml, bodyText, bodyStatus: "ok",
    });
  });
  return out;
}

function fromDocusaurusChangelog(html: string, base: string, source: SourceRow): Candidate[] {
  const $ = cheerio.load(html);
  const out: Candidate[] = [];
  const offset = source.config.publishedAtUtcOffset;
  // A date heading is no update itself: it dates the updates under it, up to the next h2.
  let sectionDate: PublicationDate | null = null;
  $("article h2[id], article h3[id], .markdown h2[id], .markdown h3[id]").each((_i, h) => {
    const head = $(h);
    const id = head.attr("id")!;
    const title = collapseWhitespace(head.text().replace(/​/g, "").replace(/#$/, ""));
    const date = headingDate(title, offset);
    if (date !== undefined) {
      sectionDate = date;
      return;
    }
    if (head.is("h2")) sectionDate = null;
    const parts: string[] = [];
    let n = head.next();
    while (n.length && !n.is("h2, h3")) {
      parts.push($.html(n));
      n = n.next();
    }
    const bodyHtml = sanitizeBody(parts.join(""), base);
    const url = `${base.replace(/#.*$/, "")}#${id}`;
    if (!allowed(url.replace(/#.*$/, ""), source)) return;
    out.push({
      url,
      identityKey: `url:${url}`,
      title,
      ...[readPublicationDate(title, offset), sectionDate, readPublicationDate(stripTags(bodyHtml).slice(0, 80), offset)].find(d => d?.publishedAt),
      bodyHtml,
      bodyText: stripTags(bodyHtml),
      bodyStatus: "ok",
    });
  });
  return out;
}

/** Markdown documentation keeps section addresses in explicit {#…} or {% id="…" %} heading annotations. */
function fromMarkdownChangelog(markdown: string, base: string, source: SourceRow): Candidate[] {
  const tokens = marked.lexer(markdown);
  const out: Candidate[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const heading = tokens[i]!;
    if (heading.type !== "heading" || heading.depth !== 2) continue;
    const anchor = /\s+\{(?:#([\w-]+)|%\s*id="([\w-]+)"\s*%)\}\s*$/.exec(heading.text);
    if (!anchor) continue;
    const title = heading.text.slice(0, anchor.index).trim();
    let end = i + 1;
    while (end < tokens.length) {
      const next = tokens[end]!;
      if (next.type === "heading" && next.depth <= 2) break;
      end++;
    }
    const url = `${base.replace(/#.*$/, "")}#${anchor[1] ?? anchor[2]}`;
    if (!allowed(url, source)) continue;
    const bodyHtml = sanitizeBody(marked.parser(tokens.slice(i + 1, end), { async: false }), base);
    out.push({ url, title, ...readPublicationDate(title, source.config.publishedAtUtcOffset), bodyHtml, bodyText: stripTags(bodyHtml), bodyStatus: "ok" });
  }
  return out;
}

async function fetchScript(url: string): Promise<string> {
  return requireOk(await guardedFetch(url, { timeoutMs: 25_000 }), url).text();
}

/** A double-quoted string literal in minified script. */
const SCRIPT_STRING = String.raw`"(?:[^"\\]|\\.)*"`;
function scriptString(literal: string): string {
  try {
    return JSON.parse(literal.replace(/\\x([0-9a-f]{2})/gi, "\\u00$1").replace(/\\'/g, "'"));
  } catch {
    return literal.slice(1, -1);
  }
}

/**
 * mimo.xiaomi.com (config.adapter "mimo_home"). The homepage's post rows navigate by script: its HTML has
 * their titles but no links, so the generic parse found only the menu (MiMo Desktop, 简体中文, #paper).
 * The rows are a prop of the homepage's own chunk, `sectionTitle:"Blog", … blogs:[{title:"…",
 * link:"/blog/…", desc:"…"}, …]`; the site's route table names the chunks of path "/" and the runtime's
 * chunk map their files, both in the scripts the homepage loads. A homepage that no longer looks like
 * this fails the fetch instead of falling back to the menu.
 */
async function fromMimoHome(html: string, base: string, source: SourceRow): Promise<Candidate[]> {
  let routeChunks: string[] = [];
  let chunkFile: ((id: string) => string | null) | null = null;
  // Entry scripts come last; the libraries loaded before them hold neither table.
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((m) => absolute(m[1], base)).filter((u) => u !== null);
  for (const src of scripts.reverse()) {
    if (routeChunks.length && chunkFile) break;
    const js = await fetchScript(src);
    const route = /\{path:"\/",[^{}]*\}/.exec(js)?.[0];
    if (route) routeChunks = [...route.matchAll(/\.e\("([^"]+)"\)/g)].map((m) => m[1]!);
    const map = /"(static\/js\/async\/)"\+\w+\+"\."\+\(?\{([^}]*)\}\)?\[\w+\]\+"\.js"/.exec(js);
    const publicPath = /\b\w+\.p="([^"]*)"/.exec(js)?.[1];
    if (map && publicPath !== undefined) {
      const names = new Map([...map[2]!.matchAll(/"?(\w+)"?:"(\w+)"/g)].map((m) => [m[1]!, m[2]!]));
      const root = new URL(publicPath, src);
      chunkFile = (id) => (names.has(id) ? new URL(`${map[1]}${id}.${names.get(id)}.js`, root).toString() : null);
    }
  }
  if (!routeChunks.length || !chunkFile) throw new FetchError("mimo_home: no route table or chunk map in the homepage scripts");
  const listing = String(source.config.url ?? base);
  // The page's own chunk is the last one its route loads.
  for (const id of routeChunks.reverse()) {
    const file = chunkFile(id);
    if (!file) continue;
    const js = await fetchScript(file);
    const at = js.indexOf('sectionTitle:"Blog"');
    if (at < 0) continue;
    const next = js.indexOf("sectionTitle:", at + 1);
    const section = js.slice(at, next < 0 ? undefined : next);
    const out: Candidate[] = [];
    for (const [row] of section.matchAll(new RegExp(String.raw`\{(?:[^{}"]|${SCRIPT_STRING})*\}`, "g"))) {
      const field = (name: string) => {
        const m = new RegExp(String.raw`\b${name}:(${SCRIPT_STRING})`).exec(row);
        return m ? collapseWhitespace(scriptString(m[1]!)) : "";
      };
      const url = absolute(field("link"), base);
      const title = field("title");
      if (!url || !title || out.some((c) => c.url === url) || !allowed(url, source) || listingItself(url, listing)) continue;
      const desc = field("desc");
      out.push({ url, title, excerpt: desc && desc !== title ? desc : null });
    }
    return out;
  }
  throw new FetchError("mimo_home: no Blog list in the homepage's chunks");
}

export async function readWebList(source: SourceRow, opts: { force?: boolean } = {}): Promise<ListingRead> {
  const { text, document, viaJina, base, validator, notModified } = await fetchListingText(source, opts);
  if (notModified) return { candidates: [], validator, notModified: true };
  const mode = source.config.adapter === "mimo_home" ? "mimo_home" : source.config.parseMode ?? (viaJina ? "markdown" : "html");
  let out: Candidate[];
  if (mode === "mimo_home") out = await fromMimoHome(text, base, source);
  else if (mode === "markdown") out = fromMarkdown(text, base, source);
  else if (mode === "docusaurus_changelog") out = fromDocusaurusChangelog(text, base, source);
  else if (mode === "markdown_changelog") out = fromMarkdownChangelog(text, base, source);
  else if (mode === "intercom_changelog") out = fromIntercomChangelog(text, base, source);
  else out = fromHtml(text, base, source, document);
  if (out.length === 0) throw new FetchError(`no items matched (${mode})`);
  return { candidates: out, validator, notModified: false };
}

export async function fetchWebList(source: SourceRow): Promise<Candidate[]> {
  return (await readWebList(source, { force: true })).candidates;
}

export interface DetailNeed {
  date: boolean;
  title: boolean;
  summary: boolean;
  /** Reuse HTML already needed for metadata; never fetch a page just for this hint. */
  body?: boolean;
}

/** Which detail rules read a paid Jina rendering rather than the source HTML. */
export function jinaDetailFields(source: SourceRow) {
  const listing = String(source.config.url ?? "").startsWith(JINA_PREFIX);
  const detail = source.config.detail;
  return { date: listing && !!detail?.publishedAtRegex, title: listing && !!detail?.titleRegex };
}

/**
 * What a listing's detail pages add (config.detail): the date, title and summary its rules find. Each
 * rule reads the rendering it was written for. For a listing read through Jina, regexes match Jina's
 * text ("Published Time: …", "# Heading"), so that paid rendering is bought only when such a rule is
 * needed; selectors and page metadata read the page's own HTML.
 */
export async function fetchDetail(url: string, source: SourceRow, need: DetailNeed): Promise<PublicationDate & { title: string | null; summary: string | null; body: ExtractedBody | null }> {
  const d = source.config.detail ?? {};
  const offset = articleUtcOffset(source.config);
  const fields = jinaDetailFields(source);
  const dateInJina = need.date && fields.date;
  const titleInJina = need.title && fields.title;
  const jina = dateInJina || titleInJina ? (await jinaRead(url, { purpose: "source_detail", subject: `source:${source.id}` })).raw : null;
  let html: string | null = null;
  let page: { document: ReturnType<typeof contentDocument>; url: string; whole: boolean } | null = null;
  if ((need.date && !dateInJina) || (need.title && !titleInJina) || need.summary) {
    // The rules read a page's head and byline. A page past the size limit (a long paper with inline
    // figures) is read up to it rather than failing on every run; a body cut there is not kept.
    const res = requireOk(await guardedFetch(url, { headers: languageHeaders(source.config.acceptLanguage), timeoutMs: 20_000, truncate: true }), "detail");
    // A sign-in form is no detail page: its title, date and text are not the post's.
    if (isSignInRedirect(url, res.url)) throw new UnavailablePageError("redirected to a sign-in form");
    html = res.text();
    const contentType = res.headers.get("content-type") ?? "";
    const blocked = detectBlockedBody(html, contentType, url, res.url || url, res.status, { truncated: res.truncated });
    if (blocked) throw new UnavailablePageError(blocked.reason);
    page = { document: contentDocument(html), url: res.url, whole: !res.truncated && /html/i.test(contentType) };
  }
  const document = page?.document;

  let date: PublicationDate = { publishedAt: null, publicationTime: null };
  if (need.date) {
    // The source's rule first. An authoritative rule is the only source of the date: when its byline is
    // missing, no other timestamp on the page (an update time, a related post) stands in for it.
    const dateText = dateInJina ? jina : html;
    if (document && !dateInJina && d.publishedAtSelector) {
      const el = document.querySelector(d.publishedAtSelector);
      if (el) date = dateFromElement(el.getAttribute("datetime"), el.getAttribute("content"), el.getAttribute("title"), el.textContent ?? "", offset);
    }
    if (!date.publishedAt && d.publishedAtRegex && dateText !== null) date = readPublicationDate(new RegExp(d.publishedAtRegex).exec(dateText)?.[1], offset);
    const authoritative = d.publishedAtAuthoritative === true && !!(d.publishedAtSelector || d.publishedAtRegex);
    if (!date.publishedAt && page && !authoritative) date = pagePublicationDate(page.document, offset);
  }

  let title: string | null = null;
  if (need.title) {
    const titleText = titleInJina ? jina : html;
    if (d.titleRegex && titleText !== null) title = collapseWhitespace(new RegExp(d.titleRegex, "m").exec(titleText)?.[1] ?? "") || null;
    else if (d.titleSelector && document) title = collapseWhitespace(document.querySelector(d.titleSelector)?.textContent ?? "") || null;
  }

  let summary: string | null = null;
  if (need.summary && document && d.summarySelector) {
    const el = document.querySelector(d.summarySelector);
    summary = collapseWhitespace(el?.getAttribute("content") ?? el?.textContent ?? "") || null;
  }

  // The body last, from the same document: Readability changes what it reads.
  let body: ExtractedBody | null = null;
  if (need.body && page?.whole && !d.bodyUrlSuffix) {
    const rules = pageRules(source.config);
    try {
      const alt = html ? await fetchAlternateMarkdown(html, page.url, { headers: languageHeaders(rules.acceptLanguage), timeoutMs: 20_000 }) : null;
      if (alt?.status === "ok" && !detectBlockedBody(alt.text, alt.contentType, alt.askedUrl, alt.url, 200)) {
        body = extractMarkdownBody(alt.text, alt.url, htmlPageMeta(html!, page.url, rules.utcOffset));
      }
      if (!body) body = readableDocument(page.document, page.url, rules);
      if (!body && html) body = extractRscBody(html, page.url, rules);
    } catch { /* A failed extraction must not discard the detail metadata. */ }
    // Outside it: a failure of the store while checking the cover fails the read, which is retried.
    if (body) body = { ...body, cover: await articleCover(body.cover ?? null, url, page.url, source.id) };
  }
  return { ...date, title, summary, body };
}
