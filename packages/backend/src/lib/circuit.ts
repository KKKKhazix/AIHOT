// Shared circuit-breaker primitives: keyed failure breakers (sliding distinct-key window and
// consecutive-failure exponential cooldown), fixed/daily byte budgets, and model circuit transitions.
import { setTimeout as sleep } from "node:timers/promises";

export type ModelCircuit = {
  failures: number;
  firstFailureAt: number;
  openUntil: number;
  probe: string | null;
  probeUntil: number;
};

export const closedModelCircuit = (): ModelCircuit => ({
  failures: 0,
  firstFailureAt: 0,
  openUntil: 0,
  probe: null,
  probeUntil: 0,
});

export function nextModelCircuitFailure(
  state: ModelCircuit,
  opts: { probe: boolean; windowMs: number; limit: number; openMs: number; now?: number },
): ModelCircuit {
  const now = opts.now ?? Date.now();
  const expired = !state.firstFailureAt || now - state.firstFailureAt > opts.windowMs;
  const firstFailureAt = expired ? now : state.firstFailureAt;
  const failures = (expired ? 0 : state.failures) + 1;
  const openUntil = opts.probe || failures >= opts.limit ? now + opts.openMs : state.openUntil;
  return { failures, firstFailureAt, openUntil, probe: null, probeUntil: 0 };
}

export function jitteredDelay(baseMs: number): number {
  if (baseMs <= 0) return 0;
  return Math.round(baseMs * (0.8 + Math.random() * 0.4));
}

export interface KeyedCircuitOptions {
  mode: "distinct-window" | "consecutive";
  threshold: number;
  windowMs?: number;
  cooldownMs?: number;
  maxEntries?: number;
}

interface KeyEntry {
  count: number;
  items?: Map<string, number>;
  openUntil: number;
}

/**
 * Per-key failure circuit supporting two policies:
 * - `"distinct-window"`: opens after `threshold` distinct item keys fail within `windowMs`, cooling down
 *   for `cooldownMs` without shortening an already-open cooldown.
 * - `"consecutive"`: counts consecutive failures per key; at or above `threshold`, extends a bounded
 *   exponential cooldown (optionally jittered) that callers can pace behind via `waitCooldown()`.
 */
export class KeyedCircuit {
  private readonly entries = new Map<string, KeyEntry>();
  private readonly mode: "distinct-window" | "consecutive";
  private readonly threshold: number;
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private readonly maxEntries: number;

  constructor(opts: KeyedCircuitOptions) {
    this.mode = opts.mode;
    this.threshold = opts.threshold;
    this.windowMs = opts.windowMs ?? 30 * 60_000;
    this.cooldownMs = opts.cooldownMs ?? this.windowMs;
    this.maxEntries = opts.maxEntries ?? 512;
  }

  private evictIfFull(): void {
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  /** Whether `key` is currently inside an open cooldown window. */
  isOpen(key: string, now = Date.now()): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (entry.openUntil > now) return true;
    if (this.mode === "distinct-window") {
      if (entry.openUntil > 0) {
        this.entries.delete(key);
        return false;
      }
      if (entry.items) {
        for (const [item, at] of entry.items) {
          if (now - at > this.windowMs) entry.items.delete(item);
        }
        entry.count = entry.items.size;
        if (entry.items.size === 0) this.entries.delete(key);
      }
    }
    return false;
  }

  /** Current consecutive or windowed failure count for `key`. */
  failureCount(key: string): number {
    return this.entries.get(key)?.count ?? 0;
  }

  /** Remaining open cooldown in milliseconds (0 when closed). */
  remainingMs(key: string, now = Date.now()): number {
    const until = this.entries.get(key)?.openUntil ?? 0;
    return until > now ? until - now : 0;
  }

  /** Records a failure for `key` (and optional `itemKey` for `distinct-window`). */
  recordFailure(
    key: string,
    opts: { itemKey?: string; baseCooldownMs?: number; maxCooldownMs?: number; jitter?: boolean; now?: number } = {},
  ): { open: boolean; count: number; openUntil: number } {
    const now = opts.now ?? Date.now();
    const prev = this.entries.get(key);
    if (this.mode === "distinct-window") {
      // Never overwrite or shorten an already-open cooldown when an in-flight request fails late.
      if (prev && prev.openUntil > now) {
        return { open: true, count: prev.count, openUntil: prev.openUntil };
      }
      const items = new Map<string, number>();
      if (prev && prev.openUntil === 0 && prev.items) {
        for (const [item, at] of prev.items) {
          if (now - at <= this.windowMs) items.set(item, at);
        }
      }
      items.set(opts.itemKey ?? String(now), now);
      const openUntil = items.size >= this.threshold ? now + this.cooldownMs : 0;
      this.entries.delete(key);
      this.entries.set(key, { count: items.size, items, openUntil });
      this.evictIfFull();
      return { open: openUntil > now, count: items.size, openUntil };
    }

    const count = (prev?.count ?? 0) + 1;
    let openUntil = prev?.openUntil ?? 0;
    const active = count >= this.threshold;
    const base = opts.baseCooldownMs ?? this.cooldownMs;
    if (active && base > 0) {
      const maxCool = Math.max(base, opts.maxCooldownMs ?? base * 4);
      const exp = Math.min(4, count - this.threshold);
      const rawCool = Math.min(maxCool, base * 2 ** exp);
      const cool = opts.jitter ? jitteredDelay(rawCool) : rawCool;
      openUntil = Math.max(openUntil, now + cool);
    }
    this.entries.delete(key);
    this.entries.set(key, { count, openUntil });
    this.evictIfFull();
    return { open: active, count, openUntil };
  }

  /** Clears failure and cooldown state for `key`. */
  recordSuccess(key: string): void {
    this.entries.delete(key);
  }

  /** Waits until any active cooldown for `key` expires, re-checking extensions while sleeping. */
  async waitCooldown(key: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      const remaining = this.remainingMs(key);
      if (remaining <= 0) return;
      await sleep(remaining, undefined, signal ? { signal } : undefined);
    }
  }

  /** Serializable snapshot of currently open cooldown deadlines (for lightweight persistence or inspection). */
  snapshot(now = Date.now()): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [key, entry] of this.entries) {
      if (entry.openUntil > now) out[key] = entry.openUntil;
    }
    return out;
  }

  /** Restores previously saved open cooldown deadlines, ignoring already-expired entries. */
  restore(saved: Record<string, number>, now = Date.now()): void {
    for (const [key, until] of Object.entries(saved)) {
      if (typeof until === "number" && Number.isFinite(until) && until > now) {
        const prev = this.entries.get(key);
        const openUntil = Math.max(prev?.openUntil ?? 0, until);
        this.entries.set(key, { count: Math.max(prev?.count ?? 0, this.threshold), items: prev?.items, openUntil });
        this.evictIfFull();
      }
    }
  }

  /** Resets one key or the entire circuit map. */
  reset(key?: string): void {
    if (key === undefined) this.entries.clear();
    else this.entries.delete(key);
  }
}

export interface WindowBudgetOptions {
  minuteLimit: number;
  dayLimit: number;
  dayKey: (now: number) => string;
  formatReason: (window: "minute" | "day") => string;
  onTrip?: (window: "minute" | "day", detail: { reason: string; at: number; dayBytes: number }) => void;
}

/** Fixed minute + calendar-day byte budget circuit. */
export class WindowBudgetCircuit {
  private minute = { at: 0, bytes: 0 };
  private day = { key: "", bytes: 0 };
  private tripped: "minute" | "day" | null = null;
  private readonly opts: WindowBudgetOptions;

  constructor(opts: WindowBudgetOptions) {
    this.opts = opts;
  }

  allowed(now = Date.now()): { ok: true } | { ok: false; reason: string } {
    const m = Math.floor(now / 60_000);
    if (this.minute.at !== m) this.minute = { at: m, bytes: 0 };
    const d = this.opts.dayKey(now);
    if (this.day.key !== d) this.day = { key: d, bytes: 0 };
    if (this.minute.bytes >= this.opts.minuteLimit) return this.trip("minute", now);
    if (this.day.bytes >= this.opts.dayLimit) return this.trip("day", now);
    this.tripped = null;
    return { ok: true };
  }

  record(bytes: number, now = Date.now()): void {
    this.allowed(now);
    this.minute.bytes += bytes;
    this.day.bytes += bytes;
  }

  private trip(window: "minute" | "day", now: number): { ok: false; reason: string } {
    const reason = this.opts.formatReason(window);
    if (this.tripped !== window) {
      this.tripped = window;
      this.opts.onTrip?.(window, { reason, at: now, dayBytes: this.day.bytes });
    }
    return { ok: false, reason };
  }
}
