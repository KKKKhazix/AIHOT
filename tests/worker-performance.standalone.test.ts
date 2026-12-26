import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { config } from "@aihot/backend/config";
import { guardedFetch, setOriginConcurrencyLimit } from "@aihot/backend/lib/http-fetch";
import { sha256, stableJson } from "@aihot/backend/lib/ids";
import { ssim } from "@aihot/backend/media/similarity";
import { fromHtml, readWebList } from "@aihot/backend/sources/web-list";
import { fetchListing } from "@aihot/backend/sources/listing-fetch";
import type { SourceRow } from "@aihot/backend/sources/types";
import { reconcileMaterialSource } from "@aihot/backend/content/provenance";
import { sql, type Db } from "@aihot/backend/db";
import { QUEUES, QUEUE_OPTIONS } from "@aihot/backend/jobs/queue";
import { decodeInt8Vector, dotInt8, encodeInt8Vector } from "@aihot/contracts/grouping";
import { ActiveEditorialIndex, SignalWaitingRing } from "@aihot/backend/events/index";
import { hotRankingChanged, type HotEntry } from "@aihot/backend/events/hot";
import { cosine32 } from "@aihot/backend/events/recall";
import { extractSignature } from "@aihot/backend/events/signature";
import { enterModelCircuit, recordModelHealth, type ModelCircuit } from "@aihot/backend/providers/circuit";
import { rejectConnectFailure } from "@aihot/backend/providers/llm";
import { ProviderRejectedError } from "@aihot/backend/providers/receipts";
import { loadArticleImageParts } from "@aihot/backend/editorial/input";
import { filterCover, filterMediaItems, imageStripKey, stripBodyImages } from "@aihot/backend/media/imgproxy";
import { sanitizeBody, trimTrailingChrome } from "@aihot/backend/content/sanitize";

const source = (path: string) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("worker configures the database, image cache and four requests per origin before startup", () => {
  const main = source("apps/worker/src/main.ts").split("await ensureContentTargets()")[0]!;
  assert.match(main, /setDbSessionTimeouts\(\{ statementTimeoutMs: 120_000, idleInTransactionTimeoutMs: 60_000 \}\)/);
  assert.match(main, /setHotImageCacheLimit\(0\)/);
  assert.match(main, /setOriginConcurrencyLimit\(4\)/);
});

test("public share cards are warmed before the first push and ranking comparisons include all displayed fields while ignoring decay drift", () => {
  const notify = source("packages/backend/src/jobs/notify.ts");
  assert.match(notify, /if \(!attempt\) await warmShareImage\(articleId\);[^]*?const outcome = await pushSelected\(articleId\)/);
  const base: HotEntry = {
    rank: 1, storyId: 1, storyPublicId: "p1", title: "Story A", heat: 12.4, trend: "flat", trendPct: 2.1,
    badges: ["new"], participantCount: 4, sourceCount: 3, signalCount: 1, reportCount: 4,
    sourceNames: ["A", "B"], latestAt: "2026-12-10T00:00:00.000Z", firstReportAt: "2026-12-09T20:00:00.000Z",
    representativeItemId: "item-1", representativeUrl: "https://example.org/1", representativeSource: "A",
    participants: [{ sourceId: "s1", name: "A", kind: "editorial", tier: "T1" }],
  };
  assert.equal(hotRankingChanged([base], [{ ...base, heat: 12.2, trendPct: 1.8 }]), false, "decay-only heat/trendPct drift does not trigger cache invalidation");
  assert.equal(hotRankingChanged([base], [{ ...base, heat: 13.4 }]), true, "upward visible heat jump from new evidence invalidates immediately");
  for (const mutated of [
    { ...base, rank: 2 },
    { ...base, storyId: 2 },
    { ...base, title: "Story B" },
    { ...base, trend: "up" as const },
    { ...base, badges: [] },
    { ...base, participantCount: 5 },
    { ...base, sourceCount: 4 },
    { ...base, signalCount: 2 },
    { ...base, sourceNames: ["A", "C"] },
    { ...base, representativeItemId: "item-2" },
    { ...base, participants: [{ sourceId: "s1", name: "A", kind: "editorial" as const, tier: "T2" }] },
  ]) {
    assert.equal(hotRankingChanged([base], [mutated]), true);
  }
});

test("watchdog sends once and outside the claim transaction", () => {
  const watch = source("packages/backend/src/operations/watch.ts");
  const claimEnd = watch.indexOf("if (transition)");
  assert.ok(claimEnd > watch.indexOf("pg_advisory_xact_lock"));
  assert.doesNotMatch(watch.slice(0, claimEnd), /await (wakeAgent|sendAlert)\(/);
  assert.equal(watch.match(/await wakeAgent\(/g)?.length, 1);
});

test("healthy circuit permits require no database, and ambiguous transport errors stay ambiguous", async () => {
  await recordModelHealth("fixture", {probe:null}, false);
  for (const code of ["EAI_AGAIN","ECONNREFUSED","ENETUNREACH","UND_ERR_CONNECT_TIMEOUT"]) {
    assert.throws(() => rejectConnectFailure(new Error("fetch failed", {cause:{code}})),
      e => e instanceof ProviderRejectedError && e.status === null && e.retryable);
  }
  const reset = new Error("body interrupted", {cause:{code:"ECONNRESET"}});
  assert.throws(() => rejectConnectFailure(reset), e => e === reset);
  assert.match(source("packages/backend/src/providers/embeddings.ts"), /\.catch\(rejectConnectFailure\)/);
});

test("a success admitted before a concurrent failure clears it, then healthy calls skip the lock again", async t => {
  let state: ModelCircuit = { failures: 0, firstFailureAt: 0, openUntil: 0, probe: null, probeUntil: 0 };
  const tx = Object.assign(([query]: TemplateStringsArray, value: ModelCircuit) => {
    if (query!.includes("SELECT value")) return [{value: {...state}}];
    assert.match(query!, /UPDATE settings/);
    state = value;
    return [];
  }, {json: (value: ModelCircuit) => value}) as unknown as Db;
  const begin = t.mock.method(sql, "begin", async (run: (tx: Db) => Promise<void>) => run(tx));
  const service = "overlap-fixture";
  const [a, b] = await Promise.all([enterModelCircuit(tx, service, 1000), enterModelCircuit(tx, service, 1000)]);
  assert.equal(b.dirty, false);
  await recordModelHealth(service, a, true);
  assert.equal(state.failures, 1);
  await recordModelHealth(service, b, false);
  assert.equal(state.failures, 0);
  await recordModelHealth(service, b, false);
  assert.equal(begin.mock.callCount(), 2);

  state.failures = 1; // Another worker's failure is observed when admitting the next request.
  assert.equal((await enterModelCircuit(tx, service, 1000)).dirty, true);
  await recordModelHealth(service, b, false);
  assert.equal(state.failures, 0);
  assert.equal(begin.mock.callCount(), 3);
});

test("INT8 quantized vectors and ActiveEditorialIndex scale to 10,000 active facts within latency and memory budgets", () => {
  const a = decodeInt8Vector(encodeInt8Vector([3, 4]))!;
  const zero = decodeInt8Vector(encodeInt8Vector([0, 0]))!;
  assert.ok(Math.abs(dotInt8(a, a) - 1) < 1e-4);
  assert.equal(dotInt8(a, zero), 0);
  assert.equal(dotInt8(a, decodeInt8Vector(encodeInt8Vector([1]))!), 0);

  // Build a 10,000-fact active editorial index with 256d INT8 vectors and measure recall latency.
  const index = new ActiveEditorialIndex();
  const baseMs = Date.parse("2026-12-01T00:00:00Z");
  const basis = (axis: number) => {
    const arr = new Float32Array(256);
    arr[axis % 256] = 1;
    arr[(axis * 7 + 3) % 256] = 0.5;
    return decodeInt8Vector(encodeInt8Vector(arr))!;
  };
  for (let i = 1; i <= 10_000; i++) {
    const sig = extractSignature({
      id: `perf-${i}`,
      title: `PerfVendor${i % 200} releases Model-${i % 500} v${(i % 9) + 1}.${i % 10}`,
      publishedAt: new Date(baseMs + (i % 72) * 3_600_000),
      sourceId: `src-${i % 30}`,
    });
    index.upsertMember(i, Math.ceil(i / 2), sig, basis(i), { factTitle: sig.titleBoth });
  }
  assert.equal(index.size, 10_000);
  const querySig = extractSignature({
    id: "perf-query",
    title: "PerfVendor42 releases Model-42 v7.2",
    publishedAt: new Date(baseMs + 36 * 3_600_000),
  });
  const queryVec = basis(42);
  // Judged against a plain loop over as many vectors, timed in turn: a slow or busy machine slows both. The loop
  // is written out here because dotInt8 is most of a recall: measured against itself, its slowdown would not show.
  const vectors = Array.from({ length: 10_000 }, (_, i) => basis(i + 1).data);
  const plainScan = (query: Int8Array) => {
    let sum = 0;
    for (const vector of vectors) for (let i = 0; i < query.length; i++) sum += query[i]! * vector[i]!;
    return sum;
  };
  let sink = 0;
  const scans: number[] = [];
  const recalls: number[] = [];
  for (let r = -3; r < 15; r++) {
    const t0 = performance.now();
    sink += plainScan(queryVec.data);
    const t1 = performance.now();
    const hits = index.recallFactCandidates(querySig, queryVec, 24);
    const t2 = performance.now();
    assert.ok(hits.length > 0 && hits.length <= 24);
    if (r < 0) continue; // warmup
    scans.push(t1 - t0);
    recalls.push(t2 - t1);
  }
  assert.ok(sink > 0);
  const median = (times: number[]) => times.sort((x, y) => x - y)[Math.floor(times.length / 2)]!;
  const ratio = median(recalls) / median(scans);
  // A recall is two such scans (centroid and member vector) plus ranking.
  assert.ok(ratio < 10, `10,000-fact ActiveEditorialIndex recall took ${ratio.toFixed(1)} times a plain vector scan (expected about 3, < 10)`);
  index.invalidateFact(42);
  assert.equal(index.size, 9_999);
  index.clear();
  assert.equal(index.size, 0);
});

test("cosine handles raw vectors regardless of their length or magnitude", () => {
  const a = Float32Array.from([3, 4]);
  assert.ok(Math.abs(cosine32(a, Float32Array.from([3, 4])) - 1) < 1e-6);
  assert.ok(Math.abs(cosine32(a, Float32Array.from([-6, -8])) + 1) < 1e-6);
  assert.equal(cosine32(a, Float32Array.from([-4, 3])), 0);
});

test("attribution filters by publisher domain before reading discovery records", () => {
  const provenance = source("packages/backend/src/content/provenance.ts").split("let owned =")[1]!;
  assert.match(provenance, /publisherOwnsUrl[\s\S]+?return "unchanged"[\s\S]+?FROM article_discoveries/);
});

test("image review caps fetches at 16 and records unverified/overflow URLs for selective stripping", async () => {
  const validSvgData = (i: number) =>
    `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#${(i + 1).toString(16).padStart(6, "0")}"/></svg>`).toString("base64")}`;
  const badData = "data:image/png;base64,INVALID_PAYLOAD";
  const urls = Array.from({ length: 18 }, (_, i) => (i === 2 ? badData : validSvgData(i)));
  const loaded = await loadArticleImageParts(urls);
  // 15 valid images among the first 16 load into parts; #2 fails decoding and valid #17-#18 are never loaded past the cap.
  assert.equal(loaded.parts.length, 15);
  assert.equal(loaded.unverifiedCount, 3);
  assert.deepEqual(loaded.unverifiedUrls, [badData, urls[16], urls[17]]);

  const badUrl = "https://cdn.example/fail.png?a=1&b=2";
  const goodUrl = "https://cdn.example/ok.png";
  const stripped = [badUrl, imageStripKey(badData)];
  assert.ok(stripped[1]!.startsWith("data-sha256:") && stripped[1]!.length < 80);

  const html = [
    `<figure><picture><img src="${badUrl.replace("&", "&amp;")}" alt="bad"></picture><figcaption>Broken</figcaption></figure>`,
    `<figure><img src="${badUrl}" alt="bad"><p>Figure prose kept</p><a href="https://example.org/fig-link">Figure link kept</a></figure>`,
    `<p><a href="https://example.org/x"><img src="${badData}"></a></p>`,
    `<p><a href="https://example.org/keep">Keep link <img src="${badUrl}"></a></p>`,
    `<figure><img src="${goodUrl}" alt="good"><img src="${badUrl}" alt="bad"></figure>`,
    `<figure><table><tr><td>metric</td></tr></table><img src="${badUrl}"></figure>`,
    `<video src="https://video.twimg.com/v.mp4" poster="${badUrl}"></video>`,
    `<p>Verified prose.</p>`,
  ].join("");
  const cleaned = stripBodyImages(html, stripped);
  assert.ok(!cleaned.includes("fail.png") && !cleaned.includes("INVALID_PAYLOAD"), "all stripped URLs and data URIs removed");
  assert.ok(!cleaned.includes("Broken") && !cleaned.includes("https://example.org/x"), "empty figure and image-only link removed");
  assert.ok(cleaned.includes("Figure prose kept") && cleaned.includes("https://example.org/fig-link") && cleaned.includes("Figure link kept"), "figure prose and text link survive image stripping");
  assert.ok(cleaned.includes("Keep link") && cleaned.includes("https://example.org/keep"), "link with text preserved");
  assert.ok(cleaned.includes(goodUrl) && cleaned.includes("<table>") && cleaned.includes("Verified prose."));
  assert.ok(cleaned.includes("https://video.twimg.com/v.mp4") && !cleaned.includes("poster="), "video kept without unverified poster");

  assert.equal(filterCover({ url: badUrl }, stripped), null);
  assert.deepEqual(filterCover({ url: goodUrl }, stripped), { url: goodUrl });
  assert.deepEqual(
    filterMediaItems([
      { kind: "image", url: badUrl },
      { kind: "image", url: goodUrl },
      { kind: "video", url: "https://video.twimg.com/v.mp4", poster: badUrl },
    ], stripped),
    [
      { kind: "image", url: goodUrl },
      { kind: "video", url: "https://video.twimg.com/v.mp4", poster: null },
    ],
  );
});

test("single-pass body cleanup preserves the existing normalization and footer rules", () => {
  for (const html of ["  leading <em>text</em> <div>story</div><p>Subscribe</p>", "<p>正文。（本文首发于某某App）</p>",
    "<div><a href='/story'><img src='/photo'></a></div><hr>", "<p>正文</p>分享：", "<p>正文</p><p>Topics</p><hr>"]) {
    const normalized = sanitizeBody(html, "https://example.org");
    const reused = trimTrailingChrome(normalized);
    assert.equal(reused, trimTrailingChrome(normalized));
  }
});

test("origin limits admit eight by default, four on workers, and leave other origins free", async () => {
  const original = getGlobalDispatcher();
  const privateSetting = config.allowPrivateNetworkFetch;
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  config.allowPrivateNetworkFetch = true;
  const read = (host: string) => guardedFetch(`http://${host}.invalid/`, { route: "direct", timeoutMs: 2000 });
  try {
    for (const [limit, admitted] of [[undefined, 8], [4, 4], [0, 10], [-1, 10]] as const) {
      if (limit !== undefined) setOriginConcurrencyLimit(limit);
      const release = Promise.withResolvers<string>();
      let calls = 0;
      mock.get("http://slow.invalid").intercept({ path: "/" }).reply(200, () => {
        calls++;
        return release.promise;
      }).times(10);
      mock.get("http://fast.invalid").intercept({ path: "/" }).reply(200, "ready");
      const slow = Promise.all(Array.from({length: 10}, () => read("slow")));
      try {
        assert.equal((await read("fast")).text(), "ready");
        assert.equal(calls, admitted);
      } finally {
        release.resolve("ready");
        await slow;
      }
      assert.equal(calls, 10);
    }
  } finally {
    setOriginConcurrencyLimit(8);
    config.allowPrivateNetworkFetch = privateSetting;
    setGlobalDispatcher(original);
    await mock.close();
  }
});

test("a paid request that expires in its local origin queue can retry without an unknown receipt", async t => {
  const mock = new MockAgent();
  const original = getGlobalDispatcher();
  const allowPrivate = config.allowPrivateNetworkFetch;
  t.after(async () => {
    setOriginConcurrencyLimit(8);
    config.allowPrivateNetworkFetch = allowPrivate;
    setGlobalDispatcher(original);
    await mock.close();
  });
  config.allowPrivateNetworkFetch = true;
  setOriginConcurrencyLimit(1);
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  const origin = "http://paid.invalid";
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  mock.get(origin).intercept({path: "/occupied"}).reply(200, () => { started.resolve(); return release.promise; });
  const deadline = setTimeout(() => release.resolve("done"), 2000);
  const occupied = guardedFetch(origin + "/occupied", {route: "direct"});
  try {
    await started.promise;
    const opts = {route: "direct" as const, timeoutMs: 30, beforeSendError: rejectConnectFailure};
    await assert.rejects(guardedFetch(origin + "/paid", opts),
      e => e instanceof ProviderRejectedError && e.retryable && e.status === null);
    mock.get("http://redirect.invalid").intercept({path: "/"}).reply(302, "", {headers: {location: origin + "/paid"}});
    await assert.rejects(guardedFetch("http://redirect.invalid", opts), {name: "TimeoutError"});
  } finally {
    clearTimeout(deadline);
    release.resolve("done");
    await occupied;
  }
  const timeout = t.mock.method(AbortSignal, "timeout");
  mock.get(origin).intercept({path: "/listing"}).reply(200, "listing");
  await fetchListing(origin + "/listing", {route: "direct", timeoutMs: 25_000});
  const firstBudget = timeout.mock.calls[0]!.arguments[0];
  assert.ok(firstBudget > 12_000 && firstBudget <= 25_000);
  const pool = source("packages/backend/src/lib/http-fetch.ts").split("function destinationPool(")[1]!.split("\n}")[0]!;
  assert.doesNotMatch(pool, /headersTimeout/, "the destination pool must respect each caller's response deadline");
});

test("attribution reads current T1 rules and checks discovery only for a different matching publisher", async () => {
  const identity = { source_id: "feed", url: "https://publisher.test/news/item" };
  const owner = { id: "publisher", kind: "web_list", config: { url: "https://publisher.test/news" } };
  const rules = [{ id: "unrelated", kind: "web_list", config: { url: "https://elsewhere.test/" } }];
  const queries: string[] = [];
  const db = ((parts: TemplateStringsArray, ...values: unknown[]) => {
    const query = parts.join("?");
    if (query.includes("FROM sources")) {
      assert.match(query, /WHERE tier = 'T1'/);
      assert.doesNotMatch(query, /\b(?:article_discoveries|analyses|publications|articles)\b/i);
      queries.push("sources");
      return [...rules];
    }
    assert.match(query, /FROM article_discoveries/);
    assert.deepEqual(values, ["article", [owner.id]]);
    queries.push("discoveries");
    return [];
  }) as unknown as Db;

  async function check(sourceId = identity.source_id) {
    queries.length = 0;
    assert.equal(await reconcileMaterialSource(db, "article", undefined, { ...identity, source_id: sourceId }), "unchanged");
    return [...queries];
  }
  assert.deepEqual(await check(), ["sources"]);
  rules.push(owner);
  assert.deepEqual(await check(), ["sources", "discoveries"]);
  assert.deepEqual(await check(owner.id), ["sources"]);
  rules.pop();
  assert.deepEqual(await check(), ["sources"]);
});

test("HTML listing cards preserve title, date, link resolution and deduplication", () => {
  const source: SourceRow = { id: "example", name: "Example", kind: "web_list", tier: "T2",
    participation_mode: "editorial", uses: [], interval_minutes: 30, enabled: true, cursor: null, fail_count: 0,
    config: {itemSelector:".story",linkSelector:"a",titleSelector:"strong",publishedAtSelector:"time"} };
  const card = '<div class="story"><a href="/a"><strong>A &amp; B</strong></a><time datetime="2025-01-23"></time></div>';
  const items = fromHtml(card + card, "https://feed.test/news", source);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.url, "https://feed.test/a");
  assert.equal(items[0]!.title, "A & B");
  assert.equal(items[0]!.publicationTime, "2025-01-23");
});

test("a validated MiMo homepage still reads changing blog chunks without conditional headers", async t => {
  const mock = new MockAgent();
  const original = getGlobalDispatcher();
  const previous = { allowPrivateNetworkFetch: config.allowPrivateNetworkFetch, egressProxyUrl: config.egressProxyUrl };
  t.after(async () => {
    Object.assign(config, previous);
    setGlobalDispatcher(original);
    await mock.close();
  });
  config.allowPrivateNetworkFetch = true;
  config.egressProxyUrl = null;
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  const origin = "https://publisher.invalid";
  const feed = { adapter: "mimo_home", url: origin + "/" };
  const listing = { configHash: sha256(stableJson(feed)), responseUrl: feed.url, etag: '"shell"', lastModified: "Thu, 01 Oct 2026 00:00:00 GMT" };
  const source: SourceRow = { id: "blog", name: "Blog", kind: "web_list", tier: "T1", enabled: true,
    participation_mode: "editorial", uses: [], interval_minutes: 30, fail_count: 0, config: feed, cursor: { listing } };
  const site = mock.get(origin);
  site.intercept({ path: "/", headers: h => !("if-none-match" in h || "if-modified-since" in h) })
    .reply(200, '<html><body><script src="/app.js"></script></body></html>', {headers: {etag: listing.etag}}).times(2);
  site.intercept({ path: "/app.js" }).reply(200,
    '{path:"/",load:()=>r.e("blog")};r.p="/";"static/js/async/"+i+"."+{blog:"abc"}[i]+".js"').times(2);
  for (const slug of ["first", "second"]) {
    site.intercept({ path: "/static/js/async/blog.abc.js" }).reply(200,
      `sectionTitle:"Blog",blogs:[{title:"${slug}",link:"/blog/${slug}"}]`);
    const result = await readWebList(source);
    assert.equal(result.notModified, false);
    assert.equal(result.validator, null);
    assert.deepEqual(result.candidates.map(c => c.url), [origin + "/blog/" + slug]);
  }
});

test("direct detail reads overlap and a Jina budget refusal leaves the remaining pages unattempted", () => {
  execFileSync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { mock } from "node:test";
    import { BudgetExceededError } from "@aihot/backend/providers/receipts";
    import * as webList from "@aihot/backend/sources/web-list";
    let fetchDetail;
    mock.module("@aihot/backend/sources/web-list", {namedExports: {
      ...webList, fetchDetail: (...args) => fetchDetail(...args),
    }});
    const { enrichDetails } = await import("@aihot/backend/sources/collect");
    const direct = "https://publisher.test/list";
    const jina = "https://r.jina.ai/" + direct;
    for (const [url, detail, paid] of [
      [direct, {publishedAtRegex: "(.*)"}, false], [jina, {publishedAtSelector: "time"}, false],
      [jina, {publishedAtRegex: "(.*)"}, true], [jina, {titleRegex: "(.*)", titleAuthoritative: true}, true],
    ]) {
      let attempts = 0, active = 0, peak = 0;
      fetchDetail = async () => {
        const current = ++attempts;
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        if (paid && current === 2) throw new BudgetExceededError("jina", "minute", 60);
        return {publishedAt: null, publicationTime: null, title: null, summary: null, body: null};
      };
      const candidates = Array.from({length: 5}, (_, i) => ({
        identityKey: String(i), title: "Article " + i, url: "https://publisher.test/" + i,
      }));
      const source = {id: "fixture", participation_mode: "hot_signal", uses: [], config: {url, detail}};
      const reads = await enrichDetails(candidates, source, new Map(),
        {budget: 5, datedOut: {}, retries: {}, admits: () => true});
      assert.equal(peak, paid ? 1 : 4);
      assert.equal(attempts, paid ? 2 : 5);
      assert.equal(reads.pending, paid ? 4 : 0);
      assert.deepEqual(reads.failures, []);
    }
  `], {timeout: 10_000, stdio: "pipe"});
});

test("large-image SSIM preserves fine-detail differences and scores identical inputs one", () => {
  const width = 1024, height = 16;
  const values = Float32Array.from({length: width * height}, (_, i) => i % 2 ? 255 : 0);
  const reference = { values, width, height };
  assert.equal(ssim(reference, reference), 1);
  assert.ok(ssim(reference, {values: values.map(v => 255 - v), width, height})! < 0);
});

test("every engine queue wakes the worker on enqueue", () => {
  for (const name of Object.values(QUEUES)) {
    assert.equal(QUEUE_OPTIONS[name]?.notify, true, `enable notify for ${name} in QUEUE_OPTIONS`);
  }
  assert.equal(QUEUE_OPTIONS[QUEUES.rematch]?.retryLimit, 2);
  assert.equal(QUEUE_OPTIONS[QUEUES.rematch]?.retryDelay, 30);
});

test("SignalWaitingRing enforces bounded capacity, 48h expiry, evidence-version re-evaluation, and retry cap", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const ring = new SignalWaitingRing(48, 2, 3);
  const factVec = decodeInt8Vector(encodeInt8Vector([1, 0, 0, 0]))!;
  const factSig = extractSignature({ id: "f1", title: "Acme launches Atlas v2" });
  const entry = (articleId: string, ageHours: number, attempts = 0) => ({
    articleId,
    revision: 1,
    sourceId: "src-x",
    observedAtMs: now - ageHours * 3_600_000,
    vec: factVec,
    sig: extractSignature({ id: articleId, title: "Atlas v2 reactions" }),
    evaluatedVersions: new Map<number, number>(),
    attempts,
  });

  ring.put(entry("old-post", 50));
  ring.put(entry("live-post", 2));
  assert.equal(ring.size, 2);
  // Capacity=2 evicts oldest inserted entry when a 3rd arrives.
  ring.put(entry("capped-post", 1, 3));
  assert.equal(ring.size, 2);
  assert.equal(ring.get("old-post"), undefined);

  // Only live-post matches at evidenceVersion=1 (capped-post already spent 3 attempts).
  assert.deepEqual(
    ring.findMatchesForFact(101, 1, factSig, factVec, 0.735, now).map((e) => e.articleId),
    ["live-post"],
  );
  // Once evaluated at version 1, same version skips it, while version 2 wakes it again.
  ring.get("live-post")!.evaluatedVersions.set(101, 1);
  assert.deepEqual(ring.findMatchesForFact(101, 1, factSig, factVec, 0.735, now), []);
  assert.deepEqual(
    ring.findMatchesForFact(101, 2, factSig, factVec, 0.735, now).map((e) => e.articleId),
    ["live-post"],
  );
  // Expired posts are evicted during scan.
  ring.put(entry("expired", 60));
  assert.equal(ring.findMatchesForFact(101, 3, factSig, factVec, 0.735, now).some((e) => e.articleId === "expired"), false);
  assert.equal(ring.get("expired"), undefined);
  ring.clear();
  assert.equal(ring.size, 0);
});

test("translation candidates exclude declared Chinese in SQL and apply the shared heuristic before the limit", () => {
  const scan = source("packages/backend/src/editorial/translate.ts").split("export async function translatePending")[1]!.split("const done:")[0]!;
  assert.match(scan, /split_part\(replace\(lower\(coalesce\(a\.language, ''\)\), '_', '-'\), '-', 1\) <> 'zh'/);
  assert.doesNotMatch(scan.split("`")[1]!, /regexp_count|\bLIMIT\b/i);
  assert.match(scan, /filter\(row => !isChineseText\(row\.text \?\? "", row\.language\)\)\.slice/);
});

test("the English change check only probes indexed columns on large tables", () => {
  const mark = source("packages/backend/src/editorial/english.ts").split("const mark =")[1]!.split("`)[0]")[0]!;
  const probes = [...mark.matchAll(/\(SELECT ([^\n]+?) FROM (publications|stories|facts|audit_log|hot_rankings)\b/gi)]
    .map(([, cols, table]) => [table, cols]);
  assert.deepEqual(probes, [
    ["publications", "max(updated_at)::text"], ["stories", "max(id)"], ["stories", "max(latest_at)::text"],
    ["facts", "max(id)"], ["audit_log", "max(id)"], ["hot_rankings", "entries"],
  ]);
  assert.match(mark, /max\(latest_at\)::text FROM stories WHERE merged_into IS NULL/);
  assert.match(mark, /array_agg\(e->>'storyId' ORDER BY ord\)\s+FROM \(SELECT entries FROM hot_rankings WHERE published ORDER BY computed_at DESC LIMIT 1\) h,\s+jsonb_array_elements\(h\.entries\) WITH ORDINALITY AS entry\(e, ord\)/);
});

test("committed digest writes, clears and receipt releases wake the next English scan", () => {
  const digest = source("packages/backend/src/events/digest.ts");
  assert.match(digest, /if \(cleared\.count\) invalidateEnglishIdleMark\(\)/);
  assert.match(digest, /return true;\s*\}\);\s*if \(updated\) invalidateEnglishIdleMark\(\)/);
  const recover = source("packages/backend/src/operations/recover.ts");
  assert.match(recover, /requeued \};\s*\}\);\s*if \(released\) invalidateEnglishIdleMark\(\)/);

  execFileSync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { mock } from "node:test";
    import * as db from "@aihot/backend/db";
    import * as edition from "@aihot/contracts/english";
    let scans = 0, onScan;
    const sql = ([query]) => {
      if (query?.includes("AS audit_id")) return [{audit_id: 1}];
      if (query?.includes("SELECT DISTINCT s.name FROM sources s")) {
        scans++;
        onScan?.();
      }
      return [];
    };
    mock.module("@aihot/backend/db", {namedExports: {...db, sql}});
    mock.module("@aihot/contracts/english", {namedExports: {...edition, ENGLISH: {glossary: {}}}});
    mock.module("@aihot/backend/site/meta", {namedExports: {loadChangelog: () => ({releases: []})}});
    mock.module("@aihot/backend/publication/topics", {namedExports: {
      ...await import("@aihot/backend/publication/topics"), listTopicSummaries: () => ({groups: [], topics: []}),
    }});
    const {translateEnglish, invalidateEnglishIdleMark} = await import("@aihot/backend/editorial/english");
    await translateEnglish();
    await translateEnglish();
    assert.equal(scans, 1, "unchanged inputs reuse the idle mark");
    invalidateEnglishIdleMark();
    onScan = invalidateEnglishIdleMark;
    await translateEnglish();
    assert.equal(scans, 2, "invalidation wakes a scan with the same database mark");
    onScan = undefined;
    await translateEnglish();
    await translateEnglish();
    assert.equal(scans, 3, "an invalidation during the scan survives until the next tick");
  `], {timeout: 10_000, stdio: "pipe"});
});

test("analysis merges unselected structure+summary on a shared model, runs selected structure+understand in parallel, and overlaps structure+score when split", () => {
  execFileSync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { mock } from "node:test";
    import * as provider from "@aihot/backend/providers/llm";
    import * as models from "@aihot/backend/editorial/models";
    import { ProviderRejectedError } from "@aihot/backend/providers/receipts";
    const written = new Error("reached writing");
    let score, structure, scored, calls, splitModels = false;
    mock.module("@aihot/backend/editorial/models", {namedExports: {
      ...models,
      modelFor: async () => "fixture",
      modelRoute: async (cap) => ({model: splitModels && cap === "structure" ? "fixture-struct" : "fixture"}),
    }});
    mock.module("@aihot/backend/providers/llm", {namedExports: {
      ...provider, chatJson: async ({purpose}) => {
        calls.push(purpose);
        if (purpose === "prefilter_article") return {data: {label: "PASS"}};
        if (purpose === "structure_article") return structure.promise;
        if (purpose === "score_article") {
          scored.resolve();
          return {data: {attentionScore: score}};
        }
        throw written;
      },
    }});
    const {runAnalysis} = await import("@aihot/backend/editorial/analyze");
    const article = {id: "fixture", revision: 1, title: "Analysis fixture", url: "https://example.test/report",
      bodyStatus: "ok", bodyText: "The report explains the evaluation results.".repeat(10), media: [],
      xPost: null, source: {name: "Fixture", kind: "rss", tier: "T1", firstParty: true}};

    // 1. Shared model (default): unselected merges into structure_summarize_article; selected runs structure and understand in parallel.
    splitModels = false;
    for (const failure of [new Error("structure failed"), new ProviderRejectedError("content_filter", 400, false), null]) {
      score = 100;
      calls = [];
      structure = Promise.withResolvers();
      scored = Promise.withResolvers();
      const done = assert.rejects(runAnalysis(article), error => error === (failure ?? written));
      await scored.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls.filter(p => p === "score_article").length, 1, "out-of-band score early-stops after 1 vote");
      assert.ok(calls.includes("structure_article"));
      assert.deepEqual(calls.filter(p => p === "understand_article"), ["understand_article"], "selected structure and understand run concurrently");
      if (failure) structure.reject(failure);
      else structure.resolve({data:{subjects: [], tags: [], scope: "single"}});
      await done;
      assert.deepEqual(calls.filter(p => p === "summarize_article"), []);
    }
    score = 0;
    calls = [];
    scored = Promise.withResolvers();
    await assert.rejects(runAnalysis(article), error => error === written);
    assert.deepEqual(calls, ["prefilter_article", "score_article", "structure_summarize_article"]);

    // 2. Split models (admin override): score and structure still overlap in parallel, and only successful structure allows writing.
    splitModels = true;
    for (const failure of [new Error("structure failed"), new ProviderRejectedError("content_filter", 400, false), null]) {
      for (score of [0, 100]) {
        calls = [];
        structure = Promise.withResolvers();
        scored = Promise.withResolvers();
        const done = assert.rejects(runAnalysis(article), error => error === (failure ?? written));
        await scored.promise;
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(calls.includes("structure_article") && calls.includes("score_article"));
        const writing = () => calls.filter(p => ["understand_article", "summarize_article"].includes(p));
        assert.deepEqual(writing(), []);
        if (failure) structure.reject(failure);
        else structure.resolve({data:{subjects: [], tags: [], scope: "single"}});
        await done;
        assert.deepEqual(writing(), failure ? [] : [score ? "understand_article" : "summarize_article"]);
      }
    }
  `], {timeout: 10_000, stdio: "pipe"});
});

test("critical-band scoring early-stops outside [threshold - 12, threshold + 12] and fails closed on incomplete in-band votes", async () => {
  const { SCORE_CRITICAL_BAND, scoreNeedsSecondVote, scoresAtThreshold, scoresSelect, shownScore, STRUCTURE_SUMMARIZE_SYSTEM } = await import("@aihot/backend/editorial/analyze");
  const { buildWritingDirectives } = await import("@aihot/backend/editorial/writing");
  const { selectionThresholdMetrics } = await import("../scripts/eval-selection-core.ts");
  assert.equal(SCORE_CRITICAL_BAND, 12);
  const T = 60;
  assert.equal(scoreNeedsSecondVote(T - 13, T), false);
  assert.equal(scoreNeedsSecondVote(T - 12, T), true);
  assert.equal(scoreNeedsSecondVote(T, T), true);
  assert.equal(scoreNeedsSecondVote(T + 12, T), true);
  assert.equal(scoreNeedsSecondVote(T + 13, T), false);

  const mk = (values: number[], threshold = T, refused = false) => ({ model: "m", threshold, values, receiptIds: values.map((_, i) => i + 1), reused: false, ...(refused ? { refused: true } : {}) });
  // Out-of-band single-vote early stop.
  assert.equal(shownScore(mk([T + 13])), T + 13);
  assert.equal(scoresSelect(mk([T + 13])), true);
  assert.equal(shownScore(mk([T - 13])), T - 13);
  assert.equal(scoresSelect(mk([T - 13])), false);
  // In-band single vote without 2nd vote must fail closed.
  assert.equal(shownScore(mk([T])), null);
  assert.equal(scoresSelect(mk([T])), false);
  assert.equal(shownScore(mk([T + 12])), null);
  assert.equal(scoresSelect(mk([T + 12])), false);
  // In-band two votes.
  assert.equal(shownScore(mk([T + 1, T - 1])), T);
  assert.equal(scoresSelect(mk([T + 1, T - 1])), true);
  assert.equal(shownScore(mk([T, T - 1])), T - 1);
  assert.equal(scoresSelect(mk([T, T - 1])), false);
  // Refused scores always fail closed.
  assert.equal(shownScore(mk([T + 20], T, true)), null);
  assert.equal(scoresSelect(mk([T + 20], T, true)), false);

  // Threshold sweep projects raw 2-vote runs onto each swept threshold's exact critical band
  // and marks incomplete 1-vote in-band cases unavailable rather than falsely rejected.
  assert.deepEqual(scoresAtThreshold(mk([74, 82], 60), 60)?.values, [74]);
  assert.deepEqual(scoresAtThreshold(mk([74, 82], 60), 76)?.values, [74, 82]);
  const sweepFull = selectionThresholdMetrics([{ gold: "select", available: true, passed: true, scores: mk([74, 82], 60) }], 76);
  assert.equal(sweepFull.sel, 1, "raw 2-vote [74, 82] selects at swept threshold 76");
  const sweepIncomplete = selectionThresholdMetrics([{ gold: "select", available: true, passed: true, scores: mk([74], 60) }], 76);
  assert.equal(sweepIncomplete.decisive, 0, "1-vote [74] cannot falsely decide swept threshold 76 where vote 2 would have run");

  // Merged writing directives never embed wall-clock `new Date()`, keeping receipts deterministic across midnight.
  const baseInput = { title: "Launch", text: "Go build!", sourceKind: "x_search", mainText: "Go build!", publishedAt: new Date("2026-12-09T15:59:00Z"), discoveredAt: new Date("2026-12-09T15:59:30Z") };
  assert.doesNotMatch(buildWritingDirectives(baseInput), /今天：|【时间锚点】/, "X posts carry no wall-clock date");
  const articleDirectives = buildWritingDirectives({ ...baseInput, sourceKind: "rss", mainText: undefined, text: "A lab launched a model with full pricing details." });
  assert.doesNotMatch(articleDirectives, /今天：/, "article directives anchor on immutable discoveredAt, never wall-clock today");
  assert.match(articleDirectives, /收录日期：2026-12-09/);

  // Merged prompt preserves short_post quote-teaser exception and scopes answer-first summary to article/long_post.
  assert.match(STRUCTURE_SUMMARIZE_SYSTEM, /引用式 teaser 例外/);
  assert.match(STRUCTURE_SUMMARIZE_SYSTEM, /仅适用于 `article` 与 `long_post` 模式/);
});

test("truncateBodyHeadTail preserves head and tail without splitting UTF-16 surrogate pairs", async () => {
  const { MAX_BODY_CHARS, MAX_BODY_HEAD_CHARS, MAX_BODY_TAIL_CHARS, truncateBodyHeadTail } = await import("@aihot/backend/editorial/writing");
  assert.equal(MAX_BODY_CHARS, 12_000);
  assert.equal(MAX_BODY_HEAD_CHARS, 9_000);
  assert.equal(MAX_BODY_TAIL_CHARS, 3_000);

  const short = "🚀".repeat(MAX_BODY_CHARS);
  assert.equal(truncateBodyHeadTail(short), short, "exact codepoint limit stays untouched even when UTF-16 length is 2x");

  // Place emojis right across both the 9,000-codepoint head cut and the 3,000-codepoint tail cut.
  const body = "a".repeat(8_999) + "🚀🔥" + "m".repeat(5_000) + "🎯✨" + "z".repeat(2_999);
  const out = truncateBodyHeadTail(body);
  assert.ok(out.startsWith("a".repeat(8_999) + "🚀"), "keeps exact 9,000 head codepoints including boundary emoji");
  assert.ok(out.endsWith("✨" + "z".repeat(2_999)), "keeps exact 3,000 tail codepoints including boundary emoji");
  assert.match(out, /此处省略中段 5002 字符/);
  // Verify zero unpaired UTF-16 surrogates anywhere in the output.
  for (let i = 0; i < out.length; i++) {
    const c = out.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = out.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `unpaired high surrogate at ${i}`);
      i++;
    } else {
      assert.ok(c < 0xdc00 || c > 0xdfff, `unpaired low surrogate at ${i}`);
    }
  }
});

test("the English worker avoids SQL SHA-256 full-table scans on publications", () => {
  const eng = source("packages/backend/src/editorial/english.ts");
  assert.doesNotMatch(eng, /sha256\s*\(\s*convert_to/i, "never hash publications columns in SQL");
  assert.match(eng, /p\.visibility = 'public' AND p\.selected AND p\.timeline_at >/);
  assert.match(eng, /p\.visibility = 'public' AND p\.indexable AND p\.timeline_at >/);
  assert.match(eng, /p\.updated_at >=/);
});

test("the English on-demand guard blocks bots, spoofed SSR headers and rate floods while allowing bounded human browser demand", async () => {
  const { createEnglishDemandGuard, isHumanBrowserUa } = await import("../apps/api/src/http/english-demand.ts");
  const { englishDemandHeaders } = await import("../apps/web/app/lib/api.server.ts");

  const browserUa = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  assert.equal(isHumanBrowserUa(browserUa), true);
  for (const bad of ["", "curl/8.5.0", "lightMyRequest", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Mozilla/5.0 HeadlessChrome/131.0.0.0", "Mozilla/5.0 (compatible; GPTBot/1.0)"]) {
    assert.equal(isHumanBrowserUa(bad), false, `reject UA: ${bad}`);
  }

  // SSR header forwarding filters zh, prefresh, and bots before hitting the API.
  assert.equal(englishDemandHeaders(new Request("http://web.local/items/a", { headers: { "user-agent": browserUa } }), "zh"), undefined);
  assert.equal(englishDemandHeaders(new Request("http://web.local/en/items/a", { headers: { "user-agent": "Googlebot/2.1" } }), "en"), undefined);
  assert.equal(englishDemandHeaders(new Request("http://web.local/en/items/a", { headers: { "user-agent": browserUa, "x-aihot-internal-prefresh": "tok" } }), "en"), undefined);
  assert.deepEqual(
    englishDemandHeaders(new Request("http://web.local/en/items/a", { headers: { "user-agent": browserUa, "x-real-ip": "198.51.100.7" } }), "en"),
    { "x-aihot-client-ua": browserUa, "x-aihot-client-ip": "198.51.100.7" },
  );

  let clock = 1_700_000_000_000;
  const submitted: Array<{ kind: string; key: string }> = [];
  const guard = createEnglishDemandGuard({
    enabled: () => true,
    now: () => clock,
    submit: (target, singletonKey) => { submitted.push({ kind: target.kind, key: singletonKey }); },
  });

  const fakeReq = (headers: Record<string, string>, remoteAddress = "127.0.0.1") =>
    ({ headers, socket: { remoteAddress } }) as unknown as import("fastify").FastifyRequest;

  // External caller trying to spoof x-aihot-ssr + x-aihot-client-ua while sending bot UA is rejected.
  assert.equal(
    guard(fakeReq({ "user-agent": "curl/8.5.0", "x-real-ip": "198.51.100.1", "x-aihot-ssr": "1", "x-aihot-client-ua": browserUa }), { kind: "item", id: "spoof-1" }),
    false,
  );
  // Loopback SSR missing x-aihot-client-ua (bot filtered by apps/web) is rejected.
  assert.equal(guard(fakeReq({ "x-aihot-ssr": "1", "user-agent": "undici" }), { kind: "item", id: "ssr-bot" }), false);

  // Legitimate loopback SSR human visit succeeds, deduplicates the same target for 10 min, and caps per-IP at 3/10min.
  const ssrHuman = (ip: string) => fakeReq({ "x-aihot-ssr": "1", "x-aihot-client-ua": browserUa, "x-aihot-client-ip": ip });
  assert.equal(guard(ssrHuman("198.51.100.2"), { kind: "item", id: "i1" }), true);
  assert.equal(guard(ssrHuman("198.51.100.3"), { kind: "item", id: "i1" }), false, "same target cooled down across IPs");
  assert.equal(guard(ssrHuman("198.51.100.2"), { kind: "item", id: "i2" }), true);
  assert.equal(guard(ssrHuman("198.51.100.2"), { kind: "item", id: "i3" }), true);
  assert.equal(guard(ssrHuman("198.51.100.2"), { kind: "item", id: "i4" }), false, "per-IP 10-min cap blocks 4th request");

  // Global 10-min cap (10 total) stops distributed floods across many IPs.
  for (let k = 4; k <= 10; k++) {
    assert.equal(guard(ssrHuman(`198.51.100.${k + 10}`), { kind: "item", id: `g-${k}` }), true);
  }
  assert.equal(guard(ssrHuman("198.51.100.99"), { kind: "item", id: "g-11" }), false, "global 10-min cap blocks 11th request");
  assert.equal(submitted.length, 10);

  // After 10 minutes + 1ms, the short window clears until the 24h cap (60) is hit.
  for (let window = 1; window <= 5; window++) {
    clock += 10 * 60_000 + 1;
    for (let k = 0; k < 10; k++) {
      assert.equal(guard(ssrHuman(`198.51.${window}.${k}`), { kind: "story", storyId: window * 100 + k }), true);
    }
  }
  assert.equal(submitted.length, 60);
  clock += 10 * 60_000 + 1;
  assert.equal(guard(ssrHuman("198.51.99.1"), { kind: "item", id: "over-day-cap" }), false, "24h global cap blocks 61st request");

  // Async enqueue rejection rolls back cooldown and quotas and logs a warning instead of locking out the target.
  let shouldFail = true;
  let warnings = 0;
  const retryable = createEnglishDemandGuard({
    enabled: () => true,
    now: () => clock,
    submit: () => (shouldFail ? Promise.reject(new Error("queue unavailable")) : Promise.resolve("job-1")),
  });
  const warnReq = {
    headers: { "x-aihot-ssr": "1", "x-aihot-client-ua": browserUa, "x-aihot-client-ip": "198.51.100.55" },
    socket: { remoteAddress: "127.0.0.1" },
    log: { warn: () => { warnings++; } },
  } as unknown as import("fastify").FastifyRequest;
  assert.equal(retryable(warnReq, { kind: "item", id: "transient-fail" }), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(warnings, 1, "async enqueue rejection must be logged");
  shouldFail = false;
  assert.equal(retryable(warnReq, { kind: "item", id: "transient-fail" }), true, "rolled-back target must be immediately retryable after transient failure");
});

test("unified KeyedCircuit, WindowBudgetCircuit, and gzipped page snapshot store honor cooldown, snapshot/restore, and legacy fallback", async (t) => {
  const { mkdtempSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { KeyedCircuit, WindowBudgetCircuit } = await import("@aihot/backend/lib/circuit");
  const {
    canonicalizePageText, computeLineDiff, deletePageSnapshot, hasPageSnapshot, pageSnapshotPath, prunePageSnapshots, readPageSnapshot, writePageSnapshot,
  } = await import("@aihot/backend/content/web-page");

  // 1. KeyedCircuit distinct-window + snapshot/restore.
  const distinct = new KeyedCircuit({ mode: "distinct-window", threshold: 3, windowMs: 1000, cooldownMs: 5000, maxEntries: 2 });
  assert.equal(distinct.recordFailure("a.test", { itemKey: "/1", now: 100 }).open, false);
  assert.equal(distinct.recordFailure("a.test", { itemKey: "/1", now: 200 }).open, false);
  assert.equal(distinct.recordFailure("a.test", { itemKey: "/2", now: 300 }).open, false);
  const tripped = distinct.recordFailure("a.test", { itemKey: "/3", now: 400 });
  assert.equal(tripped.open, true);
  assert.equal(tripped.openUntil, 5400);
  // Late in-flight failure never shortens or overwrites the open cooldown.
  assert.equal(distinct.recordFailure("a.test", { itemKey: "/4", now: 900 }).openUntil, 5400);
  const saved = distinct.snapshot(1000);
  assert.deepEqual(saved, { "a.test": 5400 });
  const restored = new KeyedCircuit({ mode: "distinct-window", threshold: 3, windowMs: 1000, cooldownMs: 5000 });
  restored.restore(saved, 1000);
  assert.equal(restored.isOpen("a.test", 5399), true);
  assert.equal(restored.isOpen("a.test", 5401), false);
  const consecutive = new KeyedCircuit({ mode: "consecutive", threshold: 2, cooldownMs: 20 });
  assert.equal(consecutive.recordFailure("api").open, false);
  assert.equal(consecutive.recordFailure("api").open, true);
  await consecutive.waitCooldown("api");
  assert.equal(consecutive.isOpen("api"), false, "the wait lasts until the cooldown is over");
  assert.equal(consecutive.recordFailure("api").open, true, "the next failure opens it again at once");
  consecutive.recordSuccess("api");
  assert.equal(consecutive.recordFailure("api").open, false);
  const late = new KeyedCircuit({ mode: "consecutive", threshold: 1, cooldownMs: 1000 });
  assert.deepEqual([0, 900, 1001].map((now) => late.recordFailure("api", { now }).openUntil), [1000, 1000, 2001], "a late in-flight failure does not lengthen the wait");

  // 2. WindowBudgetCircuit minute + day trips.
  const trips: string[] = [];
  const budget = new WindowBudgetCircuit({
    minuteLimit: 100,
    dayLimit: 180,
    dayKey: () => "2026-12-10",
    formatReason: (w) => `exceeded:${w}`,
    onTrip: (w) => { trips.push(w); },
  });
  budget.record(90, 60_000);
  assert.equal(budget.allowed(60_000).ok, true);
  budget.record(20, 60_000);
  assert.deepEqual(budget.allowed(60_000), { ok: false, reason: "exceeded:minute" });
  assert.equal(budget.allowed(120_000).ok, true, "new minute clears minute window");
  budget.record(80, 120_000);
  assert.deepEqual(budget.allowed(120_000), { ok: false, reason: "exceeded:day" });
  assert.deepEqual(trips, ["minute", "day"]);

  // 3. Canonicalize + compact diff + content-addressed gzipped local snapshot store with legacy DB fallback.
  const a = canonicalizePageText("<html><body><nav>Menu</nav><main><p>Free tier: 100k tokens</p><p>Updated at: 2026-12-10 10:00</p></main></body></html>");
  const b = canonicalizePageText("<html><body><nav>Other</nav><main><p>Free tier: 100k tokens</p><p>Updated at: 2026-12-11 15:30</p></main></body></html>");
  assert.equal(a.hash, b.hash, "volatile timestamp and nav chrome do not change canonical hash");
  const diff = computeLineDiff("line1\nFree: 100k\nline3", "line1\nFree: 50k\nline3");
  assert.match(diff, /- Free: 100k\n\+ Free: 50k/);

  const tempDir = mkdtempSync(path.join(tmpdir(), "aihot-snap-"));
  const prevDataDir = process.env.AIHOT_DATA_DIR;
  process.env.AIHOT_DATA_DIR = tempDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.AIHOT_DATA_DIR;
    else process.env.AIHOT_DATA_DIR = prevDataDir;
    rmSync(tempDir, { recursive: true, force: true });
  });

  assert.equal(await hasPageSnapshot("ns", "k1", "h1", null), false);
  assert.equal(await readPageSnapshot("ns", "k1", "h1", "legacy-pg-value"), "legacy-pg-value", "missing local file falls back to legacy DB text");
  const payload = "Official free credits documentation.\n".repeat(500);
  await writePageSnapshot("ns", "k1", "h1", payload);
  await writePageSnapshot("ns", "k1", "h2", "v2 payload");
  assert.equal(existsSync(pageSnapshotPath("ns", "k1", "h1")), true);
  assert.equal(await hasPageSnapshot("ns", "k1", "h1"), true);
  assert.equal(await readPageSnapshot("ns", "k1", "h1", "stale-legacy"), payload, "content-addressed h1 stays isolated from h2");
  assert.equal(await readPageSnapshot("ns", "k1", "h2"), "v2 payload");
  await deletePageSnapshot("ns", "k1", "h1");
  assert.equal(await readPageSnapshot("ns", "k1", "h1", null), null);
  assert.equal(await readPageSnapshot("ns", "k1", "h2"), "v2 payload", "deleting h1 never touches h2");
  // prunePageSnapshots retains unreferenced files inside the 1h backup grace window and reclaims expired ones.
  assert.equal(await prunePageSnapshots("ns", [], { minAgeMs: 60 * 60_000 }), 0, "fresh snapshot stays within backup grace window");
  assert.equal(await prunePageSnapshots("ns", [{ key: "k1", contentHash: "h2" }], { minAgeMs: 0, now: Date.now() + 10_000 }), 0, "active hash is kept");
  assert.equal(await prunePageSnapshots("ns", [], { minAgeMs: 0, now: Date.now() + 10_000 }), 1, "expired unreferenced hash is reclaimed");
});

test("signal vocabulary keeps its two time windows, frequency cap and explicit cache invalidation", () => {
  const index = new ActiveEditorialIndex();
  const now = Date.UTC(2026, 10, 20);
  const day = 86_400_000;
  const insert = (id: number, story: number, age: number | null) => {
    index.upsertMember(id, story, {
      ...extractSignature({ id: String(id), title: "Test" }),
      effMs: age === null ? null : now - age,
      entities: new Set(["e" + id]),
      rawProper: new Set(["n" + id]),
      titleZh: new Set(["热词"]),
      slotTokens: new Set(["P:" + id, "AD:" + id, "PV:" + id, "A:" + id, "B:" + id]),
    }, null, { factTitle: "Test" });
  };
  insert(1, 1, 7 * day);
  insert(2, 1, 7 * day + 1);
  insert(3, 2, 14 * day);
  insert(4, 2, 14 * day + 1);
  insert(5, 3, null);
  const sets = index.preFilterSets(now);
  assert.deepEqual([...sets.entities], ["e1", "e2", "e3", "e5"]);
  assert.deepEqual([...sets.proper], ["n1", "n5"]);
  assert.deepEqual([...sets.slots].filter((s) => s.endsWith(":3")), ["P:3", "PV:3", "A:3", "B:3"]);
  assert.equal(index.preFilterSets(now - 599_999), sets);
  assert.equal(index.preFilterSets(now + 599_999), sets);
  const expired = index.preFilterSets(now + 600_000);
  assert.deepEqual([...expired.proper], ["n5"]);
  assert.deepEqual([...expired.entities], ["e1", "e2", "e5"]);
  for (let i = 6; i <= 28; i++) insert(i, 4, 0);
  assert.deepEqual([...index.preFilterSets(now).discZh], ["热词"]);
  insert(29, 4, 0);
  assert.equal(index.preFilterSets(now).discZh.size, 0);
  index.invalidateFact(29);
  assert.deepEqual([...index.preFilterSets(now).discZh], ["热词"]);
  index.mergeStory(4, 1);
  index.invalidateStory(1);
  assert.deepEqual([...index.preFilterSets(now).entities], ["e3", "e5"]);
  assert.equal(index.size, 3);
  index.clear();
  assert.equal(index.preFilterSets(now).slots.size, 0);
});

test("fact recall indexes AD slots, while the signal vocabulary indexes P slots", () => {
  const index = new ActiveEditorialIndex();
  const signature = (id: string, slots: string[]) => ({
    ...extractSignature({ id, title: "Test" }), entities: new Set<string>(), artifacts: new Set<string>(), slotTokens: new Set(slots),
  });
  index.upsertMember(1, 1, signature("first", ["P:x"]), null, { factTitle: "First" });
  index.upsertMember(2, 2, signature("second", ["AD:x"]), null, { factTitle: "Second" });
  const query = signature("query", ["P:x", "AD:x"]);
  assert.deepEqual(index.recallFactCandidates(query, null).map((f) => f.factId), [2]);
  assert.deepEqual([...index.preFilterSets().slots], ["P:x"]);
});
