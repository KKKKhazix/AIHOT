// Shared by the in-memory editorial index and the offline replay. Only representative
// signatures contribute. Unknown dates remain eligible in both windows.
import { isSignalSlot, type IndexedFact } from "./graph.ts";

const SIGNAL_PREFILTER_DAYS = 7;
const SIGNAL_PREFILTER_SLOT_DAYS = 14;
const SIGNAL_PREFILTER_ZH_DF_CAP = 25;
const REUSE_MS = 10 * 60_000;

export interface SignalVocabularySets {
  entities: ReadonlySet<string>;
  proper: ReadonlySet<string>;
  slots: ReadonlySet<string>;
  discZh: ReadonlySet<string>;
}

export class SignalVocabulary {
  private readonly facts: ReadonlyMap<number, IndexedFact>;
  private cached?: { anchorMs: number; sets: SignalVocabularySets };

  constructor(facts: ReadonlyMap<number, IndexedFact>) {
    this.facts = facts;
  }

  invalidate(): void {
    this.cached = undefined;
  }

  at(anchorMs: number): SignalVocabularySets {
    if (this.cached && Math.abs(anchorMs - this.cached.anchorMs) < REUSE_MS) return this.cached.sets;
    const cutoff7d = anchorMs - SIGNAL_PREFILTER_DAYS * 86_400_000;
    const cutoff14d = anchorMs - SIGNAL_PREFILTER_SLOT_DAYS * 86_400_000;
    const entities = new Set<string>();
    const proper = new Set<string>();
    const slots = new Set<string>();
    const zhCounts = new Map<string, number>();
    for (const fact of this.facts.values()) {
      if (fact.maxMs !== null && fact.maxMs < cutoff14d) continue;
      const in7d = fact.maxMs === null || fact.maxMs >= cutoff7d;
      for (const sig of fact.repSigs) {
        for (const e of sig.entities) entities.add(e);
        for (const tok of sig.slotTokens) {
          if (isSignalSlot(tok)) slots.add(tok);
        }
        if (in7d) {
          for (const p of sig.rawProper) proper.add(p);
          for (const bg of sig.titleZh) zhCounts.set(bg, (zhCounts.get(bg) ?? 0) + 1);
        }
      }
    }
    const discZh = new Set<string>();
    for (const [bg, count] of zhCounts) {
      if (count <= SIGNAL_PREFILTER_ZH_DF_CAP) discZh.add(bg);
    }
    const sets = { entities, proper, slots, discZh };
    this.cached = { anchorMs, sets };
    return sets;
  }
}
