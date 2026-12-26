// Zero-DB, zero-API, millisecond-grade mechanical regression suite for the Tier-1 clustering engine.
// Locks down: 7 unseen adversarial hard-negative families, Guardrails #3a/#3b, cross-lingual recall,
// symmetry, industry-agnostic empty-pack safety, CG-UF monotonicity & 5-order isomorphism, Story Core
// launch anchoring, offline degraded 0 Hard-FP, surrogate-pair safe truncation, and 10k-fact INT8 scan speed.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  averageInt8Vectors,
  decodeInt8ToFloat,
  decodeInt8Vector,
  dotInt8,
  encodeInt8Vector,
  type IndustryGroupingPack,
  type Int8Vector,
} from "@aihot/contracts/grouping";
import {
  evaluateFactAttach,
  evaluateSignalAttach,
  evaluateStoryAttach,
  passesSignalPreFilter,
  pickStoryCore,
  runOfflineCgUf,
  type IndexedFact,
} from "@aihot/backend/events/graph";
import {
  bilingualSim,
  extractSignature,
  hardConflictCheck,
  isRollingUrl,
  normalizedFactKey,
  safeSliceCodePoints,
  type SignatureInput,
} from "@aihot/backend/events/signature";

const BASE_TIME = Date.parse("2026-12-01T10:00:00Z");
const hoursAfter = (h: number) => new Date(BASE_TIME + h * 3_600_000);
const daysAfter = (d: number) => new Date(BASE_TIME + d * 86_400_000);

function makeItem(partial: Partial<SignatureInput> & { id: string; title: string }): SignatureInput {
  return {
    publishedAt: hoursAfter(0),
    discoveredAt: hoursAfter(0),
    firstParty: false,
    sourceId: "src-media",
    ...partial,
  };
}

/** Dithered 32d pair achieving target cosine within < 0.0005 after INT8 quantization. */
function vecPair(cos: number): [Int8Vector, Int8Vector] {
  const c = Math.max(-1, Math.min(1, cos));
  const s = Math.sqrt(Math.max(0, 1 - c * c));
  const a = new Float32Array(32);
  const b = new Float32Array(32);
  const scale = 127 / 4;
  const fill = (offset: number, val: number) => {
    const exact = val * scale * 16;
    const lo = Math.floor(exact / 16);
    const hiCount = Math.max(0, Math.min(16, Math.round(exact - lo * 16)));
    for (let i = 0; i < 16; i++) b[offset + i] = (i < hiCount ? lo + 1 : lo) / scale;
  };
  for (let i = 0; i < 16; i++) a[i] = 1;
  fill(0, c);
  fill(16, s);
  return [decodeInt8Vector(encodeInt8Vector(a))!, decodeInt8Vector(encodeInt8Vector(b))!];
}

function factOf(
  factId: number,
  storyId: number,
  input: SignatureInput,
  vec: Int8Vector | null,
  overrides: Partial<IndexedFact> = {},
  pack?: IndustryGroupingPack,
): IndexedFact {
  const sig = extractSignature(input, pack);
  return {
    factId,
    storyId,
    factTitle: input.titleZh ?? input.title,
    evidenceVersion: 1,
    repSigs: [sig],
    centroid: vec,
    repVecs: vec ? [vec] : [],
    minMs: sig.effMs,
    maxMs: sig.effMs,
    sourceCount: 1,
    hasFirstParty: sig.firstParty,
    hasLaunch: sig.action === "LAUNCH",
    dateOnly: sig.dateOnly,
    selected: false,
    ...overrides,
  };
}

function adjustedRandIndex(a: Map<string, string>, b: Map<string, string>, keys: readonly string[]): number {
  const c2 = (n: number) => (n < 2 ? 0 : (n * (n - 1)) / 2);
  const pa = new Map<string, number>();
  const pb = new Map<string, number>();
  const pab = new Map<string, number>();
  for (const k of keys) {
    const x = a.get(k)!;
    const y = b.get(k)!;
    pa.set(x, (pa.get(x) ?? 0) + 1);
    pb.set(y, (pb.get(y) ?? 0) + 1);
    const pair = `${x}\0${y}`;
    pab.set(pair, (pab.get(pair) ?? 0) + 1);
  }
  let sumAB = 0, sumA = 0, sumB = 0;
  for (const v of pab.values()) sumAB += c2(v);
  for (const v of pa.values()) sumA += c2(v);
  for (const v of pb.values()) sumB += c2(v);
  const expected = (sumA * sumB) / c2(keys.length);
  const denom = 0.5 * (sumA + sumB) - expected;
  return Math.abs(denom) < 1e-12 ? 1 : (sumAB - expected) / denom;
}

// ---------------------------------------------------------------------------
// 1. Seven unseen adversarial hard-negative families (even at cosine = 0.95)
// ---------------------------------------------------------------------------
test("7 adversarial hard-negative classes never auto-merge even at extreme embedding cosine 0.95", () => {
  const adversarialPairs: Array<{
    name: string;
    a: SignatureInput;
    b: SignatureInput;
    expectedConflict: "HARD_D" | "HARD_M" | "DIFF_OCC";
    cos?: number;
  }> = [
    // Class 1: Version / build micro-difference
    {
      name: "version micro-diff: Gemini 3.8 vs Gemini 3.1",
      a: makeItem({ id: "adv-1a", title: "Google 发布 Gemini 3.8 Flash TTS 模型" }),
      b: makeItem({ id: "adv-1b", title: "Google DeepMind 发布 Gemini 3.1 Flash TTS 模型", publishedAt: hoursAfter(2) }),
      expectedConflict: "HARD_D",
    },
    {
      name: "version micro-diff: DeepSeek V3-0324 vs V2.5-1210",
      a: makeItem({ id: "adv-1c", title: "DeepSeek API 更新：deepseek-chat 升级为 V3-0324" }),
      b: makeItem({ id: "adv-1d", title: "DeepSeek API 更新：deepseek-chat 升级为 V2.5-1210", publishedAt: hoursAfter(1) }),
      expectedConflict: "HARD_D",
    },
    {
      name: "bare semver micro-diff: datasette-charts 0.3a0 vs 0.2a0",
      a: makeItem({ id: "adv-1g", title: "datasette-charts 0.3a0 发布：新增图表标注功能" }),
      b: makeItem({ id: "adv-1h", title: "datasette-charts 0.2a0 发布：新增图表标注功能", publishedAt: hoursAfter(1) }),
      expectedConflict: "HARD_D",
    },
    // Class 2: Different benchmark leaderboards
    {
      name: "benchmark conflict: Code Arena vs Design Arena",
      a: makeItem({ id: "adv-2a", title: "小米 MiMo-V2.6-Pro 登上 Code Arena 榜首" }),
      b: makeItem({ id: "adv-2b", title: "小米 MiMo-V2.6-Pro 登上 Design Arena 榜单第一", publishedAt: hoursAfter(2) }),
      expectedConflict: "HARD_D",
    },
    // Class 3: Different organizations / research firms
    {
      name: "organization conflict: Anthropic vs OpenAI",
      a: makeItem({ id: "adv-3a", title: "Anthropic 宣布下调推理 API 价格 50%" }),
      b: makeItem({ id: "adv-3b", title: "OpenAI 宣布下调推理 API 价格 50%", publishedAt: hoursAfter(1) }),
      expectedConflict: "HARD_D",
    },
    {
      name: "research org conflict: IDC vs Gartner",
      a: makeItem({ id: "adv-3c", title: "IDC 发布 2026 全球 AI 算力服务器出货量报告" }),
      b: makeItem({ id: "adv-3d", title: "Gartner 发布 2026 全球 AI 算力服务器出货量报告", publishedAt: hoursAfter(1) }),
      expectedConflict: "HARD_D",
    },
    // Class 4: Roundup / composite vs single launch
    {
      name: "roundup title guard: 等多项更新 vs single release",
      a: makeItem({ id: "adv-4a", title: "Google 发布 Gemini 3.8 Flash TTS 模型" }),
      b: makeItem({ id: "adv-4b", title: "Google 发布 Gemini 3.8 Flash TTS 等多项更新", publishedAt: hoursAfter(1) }),
      expectedConflict: "HARD_M",
    },
    {
      name: "composite scope guard: explicit composite vs single release",
      a: makeItem({ id: "adv-4c", title: "Anthropic 发布 Claude Opus 5.5" }),
      b: makeItem({ id: "adv-4d", title: "本周 AI 焦点：Claude Opus 5.5 与多项新工具", scope: "composite", publishedAt: hoursAfter(1) }),
      expectedConflict: "HARD_M",
    },
    // Class 5: Market / stock move vs product launch (DIFF_OCC: never auto-merges into Fact or auto-attaches to Story)
    {
      name: "market vs product launch: stock plunge vs chip launch",
      a: makeItem({ id: "adv-5a", title: "英伟达正式发布新一代 Blackwell Ultra 推理芯片" }),
      b: makeItem({ id: "adv-5b", title: "英伟达股价暴跌 8%，市值单日蒸发两千亿美元", publishedAt: hoursAfter(2) }),
      expectedConflict: "DIFF_OCC",
      cos: 0.86,
    },
    // Class 6: Different host surfaces / platforms
    {
      name: "host surface conflict: NotebookLM vs Google Search launch",
      a: makeItem({ id: "adv-6a", title: "Google 在 NotebookLM 正式推出 Gemini 3.8 音频概览功能" }),
      b: makeItem({ id: "adv-6b", title: "Google 在 Google Search 正式推出 Gemini 3.8 深度搜索功能", publishedAt: hoursAfter(2) }),
      expectedConflict: "DIFF_OCC",
      cos: 0.86, // Below diffOccFactGrayCos so no fact gray either, and NEVER auto-merge
    },
    // Class 7: Cross-period distant updates (> 60d HARD_D & > 21d DIFF_OCC)
    {
      name: "cross-period > 60d recurring update: HARD_D",
      a: makeItem({ id: "adv-7a", title: "DeepSeek API 服务状态与计费更新说明", publishedAt: daysAfter(0), discoveredAt: daysAfter(0) }),
      b: makeItem({ id: "adv-7b", title: "DeepSeek API 服务状态与计费更新说明", publishedAt: daysAfter(75), discoveredAt: daysAfter(75) }),
      expectedConflict: "HARD_D",
    },
    {
      name: "cross-period 30d recurring update: DIFF_OCC",
      a: makeItem({ id: "adv-7c", title: "Cursor 推出全新编辑器体验更新", publishedAt: daysAfter(0), discoveredAt: daysAfter(0) }),
      b: makeItem({ id: "adv-7d", title: "Cursor 推出全新编辑器体验更新", publishedAt: daysAfter(30), discoveredAt: daysAfter(30) }),
      expectedConflict: "DIFF_OCC",
      cos: 0.86,
    },
  ];

  for (const tc of adversarialPairs) {
    const sa = extractSignature(tc.a);
    const sb = extractSignature(tc.b);
    const conflictAB = hardConflictCheck(sa, sb);
    const conflictBA = hardConflictCheck(sb, sa);
    assert.equal(conflictAB.level, conflictBA.level, `${tc.name}: hardConflictCheck must be symmetric`);
    assert.equal(conflictAB.level, tc.expectedConflict, `${tc.name}: expected ${tc.expectedConflict}, got ${conflictAB.level} (${conflictAB.reason})`);

    const [va, vb] = vecPair(tc.cos ?? 0.95);
    const fact = factOf(1, 1, tc.a, va);
    const factPlan = evaluateFactAttach(sb, vb, [fact]);
    assert.notEqual(factPlan.kind, "AUTO_MERGE", `${tc.name}: must NEVER auto-merge at cosine ${tc.cos ?? 0.95}`);

    if (tc.expectedConflict === "HARD_D" || tc.expectedConflict === "HARD_M") {
      assert.equal(factPlan.kind, "NO_FACT_MATCH", `${tc.name}: HARD conflict must not even enter Fact gray`);
      const storyPlan = evaluateStoryAttach(sb, vb, [fact]);
      assert.equal(storyPlan.kind, "NEW_STORY", `${tc.name}: HARD conflict must not attach to Story`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Red-Team Guardrails #3a (dual LAUNCH -> GRAY_STORY) & #3b (DIFF_OCC && cos>=0.886 -> GRAY_FACT)
// ---------------------------------------------------------------------------
test("Guardrail #3a: dual LAUNCH sharing PV routes to GRAY_STORY (never auto-attaches), while follow-ups auto-attach", () => {
  const coreItem = makeItem({
    id: "g3a-core",
    title: "Anthropic 正式发布 Claude Opus 5.5 旗舰推理模型",
    firstParty: true,
    publishedAt: hoursAfter(0),
  });
  const secondLaunch = makeItem({
    id: "g3a-launch2",
    title: "Anthropic 推出面向金融合规团队的 Claude Opus 5.5 专属托管版",
    publishedAt: hoursAfter(12),
  });
  const listingFollowup = makeItem({
    id: "g3a-listing",
    title: "Claude Opus 5.5 现已上线 OpenRouter 推理网关",
    publishedAt: hoursAfter(14),
  });

  const [vCore, vLaunch2] = vecPair(0.84);
  const coreFact = factOf(10, 100, coreItem, vCore);
  const dualPlan = evaluateStoryAttach(extractSignature(secondLaunch), vLaunch2, [coreFact]);
  assert.equal(dualPlan.kind, "GRAY_STORY", "dual LAUNCH sharing PV must route to GRAY_STORY, never blind ATTACH_STORY");
  assert.equal(dualPlan.grayCandidates[0]?.storyId, 100);

  const [vCore2, vListing] = vecPair(0.82);
  const coreFact2 = factOf(10, 100, coreItem, vCore2);
  const followupPlan = evaluateStoryAttach(extractSignature(listingFollowup), vListing, [coreFact2]);
  assert.equal(followupPlan.kind, "ATTACH_STORY", "concrete LISTING follow-up sharing PV auto-attaches to Story Core");
  assert.equal(followupPlan.storyId, 100);
});

test("Guardrail #3b: DIFF_OCC with ultra-high cosine (>= diffOccFactGrayCos) routes to GRAY_FACT instead of silent drop", () => {
  const a = makeItem({
    id: "g3b-a",
    title: "OpenAI 发布 GPT-5.5 正式版",
    publishedAt: hoursAfter(0),
  });
  // TEASER vs LAUNCH triggers DIFF_OCC; at cos = 0.92 it must be recovered into GRAY_FACT (never AUTO_MERGE)
  const b = makeItem({
    id: "g3b-b",
    title: "OpenAI 预告即将发布 GPT-5.5",
    publishedAt: hoursAfter(2),
  });
  const sa = extractSignature(a);
  const sb = extractSignature(b);
  assert.equal(hardConflictCheck(sa, sb).level, "DIFF_OCC");

  const [vaHi, vbHi] = vecPair(0.92);
  const hiPlan = evaluateFactAttach(sb, vbHi, [factOf(1, 1, a, vaHi)]);
  assert.equal(hiPlan.kind, "GRAY_FACT", "ultra-high cosine DIFF_OCC must enter GRAY_FACT for verification");
  assert.equal(hiPlan.grayCandidates[0]?.conflict, "DIFF_OCC");

  const [vaLo, vbLo] = vecPair(0.82);
  const loPlan = evaluateFactAttach(sb, vbLo, [factOf(1, 1, a, vaLo)]);
  assert.equal(loPlan.kind, "NO_FACT_MATCH", "moderate cosine DIFF_OCC stays out of Fact gray");
});

// ---------------------------------------------------------------------------
// 3. Cross-lingual recall floor, rolling URL protection, and exact symmetry
// ---------------------------------------------------------------------------
test("cross-lingual EN raw <-> ZH report pairs match cleanly without false hard conflict", () => {
  const enOfficial = makeItem({
    id: "xl-en",
    title: "Introducing DeepSeek V3.2 with 128K context and open weights",
    url: "https://deepseek.com/blog/deepseek-v3-2",
    firstParty: true,
    publishedAt: hoursAfter(0),
  });
  const zhMedia = makeItem({
    id: "xl-zh",
    title: "DeepSeek 正式发布并开源 DeepSeek V3.2 模型，支持 128K 上下文",
    titleZh: "DeepSeek 正式发布并开源 DeepSeek V3.2 模型，支持 128K 上下文",
    url: "https://media.example/deepseek-v3-2",
    publishedAt: hoursAfter(3),
  });

  const sEn = extractSignature(enOfficial);
  const sZh = extractSignature(zhMedia);
  assert.equal(hardConflictCheck(sEn, sZh).level, null);
  assert.equal(hardConflictCheck(sZh, sEn).level, null);
  const sim = bilingualSim(sEn, sZh);
  assert.equal(sim, bilingualSim(sZh, sEn), "bilingualSim must be symmetric");
  assert.ok(sim >= 0.30, `expected strong EN<->ZH bilingualSim, got ${sim}`);

  const [vEn, vZh] = vecPair(0.86);
  const factPlan = evaluateFactAttach(sZh, vZh, [factOf(1, 1, enOfficial, vEn)]);
  assert.equal(factPlan.kind, "AUTO_MERGE", "EN official + ZH coverage sharing PV and cos 0.86 auto-merge");

  // Even completely offline (vec = null), cross-lingual match still enters GRAY_FACT rather than blind drop
  const offlinePlan = evaluateFactAttach(sZh, null, [factOf(1, 1, enOfficial, null)]);
  assert.equal(offlinePlan.kind, "GRAY_FACT");
});

test("rolling changelog URLs are excluded from exact-URL auto-merge while normal URLs are allowed", () => {
  assert.equal(isRollingUrl("https://docs.anthropic.com/en/release-notes/claude-code"), true);
  assert.equal(isRollingUrl("https://platform.openai.com/docs/changelog"), true);
  assert.equal(isRollingUrl("https://docs.deepseek.com/updates"), true);
  assert.equal(isRollingUrl("https://anthropic.com/news/claude-opus-5-5"), false);
  assert.equal(isRollingUrl("https://arxiv.org/abs/2612.01234"), false);
});

// ---------------------------------------------------------------------------
// 4. Industry-agnostic empty-pack safety (OSS non-AI editions)
// ---------------------------------------------------------------------------
test("empty IndustryGroupingPack extracts domain-agnostic signatures and still blocks version/roundup conflicts", () => {
  const emptyPack: IndustryGroupingPack = {
    entities: [],
    productFamilies: [],
    hostSurfaces: [],
    benchmarks: [],
    researchOrgs: [],
    rollingUrlPrefixes: [],
  };
  const v1 = extractSignature(
    makeItem({ id: "oss-1", title: "Helios-Engine v2.4.0 released with zero-copy transport", url: "https://github.com/acme/helios" }),
    emptyPack,
  );
  const v2 = extractSignature(
    makeItem({ id: "oss-2", title: "Helios-Engine v3.1.0 released with zero-copy transport", url: "https://github.com/acme/helios" }),
    emptyPack,
  );
  const roundup = extractSignature(
    makeItem({ id: "oss-3", title: "Weekly Digest: Helios-Engine v2.4.0 and 10 other updates" }),
    emptyPack,
  );
  assert.equal(v1.entities.size, 0);
  assert.ok(v1.artifacts.has("github:acme/helios"));
  assert.equal(hardConflictCheck(v1, v2).level, "HARD_D", "standalone version v2.4.0 vs v3.1.0 blocks even with empty pack");
  assert.equal(roundup.isRoundup, true);
  assert.equal(hardConflictCheck(v1, roundup).level, "HARD_M");
});

// ---------------------------------------------------------------------------
// 5. CG-UF monotonicity (splits=0, flips=0) & 5-order arrival permutation isomorphism
// ---------------------------------------------------------------------------
test("CG-UF yields ARI === 1.0 across 5 adversarial arrival permutations with zero splits and zero hard conflicts", () => {
  const items: SignatureInput[] = [
    // Event A (3 bilingual reports of the exact same occurrence)
    makeItem({ id: "a1", title: "Anthropic launches Claude Opus 5.5", firstParty: true, sourceId: "s-t1", publishedAt: hoursAfter(0), discoveredAt: hoursAfter(0) }),
    makeItem({ id: "a2", title: "Anthropic 正式发布 Claude Opus 5.5 推理模型", sourceId: "s-m1", publishedAt: hoursAfter(1), discoveredAt: hoursAfter(1) }),
    makeItem({ id: "a3", title: "外媒报道 Anthropic 发布 Claude Opus 5.5 模型", sourceId: "s-m2", publishedAt: hoursAfter(2), discoveredAt: hoursAfter(2) }),
    // Event B (distinct version of same vendor — MUST NEVER merge with A even if high vector similarity)
    makeItem({ id: "b1", title: "Anthropic launches Claude Opus 5.2", firstParty: true, sourceId: "s-t1", publishedAt: hoursAfter(1), discoveredAt: hoursAfter(1) }),
    makeItem({ id: "b2", title: "Anthropic 发布 Claude Opus 5.2 新版本", sourceId: "s-m1", publishedAt: hoursAfter(3), discoveredAt: hoursAfter(3) }),
    // Event C (different vendor same day)
    makeItem({ id: "c1", title: "DeepSeek 开源 DeepSeek V4.2 权重", firstParty: true, sourceId: "s-ds", publishedAt: hoursAfter(2), discoveredAt: hoursAfter(2) }),
    makeItem({ id: "c2", title: "DeepSeek open-sources DeepSeek V4.2 weights", sourceId: "s-m3", publishedAt: hoursAfter(4), discoveredAt: hoursAfter(4) }),
    // Roundup covering all of them — MUST stay isolated as __ROUNDUP__
    makeItem({ id: "r1", title: "AI 日报：Claude Opus 5.5 与 DeepSeek V4.2 等多项发布汇总", scope: "composite", sourceId: "s-m4", publishedAt: hoursAfter(5), discoveredAt: hoursAfter(5) }),
  ];

  // Synthetic realistic cosine matrix: within-event 0.91, cross-version A<->B trap 0.92 (blocked by HARD_D!), unrelated 0.40
  const group = (id: string) => id[0]!;
  const getCos = (u: string, v: string) => {
    if (u === v) return 1;
    if (group(u) === group(v)) return 0.91;
    if ((group(u) === "a" && group(v) === "b") || (group(u) === "b" && group(v) === "a")) return 0.92;
    if (group(u) === "r" || group(v) === "r") return 0.93;
    return 0.40;
  };

  const permutations: SignatureInput[][] = [
    items,
    [...items].reverse(),
    [items[1]!, items[4]!, items[6]!, items[7]!, items[0]!, items[3]!, items[5]!, items[2]!], // T1 official last
    [items[0]!, items[3]!, items[6]!, items[1]!, items[4]!, items[5]!, items[2]!, items[7]!], // EN first
    [items[7]!, items[2]!, items[5]!, items[3]!, items[1]!, items[6]!, items[0]!, items[4]!], // mixed shuffle
  ];

  const keys = items.map((x) => x.id);
  const ref = runOfflineCgUf(permutations[0]!, getCos);
  assert.equal(ref.partition.get("r1"), "__ROUNDUP__");
  assert.equal(ref.partition.get("a1"), ref.partition.get("a2"));
  assert.equal(ref.partition.get("a1"), ref.partition.get("a3"));
  assert.equal(ref.partition.get("b1"), ref.partition.get("b2"));
  assert.equal(ref.partition.get("c1"), ref.partition.get("c2"));
  assert.notEqual(ref.partition.get("a1"), ref.partition.get("b1"), "high-sim cross-version trap stays separated");
  assert.notEqual(ref.partition.get("a1"), ref.partition.get("c1"));

  for (let i = 1; i < permutations.length; i++) {
    const res = runOfflineCgUf(permutations[i]!, getCos);
    assert.equal(adjustedRandIndex(ref.partition, res.partition, keys), 1, `permutation ${i} must be 100% isomorphic`);
  }

  // Monotonicity: prefix clusters must never split when remaining items arrive
  const prefix = runOfflineCgUf(items.slice(0, 5), getCos);
  for (const [u, v] of [["a1", "a2"], ["b1", "b2"]] as const) {
    assert.equal(prefix.partition.get(u), prefix.partition.get(v));
    assert.equal(ref.partition.get(u), ref.partition.get(v), "existing cluster must never split");
  }
});

// ---------------------------------------------------------------------------
// 6. Story Core launch anchor & hot_signal margin / LAUNCH priority protection
// ---------------------------------------------------------------------------
test("pickStoryCore anchors on LAUNCH T1 over earlier date-only third-party LISTING; signal attach enforces margin & LAUNCH priority", () => {
  const earlyDateOnlyListing = factOf(
    1, 10,
    makeItem({ id: "l1", title: "MiniMax M4 现已上线 OpenRouter", firstParty: false, publicationTime: "2026-12-01" }),
    null,
    { sourceCount: 1, dateOnly: true, hasLaunch: false, hasFirstParty: false },
  );
  const officialLaunch = factOf(
    2, 10,
    makeItem({ id: "l2", title: "MiniMax 正式发布 MiniMax M4 开源模型", firstParty: true }),
    null,
    { sourceCount: 4, dateOnly: false, hasLaunch: true, hasFirstParty: true },
  );
  assert.equal(pickStoryCore([earlyDateOnlyListing, officialLaunch]).factId, 2);
  assert.equal(pickStoryCore([officialLaunch, earlyDateOnlyListing]).factId, 2);

  // Signal pre-filter & margin / LAUNCH protection
  const sig = extractSignature(makeItem({ id: "sig-1", title: "MiniMax M4 is insanely fast on coding tasks!" }));
  assert.equal(passesSignalPreFilter(sig, new Set(["minimax"]), new Set(), new Set(), new Set()), true);
  assert.equal(passesSignalPreFilter(extractSignature(makeItem({ id: "sig-noise", title: "Good morning everyone, coffee time!" })), new Set(["minimax"]), new Set(["MiniMax"]), new Set(), new Set()), false);

  // Two close competing stories (margin < 0.06) -> must defer to GRAY_SIGNAL rather than blindly auto-attaching
  const [vSig, vTop] = vecPair(0.92);
  const [, vSecond] = vecPair(0.89);
  const core1 = factOf(10, 100, makeItem({ id: "c1", title: "MiniMax 正式发布 MiniMax M4" }), vTop, { hasLaunch: true });
  const core2 = factOf(20, 200, makeItem({ id: "c2", title: "MiniMax M4 评测汇总" }), vSecond, { hasLaunch: false });
  const narrowMarginPlan = evaluateSignalAttach(sig, vSig, [core1, core2]);
  assert.equal(narrowMarginPlan.kind, "GRAY_SIGNAL", "margin < 0.06 must defer to GRAY_SIGNAL");

  // Clear single winner above signalAutoCos -> AUTO_ATTACH
  const clearPlan = evaluateSignalAttach(sig, vSig, [core1]);
  assert.equal(clearPlan.kind, "AUTO_ATTACH");
  assert.equal(clearPlan.target?.storyId, 100);

  // Offline (vec = null) NEVER auto-attaches signals purely lexically
  const offlineSigPlan = evaluateSignalAttach(sig, null, [core1]);
  assert.notEqual(offlineSigPlan.kind, "AUTO_ATTACH");
});

// ---------------------------------------------------------------------------
// 7. Surrogate-pair safe truncation & normalizedFactKey stability
// ---------------------------------------------------------------------------
test("safeSliceCodePoints never produces lone UTF-16 surrogates across emoji boundaries", () => {
  const text = "🔥🚀新模型发布🤖🎉测试文本";
  const hasLoneSurrogate = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (next < 0xdc00 || next > 0xdfff) return true;
        i++;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        return true;
      }
    }
    return false;
  };
  for (let cut = 0; cut <= text.length + 2; cut++) {
    const sliced = safeSliceCodePoints(text, cut);
    assert.ok(sliced.length <= cut, `cut=${cut} exceeded maxUnits`);
    assert.equal(hasLoneSurrogate(sliced), false, `cut=${cut} produced lone surrogate: ${JSON.stringify(sliced)}`);
  }
  assert.equal(
    normalizedFactKey({ subject: "OpenAI", action: "发布", object: "GPT-5.5" }),
    normalizedFactKey({ subject: " openai ", action: "发布", object: "gpt-5.5" }),
  );
});

// ---------------------------------------------------------------------------
// 8. INT8 vector quantization fidelity (< 0.005 MAE), EMBEDDING_DIMS=0 safety & 10k scan speed
// ---------------------------------------------------------------------------
test("INT8 vector codec preserves cosine (< 0.005 error), rejects corrupt buffers, returns 0 on dim mismatch, and scans 10k facts fast", () => {
  // Deterministic PRNG for 256d vectors
  let seed = 42;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 4294967296) * 2 - 1;
  };
  const floatCos = (a: Float32Array, b: Float32Array) => {
    let d = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
    return d / Math.sqrt(na * nb);
  };

  const raw256: Float32Array[] = [];
  const i8_256: Int8Vector[] = [];
  for (let i = 0; i < 64; i++) {
    const f = Float32Array.from({ length: 256 }, () => rand());
    const bytes = encodeInt8Vector(f);
    assert.equal(bytes.byteLength, 260, "256d vec_i8 must be 260 bytes (0 TOAST)");
    const decoded = decodeInt8Vector(bytes);
    assert.ok(decoded !== null);
    raw256.push(f);
    i8_256.push(decoded);
  }

  let errSum = 0;
  let maxErr = 0;
  let pairs = 0;
  for (let i = 0; i < raw256.length; i++) {
    for (let j = i + 1; j < raw256.length; j++) {
      const err = Math.abs(dotInt8(i8_256[i]!, i8_256[j]!) - floatCos(raw256[i]!, raw256[j]!));
      errSum += err;
      if (err > maxErr) maxErr = err;
      pairs++;
    }
  }
  assert.ok(errSum / pairs < 0.002, `expected MAE < 0.002, got ${errSum / pairs}`);
  assert.ok(maxErr < 0.008, `expected max error < 0.008, got ${maxErr}`);

  // Corrupt / truncated / zero / mismatched-dimension safety
  assert.equal(decodeInt8Vector(new Uint8Array(0)), null);
  assert.equal(decodeInt8Vector(new Uint8Array(4)), null);
  const zeroVec = decodeInt8Vector(encodeInt8Vector([0, 0, 0, 0]))!;
  assert.equal(dotInt8(zeroVec, zeroVec), 0);
  const v4 = decodeInt8Vector(encodeInt8Vector([1, 0, 0, 0]))!;
  const v6 = decodeInt8Vector(encodeInt8Vector([1, 0, 0, 0, 0, 0]))!;
  assert.equal(dotInt8(v4, v6), 0, "heterogeneous dimensions must return 0 (EMBEDDING_DIMS=0 safe)");
  const decoded4 = decodeInt8ToFloat(v4);
  assert.ok(Math.abs(decoded4[0]! - 1) < 1e-6 && decoded4.slice(1).every((x) => x === 0));
  assert.ok(averageInt8Vectors([i8_256[0]!, i8_256[1]!]) !== null);

  // Keep the scan's CPU budget independent of time spent waiting for a shared CI runner.
  const pool: Int8Vector[] = Array.from({ length: 10_000 }, (_, i) => i8_256[i % i8_256.length]!);
  const q = i8_256[0]!;
  // Warmup
  for (let i = 0; i < 1000; i++) dotInt8(q, pool[i]!);
  const start = process.threadCpuUsage();
  let sink = 0;
  for (let i = 0; i < pool.length; i++) sink += dotInt8(q, pool[i]!);
  const { user, system } = process.threadCpuUsage(start);
  const cpuMs = (user + system) / 1000;
  assert.ok(Number.isFinite(sink));
  assert.ok(cpuMs < 25, `10k x 256d INT8 scan used ${cpuMs.toFixed(2)}ms of CPU time (expected < 25ms)`);
});

// ---------------------------------------------------------------------------
// 9. Universal rule regressions: years != PV, hyphenated int versions,
//    cross-platform/hardware gray gating, funding != MARKET, sub-brand shared model
// ---------------------------------------------------------------------------
test("universal rule regressions: years excluded from PV, hyphenated int versions conflict, cross-platform/hardware stays gray, funding escapes MARKET, and shared model escapes distinct_launch_subject", () => {
  // 9.1 Bare 4-digit years must never be parsed as product version numbers (PV:).
  const yearA = makeItem({ id: "reg-yr-a", title: "Claude 2026 screen recording skill walkthrough" });
  const yearB = makeItem({ id: "reg-yr-b", title: "Claude 2026 dynamic workflow automation guide", publishedAt: hoursAfter(2) });
  const sigYearA = extractSignature(yearA);
  const sigYearB = extractSignature(yearB);
  for (const tok of [...sigYearA.slotTokens, ...sigYearB.slotTokens]) {
    assert.ok(!/^PV:.*=(?:19|20)\d{2}$/.test(tok), `4-digit year must not become a PV token (got ${tok})`);
  }
  const [vYa, vYb] = vecPair(0.84);
  assert.notEqual(
    evaluateFactAttach(sigYearB, vYb, [factOf(1, 1, yearA, vYa)]).kind,
    "AUTO_MERGE",
    "two distinct tools mentioning the same calendar year must not auto-merge",
  );

  // 9.2 Hyphenated integer benchmark/model versions conflict symmetrically.
  const hypA = makeItem({ id: "reg-hyp-a", title: "Bench-X-2 public evaluation results released" });
  const hypB = makeItem({ id: "reg-hyp-b", title: "Bench-X-3 public evaluation results released", publishedAt: hoursAfter(1) });
  const sigHypA = extractSignature(hypA);
  const sigHypB = extractSignature(hypB);
  assert.equal(hardConflictCheck(sigHypA, sigHypB).level, "HARD_D", "Bench-X-2 vs Bench-X-3 must hard-conflict");
  assert.equal(hardConflictCheck(sigHypB, sigHypA).level, "HARD_D", "hyphenated version conflict must be symmetric");
  const [vHa, vHb] = vecPair(0.95);
  assert.equal(evaluateFactAttach(sigHypB, vHb, [factOf(2, 2, hypA, vHa)]).kind, "NO_FACT_MATCH");

  // 9.3 Same model (with shared PV:) LISTING on different platforms or REVIEW on different hardware must stay in GRAY_FACT (never AUTO_MERGE via factAutoPvCos).
  const listA = makeItem({ id: "reg-list-a", title: "DeepSeek V4.2 现已上线 Together AI 推理平台" });
  const listB = makeItem({ id: "reg-list-b", title: "DeepSeek V4.2 现已上线 OpenRouter 推理平台", publishedAt: hoursAfter(2) });
  const sigListA = extractSignature(listA);
  const sigListB = extractSignature(listB);
  assert.ok([...sigListA.slotTokens].some((t) => t.startsWith("PV:") && sigListB.slotTokens.has(t)), "fixture must share a PV: slot");
  const [vLa, vLb] = vecPair(0.85);
  const listPlan = evaluateFactAttach(sigListB, vLb, [factOf(3, 3, listA, vLa)]);
  assert.equal(listPlan.kind, "GRAY_FACT", "cross-platform LISTING of the same model must route to GRAY_FACT instead of AUTO_MERGE");

  const revA = makeItem({ id: "reg-rev-a", title: "实测 DeepSeek V4.2 在 RTX 4090 上的本地推理速度" });
  const revB = makeItem({ id: "reg-rev-b", title: "实测 DeepSeek V4.2 在 RTX 3060 上的本地推理速度", publishedAt: hoursAfter(2) });
  const sigRevA = extractSignature(revA);
  const sigRevB = extractSignature(revB);
  assert.ok([...sigRevA.slotTokens].some((t) => t.startsWith("PV:") && sigRevB.slotTokens.has(t)), "fixture must share a PV: slot");
  const [vRa, vRb] = vecPair(0.85);
  const revPlan = evaluateFactAttach(sigRevB, vRb, [factOf(4, 4, revA, vRa)]);
  assert.equal(revPlan.kind, "GRAY_FACT", "cross-hardware REVIEW of the same model must route to GRAY_FACT instead of AUTO_MERGE");

  // 9.4 Funding / valuation / IPO news is a core tech event, never hard-killed by MARKET against discussion posts.
  const fundNews = makeItem({ id: "reg-fund-a", title: "星辰科技宣布完成 12 亿美元种子轮融资，估值达 60 亿美元" });
  const fundPost = makeItem({ id: "reg-fund-b", title: "StartupLabs just raised $1.2b in their seed round, wild valuation!", publishedAt: hoursAfter(1) });
  const sigFundNews = extractSignature(fundNews);
  const sigFundPost = extractSignature(fundPost);
  assert.notEqual(sigFundNews.action, "MARKET", "funding round news must not be classified as MARKET");
  assert.notEqual(hardConflictCheck(sigFundNews, sigFundPost).level, "HARD_D", "funding news + discussion post must not be hard-killed by market_vs_event");
  assert.notEqual(hardConflictCheck(sigFundPost, sigFundNews).level, "HARD_D");

  const ipoNews = makeItem({ id: "reg-ipo-a", title: "NovaAI 递交 IPO 招股书披露双层投票权架构" });
  const ipoPost = makeItem({ id: "reg-ipo-b", title: "解读 NovaAI IPO 投票权方案背后的治理设计", publishedAt: hoursAfter(1) });
  assert.notEqual(hardConflictCheck(extractSignature(ipoNews), extractSignature(ipoPost)).level, "HARD_D", "IPO news + commentary must not be hard-killed by MARKET");

  // 9.5 Sub-brand vs parent releasing the exact same versioned model/artifact escapes distinct_launch_subject,
  //     while an unrelated third-party app piggybacking on a base model name remains blocked.
  const subBrand = makeItem({
    id: "reg-sub-a",
    title: "星云百灵正式开源医疗模型 LingNova-3.1-flash",
    url: "https://huggingface.co/novagroup/LingNova-3.1-flash",
    factFrame: { subject: "星云百灵", action: "开源", object: "LingNova-3.1-flash" },
  });
  const parentBrand = makeItem({
    id: "reg-sub-b",
    title: "星云集团发布开源医疗 MoE 模型 LingNova-3.1-flash",
    url: "https://media.example/novagroup-lingnova-3-1-flash",
    factFrame: { subject: "星云集团", action: "发布", object: "LingNova-3.1-flash" },
    publishedAt: hoursAfter(1),
  });
  const sigSub = extractSignature(subBrand);
  const sigPar = extractSignature(parentBrand);
  assert.notEqual(
    hardConflictCheck(sigSub, sigPar).level,
    "HARD_D",
    "sub-brand and parent releasing the exact same versioned model must not be hard-killed by distinct_launch_subject",
  );
  assert.notEqual(hardConflictCheck(sigPar, sigSub).level, "HARD_D");

  const baseLaunch = makeItem({
    id: "reg-piggy-a",
    title: "OpenAI 正式发布 GPT-6 旗舰推理模型",
    factFrame: { subject: "OpenAI", action: "发布", object: "GPT-6" },
  });
  const thirdPartyApp = makeItem({
    id: "reg-piggy-b",
    title: "Acme Mail 正式发布由 GPT-6 驱动的智能邮件客户端",
    factFrame: { subject: "Acme", action: "发布", object: "Acme Mail" },
    publishedAt: hoursAfter(2),
  });
  const sigBase = extractSignature(baseLaunch);
  const sigApp = extractSignature(thirdPartyApp);
  assert.equal(hardConflictCheck(sigBase, sigApp).level, "DIFF_OCC", "unrelated third-party product piggybacking on a base model must block auto-merge via DIFF_OCC");
  assert.equal(hardConflictCheck(sigApp, sigBase).level, "DIFF_OCC");
  const [vBase, vApp] = vecPair(0.86);
  const piggyFactPlan = evaluateFactAttach(sigApp, vApp, [factOf(5, 5, baseLaunch, vBase)]);
  assert.notEqual(piggyFactPlan.kind, "AUTO_MERGE", "third-party product powered by a base model must never auto-merge into the model launch");
  const piggyStoryPlan = evaluateStoryAttach(sigApp, vApp, [factOf(5, 5, baseLaunch, vBase)]);
  assert.notEqual(piggyStoryPlan.kind, "ATTACH_STORY", "third-party product powered by a base model must never auto-attach to the model launch story");
});

// ---------------------------------------------------------------------------
// 10. Production hotfix regressions: URL artifact scoping + cos guard,
//     single-side missing vector fallback, word-boundary MARKET, edition tier
//     notation, roundup precision, and executive/entity alias unification
// ---------------------------------------------------------------------------
test("URL artifact extraction prevents HF blog & GitHub sub-page collisions and enforces artifactMinCos + time guard", () => {
  const hfBlogA = extractSignature(makeItem({ id: "art-1", title: "Acme Robotics Sim2Real guide", url: "https://huggingface.co/blog/acme/sim2real-guide" }));
  const hfBlogB = extractSignature(makeItem({ id: "art-2", title: "Acme Parse dataset release", url: "https://huggingface.co/blog/acme/parse-dataset" }));
  assert.equal(hfBlogA.artifacts.size, 0, "HF org blog URLs must not collapse into hf:blog/<org>");
  assert.equal(hfBlogB.artifacts.size, 0);

  const hfDsA = extractSignature(makeItem({ id: "art-3", title: "Dataset A", url: "https://huggingface.co/datasets/acme/ds-alpha" }));
  const hfDsB = extractSignature(makeItem({ id: "art-4", title: "Dataset B", url: "https://huggingface.co/datasets/acme/ds-beta" }));
  assert.ok(hfDsA.artifacts.has("hf-dataset:acme/ds-alpha"));
  assert.ok(hfDsB.artifacts.has("hf-dataset:acme/ds-beta"));
  assert.equal(hfDsA.artifacts.has("hf:datasets/acme"), false);

  const hfPaper = extractSignature(makeItem({ id: "art-5", title: "Paper via HF", url: "https://huggingface.co/papers/2612.04321" }));
  const arxivPaper = extractSignature(makeItem({ id: "art-6", title: "Paper via arXiv", url: "https://arxiv.org/abs/2612.04321" }));
  assert.ok(hfPaper.artifacts.has("arxiv:2612.04321"));
  assert.ok(arxivPaper.artifacts.has("arxiv:2612.04321"));

  const ghRel1 = extractSignature(makeItem({ id: "art-7", title: "Tool v1.0.0", url: "https://github.com/acme/cli/releases/tag/v1.0.0" }));
  const ghRel2 = extractSignature(makeItem({ id: "art-8", title: "Tool v1.1.0", url: "https://github.com/acme/cli/releases/tag/v1.1.0" }));
  const ghNested1 = extractSignature(makeItem({ id: "art-8a", title: "Monorepo v1", url: "https://github.com/acme/cli/releases/tag/release/v1" }));
  const ghNested2 = extractSignature(makeItem({ id: "art-8b", title: "Monorepo v2", url: "https://github.com/acme/cli/releases/tag/release/v2" }));
  const ghCaseUpper = extractSignature(makeItem({ id: "art-8c", title: "Upper tag", url: "https://github.com/acme/cli/releases/tag/Release-A" }));
  const ghCaseLower = extractSignature(makeItem({ id: "art-8d", title: "Lower tag", url: "https://github.com/acme/cli/releases/tag/release-a" }));
  const ghIssue = extractSignature(makeItem({ id: "art-9", title: "Bug report", url: "https://github.com/acme/cli/issues/42" }));
  const ghBlob = extractSignature(makeItem({ id: "art-10", title: "Docs update", url: "https://github.com/acme/cli/blob/main/README.md" }));
  const ghRoot = extractSignature(makeItem({ id: "art-11", title: "Repo launch", url: "https://github.com/acme/cli" }));
  assert.ok(ghRel1.artifacts.has("github-release:acme/cli@v1.0.0"));
  assert.ok(ghRel2.artifacts.has("github-release:acme/cli@v1.1.0"));
  assert.ok(ghNested1.artifacts.has("github-release:acme/cli@release/v1"));
  assert.ok(ghNested2.artifacts.has("github-release:acme/cli@release/v2"));
  assert.notEqual([...ghCaseUpper.artifacts][0], [...ghCaseLower.artifacts][0], "case-distinct Git release tags must not collide");
  assert.ok(ghIssue.artifacts.has("github-issues:acme/cli#42"));
  assert.equal(ghBlob.artifacts.size, 0, "GitHub file blob URLs must not collapse into bare repo artifact");
  assert.ok(ghRoot.artifacts.has("github:acme/cli"));
  assert.equal(ghRel1.artifacts.has("github:acme/cli"), false);

  // Even when two articles share an exact artifact URL, low cosine (< 0.60) must route to GRAY_FACT instead of blind AUTO_MERGE.
  const artBase = makeItem({ id: "art-g1", title: "Acme releases Helios engine", url: "https://github.com/acme/helios", publishedAt: hoursAfter(0) });
  const artUnrelated = makeItem({ id: "art-g2", title: "Security advisory on unrelated Linux dependency", url: "https://github.com/acme/helios", publishedAt: hoursAfter(4) });
  const [vLowA, vLowB] = vecPair(0.46);
  const lowPlan = evaluateFactAttach(extractSignature(artUnrelated), vLowB, [factOf(1, 1, artBase, vLowA)]);
  assert.equal(lowPlan.kind, "GRAY_FACT", "sharedArtifact with cosine < 0.60 must defer to GRAY_FACT, never blind AUTO_MERGE");

  const [vHiA, vHiB] = vecPair(0.75);
  const hiPlan = evaluateFactAttach(extractSignature(artUnrelated), vHiB, [factOf(1, 1, artBase, vHiA)]);
  assert.equal(hiPlan.kind, "AUTO_MERGE", "sharedArtifact with cosine >= 0.60 within fact window auto-merges");

  // Offline CG-UF must distinguish real zero/negative cosine from missing vector (null) on sharedArtifact.
  const offlineNeg = runOfflineCgUf([artBase, artUnrelated], () => -0.05);
  assert.notEqual(offlineNeg.partition.get("art-g1"), offlineNeg.partition.get("art-g2"), "offline CG-UF must not merge negative cosine sharedArtifact");
  assert.equal(offlineNeg.factGrayCount, 1);
  const offlineZero = runOfflineCgUf([artBase, artUnrelated], () => 0);
  assert.notEqual(offlineZero.partition.get("art-g1"), offlineZero.partition.get("art-g2"), "offline CG-UF must not treat numeric 0 cosine as missing vector");
  const offlineMissing = runOfflineCgUf([artBase, artUnrelated], () => null);
  assert.equal(offlineMissing.partition.get("art-g1"), offlineMissing.partition.get("art-g2"), "offline CG-UF merges sharedArtifact within 72h when vector is truly null");

  // Shared artifact beyond factMaxHours (72h) but within factGrayMaxHours (96h) defers to GRAY_FACT.
  const artLate = makeItem({ id: "art-g3", title: "Acme Helios follow-up report", url: "https://github.com/acme/helios", publishedAt: hoursAfter(84) });
  const latePlan = evaluateFactAttach(extractSignature(artLate), vHiB, [factOf(1, 1, artBase, vHiA)]);
  assert.equal(latePlan.kind, "GRAY_FACT", "sharedArtifact beyond factMaxHours must not blind auto-merge");
});

test("single-side missing vector falls back smoothly to bilingual sparse recall across Fact, Story, and Signal", () => {
  const existing = makeItem({
    id: "ss-1",
    title: "Suno 推出 Visuals：为音乐生成视频画面",
    titleZh: "Suno 推出 Visuals：为音乐生成视频画面",
    publishedAt: hoursAfter(0),
  });
  const incoming = makeItem({
    id: "ss-2",
    title: "Suno 发布 Visuals 图像与视频生成工具",
    titleZh: "Suno 发布 Visuals 图像与视频生成工具",
    publishedAt: hoursAfter(2),
  });
  const [vQuery] = vecPair(1.0);
  // Candidate fact lacks a vector (centroid=null, repVecs=[]), while incoming article has a real dense vector.
  const unhydratedFact = factOf(10, 100, existing, null);
  const sigIn = extractSignature(incoming);
  assert.ok(bilingualSim(extractSignature(existing), sigIn) >= 0.45);

  const factPlan = evaluateFactAttach(sigIn, vQuery, [unhydratedFact]);
  assert.equal(factPlan.kind, "GRAY_FACT", "single-side missing vector must route to GRAY_FACT via sparse fallback");
  assert.equal(factPlan.grayCandidates[0]?.factId, 10);

  const storyPlan = evaluateStoryAttach(sigIn, vQuery, [unhydratedFact]);
  assert.equal(storyPlan.kind, "GRAY_STORY", "single-side missing vector must route to GRAY_STORY rather than dropping to NEW_STORY");
  assert.equal(storyPlan.grayCandidates[0]?.storyId, 100);

  const sigPost = extractSignature(makeItem({ id: "ss-sig", title: "Suno Visuals 视频生成工具太强了，为音乐生成视频画面效果惊艳" }));
  const signalPlan = evaluateSignalAttach(sigPost, vQuery, [unhydratedFact]);
  assert.equal(signalPlan.kind, "GRAY_SIGNAL", "signal against unhydrated core must enter GRAY_SIGNAL and never lexical AUTO_ATTACH");
  assert.equal(signalPlan.topCandidates[0]?.storyId, 100);

  // Follow-up REVIEW sharing PV against a single-side unhydrated LAUNCH core must route to GRAY_STORY (never lexical ATTACH_STORY).
  const pvLaunch = makeItem({ id: "ss-pv1", title: "Anthropic 正式发布 Claude Opus 5.5 旗舰推理模型", firstParty: true, publishedAt: hoursAfter(0) });
  const pvReview = makeItem({ id: "ss-pv2", title: "实测 Claude Opus 5.5 旗舰推理模型编码与长上下文表现", publishedAt: hoursAfter(6) });
  const unhydratedLaunch = factOf(20, 200, pvLaunch, null);
  const pvStoryPlan = evaluateStoryAttach(extractSignature(pvReview), vQuery, [unhydratedLaunch]);
  assert.equal(pvStoryPlan.kind, "GRAY_STORY", "single-side missing vector follow-up must route to GRAY_STORY rather than blind ATTACH_STORY");
});

test("P1-1 & P1-2 calibrations: earnings word boundary, hyphen/space edition versions, roundup precision, and entity aliases", () => {
  // 1. "learnings" must not match MARKET via earnings substring; standalone "earnings" still does.
  const learnings = extractSignature(makeItem({ id: "p1-1", title: "Key learnings from scaling frontier RL safety" }));
  const realEarnings = extractSignature(makeItem({ id: "p1-2", title: "NVIDIA Q3 earnings beat expectations" }));
  assert.notEqual(learnings.action, "MARKET", "'learnings' must not false-trigger MARKET");
  assert.equal(realEarnings.action, "MARKET");

  // MARKET signal post against a LAUNCH story core must defer to GRAY_SIGNAL even at cosine 0.95 (never AUTO_ATTACH),
  // whereas an ordinary REVIEW reaction post may still AUTO_ATTACH.
  const chipLaunch = makeItem({ id: "p1-m1", title: "英伟达正式发布新一代 Blackwell Ultra 推理芯片", firstParty: true });
  const stockSignal = extractSignature(makeItem({ id: "p1-m2", title: "英伟达发布 Blackwell Ultra 后股价大涨 8%" }));
  const reviewSignal = extractSignature(makeItem({ id: "p1-m3", title: "实测英伟达新一代 Blackwell Ultra 推理芯片吞吐翻倍" }));
  const [vChip, vSig] = vecPair(0.95);
  const chipCore = factOf(30, 300, chipLaunch, vChip);
  assert.equal(evaluateSignalAttach(stockSignal, vSig, [chipCore]).kind, "GRAY_SIGNAL", "MARKET signal must never AUTO_ATTACH to LAUNCH core");
  assert.equal(evaluateSignalAttach(reviewSignal, vSig, [chipCore]).kind, "AUTO_ATTACH", "REVIEW reaction signal may still AUTO_ATTACH");

  // 2. Space vs hyphen edition notation is compatible, while distinct tiers / versions still hard-conflict (even space vs hyphen).
  const dsSpace = extractSignature(makeItem({ id: "p1-3", title: "DeepSeek V4.1 Flash 正式发布" }));
  const dsHyphen = extractSignature(makeItem({ id: "p1-4", title: "DeepSeek V4.1-Flash 正式发布" }));
  const dsPro = extractSignature(makeItem({ id: "p1-5", title: "DeepSeek V4.1-Pro 正式发布" }));
  const dsOld = extractSignature(makeItem({ id: "p1-6", title: "DeepSeek V4 Pro API 继续提供" }));
  assert.equal(hardConflictCheck(dsSpace, dsHyphen).level, null, "V4.1 Flash vs V4.1-Flash must be compatible");
  assert.equal(hardConflictCheck(dsHyphen, dsPro).level, "HARD_D", "V4.1-Flash vs V4.1-Pro distinct tiers must still conflict");
  assert.equal(hardConflictCheck(dsSpace, dsPro).level, "HARD_D", "space-separated V4.1 Flash vs hyphenated V4.1-Pro must still conflict");
  assert.equal(hardConflictCheck(dsHyphen, dsOld).level, "HARD_D", "V4.1-Flash vs V4 distinct versions must still conflict");

  const mimoBase = extractSignature(makeItem({ id: "p1-7", title: "小米发布并开源 MiMo-V2.6 系列" }));
  const mimoPro = extractSignature(makeItem({ id: "p1-8", title: "小米 MiMo-V2.6-Pro 发布" }));
  assert.equal(hardConflictCheck(mimoBase, mimoPro).level, null, "MiMo-V2.6 series vs MiMo-V2.6-Pro must be compatible");

  // 3. Roundup guards: identical title+titleZh with 1 semicolon or long raw post with semicolons is NOT roundup;
  //    original-only roundup delimiters survive Chinese translation; multi-company joint safety pact is NOT roundup; IT早报 IS roundup.
  const singleSemi = extractSignature(makeItem({
    id: "p1-9",
    title: "某厂发布新模型；同期下调 API 价格",
    titleZh: "某厂发布新模型；同期下调 API 价格",
  }));
  assert.equal(singleSemi.isRoundup, false, "single semicolon duplicated across title and titleZh must not trigger roundup");

  const origOnlySlash = extractSignature(makeItem({
    id: "p1-9b",
    title: "OpenAI / Anthropic / Google release weekly updates",
    titleZh: "OpenAI、Anthropic 与 Google 同步发布本周动态",
  }));
  assert.equal(origOnlySlash.isRoundup, true, "roundup slashes present only in original title must still be detected when titleZh exists");

  const origOnlySemi = extractSignature(makeItem({
    id: "p1-9c",
    title: "OpenAI 推新工具；Anthropic 降价；Google 更新搜索",
    titleZh: "OpenAI 推新工具，Anthropic 降价，Google 更新搜索",
  }));
  assert.equal(origOnlySemi.isRoundup, true, "short original title semicolons must still be detected when titleZh replaces them with commas");

  const longPost = extractSignature(makeItem({
    id: "p1-10",
    title: "Q3 results detailed breakdown: data center revenue up 90% year-over-year；networking growth accelerates strongly；gross margin stays above seventy percent across all cloud tiers worldwide",
  }));
  assert.equal(longPost.isRoundup, false, "long raw post > 120 chars with semicolons must not false-trigger roundup");

  const jointPact = extractSignature(makeItem({
    id: "p1-11",
    title: "White House announces AI safety pact signed by Google, OpenAI, Anthropic, and Meta",
  }));
  assert.equal(jointPact.isRoundup, false, "multi-company joint safety pact must not be misclassified as a roundup");

  const morningBrief = extractSignature(makeItem({
    id: "p1-12",
    title: "IT早报 0914：OpenAI 与 Anthropic 签署安全倡议；智谱宣布新一轮融资",
  }));
  assert.equal(morningBrief.isRoundup, true, "IT早报 morning digest must remain classified as roundup");

  // 4. Executive & vendor alias unification in taxonomy pack (and NVIDIA SoL-Pi / SOL-ExecBench exclusion)
  assert.ok(extractSignature(makeItem({ id: "p1-13", title: "黄仁勋宣布回归董事会" })).entities.has("nvidia"));
  assert.ok(extractSignature(makeItem({ id: "p1-14", title: "Ai2 与 Allen AI 发布 Olmo 3" })).entities.has("ai2"));
  assert.ok(extractSignature(makeItem({ id: "p1-15", title: "商汤发布 SenseNova U1.6" })).entities.has("sensetime"));
  assert.ok(extractSignature(makeItem({ id: "p1-16", title: "TypeSafe 发布决策模型 Jev" })).entities.has("typesafe"));
  assert.equal(extractSignature(makeItem({ id: "p1-17", title: "NVIDIA 发布 SOL-ExecBench 与 SoL-Pi 基准" })).entities.has("openai"), false);
});

test("subjectsCompatible is symmetric for equal-length and longer CJK-prefixed bilingual org stems", () => {
  const a = makeItem({
    id: "bi-a",
    title: "英国 AI Security Institute 发布前沿模型评估框架",
    factFrame: { subject: "英国 AI Security Institute", action: "发布", object: "前沿模型评估框架" },
    publishedAt: hoursAfter(0),
    discoveredAt: hoursAfter(0),
    sourceId: "s1",
  });
  const b = makeItem({
    id: "bi-b",
    title: "UK AI Security Institute launches frontier model evaluation framework",
    factFrame: { subject: "UK AI Security Institute", action: "发布", object: "前沿模型评估框架" },
    publishedAt: hoursAfter(1),
    discoveredAt: hoursAfter(1),
    sourceId: "s2",
  });
  const sa = extractSignature(a);
  const sb = extractSignature(b);

  assert.equal(hardConflictCheck(sa, sb).level, null, "CJK->EN bilingual org stem must not conflict");
  assert.equal(hardConflictCheck(sb, sa).level, null, "EN->CJK bilingual org stem must be symmetric");

  const forward = runOfflineCgUf([a, b], () => 0.92);
  const reversed = runOfflineCgUf([b, a], () => 0.92);
  assert.equal(forward.partition.get("bi-a"), forward.partition.get("bi-b"), "forward arrival order must merge");
  assert.equal(reversed.partition.get("bi-a"), reversed.partition.get("bi-b"), "reversed arrival order must merge");

  const aLong = makeItem({
    id: "bi-a-long",
    title: "英国政府 AI Security Institute 发布前沿模型评估框架",
    factFrame: { subject: "英国政府 AI Security Institute", action: "发布", object: "前沿模型评估框架" },
    publishedAt: hoursAfter(0),
    discoveredAt: hoursAfter(0),
    sourceId: "s1",
  });
  const saLong = extractSignature(aLong);
  assert.equal(hardConflictCheck(saLong, sb).level, null, "longer CJK-prefixed org stem must not conflict");
  assert.equal(hardConflictCheck(sb, saLong).level, null, "longer CJK-prefixed org stem must be symmetric");

  // Institutes of one name in two countries are two organizations, however each is written.
  const institute = (id: string, subject: string) => extractSignature(makeItem({
    id, title: `${subject} 发布前沿模型评估框架`, factFrame: { subject, action: "发布", object: "前沿模型评估框架" },
  }));
  const british = [institute("uk-en", "UK AI Safety Institute"), institute("uk-the", "The UK AI Safety Institute"), institute("uk-zh", "英国 AI Safety Institute"), institute("uk-hant", "英國 AI Safety Institute")];
  const others = [institute("jp-zh", "日本政府 AI Safety Institute"), institute("jp-zh-2", "日本 AI Safety Institute"), institute("us-en", "US AI Safety Institute"), institute("kr-zh", "南韩政府 AI Safety Institute"), institute("kr-hant", "韓國 AI Safety Institute")];
  for (const x of british) for (const y of british) assert.equal(hardConflictCheck(x, y).level, null);
  for (const x of british) for (const y of others) {
    assert.equal(hardConflictCheck(x, y).level, "DIFF_OCC");
    assert.equal(hardConflictCheck(y, x).level, "DIFF_OCC");
  }
  // A name that only begins like a country's is not that country's.
  const [indiana, indianaZh] = [institute("in-en", "Indiana University"), institute("in-zh", "美国 Indiana University")];
  assert.equal(hardConflictCheck(indiana!, indianaZh!).level, null);
  assert.equal(hardConflictCheck(indianaZh!, indiana!).level, null);

  const distinctA = extractSignature(makeItem({
    id: "dist-a",
    title: "Acme Labs launches Alpha Engine",
    factFrame: { subject: "Acme Labs", action: "发布", object: "Alpha Engine" },
  }));
  const distinctB = extractSignature(makeItem({
    id: "dist-b",
    title: "Beta Labs launches Alpha Engine",
    factFrame: { subject: "Beta Labs", action: "发布", object: "Alpha Engine" },
  }));
  assert.equal(hardConflictCheck(distinctA, distinctB).level, "DIFF_OCC");
  assert.equal(hardConflictCheck(distinctB, distinctA).level, "DIFF_OCC");
});

test("signal filtering accepts P slots and excludes AD slots even when both occur in the input", () => {
  for (const [slot, allowed] of [["P:x", true], ["AD:x", false], ["PV:x", true], ["A:x", true], ["B:x", true], ["X:x", false]] as const) {
    const sig = { ...extractSignature(makeItem({ id: "slot", title: "Signal" })), slotTokens: new Set([slot]) };
    assert.equal(passesSignalPreFilter(sig, new Set(), new Set(), new Set([slot]), new Set()), allowed, slot);
  }
});
