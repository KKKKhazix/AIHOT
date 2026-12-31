// Run after `npm run build -w @aihot/web`. Real production server/router, synthetic HTTP API only.
// Failure cases: the masthead numbering the newest of 405 issues 400 (the navigation index's length); an
// issue older than the index losing its number; the calendar marking that issue as not published; the
// daily archive counting 400 issues beside a masthead that numbers 405.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ReportCitation, ReportDetail, ReportKind, ReportNavigationEntry } from "@aihot/contracts/reports";
import { ENGLISH } from "@aihot/contracts/english";
import { isoWeekLabel } from "@aihot/contracts/time";
import { linkMentions } from "@aihot/contracts/mentions";
import { archiveGroups, dailyWindowLabel, neighbourLabel, periodGrid, recentIssues, trimReportForLoader } from "../app/features/report/format.ts";
import { fakeApi, startWebServer, type WebServer } from "./web-server.ts";

const kinds: ReportKind[] = ["daily", "weekly", "monthly"];
const keys = Object.fromEntries(kinds.map((kind) => [kind, Array.from({ length: 405 }, (_, i) => {
  if (kind === "monthly") return new Date(Date.UTC(2020, i, 1)).toISOString().slice(0, 7);
  const day = new Date(Date.UTC(2020, 0, 6 + i * (kind === "weekly" ? 7 : 1))).toISOString().slice(0, 10);
  return kind === "weekly" ? isoWeekLabel(day) : day;
})])) as Record<ReportKind, string[]>;
/** The navigation as the api sends it: the newest 400 issues, each with its number in the whole series. */
const index = (kind: ReportKind): ReportNavigationEntry[] => keys[kind].map((key, i) => ({ key, issueNumber: i + 1, title: `第${i + 1}期` })).reverse().slice(0, 400);
function report(kind: ReportKind, key: string): ReportDetail {
  const dailyWindow = kind === "daily"
    ? { windowStart: new Date(Date.parse(`${key}T08:00:00+08:00`) - 86_400_000).toISOString(), windowEnd: new Date(Date.parse(`${key}T08:00:00+08:00`)).toISOString() }
    : {};
  return {
    kind, key, issueNumber: keys[kind].indexOf(key) + 1, title: "测试刊物", generatedAt: "2020-01-02T00:00:00Z", ...dailyWindow,
    lead: null, leadItemId: null, overview: null, highlights: [], sections: [], flashes: [], cover: null, metrics: {}, readingMinutes: 1, prev: null, next: null, mentions: [],
  };
}
let web: WebServer;
const api = fakeApi((url) => {
  const path = url.pathname;
  if (/^\/api\/site(?:\/en)?\/reports\/daily$/.test(path)) return { kind: "daily", items: index("daily").map((entry) => ({ ...entry, count: 1 })) };
  const match = /^\/api\/site(?:\/en)?\/reports\/(daily|weekly|monthly)\/(.+)$/.exec(path);
  if (match) {
    const kind = match[1] as ReportKind;
    const key = match[2]!;
    if (key === "latest-page") return { index: index(kind), report: report(kind, keys[kind].at(-1)!) };
    if (key.startsWith("navigation/")) return { items: index(kind) };
    if (keys[kind].includes(key)) return report(kind, key);
  }
});

before(async () => { web = await startWebServer(api); });
after(() => web.stop());

/** The masthead's visible text (the archive's has the same frame). */
function masthead(html: string): string {
  const header = /<header class="pt-5 lg:pt-0">([\s\S]*?)<\/header>/.exec(html);
  assert.ok(header, "the report masthead is rendered");
  return header[1]!.replace(/<[^>]+>/g, "");
}

for (const kind of kinds) {
  test(`the ${kind} masthead numbers the newest of 405 issues 405, not the navigation's 400`, async () => {
    const response = await fetch(`${web.origin}/${kind}`);
    assert.equal(response.status, 200, web.logs());
    const visible = masthead(await response.text());
    assert.match(visible, /第\s*405\s*期/);
    assert.doesNotMatch(visible, /第\s*400\s*期/);
  });

  test(`the oldest ${kind} issue, outside the navigation, keeps its number`, async () => {
    const first = keys[kind][0]!;
    assert.ok(!index(kind).some((entry) => entry.key === first));
    const response = await fetch(`${web.origin}/${kind}/${first}`);
    assert.equal(response.status, 200, web.logs());
    assert.match(masthead(await response.text()), /第\s*1\s*期/);
  });

  test(`the ${kind} calendar labels this issue with its own number and makes up none for others`, () => {
    const first = keys[kind][0]!;
    const { cells } = periodGrid(kind, first, index(kind), 1);
    const current = cells.find((cell) => cell.key === first)!;
    assert.equal(current.state, "current");
    assert.match(current.label, /第 1 期/);
    const unlisted = cells.find((cell) => cell.key === keys[kind][1])!;
    assert.doesNotMatch(unlisted.label, /第 \d+ 期/, "an issue the navigation does not list gets no number");
    const stale = periodGrid(kind, first, [{ key: first, issueNumber: 9 }], 10);
    assert.match(stale.cells.find((cell) => cell.key === first)!.label, /第 10 期/, "the report's own number wins over an older navigation");
  });
}

test("the daily archive counts every issue, as the masthead numbers them", async () => {
  const response = await fetch(`${web.origin}/daily/archive`);
  assert.equal(response.status, 200, web.logs());
  assert.match(masthead(await response.text()), /共\s*405\s*期/);
});

// On 2 January 2027 the chip for the 31 December issue read "12月31日" and the 1 January issue's "前一日"
// link "前一日 · 12月31日": both read as 2027's (KKKKhazix/AIHOT#274).
test("a day of another Beijing year carries its year in the phone chip and the prev/next links", () => {
  const days = ["2027-01-02", "2027-01-01", "2026-12-31"].map((key, i) => ({ key, issueNumber: 402 - i }));
  const chips = recentIssues("daily", archiveGroups("daily", days, "zh"), "2027-01-02", "zh");
  assert.deepEqual(chips.map((c) => c.label), ["今天", "1月1日", "2026年12月31日"]);
  const endOfYear = "2026-12-31";
  assert.equal(neighbourLabel("daily", "2026-12-30", "prev", endOfYear), "前一日 · 12月30日");
  assert.equal(neighbourLabel("daily", "2027-01-01", "prev", endOfYear), "前一日 · 2027年1月1日");
  assert.equal(neighbourLabel("daily", "2026-12-30", "prev", endOfYear, "en"), "Previous · Dec 30");
  const newYear = "2027-01-01";
  assert.equal(neighbourLabel("daily", "2026-12-30", "prev", newYear, "en"), "Previous · Dec 30, 2026");
  assert.equal(neighbourLabel("daily", "2026-12-31", "prev", newYear), "前一日 · 2026年12月31日");
  assert.equal(neighbourLabel("daily", "2027-01-02", "next", newYear), "后一日 · 1月2日");
});

test("daily masthead displays the Beijing coverage window in Chinese and English, including across years", async () => {
  assert.equal(
    dailyWindowLabel("2026-12-07T00:00:00.000Z", "2026-12-08T00:00:00.000Z", "zh"),
    "收录 12月7日 08:00 — 12月8日 08:00",
  );
  assert.equal(
    dailyWindowLabel("2026-12-07T00:00:00.000Z", "2026-12-08T00:00:00.000Z", "en"),
    "Covers Dec 7, 08:00 – Dec 8, 08:00 (GMT+8)",
  );
  assert.equal(
    dailyWindowLabel("2026-12-31T00:00:00.000Z", "2027-01-01T00:00:00.000Z", "zh"),
    "收录 2026年12月31日 08:00 — 1月1日 08:00",
  );
  assert.equal(
    dailyWindowLabel("2026-12-31T00:00:00.000Z", "2027-01-01T00:00:00.000Z", "en"),
    "Covers Dec 31, 2026, 08:00 – Jan 1, 08:00 (GMT+8)",
  );
  const first = keys.daily[0]!; // 2020-01-06
  const zhRes = await fetch(`${web.origin}/daily/${first}`);
  assert.equal(zhRes.status, 200, web.logs());
  assert.match(masthead(await zhRes.text()), /收录 1月5日 08:00 — 1月6日 08:00/);
  if (ENGLISH !== null) {
    const enRes = await fetch(`${web.origin}/en/daily/${first}`);
    assert.equal(enRes.status, 200, web.logs());
    assert.match(masthead(await enRes.text()), /Covers Jan 5, 08:00 – Jan 6, 08:00 \(GMT\+8\)/);
  }
  const weeklyRes = await fetch(`${web.origin}/weekly/${keys.weekly[0]!}`);
  assert.equal(weeklyRes.status, 200, web.logs());
  assert.doesNotMatch(masthead(await weeklyRes.text()), /收录/);
});

test("trimReportForLoader preserves exact linkMentions output across deduplicated lead stories, perText caps, and holder spans", () => {
  const cite = (itemId: string, summary: string): ReportCitation => ({
    itemId,
    title: `Title ${itemId}`,
    summary,
    sourceId: "src-1",
    sourceName: "Source",
    sourceUrl: `https://example.com/${itemId}`,
    sourceIconUrl: null,
    firstParty: false,
    publishedAt: "2026-11-20T00:00:00Z",
    available: true,
  });
  const mentions = [
    { href: "/leaderboard/m1", names: ["AlphaOne"] },
    { href: "/leaderboard/m2", names: ["BetaTwo"] },
    { href: "/leaderboard/m3", names: ["GammaThree"] },
    { href: "/leaderboard/m4", names: ["DeltaFour"] },
    { href: "/leaderboard/gpt5", names: ["GPT-5"] },
    { href: "/leaderboard/gpt5-pro", names: ["GPT-5 Pro"] },
    { href: null, names: ["SharedBox"] },
    { href: "/leaderboard/unused", names: ["NeverMentionedModel"] },
  ];
  const full: ReportDetail = {
    kind: "daily",
    key: "2026-11-20",
    issueNumber: 1,
    title: "Test",
    generatedAt: "2026-11-20T08:00:00Z",
    lead: { title: "Lead", leadParagraph: "Lead mentions SharedBox today." },
    leadItemId: "lead-1",
    overview: null,
    highlights: [cite("s1", "Highlight summary should be dropped")],
    sections: [{
      key: "models",
      label: "Models",
      summary: null,
      items: [
        // Deduplicated lead story mentions AlphaOne, which must NOT steal AlphaOne's slot from s1.
        cite("lead-1", "Hidden lead summary mentioning AlphaOne."),
        // Visible story hits perText=3 (AlphaOne, BetaTwo, GammaThree), then mentions GPT-5 Pro (holder!) and DeltaFour.
        cite("s1", "AlphaOne, BetaTwo, GammaThree, GPT-5 Pro and DeltaFour."),
        // Duplicate of s1 must also be deduplicated.
        cite("s1", "AlphaOne, BetaTwo, GammaThree, GPT-5 Pro and DeltaFour."),
        // Second visible story mentions GPT-5 Pro again: GPT-5 must NEVER falsely link inside GPT-5 Pro!
        cite("s2", "Benchmarking GPT-5 Pro against DeltaFour."),
      ],
    }],
    flashes: [cite("f1", "Flash summary dropped")],
    cover: null,
    metrics: {},
    readingMinutes: 1,
    prev: null,
    next: null,
    mentions,
  };

  const trimmed = trimReportForLoader(full);
  assert.equal(trimmed.mentions.some((m) => m.href === "/leaderboard/unused"), false, "unused mentions must be trimmed");
  assert.equal(trimmed.highlights[0]?.summary, null, "highlight summary stripped");
  assert.equal(trimmed.flashes[0]?.summary, null, "flash summary stripped");
  assert.equal("sourceId" in trimmed.sections[0]!.items[0]!, false, "sourceId stripped from story citations");

  // Exact same visible texts that ReportPaper passes to linkMentions():
  const visibleTexts = [
    full.lead!.leadParagraph,
    full.sections[0]!.items[1]!.summary,
    full.sections[0]!.items[3]!.summary,
  ];
  assert.deepEqual(
    linkMentions(visibleTexts, trimmed.mentions),
    linkMentions(visibleTexts, full.mentions),
    "trimmed mentions must yield byte-for-byte identical linkMentions runs including holder spans",
  );
});
