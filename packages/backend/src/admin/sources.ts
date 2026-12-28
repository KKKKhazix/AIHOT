// Source administration: list, detail, preview (fetch without storing), edit, create with
// duplicate checks, pause/resume and manual collection. Every change is audited.
import { z } from "zod";
import { SOURCE_DEFAULTS } from "@aihot/site";
import { SELECTION } from "@aihot/industry/selection";
import type { AdminSource, AdminSourceCreated, AdminSourceDetail, AdminSourcePreview, AdminSourceRow, AdminSources, BeforeJson } from "@aihot/contracts/admin";
import { REPLACEABLE_SOURCE_KINDS } from "@aihot/contracts/admin";
import { audit, auditHistory, Conflict } from "../audit.ts";
import { groupingReset } from "../content/provenance.ts";
import { sql, type Db } from "../db.ts";
import { enqueue, QUEUES } from "../jobs/queue.ts";
import { republishKey, requestRepublish } from "../jobs/publication.ts";
import { normalizeUrl } from "../lib/url.ts";
import { emit, serverModules } from "../modules.ts";
import { JINA_PREFIX, stripJinaPrefix } from "../providers/jina.ts";
import { fetchJsonList } from "../sources/json-list.ts";
import { fetchRss } from "../sources/rss.ts";
import { assertSupportedConfig, UnsupportedConfig } from "../sources/config-keys.ts";
import { applyUsePace, enrichDetails, listingEntries, PAID_LISTING_FLOOR, storedDetails } from "../sources/collect.ts";
import { filterPublicationWindow } from "../sources/filters.ts";
import { FetchError, type Candidate, type SourceRow } from "../sources/types.ts";
import { fetchWebList } from "../sources/web-list.ts";
import { fetchXSearch } from "../sources/x.ts";
import { xHandle } from "../sources/account.ts";
import { SourceUses, useLabels } from "../sources/uses.ts";


export interface SourceListFilters {
  q?: string;
  kind?: string;
  health?: string;
  enabled?: "true" | "false";
  mode?: string;
  /** A use of sources a module declares (sources/uses.ts). */
  use?: string;
  page?: number;
}

export async function listSources(f: SourceListFilters): Promise<BeforeJson<AdminSources>> {
  const page = Math.max(1, f.page ?? 1);
  const q = f.q?.trim() ? `%${f.q.trim()}%` : null;
  const [rows, [totals]] = await Promise.all([
    sql<BeforeJson<AdminSourceRow>[]>`
    SELECT s.id, s.name, s.kind, s.tier, s.selection_class, s.participation_mode, s.uses, s.enabled, s.health, s.fail_count, s.interval_minutes,
           s.last_ok_at, s.last_fetch_at, s.last_error, (s.tier = 'T1') AS first_party, s.next_fetch_at,
           (SELECT count(*)::int FROM articles a WHERE a.source_id = s.id AND a.discovered_at > now() - interval '7 days') AS items_7d,
           (SELECT count(*)::int FROM publications p WHERE p.source_id = s.id AND p.selected AND p.discovered_at > now() - interval '30 days') AS selected_30d
    FROM (
      SELECT * FROM sources
      WHERE (${q}::text IS NULL OR name ILIKE ${q} OR id ILIKE ${q} OR config::text ILIKE ${q})
        AND (${f.kind ?? null}::text IS NULL OR kind = ${f.kind ?? null})
        AND (${f.health ?? null}::text IS NULL OR health = ${f.health ?? null})
        AND (${f.mode ?? null}::text IS NULL OR participation_mode = ${f.mode ?? null})
        AND (${f.use ?? null}::text IS NULL OR ${f.use ?? null} = ANY(uses))
        AND (${f.enabled ?? null}::text IS NULL OR enabled = (${f.enabled ?? null} = 'true'))
      ORDER BY enabled DESC, CASE health WHEN 'failing' THEN 0 WHEN 'degraded' THEN 1 ELSE 2 END, name, id
      LIMIT 100 OFFSET ${(page - 1) * 100}
    ) s
    ORDER BY s.enabled DESC, CASE s.health WHEN 'failing' THEN 0 WHEN 'degraded' THEN 1 ELSE 2 END, s.name, s.id`,
    sql<{ total: number; enabled: number; failing: number; degraded: number }[]>`
    SELECT count(*)::int AS total, count(*) FILTER (WHERE enabled)::int AS enabled,
           count(*) FILTER (WHERE health = 'failing')::int AS failing, count(*) FILTER (WHERE health = 'degraded')::int AS degraded
    FROM sources`,
  ]);
  return { page, rows, totals, useLabels: useLabels() };
}

export async function sourceDetail(id: string): Promise<BeforeJson<AdminSourceDetail> | null> {
  const [source] = await sql<BeforeJson<AdminSource>[]>`SELECT * FROM sources WHERE id = ${id}`;
  if (!source) return null;
  const [runs, items, [stats], history, [republish]] = await Promise.all([
    sql<BeforeJson<AdminSourceDetail["runs"][number]>[]>`SELECT id, started_at, finished_at, status, found_count, new_count, error, detail FROM fetch_runs WHERE source_id = ${id} ORDER BY started_at DESC LIMIT 30`,
    sql<BeforeJson<AdminSourceDetail["items"][number]>[]>`
    SELECT a.id, a.title, a.url, a.discovered_at, a.published_at, a.processing_state, p.selected, p.visibility, p.title AS title_zh
    FROM articles a LEFT JOIN publications p ON p.article_id = a.id WHERE a.source_id = ${id} ORDER BY a.discovered_at DESC LIMIT 30`,
    sql<AdminSourceDetail["stats"][]>`
    SELECT count(*)::int AS total, count(*) FILTER (WHERE a.discovered_at > now() - interval '7 days')::int AS last7d,
           (SELECT count(*)::int FROM publications p WHERE p.source_id = ${id} AND p.selected) AS selected
    FROM articles a WHERE a.source_id = ${id}`,
    auditHistory(`source:${id}`),
    sql<{ value: Record<string, unknown> }[]>`SELECT value FROM settings WHERE key = ${republishKey(id)}`,
  ]);
  return { source, runs, items, stats: stats!, history, republish: republish?.value ?? null, useLabels: useLabels() };
}

/** A stored source fetched now without storing anything; null when there is no such source. */
export async function previewStoredSource(id: string): Promise<BeforeJson<AdminSourcePreview> | null> {
  const [source] = await sql<SourceRow[]>`SELECT * FROM sources WHERE id = ${id}`;
  return source ? previewSource(source) : null;
}

export async function previewSource(draft: Pick<SourceRow, "id" | "kind" | "config"> & Partial<SourceRow>): Promise<BeforeJson<AdminSourcePreview>> {
  const source = { name: draft.id, enabled: true, cursor: null, tier: "T2", participation_mode: "editorial", ...draft } as SourceRow;
  assertSupportedConfig(source.kind, source.config);
  const started = performance.now();
  let found;
  if (source.kind === "rss") found = (await fetchRss(source, { force: true })).candidates;
  else if (source.kind === "web_list") found = await fetchWebList(source);
  else if (source.kind === "json_list") found = await fetchJsonList(source);
  else if (source.kind === "x_search") found = (await fetchXSearch(source)).candidates;
  else throw new Error(`preview is not available for ${source.kind} sources`);
  // The listing and its detail pages as collection reads them, within the fixed publication boundary;
  // the limits of a first import and of later runs depend on the source's runs and are not previewed.
  let candidates = await listingEntries(source, found);
  const known = await storedDetails(candidates.map((c) => c.identityKey!));
  const admits = (c: Candidate) => filterPublicationWindow([c], source.config.publishedAfter).length > 0;
  const reads = await enrichDetails(candidates, source, known, { budget: Number(source.config.detail?.maxFetches ?? 0), datedOut: {}, retries: {}, admits });
  // A page that fails keeps its listing data, as in collection; when none can be read, the rules are what fails.
  if (reads.failures.length && reads.failures.length === reads.attempts) {
    throw new FetchError(`原文页全部读取失败（${reads.failures.length} 页）：${reads.failures.map((f) => `${f.url}（${f.error}）`).join("；")}`);
  }
  candidates = candidates.filter(admits);
  return {
    ms: Math.round(performance.now() - started),
    count: candidates.length,
    items: candidates.slice(0, 20).map((c) => ({ title: c.title, url: c.url, publishedAt: c.publishedAt?.toISOString() ?? null, excerpt: (c.excerpt ?? c.bodyText ?? "").slice(0, 200) })),
  };
}

/** A class of the industry pack (industry/selection.ts), or none. */
const SelectionClass = z.string().refine((c) => Object.hasOwn(SELECTION.classes, c), { message: "不是行业包里的信源类别" }).nullable();

const EDITABLE = z
  .object({
    name: z.string().min(1).max(200),
    kind: z.enum(REPLACEABLE_SOURCE_KINDS),
    enabled: z.boolean(),
    interval_minutes: z.number().int().min(1).max(1440),
    tier: z.enum(["T1", "T1_5", "T2", "EXCLUDE_MP"]),
    selection_class: SelectionClass,
    participation_mode: z.enum(["editorial", "hot_signal", "isolated"]),
    signal_group_id: z.string().max(120).nullable(),
    owner_entity_id: z.string().trim().min(1).max(120).nullable(),
    site_fulltext: z.boolean(),
    syndicate_fulltext: z.boolean(),
    tags: z.array(z.string().max(60)).max(30),
    uses: SourceUses,
    config: z.record(z.string(), z.unknown()),
  })
  .partial()
  .strict();

/** What the installed modules do for a source kind they collect themselves (their server.ts sourceKinds). */
const kindHooks = (kind: string) => serverModules().flatMap((m) => m.sourceKinds?.[kind] ?? []);

export async function updateSource(id: string, input: { patch: unknown; version: string; reason?: string }, actor: string) {
  const patch = EDITABLE.parse(input.patch);
  const after = await saveSource(id, patch, input, actor);
  if (!after || !patch.uses) return after;
  // New uses may ask for a faster pace: from now, not from the next daily adaptation.
  await applyUsePace(id);
  return (await sql`SELECT * FROM sources WHERE id = ${id}`)[0];
}

async function saveSource(id: string, patch: z.infer<typeof EDITABLE>, input: { version: string; reason?: string }, actor: string) {
  return sql.begin(async (tx) => {
    // Creation and address edits share the lock: checking then inserting must not race.
    if (patch.config) await tx`SELECT pg_advisory_xact_lock(hashtext('admin-source-identity'))`;
    const [before] = await tx`SELECT * FROM sources WHERE id = ${id} FOR UPDATE`;
    if (!before) return null;
    if (new Date(before.updated_at as Date).toISOString() !== input.version) throw new Conflict("信源已被其他操作修改，请刷新后再改");
    const kindChanged = patch.kind !== undefined && patch.kind !== before.kind;
    if (patch.kind !== undefined && !patch.config) throw new UnsupportedConfig("调整采集方式须同时提供完整采集配置");
    if (kindChanged) {
      if (!(REPLACEABLE_SOURCE_KINDS as readonly string[]).includes(String(before.kind))) throw new UnsupportedConfig("仅 RSS、网页列表和 JSON 列表之间可调整采集方式");
      assertReplacementConfig(patch.kind!, patch.config!);
      const boundary = (before.config as Record<string, unknown>).publishedAfter;
      if (boundary) {
        if (patch.config!.publishedAfter !== undefined && Date.parse(String(patch.config!.publishedAfter)) < Date.parse(String(boundary))) throw new UnsupportedConfig("调整采集方式不能扩大既有发布时间范围");
        patch.config!.publishedAfter ??= boundary;
      }
    }
    if (patch.config) {
      const nextKind = patch.kind ?? before.kind as SourceRow["kind"];
      assertSupportedConfig(nextKind, patch.config);
      // A changed address must not be one another source already collects from. (Sources that share a
      // feed on purpose, with different filters, keep editing their other settings.)
      const previous = before.config as Record<string, unknown>;
      const moved = kindChanged || (nextKind === "mp_account"
        ? ["biz", "ghid", "wxid"].some(key => patch.config![key] !== previous[key])
        : sourceIdentity(nextKind, patch.config) !== sourceIdentity(String(before.kind), previous));
      const dup = moved ? await findDuplicateSource(nextKind, patch.config, id, tx) : null;
      if (dup) throw new Conflict(`与已有信源重复：${dup.name}（${dup.id}）`);
    }
    if (patch.config) for (const hook of kindHooks(String(before.kind))) await hook.beforeConfigChange?.(id, patch.config, tx);
    const nextConfig = (patch.config ?? before.config) as Record<string, unknown>;
    if (String(nextConfig?.url ?? "").startsWith(JINA_PREFIX)) {
      const currentFloor = patch.interval_minutes ?? Number(before.interval_minutes);
      if (currentFloor < PAID_LISTING_FLOOR) patch.interval_minutes = PAID_LISTING_FLOOR;
    }
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (!keys.length) return before;
    const values = Object.fromEntries(keys.map((k) => [k, k === "config" ? tx.json(patch.config as never) : patch[k]]));
    const cursor = before.cursor ? { ...before.cursor as Record<string, unknown> } : null;
    if (kindChanged && cursor) {
      delete cursor.rss;
      delete cursor.listing;
      delete cursor.detailRules;
    }
    // A module that collects this kind hears of the resume first, in the same transaction, so the row
    // returned below has what it stamps.
    if (patch.enabled === true && !before.enabled) for (const h of kindHooks(String(before.kind))) await h.resumed?.(id, tx);
    const [after] = await tx`UPDATE sources SET ${tx(values as never, ...(keys as string[]))}, updated_at = now(),
      cursor = CASE WHEN ${kindChanged} THEN ${cursor ? tx.json(cursor as never) : null}::jsonb ELSE cursor END,
      health = CASE WHEN ${patch.enabled ?? null}::boolean IS FALSE THEN 'paused' WHEN ${kindChanged} AND enabled OR ${patch.enabled ?? null}::boolean IS TRUE AND health = 'paused' THEN 'unknown' ELSE health END,
      next_fetch_at = CASE WHEN ${patch.enabled ?? null}::boolean IS TRUE OR ${kindChanged} AND enabled THEN now() ELSE next_fetch_at END
      WHERE id = ${id} RETURNING *`;
    if (before.participation_mode !== "editorial" && patch.participation_mode === "editorial") {
      // A heat-only decision cannot admit the first editorial judgement to selection. Previously
      // judged revisions remain reusable; this mode edit still does not buy analysis for old material.
      await tx`UPDATE articles a SET ${groupingReset()}
        WHERE a.source_id = ${id} AND NOT EXISTS (
          SELECT 1 FROM analyses an WHERE an.article_id = a.id AND an.input_revision = a.revision AND an.relevance IS NOT NULL)`;
    }
    await audit(actor, "source.update", `source:${id}`, input.reason ?? null,
      { ...Object.fromEntries(keys.map((k) => [k, before[k]])), ...(kindChanged ? { cursor: before.cursor } : {}) },
      { ...patch, ...(kindChanged ? { cursor } : {}) }, { db: tx });
    // What public exits show for this source's articles is derived from these fields: re-derive them
    // all (in the worker) so a revoked licence or an isolated source stops on every exit.
    const publisherChanged = patch.config && ["publisherRole", "publisherUrlPrefixes", "publisherRequiresDiscovery"].some(k => JSON.stringify((before.config as Record<string, unknown>)[k]) !== JSON.stringify(patch.config![k]));
    if (publisherChanged || keys.some((k) => PUBLICATION_FIELDS.includes(k) && JSON.stringify(before[k]) !== JSON.stringify(patch[k]))) {
      await requestRepublish(tx, id, actor);
    }
    if (before.participation_mode === "editorial" && patch.participation_mode && patch.participation_mode !== "editorial") {
      await emit("sourceLeftEditorial", { sourceId: id }, tx);
    }
    return after;
  });
}

/** Source fields the public projection reads (publication/rules.ts and the v1 payload). */
const PUBLICATION_FIELDS: string[] = ["kind", "participation_mode", "site_fulltext", "syndicate_fulltext", "tier", "name", "owner_entity_id"];

/** Replacing a working collector requires the fields its replacement needs to produce articles. */
function assertReplacementConfig(kind: string, config: Record<string, unknown>): void {
  const address = kind === "rss" ? config.feedUrl : config.url;
  try {
    const url = new URL(String(address ?? ""));
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error();
  } catch { throw new UnsupportedConfig("完整采集配置须包含有效的 HTTP(S) 地址"); }
  if (kind === "json_list" && (!Array.isArray(config.titlePaths) || !config.titlePaths.length || !config.titlePaths.every(p => typeof p === "string" && p.trim()) || !(config.urlTemplate || config.urlTemplateFallback))) throw new UnsupportedConfig("JSON 列表须提供标题路径和文章地址模板");
}

const CreateSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{2,79}$/),
    name: z.string().min(1).max(200),
    kind: z.enum(["rss", "web_list", "json_list", "x_search", "mp_account", "external"]),
    config: z.record(z.string(), z.unknown()),
    tier: z.enum(["T1", "T1_5", "T2", "EXCLUDE_MP"]).default("T2"),
    selection_class: SelectionClass.default(null),
    participation_mode: z.enum(["editorial", "hot_signal", "isolated"]).default("editorial"),
    owner_entity_id: z.string().trim().min(1).max(120).nullable().default(null),
    interval_minutes: z.number().int().min(1).max(1440).optional(),
    tags: z.array(z.string()).default([]),
    uses: SourceUses.default([]),
    site_fulltext: z.boolean().default(SOURCE_DEFAULTS.siteFulltext),
    syndicate_fulltext: z.boolean().default(false),
  })
  .strict();

/** The address a source collects from, used to find duplicates before creating one. */
export function sourceIdentity(kind: string, config: Record<string, unknown>): string | null {
  const raw = (config.feedUrl ?? config.url ?? config.listUrl ?? config.endpoint ?? null) as string | null;
  if (kind === "x_search") {
    const handle = xHandle(config);
    return handle ? `x:${handle.toLowerCase()}` : null;
  }
  // A WeChat account is one account whichever id names it.
  if (kind === "mp_account") {
    const id = String(config.ghid ?? config.wxid ?? "").trim().toLowerCase();
    return id ? `mp:${id}` : config.biz ? `mp-biz:${config.biz}` : null;
  }
  if (!raw) return null;
  return normalizeUrl(stripJinaPrefix(String(raw))) ?? String(raw);
}

export async function findDuplicateSource(kind: string, config: Record<string, unknown>, exceptId?: string, db: Db = sql) {
  const identity = sourceIdentity(kind, config);
  if (!identity) return null;
  const rows = await db<{ id: string; kind: string; config: Record<string, unknown>; name: string }[]>`SELECT id, kind, config, name FROM sources WHERE kind = ${kind}`;
  if (kind === "mp_account") {
    const names = (c: Record<string, unknown>) => [c.ghid, c.wxid].map(v => String(v ?? "").trim().toLowerCase()).filter(Boolean);
    const wanted = names(config);
    return rows.find(r => r.id !== exceptId && ((config.biz && config.biz === r.config.biz)
      || names(r.config).some(name => wanted.includes(name)))) ?? null;
  }
  return rows.find((r) => r.id !== exceptId && sourceIdentity(r.kind, r.config) === identity) ?? null;
}

export async function createSource(input: unknown, actor: string): Promise<BeforeJson<AdminSourceCreated>> {
  const parsed = CreateSchema.parse(input);
  const paidListing = String(parsed.config.url ?? "").startsWith(JINA_PREFIX);
  const firstPartyFast = parsed.tier === "T1" && parsed.participation_mode === "editorial"
    && parsed.kind !== "x_search" && parsed.kind !== "mp_account" && parsed.kind !== "external"
    && !paidListing;
  const rawInterval = parsed.interval_minutes ?? (paidListing ? PAID_LISTING_FLOOR : firstPartyFast ? 10 : 30);
  const s = { ...parsed, interval_minutes: paidListing ? Math.max(PAID_LISTING_FLOOR, rawInterval) : rawInterval };
  assertSupportedConfig(s.kind, s.config);
  const result = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('admin-source-identity'))`;
    const dup = await findDuplicateSource(s.kind, s.config, undefined, tx);
    if (dup) return { created: false as const, duplicate: dup };
    const [row] = await tx<BeforeJson<AdminSource>[]>`
    INSERT INTO sources (id, name, kind, config, tier, selection_class, participation_mode, owner_entity_id, uses, interval_minutes, tags, site_fulltext, syndicate_fulltext, next_fetch_at)
    VALUES (${s.id}, ${s.name}, ${s.kind}, ${tx.json(s.config as never)}, ${s.tier}, ${s.selection_class}, ${s.participation_mode}, ${s.owner_entity_id}, ${s.uses}, ${s.interval_minutes}, ${s.tags},
            ${s.site_fulltext}, ${s.syndicate_fulltext}, now())
    ON CONFLICT (id) DO NOTHING RETURNING *`;
    if (!row) throw new Conflict(`信源 ID ${s.id} 已存在`);
    await audit(actor, "source.create", `source:${s.id}`, null, null, s, { db: tx });
    return { created: true as const, source: row };
  });
  if (!result.created || !s.uses.length) return result;
  // Its uses may ask for a faster pace than the one it was created with.
  await applyUsePace(s.id);
  const [source] = await sql<BeforeJson<AdminSource>[]>`SELECT * FROM sources WHERE id = ${s.id}`;
  return { created: true as const, source: source! };
}

export async function fetchNow(id: string, actor: string) {
  const [s] = await sql<{ id: string; kind: string; config: Record<string, unknown> }[]>`SELECT id, kind, config FROM sources WHERE id = ${id}`;
  if (!s) return null;
  const own = kindHooks(s.kind).find((h) => h.fetchNow)?.fetchNow;
  if (own) {
    await audit(actor, "source.fetch", `source:${id}`, null, null, await own(s));
    return { jobId: null };
  }
  if (s.kind === "mp_account") return { jobId: null };
  const jobId = await enqueue(QUEUES.fetchSource, { sourceId: id, force: true }, { singletonKey: `manual:${id}` });
  await audit(actor, "source.fetch", `source:${id}`, null, null, { jobId });
  return { jobId };
}
