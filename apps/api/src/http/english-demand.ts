// Anti-abuse on-demand enqueue guard for cold English pages (/api/site/en/items/:id, /stories/:publicId).
// Public read routes never call paid providers directly: they only submit a bounded, bot-filtered job to
// pg-boss (QUEUES.englishDemand), while the worker enforces a persistent daily cap and paidRequest receipts.
import type { FastifyRequest } from "fastify";
import { ENGLISH } from "@aihot/contracts/english";
import { modelCallsEnabled } from "@aihot/backend/config";
import { enqueue, QUEUES, type JobData } from "@aihot/backend/jobs/queue";
import { isInternalPrefresh, isLoopbackDirect } from "./origin-cache.ts";
import { clientIp } from "./respond.ts";

export type EnglishDemandPayload = JobData["content.english-demand"];

const TARGET_COOLDOWN_MS = 10 * 60_000;
const SHORT_WINDOW_MS = 10 * 60_000;
const DAY_WINDOW_MS = 24 * 3600_000;
const PER_IP_SHORT_LIMIT = 3;
const GLOBAL_SHORT_LIMIT = 10;
const GLOBAL_DAY_LIMIT = 60;
const MAX_TARGET_ENTRIES = 2_000;
const MAX_IP_ENTRIES = 1_000;

const BOT_OR_AUTOMATION_UA = /headlesschrome|\b(?:bot|crawl(?:er)?|spider|slurp|scraper|headless|playwright|puppeteer|phantomjs|selenium|webdriver|curl|wget|python|httpx|axios|got|undici|node-fetch|libwww|okhttp|go-http-client|java\/|facebookexternalhit|twitterbot|whatsapp|telegrambot|discordbot|slackbot|linkedinbot|pinterest|lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|statuscake|datadog|newrelic|monitor|probe|check|archiver|ia_archiver|wayback|semrush|ahrefs|mj12bot|dotbot|bytespider|petalbot|gptbot|claudebot|anthropic|oai-searchbot|perplexitybot|amazonbot|applebot|bingpreview|googleother|google-inspectiontool|mediapartners-google|adsbot|feedfetcher|rss|reader|lightmyrequest)\b/i;

/** Accepts mainstream human browser User-Agents and rejects crawlers, scripts, headless browsers and empty UAs. */
export function isHumanBrowserUa(ua: string | null | undefined): boolean {
  const value = ua?.trim();
  if (!value || value.length < 20) return false;
  if (!value.includes("Mozilla/5.0")) return false;
  return !BOT_OR_AUTOMATION_UA.test(value);
}

function headerText(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return typeof value === "string" ? value : "";
}

function resolveVisitor(req: FastifyRequest): { ua: string; ip: string } | null {
  if (isInternalPrefresh(req)) return null;
  if (isLoopbackDirect(req) && headerText(req.headers["x-aihot-ssr"]) === "1") {
    const ua = headerText(req.headers["x-aihot-client-ua"]);
    if (!ua) return null;
    const ip = headerText(req.headers["x-aihot-client-ip"]) || "ssr";
    return { ua, ip };
  }
  return {
    ua: headerText(req.headers["user-agent"]),
    ip: clientIp(req) || "unknown",
  };
}

function targetKeyOf(target: EnglishDemandPayload): string {
  return target.kind === "item" ? `en-demand:item:${target.id}` : `en-demand:story:${target.storyId}`;
}

function pruneTimestamps(list: number[], cutoff: number): number[] {
  let i = 0;
  while (i < list.length && list[i]! <= cutoff) i++;
  return i === 0 ? list : list.slice(i);
}

function removeLastTimestamp(list: number[], ts: number): void {
  const idx = list.lastIndexOf(ts);
  if (idx >= 0) list.splice(idx, 1);
}

export interface DemandGuardDeps {
  enabled?: () => boolean;
  now?: () => number;
  submit?: (target: EnglishDemandPayload, singletonKey: string) => Promise<unknown> | void;
}

export function createEnglishDemandGuard(deps: DemandGuardDeps = {}) {
  const enabled = deps.enabled ?? (() => ENGLISH !== null && modelCallsEnabled());
  const now = deps.now ?? Date.now;
  const submit = deps.submit ?? ((target: EnglishDemandPayload, singletonKey: string) =>
    enqueue(QUEUES.englishDemand, target, { singletonKey, singletonSeconds: Math.floor(TARGET_COOLDOWN_MS / 1000) }));

  const targetCooldowns = new Map<string, number>();
  const ipWindows = new Map<string, number[]>();
  let globalDay: number[] = [];

  return function requestEnglishDemand(req: FastifyRequest, target: EnglishDemandPayload): boolean {
    if (!enabled()) return false;
    const visitor = resolveVisitor(req);
    if (!visitor || !isHumanBrowserUa(visitor.ua)) return false;

    const at = now();
    const key = targetKeyOf(target);
    const prevTarget = targetCooldowns.get(key);
    if (prevTarget !== undefined && at - prevTarget < TARGET_COOLDOWN_MS) return false;

    globalDay = pruneTimestamps(globalDay, at - DAY_WINDOW_MS);
    if (globalDay.length >= GLOBAL_DAY_LIMIT) return false;
    const shortCutoff = at - SHORT_WINDOW_MS;
    let globalShort = 0;
    for (let i = globalDay.length - 1; i >= 0 && globalDay[i]! > shortCutoff; i--) globalShort++;
    if (globalShort >= GLOBAL_SHORT_LIMIT) return false;

    const ipHits = pruneTimestamps(ipWindows.get(visitor.ip) ?? [], shortCutoff);
    if (ipHits.length >= PER_IP_SHORT_LIMIT) {
      ipWindows.set(visitor.ip, ipHits);
      return false;
    }

    if (targetCooldowns.size >= MAX_TARGET_ENTRIES) {
      for (const [k, ts] of targetCooldowns) {
        if (at - ts >= TARGET_COOLDOWN_MS) targetCooldowns.delete(k);
      }
      if (targetCooldowns.size >= MAX_TARGET_ENTRIES) {
        targetCooldowns.delete(targetCooldowns.keys().next().value!);
      }
    }
    targetCooldowns.set(key, at);

    if (!ipWindows.has(visitor.ip) && ipWindows.size >= MAX_IP_ENTRIES) {
      for (const [k, hits] of ipWindows) {
        if (pruneTimestamps(hits, shortCutoff).length === 0) ipWindows.delete(k);
      }
      if (ipWindows.size >= MAX_IP_ENTRIES) {
        ipWindows.delete(ipWindows.keys().next().value!);
      }
    }
    ipHits.push(at);
    ipWindows.set(visitor.ip, ipHits);
    globalDay.push(at);

    const rollback = (err: unknown) => {
      if (targetCooldowns.get(key) === at) targetCooldowns.delete(key);
      const currentIpHits = ipWindows.get(visitor.ip);
      if (currentIpHits) {
        removeLastTimestamp(currentIpHits, at);
        if (currentIpHits.length === 0) ipWindows.delete(visitor.ip);
      }
      removeLastTimestamp(globalDay, at);
      req.log?.warn?.({ err, target }, "english demand enqueue failed");
    };

    try {
      const pending = submit(target, key);
      if (pending && typeof (pending as Promise<unknown>).catch === "function") {
        void (pending as Promise<unknown>).catch(rollback);
      }
    } catch (err) {
      rollback(err);
      return false;
    }
    return true;
  };
}

export const requestEnglishDemand = createEnglishDemandGuard();
