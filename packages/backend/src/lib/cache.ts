// Reads shared within this process. `shared`: callers that overlap share one read and nothing is kept.
// `cached`: a value kept for a while. Readers get it straight away within `freshMs`; after that the old
// value is still returned while a single background read replaces it, so no reader waits for a refresh.
// Past `maxStaleMs` (or before the first read) callers wait for the read. Concurrent readers always
// share one read, made with the argument of the reader that starts it.

import { isCacheNotifyConnected } from "./cache-notify.ts";

/**
 * Callers with the same key that arrive while its read is running wait for that read; nothing is kept
 * once it settles, so a finished or failed read is never reused.
 */
export function shared<K, T>(name: (key: K) => string, load: (key: K) => Promise<T>): (key: K) => Promise<T> {
  const pending = new Map<string, Promise<T>>();
  return (key) => {
    const id = name(key);
    let read = pending.get(id);
    if (!read) {
      read = load(key).finally(() => pending.delete(id));
      pending.set(id, read);
    }
    return read;
  };
}

export interface Cached<T, A = void> {
  get(arg: A): Promise<T>;
  clear(): void;
}

interface CacheOptions {
  freshMs: number;
  maxStaleMs: number;
  listenHealthy?: () => boolean;
  requireListen?: boolean;
  connectedFreshMs?: number;
}

export function cached<T, A = void>(load: (arg: A) => Promise<T>, opts: CacheOptions): Cached<T, A> {
  let value: { at: number; data: T } | null = null;
  let pending: Promise<T> | null = null;
  let generation = 0;

  const healthy = opts.listenHealthy ?? (opts.requireListen || opts.connectedFreshMs !== undefined ? isCacheNotifyConnected : () => true);
  let storing = true;
  const clear = () => {
    generation++;
    value = null;
    pending = null;
  };

  const refresh = (arg: A): Promise<T> => {
    if (pending) return pending;
    const gen = generation;
    pending = load(arg)
      .then((data) => {
        if (generation === gen && storing && (!opts.requireListen || healthy())) value = { at: Date.now(), data };
        return data;
      })
      .finally(() => {
        if (generation === gen) pending = null;
      });
    return pending;
  };

  return {
    get(arg) {
      const connected = healthy();
      const store = !opts.requireListen || connected;
      if (storing !== store) {
        clear();
        storing = store;
      }
      if (!store) return refresh(arg);
      const freshMs = connected ? opts.connectedFreshMs ?? opts.freshMs : opts.freshMs;
      const maxStaleMs = connected ? opts.maxStaleMs : opts.freshMs;
      const age = value ? Date.now() - value.at : Infinity;
      if (value && age < freshMs) return Promise.resolve(value.data);
      if (value && age < maxStaleMs) {
        // A failed background read keeps the old value; the next reader tries again.
        refresh(arg).catch(() => {});
        return Promise.resolve(value.data);
      }
      return refresh(arg);
    },
    clear,
  };
}

export interface KeyedCache<K, T> {
  (key: K): Promise<T>;
  clear(): void;
}

/** One `cached` value per key, for at most `maxKeys` keys: the least recently used key is dropped first. */
export function cachedByKey<K, T>(name: (key: K) => string, load: (key: K) => Promise<T>, opts: CacheOptions & { maxKeys: number }): KeyedCache<K, T> {
  const entries = new Map<string, Cached<T, K>>();
  // Active reads survive LRU eviction; invalidation starts a new set of reads.
  let loadOnce = shared(name, load);
  const healthy = opts.listenHealthy ?? isCacheNotifyConnected;
  let storing = true;
  const lookup = ((key: K) => {
    const store = !opts.requireListen || healthy();
    if (store !== storing) {
      lookup.clear();
      storing = store;
    }
    if (!store) return loadOnce(key);
    const id = name(key);
    let entry = entries.get(id);
    if (entry) {
      entries.delete(id);
    } else {
      if (entries.size >= opts.maxKeys) entries.delete(entries.keys().next().value!);
      entry = cached(loadOnce, opts);
    }
    entries.set(id, entry);
    return entry.get(key);
  }) as KeyedCache<K, T>;
  lookup.clear = () => {
    loadOnce = shared(name, load);
    for (const entry of entries.values()) entry.clear();
    entries.clear();
  };
  return lookup;
}

/**
 * A public search that overlapping callers share (`shared`). A call that names its own clock (a replay, a
 * historical read) and any call `isSearch` rejects read on their own.
 */
export function sharedSearch<K, T>(name: (key: K) => string, load: (key: K, now: Date) => Promise<T>, isSearch: (key: K) => boolean): (key: K, now?: Date) => Promise<T> {
  const search = shared(name, (key: K) => load(key, new Date()));
  return (key, now) => (now || !isSearch(key) ? load(key, now ?? new Date()) : search(key));
}
