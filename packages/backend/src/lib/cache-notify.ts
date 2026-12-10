// Cross-process public cache invalidation over PostgreSQL LISTEN/NOTIFY.
// Notifications emitted inside a transaction are delivered by PostgreSQL atomically on COMMIT,
// so origin HTTP caches in api and web evict changed or withdrawn content before or as CDN purge runs.
import postgres from "postgres";
import { LEADERBOARD_NEWS_SCOPE, STATIC_CACHE_SCOPES, type PublicCacheScope } from "@aihot/contracts/http-cache";
import { config } from "../config.ts";
import { sql, type Db } from "../db.ts";

export const PUBLIC_CACHE_CHANNEL = "aihot_public_cache";

let connectedListeners = 0;
let connectedForTest: boolean | null = null;
let listenEpoch = 0;

/** Changes even if a listener drops and reconnects between two reads. */
export function cacheNotifyEpoch(): number {
  return listenEpoch;
}

export function isCacheNotifyConnected(): boolean {
  return connectedForTest ?? connectedListeners > 0;
}

export function setCacheNotifyConnectedForTest(state: boolean | null): void {
  if (state !== connectedForTest) {
    connectedForTest = state;
    listenEpoch++;
  }
}

const namedScopes = new Set<string>(STATIC_CACHE_SCOPES.filter((s) => s !== "all"));

export function matchesCacheScope(scope: string, interested: ReadonlySet<string> | readonly string[], matchArticle = true): boolean {
  if ("has" in interested ? interested.has(scope) : interested.includes(scope)) return true;
  if (scope.startsWith("article:")) return matchArticle || scope === "article:";
  if (scope.startsWith("content-wide:")) return matchArticle || scope === "content-wide:";
  if (scope.startsWith("reset:")) return scope === "reset:";
  if (LEADERBOARD_NEWS_SCOPE.test(scope)) return matchesCacheScope("leaderboard", interested, matchArticle);
  // Empty, "all", and future scopes evict every read model.
  return !namedScopes.has(scope);
}

const localInvalidators = new Set<(scope: string) => void>();

/** Register an in-process cache invalidator notified alongside HTTP origin caches. */
export function registerLocalCacheInvalidator(fn: (scope: string) => void): () => void {
  localInvalidators.add(fn);
  return () => localInvalidators.delete(fn);
}

/** Notify all registered in-process caches of a scope invalidation. */
export function dispatchLocalCacheInvalidation(scope: string): void {
  for (const fn of localInvalidators) {
    try { fn(scope); } catch { /* isolated */ }
  }
}

const localBroadcasters = new Set<(scope: string, snapshotVersion?: string) => void>();

/** Register an SSE broadcaster for local snapshot version switches independent of PG LISTEN. */
export function registerLocalCacheBroadcaster(fn: (scope: string, snapshotVersion?: string) => void): () => void {
  localBroadcasters.add(fn);
  return () => localBroadcasters.delete(fn);
}

/** Broadcast a scope invalidation (and optional new snapshot version) to local HTTP/SSR caches without DB access. */
export function broadcastLocalCacheScope(scope: string, snapshotVersion?: string): void {
  for (const fn of localBroadcasters) {
    try { fn(scope, snapshotVersion); } catch { /* isolated */ }
  }
}

const snapshotVersionProviders = new Map<string, () => string | null>();

/** Expose the active immutable snapshot version for a scope over loopback SSE handshakes. */
export function registerSnapshotVersionProvider(scope: string, read: () => string | null): () => void {
  snapshotVersionProviders.set(scope, read);
  return () => {
    if (snapshotVersionProviders.get(scope) === read) snapshotVersionProviders.delete(scope);
  };
}

export function currentSnapshotVersions(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [scope, read] of snapshotVersionProviders) {
    try {
      const version = read();
      if (version) out.push([scope, version]);
    } catch { /* isolated */ }
  }
  return out;
}

/** Emit a cache invalidation scope (atomically on COMMIT when `db` is a transaction). */
export async function notifyPublicCache(scope: PublicCacheScope, db: Db = sql): Promise<void> {
  await db`SELECT pg_notify(${PUBLIC_CACHE_CHANNEL}, ${scope})`;
}

export interface ListenCallbacks {
  /** Fired once LISTEN is active (both on initial connect and after every reconnect). */
  onConnect?: () => void;
  /** Fired immediately if the dedicated LISTEN connection drops so caches pause and clear. */
  onDisconnect?: () => void;
  /**
   * When true, an initial connection failure does not reject startup: the listener stays
   * disconnected (fail-closed for DB-backed caches) and reconnects in the background once PG recovers.
   */
  allowDegradedStart?: boolean;
  /** Invoked when an initial degraded connect attempt fails before entering background retry. */
  onConnectError?: (error: unknown) => void;
  /** Optional PostgreSQL connection URL override (defaults to config.databaseUrl). */
  databaseUrl?: string;
}

/**
 * Listen for cache invalidation notifications on a dedicated PostgreSQL connection.
 * Reports disconnects immediately so HTTP origin caches fail closed until LISTEN is re-established.
 */
export async function listenPublicCache(
  onScope: (scope: string) => void,
  callbacks?: ListenCallbacks,
): Promise<() => Promise<void>> {
  let stopped = false;
  let connected = false;
  let subscribing = false;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let backoffMs = 200;

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const wait = backoffMs;
    backoffMs = Math.min(backoffMs * 2, 5_000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void subscribe().catch(() => {});
    }, wait);
    reconnectTimer.unref();
  };

  // Dedicated single-connection client so onclose fires directly on LISTEN connection drops.
  const listenOptions = {
    max: 1,
    idle_timeout: 0,
    max_lifetime: null,
    connect_timeout: 10,
    fetch_types: false,
    onnotice: () => {},
    onnotify(channel: string, payload: string) {
      if (!stopped && channel === PUBLIC_CACHE_CHANNEL) onScope(payload || "all");
    },
    onclose() {
      if (stopped) return;
      if (connected) {
        connected = false;
        connectedListeners--;
        listenEpoch++;
        callbacks?.onDisconnect?.();
      }
      scheduleReconnect();
    },
  } as postgres.Options<Record<string, never>>;

  const listenSql = postgres(callbacks?.databaseUrl ?? config.databaseUrl, listenOptions);

  const subscribe = async (): Promise<void> => {
    if (stopped || subscribing) return;
    subscribing = true;
    try {
      await listenSql.unsafe(`LISTEN "${PUBLIC_CACHE_CHANNEL}"`);
      if (stopped) return;
      backoffMs = 200;
      if (!connected) {
        connected = true;
        connectedListeners++;
        listenEpoch++;
        callbacks?.onConnect?.();
      }
    } catch (err) {
      if (!stopped) scheduleReconnect();
      throw err;
    } finally {
      subscribing = false;
    }
  };

  try {
    await subscribe();
  } catch (err) {
    if (!callbacks?.allowDegradedStart) {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      await listenSql.end({ timeout: 2 }).catch(() => {});
      throw err;
    }
    callbacks.onConnectError?.(err);
  }

  return async () => {
    stopped = true;
    if (connected) {
      connected = false;
      connectedListeners--;
      listenEpoch++;
      callbacks?.onDisconnect?.();
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    await listenSql.end({ timeout: 2 }).catch(() => {});
  };
}
