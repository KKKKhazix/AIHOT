// Unified web page reading, native Markdown negotiation, Next.js RSC extraction, fake-200 block detection,
// boilerplate-stripped canonical hashing, compact line diffing, and gzipped local snapshot storage.
// Never imports paid providers so public read surfaces and free direct fetch paths stay completely decoupled.
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip as gunzipCb, gzip as gzipCb } from "node:zlib";
import { config } from "../config.ts";
import { guardedFetch, type EgressRoute, type GuardedResponse } from "../lib/http-fetch.ts";
import { sha256 } from "../lib/ids.ts";
import { assertPageContent, contentDocument, UnavailablePageError } from "../lib/page-content.ts";
import { collapseWhitespace, decodeEntities, escapeXml, htmlBlockText, stripTags } from "../lib/text.ts";
import { declaredCover, hasPicture, type Cover } from "./cover.ts";
import { markdownBody } from "./markdown.ts";
import {
  extractBodyImages, isSignInRedirect, MIN_BODY_CHARS, pagePublicationDate, settleStreamedContent,
  type ExtractedBody, type PageRules,
} from "./readable.ts";
import { sanitizeBody, trimTrailingChrome } from "./sanitize.ts";

const gzip = promisify(gzipCb);
const gunzip = promisify(gunzipCb);

export const NAVIGATION_SELECTOR = "nav,[role=navigation]";
export const CHROME_SELECTORS = [
  NAVIGATION_SELECTOR,
  '[role="banner"]',
  '[role="contentinfo"]',
  '[role="complementary"]',
  "footer",
  "aside",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  '[aria-hidden="true"]',
  "[hidden]",
  ".cookie-banner",
  "#cookie-banner",
  ".sidebar",
  ".breadcrumb",
].join(",");

/** Prefer native text/markdown when servers publish it alongside HTML. */
export const DIRECT_ACCEPT = "text/markdown, text/html;q=0.9, */*;q=0.8";
export const DIRECT_MAX_BYTES = 4 * 1024 * 1024;
export const DIRECT_TIMEOUT_MS = 20_000;
const MAX_CANONICAL_CHARS = 200_000;

/** Anchor to document start so Markdown starting with `#` or YAML frontmatter embedding HTML tags stays Markdown. */
export const HTML_DOC_PATTERN = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<(?:main|article|section|div|p|nav|header|footer|aside|table|ul|ol|h[1-6]|script)\b)/i;

const stripWww = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** Normalized hostname without leading `www.`, or null for invalid / non-HTTP(S) addresses. */
export function hostOf(url: string): string | null {
  const raw = url.trim();
  if (!raw) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:/i.test(raw)) return null;
  const parsed = URL.parse(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host ? stripWww(host) : null;
}

/** Normalized plain comparison form: strips Markdown links/emphasis, punctuation variants and spacing. */
export const normalizeComparableText = (s: string) => s
  .normalize("NFKC")
  .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
  .replace(/[￥]/g, "¥")
  .toLowerCase()
  .replace(/[\s*_`|#>~,，。.!！?？:：;；()（）[\]【】'""“”\-–—]/g, "");

/** Alternate Markdown document declared in `<link rel="alternate" type="text/markdown" href="...">`, on the same host. */
export function markdownAlternateUrl(html: string, baseUrl: string): string | null {
  if (!/text\/markdown/i.test(html)) return null;
  const base = URL.parse(baseUrl);
  if (!base || (base.protocol !== "https:" && base.protocol !== "http:")) return null;
  for (const tag of html.matchAll(/<link\b([^>]*?)\/?>/gi)) {
    const attrs = new Map<string, string>();
    for (const a of tag[1]!.matchAll(/([a-z][a-z0-9:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)) {
      attrs.set(a[1]!.toLowerCase(), a[2] ?? a[3] ?? a[4] ?? "");
    }
    const rel = attrs.get("rel")?.toLowerCase().split(/\s+/) ?? [];
    const type = attrs.get("type")?.split(";")[0]?.trim().toLowerCase();
    const href = attrs.get("href")?.replace(/&amp;/gi, "&").trim();
    if (!rel.includes("alternate") || type !== "text/markdown" || !href) continue;
    const alt = URL.parse(href, base);
    if (!alt || alt.username || alt.password) continue;
    if (alt.protocol !== "https:" && !(alt.protocol === "http:" && base.protocol === "http:")) continue;
    if (stripWww(alt.hostname) !== stripWww(base.hostname) || alt.port !== base.port) continue;
    if (alt.href === base.href) continue;
    return alt.href;
  }
  return null;
}

export type AlternateMarkdownResult =
  | { status: "ok"; text: string; contentType: string; url: string; askedUrl: string }
  | { status: "blocked"; blocked: BlockedOrErrorResult };

/**
 * Fetches a same-host `<link rel="alternate" type="text/markdown">` document when present.
 * Preserves hard access blocks (HTTP 401/451, login redirects, fake-200 HTML/Markdown CAPTCHA/geo walls)
 * so callers can skip paid Jina fallback instead of treating a blocked alternate as missing.
 */
export async function fetchAlternateMarkdown(
  html: string,
  baseUrl: string,
  opts: { timeoutMs?: number; maxBytes?: number; route?: EgressRoute; headers?: Record<string, string>; extraDetector?: ExtraBlockDetector } = {},
): Promise<AlternateMarkdownResult | null> {
  const alt = markdownAlternateUrl(html, baseUrl);
  if (!alt) return null;
  try {
    const md = await guardedFetch(alt, {
      headers: { ...(opts.headers ?? {}), accept: "text/markdown, text/plain;q=0.9, */*;q=0.5" },
      timeoutMs: opts.timeoutMs ?? DIRECT_TIMEOUT_MS,
      maxBytes: opts.maxBytes ?? DIRECT_MAX_BYTES,
      redirectPolicy: "same-origin",
      ...(opts.route ? { route: opts.route } : {}),
    });
    if (md.status !== 200) {
      const failure = classifyHttpFailure(md, alt, opts);
      if (failure.status === "blocked" && (failure.blockKind === "captcha" || failure.blockKind === "login_redirect" || failure.blockKind === "geo_block")) {
        return { status: "blocked", blocked: failure };
      }
      return null;
    }
    const mdType = (md.headers.get("content-type") ?? "").toLowerCase();
    const mdText = md.text();
    const landed = md.url || alt;
    const blocked = detectBlockedBody(mdText, mdType, alt, landed, md.status, opts);
    if (blocked && blocked.status === "blocked" && (blocked.blockKind === "captcha" || blocked.blockKind === "login_redirect" || blocked.blockKind === "geo_block")) {
      return { status: "blocked", blocked };
    }
    if (mdText.trim() && !mdType.includes("text/html") && !/^\s*<(?:!doctype\s+html|html\b)/i.test(mdText)) {
      return { status: "ok", text: mdText, contentType: mdType || "text/markdown", url: landed, askedUrl: alt };
    }
  } catch {
    // Alternate markdown unavailable; caller retains the HTML already fetched.
  }
  return null;
}

// Next.js Flight `T` chunks carry arbitrary large string props — not only article prose,
// but also SVG path `d` attributes, inline scripts/analytics, CSS/`@font-face`/Tailwind rules,
// and JSON-LD blocks. Filter non-prose payloads at chunk level before joining.
const RSC_NON_PROSE_PREFIX = /^(?:data:|<\?xml\b|<svg\b|["']use strict["']\s*;?|[!(]?\s*(?:async\s+)?function\b|\(\s*(?:[^()]{0,120})?\)\s*=>|(?:window|globalThis|document|self)\.[A-Za-z_$]|(?:var|let|const)(?:\s+[A-Za-z_$][\w$]*\s*=|\s*[{[])|(?:import|export)\s+(?:default\b|const\b|let\b|var\b|function\b|class\b|type\b|\{|\[|\*)|@(?:font-face|media|keyframes|supports|layer|import|charset)\b|:root\b|(?:polygon|path|linear-gradient|radial-gradient)\()/i;
const RSC_SVG_PATH_START = /^[Mm]\s*-?(?:\d+\.?\d*|\.\d+)(?:[\s,]+-?(?:\d+\.?\d*|\.\d+))*/;
const RSC_CSS_DECLARATION = /(?:^|[{;\s])(?:--[a-z0-9-]+|font-family|font-weight|font-size|background(?:-color|-image)?|display|position|margin|padding|border(?:-radius)?|z-index|grid-template|flex-direction|color|opacity|transform|transition)\s*:/gi;
const RSC_JS_RUNTIME = /\b(?:Object\.defineProperty|requestAnimationFrame|addEventListener|querySelector(?:All)?|localStorage|sessionStorage|documentElement|matchMedia|dataLayer|window\.\w+|document\.\w+)\b/;
const RSC_CODE_BODY_PREFIX = /^(?:def\s+\w+\s*\(|class\s+\w+[\s(:{]|import\s+[\w{*]|\s*from\s+[\w.]+\s+import\b|#include\b|package\s+\w+|func\s+\w+\s*\(|(?:public|private|protected)\s+(?:class|static|void)\b|SELECT\s+.+\s+FROM\b)/i;

function isNonProseRscChunk(raw: string): boolean {
  const s = raw.trim();
  if (!s) return true;
  if (RSC_NON_PROSE_PREFIX.test(s)) return true;

  // SVG path `d` coordinate payloads (e.g. "m.875 157.2-.806-.592...").
  if (RSC_SVG_PATH_START.test(s)) {
    const nonPath = s.replace(/[MmLlHhVvCcSsQqTtAaZz0-9.,+\-\s]/g, "");
    if (nonPath.length <= s.length * 0.05) return true;
  }

  // JSON / JSON-LD objects and arrays.
  if ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"))) {
    if (s.includes('"@context"') || s.includes('"@type"')) return true;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object") return true;
    } catch { /* not valid JSON */ }
  }

  // Inline stylesheets (CSS rules / custom properties).
  if (s.includes("{") && s.includes("}")) {
    const cssProps = s.match(RSC_CSS_DECLARATION);
    if (cssProps && cssProps.length >= 2) return true;
  }

  // Utility / Tailwind class-list blobs (e.g. "[&_img]:w_[unset] [&_a]:...").
  const tokens = s.split(/\s+/);
  if (tokens.length >= 6) {
    let utilityTokens = 0;
    for (const tok of tokens) {
      if (/(?:\[&[^\]]*\]|:(?:[a-z0-9_-]+|\[[^\]]+\])|\b(?:hover|focus|dark|sm|md|lg|xl):)/i.test(tok)) {
        utilityTokens += 1;
      }
    }
    if (utilityTokens / tokens.length >= 0.4) return true;
  }

  // Inline JavaScript / telemetry snippets not caught by prefix.
  if (RSC_JS_RUNTIME.test(s) && /[;{}]/.test(s)) {
    const syntaxChars = (s.match(/[{}();=]/g) ?? []).length;
    if (syntaxChars >= 6) return true;
  }

  return false;
}

/** Verifies extracted RSC text is genuine natural-language article prose rather than code, CSS, JSON or SVG data. */
function isNaturalLanguageProse(text: string): boolean {
  const s = text.trim();
  if (s.length < MIN_BODY_CHARS) return false;
  if (RSC_CODE_BODY_PREFIX.test(s)) return false;

  const compact = s.replace(/\s+/g, "");
  if (!compact.length) return false;

  const codeSymbols = (compact.match(/[{}[\]();=<>\\]/g) ?? []).length;
  if (codeSymbols / compact.length > 0.06) return false;
  const digits = (compact.match(/\d/g) ?? []).length;
  if (digits / compact.length > 0.25) return false;

  const cjkChars = (compact.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) ?? []).length;
  const alphaChars = (compact.match(/[A-Za-z]/g) ?? []).length;
  if ((cjkChars + alphaChars) / compact.length < 0.55) return false;

  if (cjkChars >= 40) {
    const punct = (s.match(/[。！？，、；：,.!?]/g) ?? []).length;
    return punct >= 2;
  }

  const words = s.match(/\b[A-Za-z]{2,}\b/g) ?? [];
  if (words.length < 25) return false;
  const avgWordLen = words.reduce((sum, w) => sum + w.length, 0) / words.length;
  if (avgWordLen < 2.8 || avgWordLen > 12) return false;
  const sentences = (s.match(/[.!?。！？](?:\s|$)/g) ?? []).length;
  return sentences >= 2;
}

/** Text chunks streamed in Next.js App Router Flight scripts (`self.__next_f.push([1, "..."])`). */
export function extractRscText(document: ReturnType<typeof contentDocument>): string {
  let payload = "";
  for (const script of document.querySelectorAll("script:not([src])")) {
    const type = script.getAttribute("type")?.toLowerCase();
    if (type && type !== "text/javascript" && type !== "application/javascript") continue;
    const text = script.textContent ?? "";
    if (!text.includes("__next_f.push")) continue;
    for (const match of text.matchAll(/(?:self|window)\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
      try { payload += JSON.parse(match[1]!) as string; } catch { /* skip malformed chunk */ }
    }
  }
  if (!payload) return "";
  const buf = Buffer.from(payload, "utf8");
  const texts: string[] = [];
  let pos = 0;
  while (pos < buf.length) {
    while (pos < buf.length && (buf[pos] === 0x0a || buf[pos] === 0x0d)) pos++;
    if (pos >= buf.length) break;
    const colon = buf.indexOf(0x3a, pos);
    if (colon < 0) break;
    const id = buf.subarray(pos, colon).toString("ascii");
    if (!/^[0-9a-f]*$/i.test(id)) break;
    if (buf[colon + 1] === 0x54) {
      const comma = buf.indexOf(0x2c, colon + 2);
      if (comma < 0) break;
      const lenHex = buf.subarray(colon + 2, comma).toString("ascii");
      if (!/^[0-9a-f]+$/i.test(lenHex)) break;
      const len = parseInt(lenHex, 16);
      if (!Number.isSafeInteger(len) || len < 0 || comma + 1 + len > buf.length) break;
      const chunk = buf.subarray(comma + 1, comma + 1 + len).toString("utf8").trim();
      if (chunk && !isNonProseRscChunk(chunk)) {
        const clean = htmlBlockText(chunk).trim() || stripTags(chunk).trim();
        if (clean && !isNonProseRscChunk(clean)) texts.push(clean);
      }
      pos = comma + 1 + len;
    } else {
      const nl = buf.indexOf(0x0a, colon + 1);
      pos = nl < 0 ? buf.length : nl + 1;
    }
  }
  return texts.join("\n");
}

/** Direct plain-text extraction from HTML (with React streaming and Next.js RSC support) or passthrough for Markdown. */
export function extractDirectText(html: string): string {
  if (!HTML_DOC_PATTERN.test(html)) return html;
  const document = contentDocument(html);
  settleStreamedContent(document);
  const rsc = extractRscText(document);
  for (const nav of document.querySelectorAll(NAVIGATION_SELECTOR)) nav.remove();
  const articles = document.querySelectorAll("article");
  const content = document.querySelector("main") ?? (articles.length === 1 ? articles[0] : null);
  const body = stripTags(content ? content.innerHTML : document.toString());
  return rsc ? `${body}\n${rsc}` : body;
}

/** Reads publication date and declared cover from an HTML page's metadata without failing on non-article bodies. */
export function htmlPageMeta(
  html: string,
  pageUrl: string,
  utcOffset?: string,
): { publishedAt: Date | null; publicationTime: string | null; cover: Cover | null } {
  try {
    const document = contentDocument(html);
    return { ...pagePublicationDate(document, utcOffset), cover: declaredCover(document, pageUrl) };
  } catch {
    return { publishedAt: null, publicationTime: null, cover: null };
  }
}

/**
 * Drops a leading YAML metadata block: Markdown renders it as a rule and a heading, so the page's title,
 * description and agent instructions would open the stored body. Only a block that is all YAML lines (keys,
 * indented values, list items, comments, blank lines) and names a title: an article that opens with a rule,
 * a note and another rule keeps them.
 */
function withoutFrontMatter(markdown: string): string {
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
  if (!block) return markdown;
  const lines = block[1]!.split(/\r?\n/);
  const yaml = lines.every(line => /^(?:[ \t]*(?:#.*)?|[A-Za-z_][\w-]*[ \t]*:.*|[ \t]+\S.*|-[ \t].*)$/.test(line));
  return yaml && lines.some(line => /^title[ \t]*:/i.test(line)) ? markdown.slice(block[0].length) : markdown;
}

/** Parses native or alternate Markdown into a sanitized article body (never wrapped in `<pre>`). */
export function extractMarkdownBody(
  rawMarkdown: string,
  pageUrl: string,
  meta?: { publishedAt?: Date | null; publicationTime?: string | null; cover?: Cover | null },
): ExtractedBody | null {
  const trimmed = withoutFrontMatter(rawMarkdown.trim()).trim();
  if (trimmed.length < MIN_BODY_CHARS) return null;
  const html = markdownBody(trimmed, pageUrl);
  const text = stripTags(html);
  if (text.length < MIN_BODY_CHARS) return null;
  try { assertPageContent("", text); }
  catch (error) {
    if (error instanceof UnavailablePageError) return null;
    throw error;
  }
  const cover = meta?.cover && !hasPicture(html) ? meta.cover : null;
  return {
    html,
    text,
    images: extractBodyImages(html),
    via: "markdown",
    ...(meta?.publishedAt !== undefined ? { publishedAt: meta.publishedAt, publicationTime: meta.publicationTime ?? null } : {}),
    ...(cover ? { cover } : {}),
  };
}

/** Extracts article prose from Next.js App Router Flight scripts when Readability finds no DOM body. */
export function extractRscBody(html: string, pageUrl: string, rules: PageRules = {}): ExtractedBody | null {
  let document: ReturnType<typeof contentDocument>;
  try { document = contentDocument(html); }
  catch (error) {
    if (error instanceof UnavailablePageError) return null;
    throw error;
  }
  const rsc = extractRscText(document);
  if (!rsc || !isNaturalLanguageProse(rsc)) return null;
  if (detectBlockedBody(rsc, "text/plain", pageUrl, pageUrl, 200, { checkLoginRedirect: false })) return null;
  try { assertPageContent(document.querySelector("title")?.textContent ?? "", rsc); }
  catch (error) {
    if (error instanceof UnavailablePageError) return null;
    throw error;
  }
  const paragraphs = rsc.split(/\n+/).map((p) => p.trim()).filter((p) => p && !isNonProseRscChunk(p));
  const clean = trimTrailingChrome(sanitizeBody(paragraphs.map((p) => `<p>${escapeXml(p)}</p>`).join("\n"), pageUrl));
  const text = stripTags(clean);
  if (!isNaturalLanguageProse(text)) return null;
  const date = pagePublicationDate(document, rules.utcOffset);
  const declared = declaredCover(document, pageUrl);
  return { html: clean, text, images: [], via: "text", ...date, cover: declared };
}

// Volatile strings masked before SHA-256 hashing so live clocks, participant counters, copyright years
// and request nonces never trigger false diffs, while concrete dates (e.g. "2026-12-31") stay intact.
const VOLATILE_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b20\d{2}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<TS>"],
  [/(?:last updated|updated at|generated at|as of|current time|更新时间|最后更新|服务器时间|当前时间|页面生成时间)\s*[:：]?\s*[^\n]{0,40}/gi, "<UPDATED>"],
  [/\b\d+\s*(?:seconds?|minutes?|mins?|hours?|hrs?)\s+ago\b/gi, "<REL_TIME>"],
  [/\d+\s*(?:秒|分钟|小时)前/g, "<REL_TIME>"],
  [/(?:已有|累计|当前|已有超过|已服务|已有约)\s*[\d,.\s]+(?:万|亿|[kKmMbB])?\+?\s*(?:人|位|名|家|个)?(?:参与|领取|注册|使用|开发者|用户|企业|浏览|访问|次调用)/g, "<COUNTER>"],
  [/\b[\d,]+(?:\.\d+)?[kKmMbB]?\+?\s*(?:users?|developers?|participants?|views?|visitors?|claims?|requests?)\s+(?:claimed|joined|active|online|today|so far)\b/gi, "<COUNTER>"],
  [/(?:在线人数|浏览量|阅读量|访问量|今日已领)\s*[:：]?\s*[\d,]+/g, "<COUNTER>"],
  [/(?:距(?:离)?(?:活动)?(?:结束|开始|截止)(?:还有|仅剩)|剩余时间|倒计时)\s*[:：]?\s*(?:\d+\s*(?:天|日|小时|时|分钟|分|秒|[dhms:])+\s*)+/gi, "<COUNTDOWN>"],
  [/\b(?:nonce|csrf[_-]?token|request[_-]?id|trace[_-]?id|build[_-]?id|session[_-]?id)\s*[:=]\s*["']?[a-zA-Z0-9._-]{8,}["']?/gi, "<TOKEN>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>"],
  [/(?:©|Copyright)\s*(?:\d{4}\s*[-–—]\s*)?\d{4}\b/gi, "© <YEAR>"],
];

const BOILERPLATE_LINE = /^(?:©\s*<YEAR>.*|[-=*_]{3,}|(?:京|沪|粤|浙|苏|川|鄂|鲁|闽|皖|渝|津|湘|陕|冀|豫|黑|吉|辽|赣|晋|贵|云|桂|琼|甘|青|宁|新|蒙|藏)ICP备.*|公网安备.*|all rights reserved\.?)$/i;

function normalizeCanonicalLines(rawText: string): string {
  const out: string[] = [];
  let prev = "";
  for (const rawLine of rawText.replace(/\u200B|\u200C|\u200D|\uFEFF/g, "").replace(/\r\n?/g, "\n").split("\n")) {
    let line = rawLine.normalize("NFKC");
    for (const [pattern, replacement] of VOLATILE_PATTERNS) line = line.replace(pattern, replacement);
    line = collapseWhitespace(line);
    if (!line || BOILERPLATE_LINE.test(line)) continue;
    if (line === prev) continue;
    prev = line;
    out.push(line);
  }
  return out.join("\n").slice(0, MAX_CANONICAL_CHARS);
}

function extractHtmlBlockContent(html: string): string {
  try {
    const document = contentDocument(html);
    settleStreamedContent(document);
    const rsc = extractRscText(document);
    for (const el of document.querySelectorAll(CHROME_SELECTORS)) el.remove();
    // Keep <header> inside <main>/<article> (and standalone hero headers with <h1>), strip global site topbars.
    for (const header of document.querySelectorAll("header")) {
      if (!header.closest("main, article") && !header.querySelector("h1")) header.remove();
    }
    const articles = document.querySelectorAll("article");
    const content = document.querySelector("main") ?? (articles.length === 1 ? articles[0] : null);
    const body = htmlBlockText(content ? content.innerHTML : (document.body?.innerHTML ?? document.toString()));
    if (!rsc) return body;
    const bodyPlain = normalizeComparableText(body);
    const extraRsc = rsc.split("\n").filter((line) => {
      const p = normalizeComparableText(line);
      return p.length > 0 && !bodyPlain.includes(p);
    });
    return extraRsc.length ? `${body}\n${extraRsc.join("\n")}` : body;
  } catch {
    const stripped = html.replace(/<(nav|footer|aside|script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, "\n");
    return htmlBlockText(stripped);
  }
}

/**
 * Strips nav/header/footer/aside boilerplate, normalizes whitespace & NFKC, masks volatile timestamps and
 * live counters, and computes a deterministic SHA-256 content hash for zero-cost change detection.
 */
export function canonicalizePageText(raw: string, opts: { isMarkdown?: boolean } = {}): { text: string; hash: string } {
  const isHtml = opts.isMarkdown === true ? false : HTML_DOC_PATTERN.test(raw);
  const extracted = isHtml ? extractHtmlBlockContent(raw) : raw;
  const text = normalizeCanonicalLines(extracted);
  return { text, hash: sha256(text) };
}

function joinedLen(lines: readonly string[]): number {
  return lines.reduce((sum, l, i) => sum + l.length + (i > 0 ? 1 : 0), 0);
}

function takeWithinChars(lines: readonly string[], limit: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const step = line.length + (out.length ? 1 : 0);
    if (used + step > limit) break;
    out.push(line);
    used += step;
  }
  return out;
}

function capDiff(lines: readonly string[], maxChars: number): string {
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;
  const suffix = "\n... (diff truncated)";
  const budget = Math.max(0, maxChars - suffix.length);
  const kept = takeWithinChars(lines, budget);
  if (!kept.length) return full.slice(0, budget) + suffix;
  return kept.join("\n") + suffix;
}

/**
 * Compact unified/context line diff between two canonical page snapshots, capped to `maxChars` (~3,000 chars).
 * Returns `""` when the snapshots have identical lines.
 */
export function computeLineDiff(prev: string, next: string, maxChars = 3000): string {
  if (prev === next) return "";
  const a = prev ? prev.split("\n") : [];
  const b = next ? next.split("\n") : [];

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  if (!aMid.length && !bMid.length) return "";

  const ops: Array<{ kind: " " | "-" | "+"; line: string }> = [];
  const CONTEXT = 2;

  const beforeContext = a.slice(Math.max(0, prefix - CONTEXT), prefix);
  const afterContext = a.slice(a.length - suffix, Math.min(a.length, a.length - suffix + CONTEXT));

  if (aMid.length * bMid.length <= 250_000) {
    const m = aMid.length;
    const n = bMid.length;
    const width = n + 1;
    const dp = new Uint32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i--) {
      const row = i * width;
      const nextRow = (i + 1) * width;
      for (let j = n - 1; j >= 0; j--) {
        dp[row + j] = aMid[i] === bMid[j]
          ? dp[nextRow + j + 1]! + 1
          : Math.max(dp[nextRow + j]!, dp[row + j + 1]!);
      }
    }
    for (const line of beforeContext) ops.push({ kind: " ", line });
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ kind: " ", line: aMid[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
        ops.push({ kind: "-", line: aMid[i]! });
        i++;
      } else {
        ops.push({ kind: "+", line: bMid[j]! });
        j++;
      }
    }
    while (i < m) ops.push({ kind: "-", line: aMid[i++]! });
    while (j < n) ops.push({ kind: "+", line: bMid[j++]! });
    for (const line of afterContext) ops.push({ kind: " ", line });

    const changedIndexes = new Set<number>();
    for (let idx = 0; idx < ops.length; idx++) {
      if (ops[idx]!.kind !== " ") {
        for (let k = Math.max(0, idx - CONTEXT); k <= Math.min(ops.length - 1, idx + CONTEXT); k++) {
          changedIndexes.add(k);
        }
      }
    }
    const lines: string[] = [];
    let prevKept = -1;
    for (let idx = 0; idx < ops.length; idx++) {
      if (!changedIndexes.has(idx)) continue;
      if (prevKept >= 0 && idx > prevKept + 1) lines.push("@@");
      lines.push(`${ops[idx]!.kind} ${ops[idx]!.line}`);
      prevKept = idx;
    }
    return capDiff(lines, maxChars);
  }

  // Linear-time fallback for very large page rewrites: preserve removals and additions in order with fair budget.
  const bCounts = new Map<string, number>();
  for (const line of bMid) bCounts.set(line, (bCounts.get(line) ?? 0) + 1);
  const removed: string[] = [];
  for (const line of aMid) {
    const count = bCounts.get(line) ?? 0;
    if (count > 0) bCounts.set(line, count - 1);
    else removed.push(`- ${line}`);
  }
  const aCounts = new Map<string, number>();
  for (const line of aMid) aCounts.set(line, (aCounts.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of bMid) {
    const count = aCounts.get(line) ?? 0;
    if (count > 0) aCounts.set(line, count - 1);
    else added.push(`+ ${line}`);
  }
  if (!removed.length && !added.length) return "";
  const halfBudget = Math.max(200, Math.floor((maxChars - 80) / 2));
  const remLines = takeWithinChars(removed, added.length ? halfBudget : maxChars - 40);
  const addLines = takeWithinChars(added, removed.length ? maxChars - 40 - joinedLen(remLines) : maxChars - 40);
  const combined = [...remLines, ...addLines];
  if (remLines.length < removed.length || addLines.length < added.length) {
    combined.push("... (diff truncated)");
  }
  return combined.join("\n").slice(0, maxChars);
}

export type PageBlockKind = "captcha" | "waf" | "login_redirect" | "geo_block" | "spa_shell";

export type WebPageResult =
  | { status: "not_modified"; etag: string | null; lastModified: string | null; url: string }
  | {
      status: "ok";
      text: string;
      canonicalText: string;
      contentHash: string;
      etag: string | null;
      lastModified: string | null;
      url: string;
      httpStatus: number;
      isMarkdown: boolean;
    }
  | { status: "blocked"; blockKind: PageBlockKind; reason: string; httpStatus: number | null; url: string }
  | { status: "error"; reason: string; httpStatus: number | null; url: string };

export type BlockedOrErrorResult = Extract<WebPageResult, { status: "blocked" | "error" }>;

export interface BlockDetectionContext {
  body: string;
  isMarkdown: boolean;
  title: string;
  titleHead: string;
  visible: string;
  lead: string;
  httpStatus: number;
  landedUrl: string;
  truncated: boolean;
}

export type ExtraBlockDetector = (ctx: BlockDetectionContext) => BlockedOrErrorResult | null;

// Generic block & interstitial classifiers — ordered so CAPTCHA is always detected cleanly and never bypassed,
// while honoring page-content.ts's invariant: match full-page interstitial templates, never keywords inside news prose.
const CAPTCHA_TITLE = /^(?:just a moment\.{0,3}|attention required!?|security verification|human verification|verify you are human|bot verification|安全验证|人机验证|行为验证|访问验证|环境异常|请完成验证|验证码)$/i;
const CAPTCHA_VENDOR_TITLE = /cloudflare\b[\s\S]{0,60}(?:security verification|attention required|just a moment|verify you are human|安全验证)|(?:security verification|attention required|just a moment)\b[\s\S]{0,60}cloudflare/i;
const CAPTCHA_BODY = /performing security verification|verify(?:ing)? (?:that )?you are (?:a )?human|complete the (?:security check|captcha)|checking your browser before accessing|enable javascript and cookies to continue|cloudflare[\s\S]{0,120}(?:verify you are human|security check|checking your browser)|请验证您是真人|验证您是真人|证明您是真人|正在(?:进行)?安全验证|安全校验中|请(?:完成|进行)(?:人机|安全|滑块|拼图)验证|拖动滑块完成验证|当前环境异常|请完成验证后继续访问|访问过于频繁[，,]?请(?:完成)?验证|微信公众平台[\s\S]{0,40}环境异常/i;
const CAPTCHA_WIDGET_HTML = /(?:geetest|gt4\.js|hcaptcha\.com\/1\/api\.js|challenges\.cloudflare\.com\/turnstile|google\.com\/recaptcha|turing\.captcha\.qcloud\.com|waf-captcha|cf-turnstile|cf_chl_opt|_cf_chl_|acw_sc__v2|waf-challenge)/i;
// Full-page WAF/challenge markers only; ordinary embedded widgets (Turnstile/reCAPTCHA/hCaptcha in blog footers)
// stay in CAPTCHA_WIDGET_HTML under the strict < 400-char empty-shell cap.
const CAPTCHA_INTERSTITIAL_HTML = /(?:cf_chl_opt|_cf_chl_|acw_sc__v2|waf-challenge)/i;
const GEO_BLOCK_SCRIPT_HTML = /"(?:error|errorCode|code)"\s*:\s*"REGION_NOT_AVAILABLE"/i;
const GEO_BLOCK_BODY = /暂不支持(?:您所在的?|当前)地区|当前地区(?:暂)?不可用|not available in your (?:country|region)|service is not available in your region|unsupported country or region|\bREGION_NOT_AVAILABLE\b/i;
const GEO_BLOCK_SHORT_BODY = /\bgeo[- ]?blocked\b/i;
const WAF_TITLE = /^(?:access denied|403 forbidden|forbidden|request blocked|blocked|too many requests|访问受限|无权访问|访问被拒绝|请求被拦截)$/i;
const WAF_BODY = /^(?:access denied|you don't have permission to access|request blocked|your ip has been blocked|web application firewall|您的访问受限|请求被防火墙拦截|访问过于频繁)/i;
const SOFT_404_TITLE = /^(?:(?:error\s*)?(?:404|410|500|502|503|504)(?:\s*:?\s*(?:page )?(?:not found|gone|internal server error|bad gateway|service unavailable|gateway time-?out))?|(?:page )?not found|页面不存在|找不到(?:该)?页面|您访问的页面不存在)$/i;
const SOFT_404_BODY = /^(?:404\b|page not found|we couldn't find the page you were looking for|the page you (?:are looking for|requested) (?:cannot|could not|was not) (?:be )?found|页面不存在|找不到(?:该)?页面|您访问的页面不存在|该页面已被删除)/i;
const SPA_LOADING_ONLY = /^(?:loading\.{0,3}|please wait\.{0,3}|加载中\.{0,3}|正在加载\.{0,3}|(?:please |you need to )?enable javascript[\s\S]*|浏览器不支持\s*javascript[\s\S]*)$/i;
const SPA_MOUNT_DIV = /<div\b[^>]*\bid=["'](?:root|app|__next|__nuxt|console-app|mount)["'][^>]*>\s*(?:<!--[\s\S]*?-->\s*)*(?:loading\.{0,3}|加载中\.{0,3})?\s*<\/div>/i;

function hasArticleStructure(body: string, isMarkdown: boolean, visibleLen: number): boolean {
  if (!isMarkdown) {
    if (/<article\b/i.test(body)) return true;
    return visibleLen >= 260 && (body.match(/<p\b/gi)?.length ?? 0) >= 3;
  }
  return visibleLen >= 260 && /^#\s+\S/m.test(body);
}

export function rawHtmlTitle(html: string): string {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? collapseWhitespace(decodeEntities(stripTags(m[1]!))) : "";
}

/** Detects fake-200 CAPTCHA, WAF, geo-block, sign-in redirect, and soft-404 interstitial pages. */
export function detectBlockedBody(
  body: string,
  contentType: string,
  askedUrl: string,
  landedUrl: string,
  httpStatus: number,
  opts: { checkLoginRedirect?: boolean; truncated?: boolean; extraDetector?: ExtraBlockDetector } = {},
): BlockedOrErrorResult | null {
  if (opts.checkLoginRedirect !== false && isSignInRedirect(askedUrl, landedUrl)) {
    return { status: "blocked", blockKind: "login_redirect", reason: "重定向到登录页", httpStatus, url: landedUrl };
  }
  const type = contentType.toLowerCase();
  const isMarkdown = type.includes("text/markdown") || type.includes("text/plain") || !HTML_DOC_PATTERN.test(body);
  const title = isMarkdown ? "" : rawHtmlTitle(body);
  const titleParts = title.split(/\s+[|—–-]\s+/);
  const titleHead = titleParts[0] ?? "";
  const titleTail = titleParts.length > 1 ? (titleParts.at(-1) ?? "") : "";
  const visible = isMarkdown ? collapseWhitespace(body) : collapseWhitespace(stripTags(body));
  const lead = visible.slice(0, 1500);
  const truncated = opts.truncated === true;
  const articleLike = hasArticleStructure(body, isMarkdown, visible.length);

  if (opts.extraDetector) {
    const custom = opts.extraDetector({ body, isMarkdown, title, titleHead, visible, lead, httpStatus, landedUrl, truncated });
    if (custom) return custom;
  }

  if (!isMarkdown && GEO_BLOCK_SCRIPT_HTML.test(body)) {
    return { status: "blocked", blockKind: "geo_block", reason: "页面返回地区受限标记", httpStatus, url: landedUrl };
  }
  if (CAPTCHA_TITLE.test(titleHead)
    || (!articleLike && visible.length < 1500 && CAPTCHA_TITLE.test(titleTail))
    || CAPTCHA_VENDOR_TITLE.test(title)
    || (!articleLike && visible.length < 600 && CAPTCHA_BODY.test(lead))
    || (!isMarkdown && !truncated && visible.length < 1200 && CAPTCHA_INTERSTITIAL_HTML.test(body))
    || (!articleLike && !isMarkdown && !truncated && visible.length < 400 && CAPTCHA_WIDGET_HTML.test(body))) {
    return { status: "blocked", blockKind: "captcha", reason: title ? `触发验证码/安全验证（${title}）` : "触发验证码/安全验证", httpStatus, url: landedUrl };
  }
  const wafMatched = WAF_TITLE.test(titleHead) || (visible.length < 1500 && WAF_BODY.test(lead));
  if ((!articleLike && visible.length < 400 && (GEO_BLOCK_BODY.test(lead) || GEO_BLOCK_SHORT_BODY.test(lead)))
    || (!articleLike && wafMatched && (GEO_BLOCK_BODY.test(lead) || GEO_BLOCK_SHORT_BODY.test(lead)))) {
    return { status: "blocked", blockKind: "geo_block", reason: "页面提示地区受限", httpStatus, url: landedUrl };
  }
  if (wafMatched) {
    return { status: "blocked", blockKind: "waf", reason: title ? `访问被拦截（${title}）` : "访问被拦截", httpStatus, url: landedUrl };
  }
  if (SOFT_404_TITLE.test(titleHead) || (visible.length < 1500 && SOFT_404_BODY.test(lead))) {
    return { status: "error", reason: title ? `软 404/错误页（${title}）` : "软 404/错误页", httpStatus, url: landedUrl };
  }
  return null;
}

/** Classifies a direct HTTP 200 response body into canonical hashed content, SPA shell, or blocked/error. */
export function classifyDirectBody(
  body: string,
  contentType: string,
  askedUrl: string,
  landedUrl: string,
  httpStatus: number,
  etag: string | null,
  lastModified: string | null,
  opts: { extraDetector?: ExtraBlockDetector } = {},
): WebPageResult {
  const blocked = detectBlockedBody(body, contentType, askedUrl, landedUrl, httpStatus, opts);
  if (blocked) return blocked;

  const type = contentType.toLowerCase();
  const isMarkdown = type.includes("text/markdown") || type.includes("text/plain") || !HTML_DOC_PATTERN.test(body);
  const { text: canonicalText, hash: contentHash } = canonicalizePageText(body, { isMarkdown });
  if (isMarkdown && canonicalText.length === 0) {
    return { status: "error", reason: "页面正文为空", httpStatus, url: landedUrl };
  }
  if (!isMarkdown && canonicalText.length < 80) {
    const emptyShell = canonicalText.length === 0
      || SPA_LOADING_ONLY.test(canonicalText)
      || (canonicalText.length < 40 && SPA_MOUNT_DIV.test(body) && /<script\b/i.test(body));
    if (emptyShell) {
      return { status: "blocked", blockKind: "spa_shell", reason: "SPA 空壳页面需浏览器渲染", httpStatus, url: landedUrl };
    }
  }

  return {
    status: "ok",
    text: body,
    canonicalText,
    contentHash,
    etag,
    lastModified,
    url: landedUrl,
    httpStatus,
    isMarkdown,
  };
}

/** Classifies a non-200 HTTP response into blocked (captcha / geo / waf / login) or error. */
export function classifyHttpFailure(
  res: GuardedResponse,
  askedUrl: string,
  opts: { extraDetector?: ExtraBlockDetector } = {},
): BlockedOrErrorResult {
  const landed = res.url || askedUrl;
  const status = res.status;
  if (status === 401) {
    return { status: "blocked", blockKind: "login_redirect", reason: "HTTP 401 需登录访问", httpStatus: status, url: landed };
  }
  if (status === 404 || status === 410) {
    return { status: "error", reason: `HTTP ${status}`, httpStatus: status, url: landed };
  }
  if (status === 403 || status === 429 || status === 451 || status === 503) {
    const body = res.text();
    const title = rawHtmlTitle(body);
    const titleParts = title.split(/\s+[|—–-]\s+/);
    const titleHead = titleParts[0] ?? "";
    const titleTail = titleParts.length > 1 ? (titleParts.at(-1) ?? "") : "";
    const visible = collapseWhitespace(stripTags(body)).slice(0, 1500);
    if (opts.extraDetector) {
      const custom = opts.extraDetector({ body, isMarkdown: false, title, titleHead, visible, lead: visible, httpStatus: status, landedUrl: landed, truncated: false });
      if (custom && custom.status === "blocked") {
        return { ...custom, reason: `HTTP ${status} ${custom.reason}` };
      }
    }
    if (CAPTCHA_TITLE.test(titleHead) || CAPTCHA_TITLE.test(titleTail) || CAPTCHA_VENDOR_TITLE.test(title) || CAPTCHA_BODY.test(visible) || CAPTCHA_WIDGET_HTML.test(body)) {
      return { status: "blocked", blockKind: "captcha", reason: `HTTP ${status} 触发验证码/安全验证`, httpStatus: status, url: landed };
    }
    if (status === 451 || GEO_BLOCK_SCRIPT_HTML.test(body) || GEO_BLOCK_BODY.test(visible) || GEO_BLOCK_SHORT_BODY.test(visible)) {
      return { status: "blocked", blockKind: "geo_block", reason: `HTTP ${status} 地区限制`, httpStatus: status, url: landed };
    }
    if (status === 403 || status === 429) {
      return { status: "blocked", blockKind: "waf", reason: `HTTP ${status}`, httpStatus: status, url: landed };
    }
  }
  return { status: "error", reason: `HTTP ${status}`, httpStatus: status, url: landed };
}

export interface FetchWebPageOptions {
  etag?: string | null;
  lastModified?: string | null;
  route?: EgressRoute;
  timeoutMs?: number;
  maxBytes?: number;
  accept?: string;
  headers?: Record<string, string>;
  extraDetector?: ExtraBlockDetector;
}

/**
 * Unified conditional HTTP web fetch with native Markdown negotiation, `<link rel="alternate" type="text/markdown">`,
 * fake-200 CAPTCHA/WAF/geo/soft-404 interception, and boilerplate-stripped canonical SHA-256 hashing.
 */
export async function fetchWebPage(url: string, opts: FetchWebPageOptions = {}): Promise<WebPageResult> {
  const headers: Record<string, string> = { accept: opts.accept ?? DIRECT_ACCEPT, ...(opts.headers ?? {}) };
  if (opts.etag) headers["if-none-match"] = opts.etag;
  if (opts.lastModified) headers["if-modified-since"] = opts.lastModified;

  let res: GuardedResponse;
  try {
    res = await guardedFetch(url, {
      headers,
      timeoutMs: opts.timeoutMs ?? DIRECT_TIMEOUT_MS,
      maxBytes: opts.maxBytes ?? DIRECT_MAX_BYTES,
      ...(opts.route ? { route: opts.route } : {}),
    });
  } catch (error) {
    return { status: "error", reason: String(error instanceof Error ? error.message : error).slice(0, 200), httpStatus: null, url };
  }

  const landed = res.url || url;
  if (res.status === 304) {
    return {
      status: "not_modified",
      etag: res.headers.get("etag") ?? opts.etag ?? null,
      lastModified: res.headers.get("last-modified") ?? opts.lastModified ?? null,
      url: landed,
    };
  }
  if (res.status !== 200) return classifyHttpFailure(res, url, opts);

  const body = res.text();
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const etag = res.headers.get("etag");
  const lastModified = res.headers.get("last-modified");

  if (!contentType.includes("text/markdown") && !contentType.includes("text/plain")) {
    // Alternate Markdown sits at a different URL than `url`: never send `url`'s validators to it, and
    // never store its validators as `url`'s (an older HTML shell could otherwise answer 304 and hide edits).
    const alt = await fetchAlternateMarkdown(body, landed, {
      timeoutMs: opts.timeoutMs,
      maxBytes: opts.maxBytes,
      route: opts.route,
      extraDetector: opts.extraDetector,
    });
    if (alt?.status === "blocked") return alt.blocked;
    if (alt?.status === "ok") {
      return classifyDirectBody(alt.text, alt.contentType, alt.askedUrl, alt.url, 200, null, null, opts);
    }
  }

  return classifyDirectBody(body, contentType, url, landed, res.status, etag, lastModified, opts);
}

// ---------------------------------------------------------------------------
// Gzipped local snapshot store (offloads large page snapshots from PG TOAST)
// ---------------------------------------------------------------------------

function snapshotRoot(): string {
  return path.join(process.env.AIHOT_DATA_DIR || config.dataDir, "page-snapshots");
}

function safeSegment(namespace: string): string {
  const clean = namespace.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return clean || "default";
}

/**
 * Content-addressed local gzip path under `<dataDir>/page-snapshots/<namespace>/<xx>/<sha256(key:contentHash)>.txt.gz`.
 * Keying by `(key, contentHash)` makes writes immutable and race-free across DB rollbacks and concurrent edits.
 */
export function pageSnapshotPath(namespace: string, key: string, contentHash: string): string {
  const digest = sha256(`${key}\0${contentHash}`);
  return path.join(snapshotRoot(), safeSegment(namespace), digest.slice(0, 2), `${digest}.txt.gz`);
}

/** Returns true when a snapshot for `(key, contentHash)` is present locally or in `legacyFallback`. */
export async function hasPageSnapshot(
  namespace: string,
  key: string,
  contentHash: string | null | undefined,
  legacyFallback?: string | null,
): Promise<boolean> {
  if (legacyFallback) return true;
  if (!contentHash) return false;
  try {
    await stat(pageSnapshotPath(namespace, key, contentHash));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw error;
  }
}

/** Atomically writes a gzip-compressed UTF-8 snapshot keyed by `(key, contentHash)` to local disk. */
export async function writePageSnapshot(namespace: string, key: string, contentHash: string, text: string): Promise<void> {
  const file = pageSnapshotPath(namespace, key, contentHash);
  await mkdir(path.dirname(file), { recursive: true });
  const compressed = await gzip(Buffer.from(text, "utf8"));
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, compressed);
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Reads the gzip-compressed local snapshot matching `(key, contentHash)`; falls back to `legacyFallback`
 * (e.g. an older DB `snapshot_text` column value during rolling upgrades) when no local file exists yet.
 */
export async function readPageSnapshot(
  namespace: string,
  key: string,
  contentHash: string | null | undefined,
  legacyFallback?: string | null,
): Promise<string | null> {
  if (!contentHash) return legacyFallback ?? null;
  const file = pageSnapshotPath(namespace, key, contentHash);
  try {
    const raw = await readFile(file);
    return (await gunzip(raw)).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return legacyFallback ?? null;
    }
    throw error;
  }
}

/** Removes a stored local gzip snapshot for `(key, contentHash)` if present. */
export async function deletePageSnapshot(namespace: string, key: string, contentHash: string | null | undefined): Promise<void> {
  if (!contentHash) return;
  await rm(pageSnapshotPath(namespace, key, contentHash), { force: true });
}

/**
 * Reclaims superseded local gzip snapshots in `namespace` that are no longer referenced by `activePairs`
 * and are older than `minAgeMs` (default 1 hour, well beyond backup `pg_dump` -> `tar` duration so a
 * concurrent offsite backup always archives every hash present in the dump).
 */
export async function prunePageSnapshots(
  namespace: string,
  activePairs: ReadonlyArray<{ key: string; contentHash: string }>,
  opts: { minAgeMs?: number; now?: number } = {},
): Promise<number> {
  const nsDir = path.join(snapshotRoot(), safeSegment(namespace));
  const minAgeMs = opts.minAgeMs ?? 60 * 60_000;
  const cutoff = (opts.now ?? Date.now()) - minAgeMs;
  const keepFiles = new Set(activePairs.map((p) => pageSnapshotPath(namespace, p.key, p.contentHash)));
  let removed = 0;
  let buckets: string[];
  try {
    buckets = await readdir(nsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
    throw error;
  }
  for (const bucket of buckets) {
    const dir = path.join(nsDir, bucket);
    let entries: string[];
    try { entries = await readdir(dir); } catch { continue; }
    for (const name of entries) {
      if (!name.endsWith(".txt.gz")) continue;
      const file = path.join(dir, name);
      if (keepFiles.has(file)) continue;
      try {
        const info = await stat(file);
        if (info.mtimeMs <= cutoff) {
          await rm(file, { force: true });
          removed += 1;
        }
      } catch { /* concurrent removal */ }
    }
  }
  return removed;
}
