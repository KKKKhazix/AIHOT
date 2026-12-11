// Unified L0 immutable pre-compressed disk snapshot materializer and Fail-Open server.
// Materializes canonical queryless public routes (HTML, Markdown, RSS, Sitemap, v1 JSON) to
// `<AIHOT_DATA_DIR>/snapshots/slot-<port>/` using immutable per-revision filenames and atomic
// metadata pointer rename(2) so nginx streams them zero-copy via X-Accel-Redirect from OS Page
// Cache with zero ETag/body tearing, exact remaining TTL, blue/green slot isolation, and limit_req,
// while RSS stays Node-served with zero Last-Modified and all routes stay 200 Fail-Open on DB outage.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ENGLISH } from "@aihot/contracts/english";
import {
  parseCacheLifetime,
  rewriteCacheControl,
  selectContentEncoding,
  shouldEvictPath,
  type L0SnapshotRoute,
  type ParsedCacheLifetime,
} from "@aihot/contracts/http-cache";
import { config } from "@aihot/backend/config";
import { registerLocalCacheBroadcaster } from "@aihot/backend/lib/cache-notify";
import { allL0Routes, requestJsonNotice } from "@aihot/backend/modules";
import { etagMatches } from "./respond.ts";

const compressBr = promisify(brotliCompress);
const compressGzip = promisify(gzip);

const L0_WARMUP_TOKEN = randomUUID();
const servedByL0 = new WeakSet<IncomingMessage>();
const MIN_COMPRESS_BYTES = 512;
const MIN_MATERIALIZE_TTL_SEC = 5;
const DEFAULT_DEBOUNCE_MS = 250;
const RETIRED_FILE_GRACE_MS = 5_000;
const BUILD_CONCURRENCY = 2;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PRIVATE_CC = /(?:^|,)\s*private\b/i;

/** Short shared TTL during DB outage / 5xx Fail-Open so edge caches switch back to fresh data quickly on recovery. */
export const FAIL_OPEN_CACHE_CONTROL = "public, max-age=15, s-maxage=15, must-revalidate";

const HOP_BY_HOP = new Set([
  "date", "content-length", "content-encoding", "transfer-encoding",
  "connection", "keep-alive", "set-cookie", "x-accel-expires", "x-request-id",
]);

interface SnapshotMeta {
  path: string;
  file: string;
  /** Immutable revisioned relative file path under `slotDir` (e.g. `pages/index.1234-1.html`). */
  diskFile: string;
  release: string;
  contentType: string;
  etag: string | null;
  headers: Array<[string, string | string[]]>;
  hasBr: boolean;
  hasGz: boolean;
  expiresAtMs: number;
  lifetime: ParsedCacheLifetime;
  generatedAt: number;
}

interface RetiredEntry {
  absFile: string;
  timer: NodeJS.Timeout;
}

export interface L0SnapshotsOptions {
  /** Base directory containing per-slot snapshot folders (defaults to `<AIHOT_DATA_DIR>/snapshots`). */
  dir?: string;
  /** Blue/green slot folder name under `dir` (defaults to `slot-<apiPort>`). */
  slot?: string;
  /** Release identifier written into metadata to prevent cross-release reuse of stale slot files. */
  release?: string;
  routes?: readonly L0SnapshotRoute[];
  debounceMs?: number;
  warmup?: boolean;
  initialDbAvailable?: boolean;
}

export interface L0SnapshotsHandle {
  invalidate(scope: string): void;
  setDbAvailable(available: boolean, reconnected?: boolean): void;
  materialize(paths?: readonly string[]): Promise<{ written: number; skipped: number }>;
  stats(): { routes: number; materialized: number; dbAvailable: boolean; dir: string; slot: string };
}

export function isInternalL0Warmup(req: FastifyRequest): boolean {
  return req.headers["x-aihot-internal-l0"] === L0_WARMUP_TOKEN;
}

export function isServedByL0(req: FastifyRequest): boolean {
  return servedByL0.has(req.raw);
}

function sanitizeSlot(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..")) return "default";
  return cleaned;
}

function versionedDiskFile(file: string, rev: string): string {
  const ext = path.extname(file);
  const stem = ext ? file.slice(0, -ext.length) : file;
  return `${stem}.${rev}${ext}`;
}

function failOpenEtag(etag: string | null): string | null {
  if (!etag) return null;
  const trimmed = etag.trim();
  const inner = trimmed.replace(/^W\//i, "").replace(/^"|"$/g, "");
  return `W/"${inner}-fo"`;
}

function headerString(val: unknown): string | undefined {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val.join(", ");
  return typeof val === "number" ? String(val) : undefined;
}

function canL0AccelRedirect(req: FastifyRequest): boolean {
  return req.headers["x-aihot-l0-accel"] === "1" && LOOPBACK.has(req.socket.remoteAddress ?? "");
}

function acceptConflicts(kind: L0SnapshotRoute["kind"], acceptHeader: string | string[] | undefined): boolean {
  const accept = headerString(acceptHeader);
  if (!accept) return false;
  if (kind === "page") return /text\/markdown|application\/json/i.test(accept);
  if (kind === "v1") return /text\/markdown/i.test(accept);
  return false;
}

function removeFileFamilySync(absFile: string): void {
  for (const target of [absFile, `${absFile}.br`, `${absFile}.gz`]) {
    try { rmSync(target, { force: true }); } catch { /* ignore ENOENT */ }
  }
}

async function compressVariants(raw: Buffer): Promise<{ br: Buffer | null; gz: Buffer | null }> {
  if (raw.length < MIN_COMPRESS_BYTES) return { br: null, gz: null };
  const [br, gz] = await Promise.all([
    compressBr(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    }),
    compressGzip(raw, { level: 9 }),
  ]);
  return {
    br: br.length < raw.length ? br : null,
    gz: gz.length < raw.length ? gz : null,
  };
}

/**
 * Attaches the unified per-slot L0 disk snapshot materializer and DB-outage Fail-Open responder to `app`.
 * Register BEFORE `attachOriginCache` so eligible zero-copy X-Accel-Redirect / Fail-Open requests short-circuit cleanly.
 */
export function attachL0Snapshots(app: FastifyInstance, opts: L0SnapshotsOptions = {}): L0SnapshotsHandle {
  const baseDir = opts.dir ?? path.join(config.dataDir, "snapshots");
  const slot = sanitizeSlot(opts.slot ?? (config.apiPort ? `slot-${config.apiPort}` : "default"));
  const slotDir = path.join(baseDir, slot);
  const currentRelease = opts.release ?? process.env.AIHOT_RELEASE ?? "dev";
  const routes = opts.routes ?? allL0Routes(Boolean(ENGLISH));
  const byPath = new Map(routes.map((r) => [r.path, r] as const));
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;

  const metaCache = new Map<string, SnapshotMeta>();
  const generations = new Map<string, number>();
  const pendingRebuild = new Set<string>();
  const inFlight = new Set<string>();
  const rolloverTimers = new Map<string, NodeJS.Timeout>();
  const retiredByPath = new Map<string, Set<RetiredEntry>>();
  let rebuildTimer: NodeJS.Timeout | null = null;
  let activeRebuild: Promise<void> | null = null;
  let dbAvailable = opts.initialDbAvailable ?? true;
  let closing = false;
  let tmpSeq = 0;
  let revSeq = 0;

  const metaPathOf = (route: L0SnapshotRoute) => `${path.join(slotDir, route.file)}.meta.json`;
  const diskPathOf = (meta: SnapshotMeta) => path.join(slotDir, meta.diskFile);
  const nextGen = (routePath: string) => {
    const next = (generations.get(routePath) ?? 0) + 1;
    generations.set(routePath, next);
    return next;
  };
  const currentGen = (routePath: string) => generations.get(routePath) ?? 0;

  function clearRolloverTimer(routePath: string): void {
    const timer = rolloverTimers.get(routePath);
    if (timer) {
      clearTimeout(timer);
      rolloverTimers.delete(routePath);
    }
  }

  function flushRetiredSync(routePath: string): void {
    const set = retiredByPath.get(routePath);
    if (!set) return;
    retiredByPath.delete(routePath);
    for (const entry of set) {
      clearTimeout(entry.timer);
      removeFileFamilySync(entry.absFile);
    }
  }

  function scheduleRetireFile(routePath: string, absFile: string): void {
    const set = retiredByPath.get(routePath) ?? new Set<RetiredEntry>();
    retiredByPath.set(routePath, set);
    const entry: RetiredEntry = {
      absFile,
      timer: setTimeout(() => {
        set.delete(entry);
        if (set.size === 0) retiredByPath.delete(routePath);
        removeFileFamilySync(absFile);
      }, RETIRED_FILE_GRACE_MS),
    };
    entry.timer.unref();
    set.add(entry);
  }

  /** Immediately removes metadata pointer and all revision files (active + retired + legacy unversioned) on withdrawal/reconnect. */
  function unlinkSnapshotsSync(affected: readonly L0SnapshotRoute[]): void {
    for (const route of affected) {
      const cached = metaCache.get(route.path);
      metaCache.delete(route.path);
      clearRolloverTimer(route.path);
      flushRetiredSync(route.path);
      try { rmSync(metaPathOf(route), { force: true }); } catch { /* ignore ENOENT */ }
      if (cached) removeFileFamilySync(diskPathOf(cached));
    }
    // Sweep legacy files and orphaned revisions once per directory, even when every feed changes.
    for (const [dir, group] of Map.groupBy(affected, (r) => path.dirname(path.join(slotDir, r.file)))) {
      const prefixes = group.map(({ file }) => `${path.basename(file, path.extname(file))}.`);
      try {
        for (const name of readdirSync(dir)) {
          if (name.endsWith(".meta.json") || !prefixes.some((prefix) => name.startsWith(prefix))) continue;
          try { rmSync(path.join(dir, name), { force: true }); } catch { /* ignore */ }
        }
      } catch {
        for (const route of group) removeFileFamilySync(path.join(slotDir, route.file));
      }
    }
  }

  async function ensureDirs(): Promise<void> {
    const subdirs = new Set<string>([baseDir, slotDir]);
    for (const r of routes) subdirs.add(path.dirname(path.join(slotDir, r.file)));
    for (const sub of subdirs) {
      await mkdir(sub, { recursive: true, mode: 0o755 });
      await chmod(sub, 0o755).catch(() => {});
    }
  }

  async function writeAtomicFile(dest: string, data: Buffer | string): Promise<void> {
    const tmp = path.join(path.dirname(dest), `.tmp-${path.basename(dest)}.${process.pid}.${++tmpSeq}`);
    try {
      await writeFile(tmp, data, { mode: 0o644 });
      await chmod(tmp, 0o644);
      await rename(tmp, dest);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  function scheduleRebuild(paths: Iterable<string>, force = false): void {
    if (closing || !dbAvailable) return;
    for (const p of paths) {
      if (!byPath.has(p)) continue;
      if (!force && inFlight.has(p)) continue;
      pendingRebuild.add(p);
    }
    if (pendingRebuild.size === 0 || rebuildTimer) return;
    rebuildTimer = setTimeout(async () => {
      // Keep one live set until the workers are free. A burst during a slow build must not
      // leave a chain of batches that all render and compress the same latest revision.
      if (activeRebuild) await activeRebuild;
      rebuildTimer = null;
      if (closing || !dbAvailable || pendingRebuild.size === 0) return;
      const batch = [...pendingRebuild];
      pendingRebuild.clear();
      activeRebuild = materialize(batch).catch((err) => {
        if (!closing) app.log.warn({ err }, "l0 snapshot rebuild failed");
      }).then(() => undefined);
    }, debounceMs);
    rebuildTimer.unref();
  }

  async function materializeOne(route: L0SnapshotRoute): Promise<boolean> {
    if (closing) return false;
    const gen = currentGen(route.path);
    inFlight.add(route.path);
    let absDiskFile: string | null = null;
    try {
      const res = await app.inject({
        method: "GET",
        url: route.path,
        headers: {
          "accept-encoding": "identity",
          "x-aihot-internal-l0": L0_WARMUP_TOKEN,
        },
      });
      if (closing || currentGen(route.path) !== gen) return false;

      if (res.statusCode >= 500) {
        // Transient backend/DB outage: never unlink an existing Fail-Open snapshot on disk.
        return false;
      }

      const cc = headerString(res.headers["cache-control"]);
      const xAccel = headerString(res.headers["x-accel-expires"]);
      const existingEnc = headerString(res.headers["content-encoding"]);
      const hasCookie = res.headers["set-cookie"] !== undefined;
      const raw = res.rawPayload;
      const nowMs = Date.now();
      const explicitlyPrivateOrError = res.statusCode !== 200
        || hasCookie
        || Boolean(existingEnc)
        || raw.length === 0
        || !cc
        || PRIVATE_CC.test(cc);

      if (explicitlyPrivateOrError) {
        // Explicitly private / non-200 / cookie-bearing response: clear any stale snapshot immediately.
        if (currentGen(route.path) === gen && !closing) unlinkSnapshotsSync([route]);
        return false;
      }

      const lifetime = parseCacheLifetime(cc, xAccel, nowMs);
      const remainingSec = lifetime ? Math.floor((lifetime.expiresAtMs - nowMs) / 1000) : 0;
      if (!lifetime || remainingSec < MIN_MATERIALIZE_TTL_SEC) {
        // Public 200 approaching or crossing an expiry boundary (<5s, including real midnight no-cache/no-store +
        // X-Accel-Expires: 0 from web.ts / free-tokens): keep existing Fail-Open snapshot untouched and schedule refresh.
        clearRolloverTimer(route.path);
        let deadlineMs = lifetime ? lifetime.expiresAtMs : 0;
        if (!deadlineMs && xAccel?.trim().startsWith("@")) {
          const parsed = Number(xAccel.trim().slice(1));
          if (Number.isFinite(parsed)) deadlineMs = parsed * 1000;
        }
        const delayMs = deadlineMs > nowMs
          ? Math.max(1_000, Math.min(60_000, deadlineMs - nowMs + 500))
          : 2_000;
        const timer = setTimeout(() => {
          rolloverTimers.delete(route.path);
          if (!closing && dbAvailable) scheduleRebuild([route.path], true);
        }, delayMs);
        timer.unref();
        rolloverTimers.set(route.path, timer);
        return false;
      }

      const { br, gz } = await compressVariants(raw);
      if (closing || currentGen(route.path) !== gen) return false;

      const storedHeaders: Array<[string, string | string[]]> = [];
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined || HOP_BY_HOP.has(k.toLowerCase())) continue;
        storedHeaders.push([k, Array.isArray(v) ? v.map(String) : String(v)]);
      }

      const rev = `${process.pid}-${++revSeq}`;
      const diskFile = versionedDiskFile(route.file, rev);
      absDiskFile = path.join(slotDir, diskFile);

      const meta: SnapshotMeta = {
        path: route.path,
        file: route.file,
        diskFile,
        release: currentRelease,
        contentType: headerString(res.headers["content-type"]) ?? "application/octet-stream",
        etag: headerString(res.headers.etag) ?? null,
        headers: storedHeaders,
        hasBr: br !== null,
        hasGz: gz !== null,
        expiresAtMs: lifetime.expiresAtMs,
        lifetime,
        generatedAt: nowMs,
      };

      // Write brand-new immutable revision files first (never mutating the currently served revision).
      if (br) await writeAtomicFile(`${absDiskFile}.br`, br);
      if (gz) await writeAtomicFile(`${absDiskFile}.gz`, gz);
      await writeAtomicFile(absDiskFile, raw);

      if (closing || currentGen(route.path) !== gen) {
        removeFileFamilySync(absDiskFile);
        return false;
      }

      // Atomically commit pointer metadata last so ETag, headers, raw, .gz, and .br flip as one unit.
      const prevMeta = metaCache.get(route.path);
      await writeAtomicFile(metaPathOf(route), JSON.stringify(meta));
      if (closing || currentGen(route.path) !== gen) {
        removeFileFamilySync(absDiskFile);
        unlinkSnapshotsSync([route]);
        return false;
      }

      clearRolloverTimer(route.path);
      metaCache.set(route.path, meta);
      // Only a committed snapshot covers a queued invalidation. A failed build leaves it pending.
      pendingRebuild.delete(route.path);
      absDiskFile = null; // committed
      if (prevMeta && prevMeta.diskFile !== diskFile) {
        scheduleRetireFile(route.path, diskPathOf(prevMeta));
      }
      return true;
    } catch (error) {
      if (absDiskFile) removeFileFamilySync(absDiskFile);
      throw error;
    } finally {
      inFlight.delete(route.path);
    }
  }

  async function materialize(paths?: readonly string[]): Promise<{ written: number; skipped: number }> {
    if (closing) return { written: 0, skipped: 0 };
    await ensureDirs();
    const list = paths
      ? paths.map((p) => byPath.get(p)).filter((r): r is L0SnapshotRoute => Boolean(r))
      : [...routes];
    let written = 0;
    let skipped = 0;
    let cursor = 0;
    const worker = async () => {
      while (!closing && cursor < list.length) {
        const route = list[cursor++]!;
        try {
          if (await materializeOne(route)) written++;
          else skipped++;
        } catch (err) {
          skipped++;
          if (!closing) app.log.warn({ err, path: route.path }, "l0 snapshot materialize failed");
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(BUILD_CONCURRENCY, Math.max(1, list.length)) }, worker));
    return { written, skipped };
  }

  function invalidate(scope: string): void {
    const normalized = scope || "all";
    if (normalized === "media-revocations") return;
    const affected = routes.filter((route) => shouldEvictPath(route.path, normalized));
    for (const route of affected) nextGen(route.path);
    unlinkSnapshotsSync(affected);
    const rebuild = affected.map((route) => route.path);
    // Healthy RSS reads bypass disk. Keep the digest tick's chance to repair or refresh outage
    // copies without unlinking them: feeds age out articles even when no new ones arrive.
    if (normalized === "story-digest") {
      const now = Date.now();
      for (const route of routes) {
        if (route.kind === "rss" && (metaCache.get(route.path)?.expiresAtMs ?? 0) <= now) rebuild.push(route.path);
      }
    }
    if (rebuild.length) scheduleRebuild(rebuild, true);
  }

  function setDbAvailable(available: boolean, reconnected = false): void {
    dbAvailable = available;
    // Never unlink disk snapshots on DB outage so Fail-Open stays intact across all canonical routes.
    // On DB connect / reconnect (including rollback boot), purge pre-downtime snapshots immediately so
    // any content withdrawn while disconnected or stopped can never be re-served, then rebuild fresh.
    if (available && reconnected && !closing) {
      invalidate("all");
    }
  }

  async function loadMeta(route: L0SnapshotRoute): Promise<SnapshotMeta | null> {
    const cached = metaCache.get(route.path);
    if (cached && cached.release === currentRelease) return cached;
    const gen = currentGen(route.path);
    try {
      const parsed = JSON.parse(await readFile(metaPathOf(route), "utf8")) as SnapshotMeta;
      if (gen !== currentGen(route.path)) return null;
      if (parsed?.file === route.file && parsed.path === route.path && parsed.diskFile && parsed.release === currentRelease) {
        metaCache.set(route.path, parsed);
        return parsed;
      }
    } catch { /* missing or corrupt */ }
    return null;
  }

  async function readEncodedSnapshot(
    route: L0SnapshotRoute,
    meta: SnapshotMeta,
    acceptEncoding: string | string[] | undefined,
  ): Promise<{ body: Buffer; encoding: "br" | "gzip" | null } | null> {
    const enc = selectContentEncoding(acceptEncoding);
    const encoding = enc === "br" && meta.hasBr ? "br" : enc === "gzip" && meta.hasGz ? "gzip" : null;
    const suffix = encoding === "br" ? ".br" : encoding === "gzip" ? ".gz" : "";
    try {
      return { body: await readFile(diskPathOf(meta) + suffix), encoding };
    } catch {
      metaCache.delete(route.path);
      return null;
    }
  }

  function applySnapshotHeaders(
    reply: FastifyReply,
    meta: SnapshotMeta,
    cacheControl: string,
    nowMs: number,
    failOpen: boolean,
  ): void {
    for (const [k, v] of meta.headers) reply.header(k, v);
    if (failOpen) {
      const foEtag = failOpenEtag(meta.etag);
      if (foEtag) reply.header("ETag", foEtag);
    }
    reply.header("Date", new Date(nowMs).toUTCString());
    reply.header("Cache-Control", cacheControl);
    reply.header("Vary", "Accept-Encoding");
  }

  async function serveSnapshot(
    req: FastifyRequest,
    reply: FastifyReply,
    route: L0SnapshotRoute,
    meta: SnapshotMeta,
    failOpen: boolean,
  ): Promise<boolean> {
    const nowMs = Date.now();
    const effectiveCc = failOpen ? FAIL_OPEN_CACHE_CONTROL : rewriteCacheControl(meta.lifetime, nowMs);
    servedByL0.add(req.raw);
    applySnapshotHeaders(reply, meta, effectiveCc, nowMs, failOpen);

    // Never return 304 during Fail-Open so edge caches always receive the fresh 15s Cache-Control
    // instead of retaining a pre-outage 1h/6h TTL.
    if (!failOpen && meta.etag && etagMatches(headerString(req.headers["if-none-match"]), meta.etag)) {
      reply.removeHeader("content-type");
      reply.removeHeader("content-length");
      reply.removeHeader("content-encoding");
      reply.code(304).send();
      return true;
    }

    // Public RSS forbids Last-Modified, so never hand RSS to the reverse proxy's static file module.
    if (route.kind !== "rss" && canL0AccelRedirect(req)) {
      if (!existsSync(diskPathOf(meta))) {
        servedByL0.delete(req.raw);
        metaCache.delete(route.path);
        return false;
      }
      reply.removeHeader("content-length");
      reply.removeHeader("content-encoding");
      reply.code(200).header("X-Accel-Redirect", `/_internal_l0_accel/${slot}/${meta.diskFile}`).send();
      return true;
    }

    const genBeforeRead = currentGen(route.path);
    const encoded = await readEncodedSnapshot(route, meta, req.headers["accept-encoding"]);
    if (!encoded || currentGen(route.path) !== genBeforeRead) {
      servedByL0.delete(req.raw);
      return false;
    }
    if (encoded.encoding) reply.header("Content-Encoding", encoded.encoding);
    reply.header("Content-Length", encoded.body.length);
    reply.code(200).send(req.method === "HEAD" ? undefined : encoded.body);
    return true;
  }

  function eligibleRoute(req: FastifyRequest): L0SnapshotRoute | null {
    if (isInternalL0Warmup(req)) return null;
    if (req.headers["x-aihot-l0-skip"] === "1" && LOOPBACK.has(req.socket.remoteAddress ?? "")) return null;
    if (req.method !== "GET" && req.method !== "HEAD") return null;
    if (req.headers.cookie || req.headers.authorization) return null;
    if (/aihot-skill\//i.test(headerString(req.headers["user-agent"]) ?? "")) return null;
    const route = byPath.get(req.raw.url ?? "");
    if (!route || acceptConflicts(route.kind, req.headers.accept) || requestJsonNotice(req) !== null) return null;
    return route;
  }

  app.addHook("preHandler", async (req, reply) => {
    const route = eligibleRoute(req);
    if (!route) return;
    // Healthy RSS stays on in-memory origin-cache (zero DB, zero Last-Modified); L0 RSS is for DB-outage Fail-Open.
    if (route.kind === "rss" && dbAvailable) return;
    const meta = await loadMeta(route);
    if (!meta) {
      if (dbAvailable) scheduleRebuild([route.path]);
      return;
    }
    const nowMs = Date.now();
    if (dbAvailable) {
      const remainingMs = meta.expiresAtMs - nowMs;
      if (remainingMs < 2_000) {
        // Expired while healthy: refresh in-place (never unlink) and let this request render fresh.
        scheduleRebuild([route.path]);
        return;
      }
      const ttlMs = Math.max(1_000, meta.expiresAtMs - meta.generatedAt);
      const refreshWindowMs = Math.min(30_000, Math.max(5_000, Math.floor(ttlMs * 0.25)));
      if (remainingMs <= refreshWindowMs) {
        scheduleRebuild([route.path]);
      }
    }
    if (await serveSnapshot(req, reply, route, meta, !dbAvailable)) return reply;
  });

  // Fallback Fail-Open: if a canonical L0 route hits a 5xx (e.g. transient DB failure before LISTEN drops), serve disk snapshot.
  app.addHook("onSend", async (req, reply, payload) => {
    if (reply.statusCode < 500) return payload;
    const route = eligibleRoute(req);
    if (!route) return payload;
    const meta = await loadMeta(route);
    if (!meta) return payload;
    const genBeforeRead = currentGen(route.path);
    const encoded = await readEncodedSnapshot(route, meta, req.headers["accept-encoding"]);
    if (!encoded || currentGen(route.path) !== genBeforeRead) return payload;
    servedByL0.add(req.raw);
    for (const name of Object.keys(reply.getHeaders())) reply.removeHeader(name);
    applySnapshotHeaders(reply, meta, FAIL_OPEN_CACHE_CONTROL, Date.now(), true);
    if (encoded.encoding) reply.header("Content-Encoding", encoded.encoding);
    reply.header("Content-Length", encoded.body.length);
    reply.code(200);
    return req.method === "HEAD" ? "" : encoded.body;
  });

  const unbroadcast = registerLocalCacheBroadcaster((scope) => invalidate(scope || "all"));

  if (opts.warmup !== false) {
    app.addHook("onReady", async () => {
      if (!closing && dbAvailable) {
        invalidate("all");
      }
    });
  }

  app.addHook("preClose", async () => {
    closing = true;
    if (rebuildTimer) { clearTimeout(rebuildTimer); rebuildTimer = null; }
    for (const timer of rolloverTimers.values()) clearTimeout(timer);
    rolloverTimers.clear();
    for (const routePath of [...retiredByPath.keys()]) flushRetiredSync(routePath);
  });

  app.addHook("onClose", async () => {
    closing = true;
    unbroadcast();
    if (activeRebuild) await activeRebuild.catch(() => {});
    for (const routePath of [...retiredByPath.keys()]) flushRetiredSync(routePath);
  });

  return {
    invalidate,
    setDbAvailable,
    materialize,
    stats: () => ({ routes: routes.length, materialized: metaCache.size, dbAvailable, dir: slotDir, slot }),
  };
}
