// Jina Reader (r.jina.ai): browser-rendered page text. Paid per request, reached through the egress
// proxy, always behind receipts and the per-minute/hour/day budget (any zero stops it).
import { rejectConnectFailure } from "./llm.ts";
import { randomUUID } from "node:crypto";
import { credential } from "../config.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import { assertPageContent, contentDocument, UnavailablePageError } from "../lib/page-content.ts";
import { assertAccepted, paidRequest } from "./receipts.ts";

/** A source address read through Jina: this prefix, then the page's own address. */
export const JINA_PREFIX = "https://r.jina.ai/";
/** SQL LIKE pattern matching listings configured to read through Jina. */
export const JINA_URL_PATTERN = `${JINA_PREFIX}%`;
/** Strips a Jina Reader prefix (http or https) to recover the underlying target URL. */
export function stripJinaPrefix(url: string): string {
  return url.replace(/^https?:\/\/r\.jina\.ai\//, "");
}

/** Jina's answer starts with header lines (Title, URL Source, Published Time); the page follows this line. */
const CONTENT = "\nMarkdown Content:\n";

/** Whether a Jina key is configured: without one, Jina is not a path a caller may take. */
export function jinaConfigured(): boolean {
  return credential("collectors", "JINA_API_KEY") !== null;
}

/**
 * Reads a page through Jina: `raw` is the whole answer, `markdown` the page after its header lines.
 * The receipt key is the target URL plus the day, so a same-day retry of an article's body or detail
 * reuses it. A listing is read afresh on every fetch (`perRead`): with the day key every later fetch saw
 * the morning's page. Each such read has a receipt of its own, so after one whose outcome is unknown the
 * next fetch pays for a new read instead of waiting on it. A caller that reads on rounds of its own keys the
 * read by its `round`: a retry of the round reuses it, the next round reads afresh.
 */
export async function jinaRead(
  targetUrl: string,
  opts: { purpose: string; subject: string; format?: "markdown" | "html"; cacheToleranceSeconds?: number; perRead?: boolean; round?: string; removeSelector?: string },
): Promise<{ markdown: string; raw: string; receiptId: number }> {
  const key = credential("collectors", "JINA_API_KEY");
  if (!key) throw new Error("JINA_API_KEY is not configured");
  const base = (credential("collectors", "JINA_BASE_URL") ?? "https://r.jina.ai").replace(/\/$/, "");
  // A listing whose freshness matters (xAI news) caps how old Jina's cached rendering may be.
  const tolerance: Record<string, string> = Number.isInteger(opts.cacheToleranceSeconds) && opts.cacheToleranceSeconds! >= 0 ? { "x-cache-tolerance": String(opts.cacheToleranceSeconds) } : {};
  const remove: Record<string, string> = opts.removeSelector ? { "x-remove-selector": opts.removeSelector } : {};
  const day = new Date().toISOString().slice(0, 10);
  // A per-read listing is keyed by an ID of its own, not the clock: two reads can see the same clock reading.
  const read = opts.round ? { round: opts.round } : opts.perRead ? { read: randomUUID() } : {};
  const receipt = await paidRequest(
    { service: "jina", model: null, purpose: opts.purpose, subject: opts.subject, identity: { url: targetUrl, day, format: opts.format ?? "markdown", ...read, ...remove }, requestSummary: { url: targetUrl } },
    async () => {
      const res = await guardedFetch(`${base}/${targetUrl}`, {
        headers: { authorization: `Bearer ${key}`, "x-return-format": opts.format ?? "markdown", accept: "text/plain", ...tolerance, ...remove },
        timeoutMs: 60_000,
        maxBytes: 6 * 1024 * 1024,
        beforeSendError: rejectConnectFailure,
      });
      const text = res.text();
      assertAccepted("jina", res.status, text);
      // Billed in tokens; estimated at about ¥0.36 per million. Without the usage header nothing is guessed.
      const tokens = Number(res.headers.get("x-usage-tokens")) || null;
      const cost = tokens ? { amount: (tokens / 1e6) * 0.36, currency: "CNY", basis: "estimated" as const } : null;
      return { response: { text: text.slice(0, 2_000_000), status: res.status }, requestId: res.headers.get("x-request-id"), usage: { bytes: res.body.length, tokens }, cost };
    },
  );
  const raw = String((receipt.response as { text?: string })?.text ?? "");
  const at = raw.indexOf(CONTENT);
  const markdown = (at < 0 ? raw : raw.slice(at + CONTENT.length)).trim();
  // The renderer has been paid even when the target failed. Validate after saving its receipt,
  // and only read protocol warnings before Markdown Content (an article may quote the same words).
  if (opts.format === "html") contentDocument(raw);
  else {
    const header = at < 0 ? "" : raw.slice(0, at);
    const failure = /^Warning:.*(?:Target URL returned error [45]\d\d\b|requiring CAPTCHA).*$/im.exec(header);
    if (failure) throw new UnavailablePageError(failure[0]);
    assertPageContent(/^Title:\s*(.*)$/im.exec(header)?.[1] ?? "", markdown);
  }
  return { markdown, raw, receiptId: receipt.receiptId };
}
