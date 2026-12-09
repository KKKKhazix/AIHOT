// Pure deterministic clustering algorithms: Conflict-Guarded Monotonic Union-Find (CG-UF),
// Story Core Launch Anchor selection, bounded star-graph Story attachment, and hot_signal
// pre-filter / margin-guarded attachment. Zero DB, zero paid providers, zero network I/O.
import { dotInt8, type ActionClass, type ConflictLevel, type IndustryGroupingPack, type Int8Vector } from "@aihot/contracts/grouping";
import {
  bilingualSim, extractSignature, hardConflictCheck, hasSharedSpecificSlot, idfPrior,
  type CanonicalSignature, type SignatureInput,
} from "./signature.ts";

/**
 * Single source of truth for all clustering thresholds, calibrated for 256d INT8 cosine similarity.
 */
export const THRESHOLDS = {
  factAutoCos: 0.878,
  factAutoPvCos: 0.858,
  factAutoUltraCos: 0.905,
  factAutoSim: 0.24,
  artifactMinCos: 0.60,
  factMaxHours: 72,
  factSpanMaxDays: 14,

  factGrayCos: 0.790,
  factGraySim: 0.20,
  factGrayUltraCos: 0.850,
  factGrayMaxHours: 96,
  /** Red-Team Guardrail #3b: ultra-high similarity DIFF_OCC routes to Fact gray LLM to recover rare true S. */
  diffOccFactGrayCos: 0.886,

  storyAutoPvCos: 0.772,
  storyGrayCos: 0.754,
  storyGraySim: 0.34,
  storyMaxDays: 60,

  signalMinCos: 0.735,
  signalAutoCos: 0.886,
  signalAutoMargin: 0.06,
  signalLaunchBoostCos: 0.790,

  selectionMinCos: 0.62,
  selectionDeepBodyCos: 0.850,
  independentEchoCos: 0.810,
} as const;

export interface IndexedFact {
  factId: number;
  storyId: number;
  factTitle: string;
  evidenceVersion: number;
  /** Up to 8 representative signatures sorted deterministically by article id. */
  repSigs: CanonicalSignature[];
  centroid: Int8Vector | null;
  /** Up to 5 member vectors so multi-angle facts avoid single-representative blind spots. */
  repVecs: Int8Vector[];
  minMs: number | null;
  maxMs: number | null;
  sourceCount: number;
  hasFirstParty: boolean;
  hasLaunch: boolean;
  dateOnly: boolean;
  selected: boolean;
}

export interface ScoredCandidate {
  factId: number;
  storyId: number;
  cos: number;
  sim: number;
  conflict: ConflictLevel;
  conflictReason: string | null;
}

export interface FactAttachPlan {
  kind: "AUTO_MERGE" | "GRAY_FACT" | "NO_FACT_MATCH";
  /** Ordered compatible target fact IDs (complete-link conflict-free, <=14d span). */
  mergeFactIds: number[];
  /** Top-3 gray candidates (includes DIFF_OCC && cos >= diffOccFactGrayCos per Guardrail #3b). */
  grayCandidates: ScoredCandidate[];
  /** All evaluated candidates for decision logging & story_links bridge evidence. */
  scored: ScoredCandidate[];
}

export interface StoryAttachPlan {
  kind: "ATTACH_STORY" | "GRAY_STORY" | "NEW_STORY";
  storyId?: number;
  coreFactId?: number;
  grayCandidates: Array<{ storyId: number; coreFactId: number; cos: number; sim: number }>;
}

export interface SignalAttachPlan {
  kind: "AUTO_ATTACH" | "GRAY_SIGNAL" | "REJECT";
  target?: { storyId: number; factId: number; score: number };
  topCandidates: Array<{ storyId: number; factId: number; score: number }>;
}

const STORY_FOLLOWUP_ACTIONS = new Set<ActionClass>(["LISTING", "BENCHMARK", "REVIEW", "RESPONSE", "TEASER", "MILESTONE"]);
/** Actions where sharing a base model PV is expected across distinct platforms/tracks/hardware tests. */
const NO_PV_AUTO_ACTIONS = new Set<ActionClass>(["LISTING", "REVIEW", "BENCHMARK"]);

function setsIntersect<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) return true;
  return false;
}

function setsEqual<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/** True when BOTH sets contain at least one element absent from the other (symmetric). */
function hasMutualExclusive<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  let aOnly = false;
  for (const x of a) if (!b.has(x)) { aOnly = true; break; }
  if (!aOnly) return false;
  for (const y of b) if (!a.has(y)) return true;
  return false;
}

/**
 * Symmetric guard that defers Fact AUTO_MERGE into GRAY_FACT when two articles share a model/topic
 * but carry mutually distinguishing sub-context (different hosting platform entities, hardware SKUs,
 * host surfaces, or distinct proper sub-variants/platforms on LISTING/REVIEW/BENCHMARK).
 */
function hasDistinguishingSubContext(
  a: CanonicalSignature,
  b: CanonicalSignature,
  includeProperDiff: boolean,
): boolean {
  if (a.hardwareSkus.size > 0 && b.hardwareSkus.size > 0 && !setsEqual(a.hardwareSkus, b.hardwareSkus)) {
    return true;
  }
  if (hasMutualExclusive(a.entities, b.entities)) return true;
  if (a.surfaces.size > 0 && b.surfaces.size > 0 && !setsIntersect(a.surfaces, b.surfaces)) return true;
  if (includeProperDiff && hasMutualExclusive(a.rawProper, b.rawProper)) return true;
  return false;
}

function countNonEntityCoreOverlap(a: CanonicalSignature, b: CanonicalSignature): number {
  let count = 0;
  const [small, big] = a.coreTokens.size <= b.coreTokens.size ? [a.coreTokens, b.coreTokens] : [b.coreTokens, a.coreTokens];
  for (const tok of small) {
    if (!tok.startsWith("E:") && big.has(tok)) count++;
  }
  return count;
}

function hasFactVec(fact: IndexedFact): boolean {
  return fact.centroid !== null || fact.repVecs.length > 0;
}

/** Max similarity against centroid AND individual member vectors (eliminates single-rep blind spot). */
export function factCosine(queryVec: Int8Vector | null, fact: IndexedFact): number {
  if (!queryVec) return 0;
  let best = fact.centroid ? dotInt8(queryVec, fact.centroid) : 0;
  for (const v of fact.repVecs) {
    const c = dotInt8(queryVec, v);
    if (c > best) best = c;
  }
  return best;
}

/**
 * Deterministic, order-invariant Story Core Launch Anchor selection:
 *   LAUNCH > hasFirstParty > -sourceCount > !dateOnly > factId
 * Eliminates date-only third-party listing hijack (MiniMax M4 / MiniCPM5).
 */
export function pickStoryCore(facts: readonly IndexedFact[]): IndexedFact {
  if (facts.length === 0) throw new Error("pickStoryCore requires at least one fact");
  let best = facts[0]!;
  for (let i = 1; i < facts.length; i++) {
    const f = facts[i]!;
    if (compareStoryCore(f, best) < 0) best = f;
  }
  return best;
}

export function compareStoryCore(a: IndexedFact, b: IndexedFact): number {
  const launchDiff = (a.hasLaunch ? 0 : 1) - (b.hasLaunch ? 0 : 1);
  if (launchDiff !== 0) return launchDiff;
  const t1Diff = (a.hasFirstParty ? 0 : 1) - (b.hasFirstParty ? 0 : 1);
  if (t1Diff !== 0) return t1Diff;
  const srcDiff = b.sourceCount - a.sourceCount;
  if (srcDiff !== 0) return srcDiff;
  const dateDiff = (a.dateOnly ? 1 : 0) - (b.dateOnly ? 1 : 0);
  if (dateDiff !== 0) return dateDiff;
  return a.factId - b.factId;
}

/** Picks the cleanest representative signature inside a Fact (fewest foreign surfaces, exact time, min id). */
export function primaryRepSignature(fact: IndexedFact): CanonicalSignature | null {
  if (fact.repSigs.length === 0) return null;
  let best = fact.repSigs[0]!;
  for (let i = 1; i < fact.repSigs.length; i++) {
    const s = fact.repSigs[i]!;
    const surfDiff = s.surfaces.size - best.surfaces.size;
    if (surfDiff !== 0) { if (surfDiff < 0) best = s; continue; }
    const dateDiff = (s.dateOnly ? 1 : 0) - (best.dateOnly ? 1 : 0);
    if (dateDiff !== 0) { if (dateDiff < 0) best = s; continue; }
    if (s.id < best.id) best = s;
  }
  return best;
}

/** True when adding `query` to `fact` preserves the maximum fact time-span invariant (<= 14d). */
export function withinFactSpan(query: CanonicalSignature, fact: IndexedFact): boolean {
  if (query.effMs === null || fact.minMs === null || fact.maxMs === null) return true;
  const minMs = Math.min(query.effMs, fact.minMs);
  const maxMs = Math.max(query.effMs, fact.maxMs);
  return maxMs - minMs <= THRESHOLDS.factSpanMaxDays * 86_400_000;
}

export function completeLinkFactCompatible(query: CanonicalSignature, fact: IndexedFact): { ok: boolean; worstLevel: ConflictLevel; reason: string | null } {
  let worstLevel: ConflictLevel = null;
  let worstReason: string | null = null;
  const rank = (lvl: ConflictLevel) => (lvl === "HARD_M" ? 3 : lvl === "HARD_D" ? 2 : lvl === "DIFF_OCC" ? 1 : 0);
  for (const rep of fact.repSigs) {
    const c = hardConflictCheck(query, rep);
    if (rank(c.level) > rank(worstLevel)) {
      worstLevel = c.level;
      worstReason = c.reason;
    }
  }
  if (worstLevel === null && !withinFactSpan(query, fact)) {
    worstLevel = "DIFF_OCC";
    worstReason = "fact_span_gt_14d";
  }
  return { ok: worstLevel === null, worstLevel, reason: worstReason };
}

/**
 * Evaluates Fact-level attachment for a newly arriving editorial article using Conflict-Guarded
 * Monotonic Union-Find semantics (zero splits, zero flip-flops, complete-link hard-conflict guard).
 */
export function evaluateFactAttach(
  query: CanonicalSignature,
  queryVec: Int8Vector | null,
  candidates: readonly IndexedFact[],
  idfFn: (tok: string) => number = idfPrior,
): FactAttachPlan {
  if (query.isRoundup) {
    return { kind: "NO_FACT_MATCH", mergeFactIds: [], grayCandidates: [], scored: [] };
  }
  const scored: ScoredCandidate[] = [];
  const autoEdges: Array<{ weight: number; factId: number; fact: IndexedFact }> = [];
  const grayCandidates: ScoredCandidate[] = [];

  for (const cand of candidates) {
    const rep = primaryRepSignature(cand);
    if (!rep) continue;
    const compat = completeLinkFactCompatible(query, cand);
    const cos = factCosine(queryVec, cand);
    let bestSim = 0;
    let sharedPv = false;
    let sharedArtifact = false;
    let isNonLaunchTrack = NO_PV_AUTO_ACTIONS.has(query.action);
    let subCtxBlocksAuto = false;
    let subCtxBlocksPvAuto = false;
    for (const s of cand.repSigs) {
      const sim = bilingualSim(query, s, idfFn);
      if (sim > bestSim) bestSim = sim;
      if (hasSharedSpecificSlot(query, s, ["PV:", "AD:", "A:"])) sharedPv = true;
      if (setsIntersect(query.artifacts, s.artifacts)) sharedArtifact = true;
      const pairNonLaunch = NO_PV_AUTO_ACTIONS.has(query.action) || NO_PV_AUTO_ACTIONS.has(s.action);
      if (pairNonLaunch) isNonLaunchTrack = true;
      if (hasDistinguishingSubContext(query, s, pairNonLaunch)) subCtxBlocksAuto = true;
      if (hasDistinguishingSubContext(query, s, true)) subCtxBlocksPvAuto = true;
    }

    const entry: ScoredCandidate = {
      factId: cand.factId,
      storyId: cand.storyId,
      cos,
      sim: bestSim,
      conflict: compat.worstLevel,
      conflictReason: compat.reason,
    };
    scored.push(entry);

    if (compat.worstLevel === "HARD_D" || compat.worstLevel === "HARD_M") continue;

    const dtHours = query.effMs !== null && rep.effMs !== null ? Math.abs(query.effMs - rep.effMs) / 3_600_000 : 999;
    const hasBothVec = queryVec !== null && hasFactVec(cand);

    // Red-Team Guardrail #3b: ultra-high similarity DIFF_OCC within fact gray window routes to Fact gray LLM to recover rare true S.
    if (compat.worstLevel === "DIFF_OCC") {
      if (
        dtHours <= THRESHOLDS.factGrayMaxHours
        && (hasBothVec ? cos >= THRESHOLDS.diffOccFactGrayCos : bestSim >= 0.45)
      ) {
        grayCandidates.push(entry);
      }
      continue;
    }

    // Without dense vectors on both sides (OSS no-embedding mode or single-side unhydrated fact):
    // ONLY exact explicit artifact within fact window auto-merges; remaining sparse matches route to Fact gray LLM.
    if (!hasBothVec) {
      if (sharedArtifact && dtHours <= THRESHOLDS.factMaxHours) {
        autoEdges.push({ weight: 1.0, factId: cand.factId, fact: cand });
      } else if ((sharedArtifact || bestSim >= 0.30 || sharedPv) && dtHours <= THRESHOLDS.factGrayMaxHours) {
        grayCandidates.push(entry);
      }
      continue;
    }

    // LISTING / REVIEW / BENCHMARK articles sharing a base model are routinely distinct platforms,
    // hardware setups, or leaderboard tracks: never grant the PV threshold discount and defer pairs
    // with distinguishing sub-context (or non-artifact REVIEW/BENCHMARK pairs) safely to GRAY_FACT.
    const reviewOrBenchTrack =
      query.action === "REVIEW" || query.action === "BENCHMARK"
      || cand.repSigs.some((s) => s.action === "REVIEW" || s.action === "BENCHMARK");
    const allowDenseAuto = !subCtxBlocksAuto && !reviewOrBenchTrack;
    const allowPvDiscount = allowDenseAuto && !isNonLaunchTrack && !subCtxBlocksPvAuto;

    const artifactAutoPass = sharedArtifact && dtHours <= THRESHOLDS.factMaxHours && cos >= THRESHOLDS.artifactMinCos;
    const autoPass =
      artifactAutoPass
      || (allowDenseAuto && cos >= THRESHOLDS.factAutoCos && bestSim >= THRESHOLDS.factAutoSim && dtHours <= THRESHOLDS.factMaxHours)
      || (allowPvDiscount && cos >= THRESHOLDS.factAutoPvCos && sharedPv && bestSim >= THRESHOLDS.factAutoSim && dtHours <= THRESHOLDS.factMaxHours)
      || (allowDenseAuto && cos >= THRESHOLDS.factAutoUltraCos && dtHours <= THRESHOLDS.factMaxHours);

    if (autoPass) {
      const weight = artifactAutoPass ? 1.0 : Math.round((0.65 * cos + 0.35 * bestSim) * 100_000) / 100_000;
      autoEdges.push({ weight, factId: cand.factId, fact: cand });
    } else if (
      (
        sharedArtifact
        || (cos >= THRESHOLDS.factGrayCos && bestSim >= THRESHOLDS.factGraySim)
        || cos >= THRESHOLDS.factGrayUltraCos
      )
      && dtHours <= THRESHOLDS.factGrayMaxHours
    ) {
      grayCandidates.push(entry);
    }
  }

  if (autoEdges.length > 0) {
    autoEdges.sort((a, b) => b.weight - a.weight || a.factId - b.factId);
    // Monotonic complete-link check across multiple matched facts (delay bridge): only merge targets
    // that are mutually conflict-free and within 14d span.
    const accepted: IndexedFact[] = [];
    for (const edge of autoEdges) {
      let ok = true;
      for (const prev of accepted) {
        if (prev.minMs !== null && edge.fact.minMs !== null && prev.maxMs !== null && edge.fact.maxMs !== null) {
          const span = Math.max(prev.maxMs, edge.fact.maxMs) - Math.min(prev.minMs, edge.fact.minMs);
          if (span > THRESHOLDS.factSpanMaxDays * 86_400_000) { ok = false; break; }
        }
        for (const sa of prev.repSigs) {
          for (const sb of edge.fact.repSigs) {
            if (hardConflictCheck(sa, sb).level !== null) { ok = false; break; }
          }
          if (!ok) break;
        }
        if (!ok) break;
      }
      if (ok) accepted.push(edge.fact);
    }
    return {
      kind: "AUTO_MERGE",
      mergeFactIds: accepted.map((f) => f.factId),
      grayCandidates: [],
      scored,
    };
  }

  if (grayCandidates.length > 0) {
    const rankScore = (c: ScoredCandidate) => (c.cos > 0 ? c.cos * 0.7 + c.sim * 0.3 : c.sim);
    grayCandidates.sort((a, b) => rankScore(b) - rankScore(a) || a.factId - b.factId);
    return {
      kind: "GRAY_FACT",
      mergeFactIds: [],
      grayCandidates: grayCandidates.slice(0, 3),
      scored,
    };
  }

  return { kind: "NO_FACT_MATCH", mergeFactIds: [], grayCandidates: [], scored };
}

/**
 * Bounded Star-Graph Story Attachment against Story Core Launch Anchors (60d window, zero multi-hop).
 * Implements Red-Team Guardrail #3a: dual LAUNCH facts NEVER auto-attach purely on shared PV — they
 * always route to GRAY_STORY so independent plugins/apps mentioning a base model cannot hijack its Story.
 */
export function evaluateStoryAttach(
  query: CanonicalSignature,
  queryVec: Int8Vector | null,
  storyCores: readonly IndexedFact[],
  idfFn: (tok: string) => number = idfPrior,
): StoryAttachPlan {
  if (query.isRoundup) return { kind: "NEW_STORY", grayCandidates: [] };

  let bestAuto: { storyId: number; coreFactId: number; score: number } | null = null;
  const grayCandidates: Array<{ storyId: number; coreFactId: number; cos: number; sim: number }> = [];

  for (const core of storyCores) {
    const coreSig = primaryRepSignature(core);
    if (!coreSig) continue;
    const { level } = hardConflictCheck(coreSig, query);
    if (level === "HARD_D" || level === "HARD_M") continue;

    // Independent host product surface launch / demo does not attach to a model-launch story core.
    if (
      coreSig.action === "LAUNCH"
      && query.surfaces.size > 0
      && !setsIntersect(coreSig.surfaces, query.surfaces)
      && (query.action === "LAUNCH" || query.action === "OTHER")
    ) {
      continue;
    }

    const hasBothVec = queryVec !== null && hasFactVec(core);
    const cos = hasBothVec ? factCosine(queryVec, core) : 0;
    const sim = bilingualSim(coreSig, query, idfFn);
    const sharedPv = hasSharedSpecificSlot(coreSig, query, ["PV:", "AD:", "A:"]);
    const nonEnt = countNonEntityCoreOverlap(coreSig, query);

    // Guardrail #3a: dual LAUNCH (a second launch that did not merge into the core Fact) -> GRAY_STORY, never auto-attach!
    if (coreSig.action === "LAUNCH" && query.action === "LAUNCH") {
      const dualLaunchGray =
        (hasBothVec && cos >= THRESHOLDS.storyGrayCos && (sharedPv || nonEnt >= 2))
        || (!hasBothVec && ((sharedPv && sim >= 0.25) || (sim >= THRESHOLDS.storyGraySim && nonEnt >= 3)));
      if (dualLaunchGray) {
        grayCandidates.push({ storyId: core.storyId, coreFactId: core.factId, cos, sim });
      }
      continue;
    }

    // Concrete follow-up actions sharing a specific product-version / artifact anchor auto-attach cleanly
    // ONLY onto a LAUNCH Story Core when dense vectors on both sides confirm similarity (prevents lexical
    // auto-attach when either side lacks a vector; missing-vector matches route safely to GRAY_STORY below).
    if (
      hasBothVec
      && core.hasLaunch
      && sharedPv
      && STORY_FOLLOWUP_ACTIONS.has(query.action)
      && cos >= THRESHOLDS.storyAutoPvCos
    ) {
      const score = 0.65 * cos + 0.35 * sim;
      if (!bestAuto || score > bestAuto.score || (score === bestAuto.score && core.storyId < bestAuto.storyId)) {
        bestAuto = { storyId: core.storyId, coreFactId: core.factId, score };
      }
      continue;
    }

    const isGray =
      (hasBothVec && cos >= THRESHOLDS.storyGrayCos && (sharedPv || nonEnt >= 2))
      || (!hasBothVec && ((sharedPv && sim >= 0.25) || (sim >= THRESHOLDS.storyGraySim && nonEnt >= 3)));
    if (isGray) {
      grayCandidates.push({ storyId: core.storyId, coreFactId: core.factId, cos, sim });
    }
  }

  if (bestAuto) {
    return { kind: "ATTACH_STORY", storyId: bestAuto.storyId, coreFactId: bestAuto.coreFactId, grayCandidates: [] };
  }
  if (grayCandidates.length > 0) {
    const rankScore = (c: { cos: number; sim: number }) => (c.cos > 0 ? c.cos * 0.65 + c.sim * 0.35 : c.sim);
    grayCandidates.sort((a, b) => rankScore(b) - rankScore(a) || a.storyId - b.storyId);
    return { kind: "GRAY_STORY", grayCandidates: grayCandidates.slice(0, 3) };
  }
  return { kind: "NEW_STORY", grayCandidates: [] };
}

/**
 * Zero-cost pre-filter gate before micro-batched 256d embedding for hot_signal posts.
 */
export function passesSignalPreFilter(
  sig: CanonicalSignature,
  activeEntities: ReadonlySet<string>,
  activeProper: ReadonlySet<string>,
  activeSlots: ReadonlySet<string>,
  discZhBigrams: ReadonlySet<string>,
): boolean {
  if (sig.isRoundup) return false;
  if (setsIntersect(sig.entities, activeEntities)) return true;
  if (setsIntersect(sig.rawProper, activeProper)) return true;
  for (const tok of sig.slotTokens) {
    if ((tok.startsWith("PV:") || tok.startsWith("P:") || tok.startsWith("A:") || tok.startsWith("B:")) && activeSlots.has(tok)) {
      return true;
    }
  }
  let zhHits = 0;
  for (const bg of sig.titleZh) {
    if (discZhBigrams.has(bg) && ++zhHits >= 2) return true;
  }
  return false;
}

/**
 * Evaluates hot_signal attachment against clean Story Cores (NEVER unions 30 reports or attached posts).
 * Requires strict margin >= 0.06 AND LAUNCH-Story priority protection to prevent third-party listing hijack.
 */
export function evaluateSignalAttach(
  sig: CanonicalSignature,
  vec: Int8Vector | null,
  storyCores: readonly IndexedFact[],
): SignalAttachPlan {
  if (sig.isRoundup) return { kind: "REJECT", topCandidates: [] };

  const scored: Array<{
    storyId: number;
    factId: number;
    score: number;
    core: IndexedFact;
    sharedPv: boolean;
    hasVec: boolean;
    conflict: ConflictLevel;
    conflictReason: string | null;
  }> = [];
  for (const core of storyCores) {
    const coreSig = primaryRepSignature(core);
    if (!coreSig) continue;
    const { level, reason } = hardConflictCheck(sig, coreSig);
    if (level === "HARD_D" || level === "HARD_M") continue;

    const sharedPv = hasSharedSpecificSlot(sig, coreSig, ["PV:", "AD:", "A:"]);
    const hasBothVec = vec !== null && hasFactVec(core);
    const score = hasBothVec ? factCosine(vec, core) : bilingualSim(sig, coreSig);
    const minBar = hasBothVec ? THRESHOLDS.signalMinCos : 0.34;
    if (score >= minBar) {
      scored.push({ storyId: core.storyId, factId: core.factId, score, core, sharedPv, hasVec: hasBothVec, conflict: level, conflictReason: reason });
    }
  }

  if (scored.length === 0) return { kind: "REJECT", topCandidates: [] };
  scored.sort((a, b) => b.score - a.score || a.storyId - b.storyId);
  const topCandidates = scored.slice(0, 3).map(({ storyId, factId, score }) => ({ storyId, factId, score }));

  // Without dense embeddings on both sides (OSS no-embedding key or unhydrated core): NEVER auto-attach purely lexically.
  const best = scored[0]!;
  if (vec === null || !best.hasVec) {
    return { kind: "GRAY_SIGNAL", topCandidates };
  }

  // Non-reaction DIFF_OCC (e.g. market_vs_event, distinct_launch_subject, host_surface_conflict) never blindly auto-attaches;
  // ordinary reaction posts (action_contrast:LAUNCH_vs_REVIEW/LISTING/BENCHMARK/RESPONSE/MILESTONE) may still auto-attach.
  if (best.conflict === "DIFF_OCC" && (!best.conflictReason || !best.conflictReason.startsWith("action_contrast:"))) {
    return { kind: "GRAY_SIGNAL", topCandidates };
  }

  const second = scored[1];
  const margin = second ? best.score - second.score : 1.0;

  // LAUNCH-Story priority protection: if top hit is a third-party LISTING story while a LAUNCH story
  // sharing the same product-version sits in top-5 (>= 0.78), defer to LLM (or never let listing hijack).
  if (!best.core.hasLaunch) {
    const launchRival = scored.slice(1, 5).find(
      (c) => c.core.hasLaunch && c.sharedPv && (c.hasVec ? c.score >= THRESHOLDS.signalLaunchBoostCos : c.score >= 0.34),
    );
    if (launchRival) {
      return { kind: "GRAY_SIGNAL", topCandidates: [launchRival, best, ...scored.slice(1, 3).filter((x) => x !== launchRival)].slice(0, 3).map(({ storyId, factId, score }) => ({ storyId, factId, score })) };
    }
  }

  if (best.score >= THRESHOLDS.signalAutoCos && margin >= THRESHOLDS.signalAutoMargin) {
    return {
      kind: "AUTO_ATTACH",
      target: { storyId: best.storyId, factId: best.factId, score: best.score },
      topCandidates,
    };
  }

  return { kind: "GRAY_SIGNAL", topCandidates };
}

export interface OfflineCgUfResult {
  /** Maps article id -> canonical root article id (or "__ROUNDUP__" for composite/roundup items). */
  partition: Map<string, string>;
  merges: number;
  conflictBlocks: number;
  factGrayCount: number;
  storyGrayCount: number;
  maxClusterSize: number;
}

/**
 * Pure offline Conflict-Guarded Monotonic Union-Find runner used directly by scripts/eval-clustering.ts
 * and tests/clustering-invariants.standalone.test.ts to verify splits=0, flips=0, OPI, and Hard-FP=0%.
 */
export function runOfflineCgUf(
  items: readonly SignatureInput[],
  getCos: (idA: string, idB: string) => number | null,
  pack?: IndustryGroupingPack,
): OfflineCgUfResult {
  const sigs = new Map<string, CanonicalSignature>();
  for (const it of items) sigs.set(it.id, extractSignature(it, pack));

  const parent = new Map<string, string>();
  const facts = new Map<string, { members: string[]; sigs: CanonicalSignature[]; minMs: number | null; maxMs: number | null }>();
  const inv = new Map<string, string[]>();
  const arrived = new Set<string>();
  let merges = 0;
  let conflictBlocks = 0;
  let factGrayCount = 0;
  let storyGrayCount = 0;

  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let cur = x;
    while (parent.get(cur) !== r) {
      const next = parent.get(cur)!;
      parent.set(cur, r);
      cur = next;
    }
    return r;
  };

  for (const it of items) {
    const u = it.id;
    const sig = sigs.get(u)!;
    arrived.add(u);
    if (sig.isRoundup) {
      parent.set(u, "__ROUNDUP__");
      continue;
    }
    parent.set(u, u);
    facts.set(u, { members: [u], sigs: [sig], minMs: sig.effMs, maxMs: sig.effMs });

    const cands = new Set<string>();
    for (const prevId of arrived) {
      if (prevId === u || parent.get(prevId) === "__ROUNDUP__") continue;
      const c = getCos(u, prevId);
      if (c !== null && c >= THRESHOLDS.signalMinCos) cands.add(prevId);
    }
    for (const tok of sig.slotTokens) {
      if (tok.startsWith("PV:") || tok.startsWith("AD:") || tok.startsWith("A:") || tok.startsWith("B:")) {
        const list = inv.get(tok);
        if (list) for (let i = Math.max(0, list.length - 30); i < list.length; i++) cands.add(list[i]!);
      }
    }

    const edges: Array<{ weight: number; v: string }> = [];
    let hasFactGray = false;
    let hasStoryGray = false;
    for (const v of cands) {
      const sv = sigs.get(v)!;
      const { level } = hardConflictCheck(sig, sv);
      if (level === "HARD_D" || level === "HARD_M") continue;
      const rawCos = getCos(u, v);
      const hasBothVec = rawCos !== null;
      const cos = rawCos ?? 0;
      const sp = bilingualSim(sig, sv, idfPrior);
      const spv = hasSharedSpecificSlot(sig, sv, ["PV:", "AD:", "A:"]);
      const dtH = sig.effMs !== null && sv.effMs !== null ? Math.abs(sig.effMs - sv.effMs) / 3_600_000 : 999;
      if (level === "DIFF_OCC") {
        if (dtH <= THRESHOLDS.factGrayMaxHours && (hasBothVec ? cos >= THRESHOLDS.diffOccFactGrayCos : sp >= 0.45)) hasFactGray = true;
        else if (hasBothVec && ((cos >= THRESHOLDS.storyGrayCos && !spv) || (cos >= THRESHOLDS.signalMinCos && cos < 0.80 && spv))) hasStoryGray = true;
        else if (!hasBothVec && ((spv && sp >= 0.25) || sp >= THRESHOLDS.storyGraySim)) hasStoryGray = true;
        continue;
      }
      const sharedArtifact = setsIntersect(sig.artifacts, sv.artifacts);
      if (!hasBothVec) {
        if (sharedArtifact && dtH <= THRESHOLDS.factMaxHours) {
          edges.push({ weight: 1.0, v });
        } else if ((sharedArtifact || sp >= 0.30 || spv) && dtH <= THRESHOLDS.factGrayMaxHours) {
          hasFactGray = true;
        } else if ((spv && sp >= 0.25) || sp >= THRESHOLDS.storyGraySim) {
          hasStoryGray = true;
        }
        continue;
      }
      const pairNonLaunch = NO_PV_AUTO_ACTIONS.has(sig.action) || NO_PV_AUTO_ACTIONS.has(sv.action);
      const reviewOrBench =
        sig.action === "REVIEW" || sig.action === "BENCHMARK" || sv.action === "REVIEW" || sv.action === "BENCHMARK";
      const allowDenseAuto = !reviewOrBench && !hasDistinguishingSubContext(sig, sv, pairNonLaunch);
      const allowPvDiscount = allowDenseAuto && !pairNonLaunch && !hasDistinguishingSubContext(sig, sv, true);
      const artifactAuto = sharedArtifact && dtH <= THRESHOLDS.factMaxHours && cos >= THRESHOLDS.artifactMinCos;
      if (
        artifactAuto
        || (allowDenseAuto && cos >= THRESHOLDS.factAutoCos && sp >= THRESHOLDS.factAutoSim && dtH <= THRESHOLDS.factMaxHours)
        || (allowPvDiscount && cos >= THRESHOLDS.factAutoPvCos && spv && sp >= THRESHOLDS.factAutoSim && dtH <= THRESHOLDS.factMaxHours)
        || (allowDenseAuto && cos >= THRESHOLDS.factAutoUltraCos && dtH <= THRESHOLDS.factMaxHours)
      ) {
        edges.push({ weight: artifactAuto ? 1.0 : Math.round((0.65 * cos + 0.35 * sp) * 100_000) / 100_000, v });
      } else if (
        (
          sharedArtifact
          || (cos >= THRESHOLDS.factGrayCos && sp >= THRESHOLDS.factGraySim)
          || cos >= THRESHOLDS.factGrayUltraCos
        )
        && dtH <= THRESHOLDS.factGrayMaxHours
      ) {
        hasFactGray = true;
      } else if (cos >= THRESHOLDS.storyGrayCos && sp >= 0.22) {
        hasStoryGray = true;
      }
    }

    edges.sort((a, b) => b.weight - a.weight || a.v.localeCompare(b.v));
    let mergedAny = false;
    for (const { v } of edges) {
      const ru = find(u);
      const rv = find(v);
      if (ru === rv) { mergedAny = true; continue; }
      const fa = facts.get(ru)!;
      const fb = facts.get(rv)!;
      let ok = true;
      if (fa.minMs !== null && fb.minMs !== null && fa.maxMs !== null && fb.maxMs !== null) {
        if (Math.max(fa.maxMs, fb.maxMs) - Math.min(fa.minMs, fb.minMs) > THRESHOLDS.factSpanMaxDays * 86_400_000) ok = false;
      }
      if (ok) {
        for (let i = 0; i < Math.min(8, fa.sigs.length) && ok; i++) {
          for (let j = 0; j < Math.min(8, fb.sigs.length); j++) {
            if (hardConflictCheck(fa.sigs[i]!, fb.sigs[j]!).level !== null) { ok = false; break; }
          }
        }
      }
      if (!ok) { conflictBlocks++; continue; }
      const [keep, drop] = ru < rv ? [ru, rv] : [rv, ru];
      parent.set(drop, keep);
      const fk = facts.get(keep)!;
      const fd = facts.get(drop)!;
      fk.members.push(...fd.members);
      fk.sigs.push(...fd.sigs);
      fk.sigs.sort((a, b) => a.id.localeCompare(b.id));
      if (fd.minMs !== null && fd.maxMs !== null) {
        fk.minMs = fk.minMs === null ? fd.minMs : Math.min(fk.minMs, fd.minMs);
        fk.maxMs = fk.maxMs === null ? fd.maxMs : Math.max(fk.maxMs, fd.maxMs);
      }
      facts.delete(drop);
      merges++;
      mergedAny = true;
    }

    if (!mergedAny) {
      if (hasFactGray) factGrayCount++;
      else if (hasStoryGray) storyGrayCount++;
    }

    for (const tok of sig.slotTokens) {
      if (tok.startsWith("PV:") || tok.startsWith("AD:") || tok.startsWith("A:") || tok.startsWith("B:")) {
        let list = inv.get(tok);
        if (!list) { list = []; inv.set(tok, list); }
        list.push(u);
      }
    }
  }

  const partition = new Map<string, string>();
  for (const [id, p] of parent) partition.set(id, p === "__ROUNDUP__" ? "__ROUNDUP__" : find(id));
  let maxClusterSize = 0;
  for (const f of facts.values()) if (f.members.length > maxClusterSize) maxClusterSize = f.members.length;
  return { partition, merges, conflictBlocks, factGrayCount, storyGrayCount, maxClusterSize };
}
