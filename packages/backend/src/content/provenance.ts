// A discovery channel is not the publisher. Explicit T1 URL scopes are verified ownership, even
// when collection is paused. Shared-platform scopes and implicit web-list scopes also need an
// actual discovery of this article by the publisher's filtered source.
import { audit } from "../audit.ts";
import { sql, type Db } from "../db.ts";
import { publishArticleTx } from "../publication/publish.ts";
import { emit } from "../modules.ts";
import { hasItemPage } from "../publication/rules.ts";
import { recoveryGroup } from "../operations/recovery-group.ts";
import { cleanRecoveryProjection } from "../events/recovery.ts";

/**
 * An UPDATE articles SET fragment: the article's grouping and its "adds value" check are decided again
 * (new material, an editorial publisher, a source turned editorial).
 */
export const groupingReset = () => sql`grouping_status = 'pending', grouped_at = NULL, grouping_receipt_id = NULL, grouping_error = NULL,
  selection_adds_value = NULL, selection_value_reason = NULL`;

interface Publisher {
  id: string;
  kind: string;
  config: Record<string, unknown>;
  participation_mode?: string;
}

function ownershipUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

/** Valid explicit publisher URL prefix: http(s), no credentials, query or fragment. */
export function isValidPublisherPrefix(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const u = ownershipUrl(value);
  return u !== null && !u.search && !u.hash;
}

/** Explicit ownership scopes also work for shared hosts (e.g. one repository or publication). */
export function publisherOwnsUrl(source: Publisher, rawUrl: string): boolean {
  // Identity normalization folds www/http and strips tracking parameters; that is too broad for
  // ownership. Match the configured origin and path boundary without broadening either.
  const url = ownershipUrl(rawUrl);
  if (!url) return false;
  if (source.config.publisherRequiresDiscovery === true && !Array.isArray(source.config.publisherUrlPrefixes)) return false;
  let scopes: string[];
  if (Array.isArray(source.config.publisherUrlPrefixes)) {
    scopes = source.config.publisherUrlPrefixes.filter((v): v is string => typeof v === "string");
  } else if (source.kind === "web_list" && typeof source.config.url === "string") {
    // A site's configured listing owns only its own path, not all links it points to.
    scopes = [source.config.url];
  } else {
    // Feed/API hosts are often distributors or shared platforms. Their address alone is not proof
    // of ownership; a source with a different article path needs an explicit publisher scope.
    return false;
  }
  return scopes.some((raw) => {
    const scope = ownershipUrl(raw);
    if (!scope) return false;
    if (scope.origin !== url.origin || scope.search || scope.hash) return false;
    const prefix = scope.pathname.replace(/\/$/, "");
    return !prefix || url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
  });
}

/** The caller already holds the article lock or just inserted the article. */
export async function reconcileMaterialSource(db: Db, articleId: string, observed?: { sourceId: string; author?: string | null },
  locked?: { source_id: string; url: string }): Promise<"unchanged" | "reattributed" | "promoted"> {
  const identity = locked ?? (await db<{ source_id: string; url: string }[]>`
    SELECT source_id, url FROM articles WHERE id = ${articleId} FOR UPDATE`)[0];
  if (!identity) return "unchanged";
  const rules = await db<Publisher[]>`
    SELECT id, kind, config, participation_mode FROM sources WHERE tier = 'T1'
      AND (jsonb_typeof(config->'publisherUrlPrefixes') = 'array'
        OR (kind = 'web_list' AND NOT (config ? 'publisherUrlPrefixes')))`;
  let owned = rules.filter(s => publisherOwnsUrl(s, identity.url));
  if (!owned.some(s => s.id !== identity.source_id)) return "unchanged";
  const requiresDiscovery = (s: Publisher) => s.config.publisherRequiresDiscovery === true || !Array.isArray(s.config.publisherUrlPrefixes);
  const required = owned.filter(requiresDiscovery).map(s => s.id);
  if (required.length) {
    const discoveries = await db<{ source_id: string }[]>`SELECT source_id FROM article_discoveries
      WHERE article_id = ${articleId} AND source_id = ANY(${required}::text[])`;
    const seen = new Set(discoveries.map(d => d.source_id));
    owned = owned.filter(s => !requiresDiscovery(s) || seen.has(s.id));
  }
  if (owned.length !== 1) return "unchanged";
  const publisher = owned[0]!;
  if (publisher.id === identity.source_id) return "unchanged";
  const [article] = await db<{ author: string | null; participation_mode: string; analyzed: boolean }[]>`
    SELECT a.author, s.participation_mode, EXISTS (SELECT 1 FROM analyses an WHERE an.article_id = a.id
      AND an.input_revision = a.revision AND an.relevance IS NOT NULL) AS analyzed
    FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id = ${articleId}`;
  if (!article) return "unchanged";
  const [previous] = await db<{ visibility: string }[]>`SELECT visibility FROM publications WHERE article_id = ${articleId}`;
  if (recoveryGroup && (previous || !(await cleanRecoveryProjection(db, articleId)))) return "unchanged";
  const wasReadable = !!previous && hasItemPage({ visibility: previous.visibility, sourceMode: article.participation_mode });
  // Aggregator submitters are not article authors. Keep a name only from the publisher discovery.
  const author = observed?.sourceId === publisher.id ? observed.author?.trim() || null : null;
  // A completed signal has never been judged for editorial use. An existing judgement of this
  // revision is reusable, regardless of the source's current mode or generic processing state.
  const needsProcessing = article.participation_mode !== "editorial" && publisher.participation_mode === "editorial" && !article.analyzed;
  await db`UPDATE articles SET source_id = ${publisher.id}, author = ${author}, updated_at = now()
    ${needsProcessing ? sql`, processing_state = 'new', processing_queued_at = NULL, ${groupingReset()}` : sql``}
    WHERE id = ${articleId}`;
  await audit("system", "article.attribution", `content:${articleId}`, "唯一 T1 原发信源与已验证 URL 范围一致（显式配置或已观察官网列表）",
    { sourceId: identity.source_id, author: article.author }, { sourceId: publisher.id, author }, { db });
  // This changes attribution and the public seat, not the judgement or selection threshold.
  const published = await publishArticleTx(db as Parameters<typeof publishArticleTx>[0], articleId);
  if (wasReadable && published?.changed) await emit("articleChanged", { id: articleId, kind: "content", reduced: published.reduced, reason: "publisher attribution" }, db);
  return needsProcessing ? "promoted" : "reattributed";
}
