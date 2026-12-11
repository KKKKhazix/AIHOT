// First-party site API (/api/site/*). Not public, not versioned, never called /api/v2.
// Reads through the same public read layer as v1; no cookies are read or set. A site with an English edition
// also answers what readers read in English, under /api/site/en/* (publication/english.ts).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ENGLISH, needsEnglish, readingApi, READER_LANGUAGES, WAITING_ENGLISH_SECONDS } from "@aihot/contracts/english";
import type { Locale } from "@aihot/contracts/i18n";
import { ARTICLE_ID_PATTERN, isCategoryKey, isChannelKey, type CategoryKey } from "@aihot/contracts/taxonomy";
import { isReportKey, isReportKind, type ReportIndexResponse, type ReportLatestPage, type ReportNavigationResponse } from "@aihot/contracts/reports";
import { STORY_INDEX_MIN_SOURCES, type SearchSuggestions, type SiteContact, type TimelineFilters } from "@aihot/contracts/site";
import { monthRange } from "@aihot/contracts/time";
import { InvalidCursorError } from "@aihot/backend/lib/cursor";
import { exportMarkdown, loadItemDetail } from "@aihot/backend/publication/detail";
import { isChineseOriginItem } from "@aihot/backend/publication/items";
import { itemUrl } from "@aihot/backend/publication/links";
import { loadPool, SearchBusyError } from "@aihot/backend/publication/pool";
import { loadTimeline } from "@aihot/backend/publication/timeline";
import { loadStoryFollowups } from "@aihot/backend/publication/followups";
import { loadGroupReports, MAX_ALSO_FACTS } from "@aihot/backend/publication/groups";
import { hotSearchLinks, loadHotStrip } from "@aihot/backend/publication/hot";
import { loadChangelog, siteMeta } from "@aihot/backend/site/meta";
import { loadContact, loadMakerAvatar } from "@aihot/backend/site/contact";
import { loadSiteStats } from "@aihot/backend/site/stats";
import { itemAvailability } from "@aihot/backend/publication/availability";
import { listTopicSummaries, loadTopicPage, topicBrowseLinks, topicLastPage } from "@aihot/backend/publication/topics";
import * as english from "@aihot/backend/publication/english";
import { registerFeedback } from "./feedback.ts";
import { loadHot, loadStoriesArchive, loadStoryDetail, resolveStory, storiesArchiveLastPage } from "@aihot/backend/publication/stories";
import { listReports, loadReport, reportNavigation, loadReportNavigation, loadReportMonth } from "@aihot/backend/publication/reports";
import { clampedInt, looseQuery, QueryError, sendJsonWithEtag, sendProblem } from "../http/respond.ts";
import { requestEnglishDemand } from "../http/english-demand.ts";

type Handler = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

class BadRequest extends Error {}

export function siteHandler(fn: Handler): Handler {
  return async (req, reply) => {
    try {
      return await fn(req, reply);
    } catch (error) {
      if (error instanceof BadRequest || error instanceof QueryError) return sendProblem(req, reply, { status: 400, code: "invalid_request", detail: error.message });
      if (error instanceof InvalidCursorError) return sendProblem(req, reply, { status: 400, code: "invalid_cursor", detail: error.message });
      if (error instanceof SearchBusyError) {
        req.log = req.log.child({ reason: "search_capacity_exhausted" });
        return sendProblem(req, reply, { status: 503, code: "temporarily_unavailable", detail: "search busy", retryAfter: error.retryAfter });
      }
      req.log.error({ err: error, path: req.url.split("?")[0] }, "site api error");
      return sendProblem(req, reply, { status: 503, code: "temporarily_unavailable", detail: "temporarily unavailable", retryAfter: 10 });
    }
  };
}

function parseFilters(q: Record<string, string>): TimelineFilters {
  const channel = q.channel ?? "all";
  if (!isChannelKey(channel)) throw new BadRequest("invalid channel");
  const category = q.category ?? null;
  if (category !== null && !isCategoryKey(category)) throw new BadRequest("invalid category");
  const tag = q.tag?.trim() ? q.tag.trim().slice(0, 60) : null;
  return { channel, category: category as CategoryKey | null, tag };
}


export function registerSite(app: FastifyInstance) {
  app.get("/api/site/meta", siteHandler(async (req, reply) => {
    return sendJsonWithEtag(req, reply, siteMeta(), { etagPrefix: "meta", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get("/api/site/contact", siteHandler(async (req, reply) => {
    const [contact, makerAvatar] = await Promise.all([loadContact(), loadMakerAvatar()]);
    const body: SiteContact = { ...contact, makerAvatar };
    return sendJsonWithEtag(req, reply, body, { etagPrefix: "contact", cacheControl: "public, max-age=300, s-maxage=300" });
  }));

  registerFeedback(app);

  for (const lang of READER_LANGUAGES) registerReading(app, lang, readingApi("", lang));

  // Markdown export: attachment, 404 when there is nothing to export (same predicate as the button).
  app.get("/items/:id/markdown", siteHandler(async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!ARTICLE_ID_PATTERN.test(id)) return reply.code(404).type("text/plain; charset=utf-8").send("Not found");
    const md = await exportMarkdown(id);
    if (!md) return reply.code(404).header("Cache-Control", "public, max-age=60").type("text/plain; charset=utf-8").send("Not found");
    return reply
      .header("Content-Type", "text/markdown; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="${md.filename}"`)
      .header("Cache-Control", "public, max-age=300, s-maxage=3600, must-revalidate")
      .header("X-Robots-Tag", "noindex")
      .header("Link", `<${itemUrl(id)}>; rel="canonical"`)
      .send(md.body);
  }));
}

/** What readers read, in one language: the lists, articles, events, the hot ranking, reports and topics. */
function registerReading(app: FastifyInstance, lang: Locale, base: string) {
  const en = lang === "en";
  const waitingEnglishDeadline = () => `@${Math.floor(Date.now() / 1000) + WAITING_ENGLISH_SECONDS}`;
  const shown = <T>(data: T, overlay: english.Overlay<T>): T | Promise<T> => (en ? english.inEnglish(data, overlay) : data);
  const send = async <T>(req: FastifyRequest, reply: FastifyReply, data: T, overlay: english.Overlay<T>, opts: { etagPrefix: string; cacheControl: string }) =>
    sendJsonWithEtag(req, reply, await shown(data, overlay), { ...opts, etagPrefix: en ? `en-${opts.etagPrefix}` : opts.etagPrefix });

  app.get(`${base}/changelog`, siteHandler(async (req, reply) =>
    send(req, reply, loadChangelog(), english.changelog, { etagPrefix: "changelog", cacheControl: "public, max-age=300, s-maxage=300" })));

  app.get(`${base}/timeline`, siteHandler(async (req, reply) => {
    const q = looseQuery(req);
    const filters = parseFilters(q);
    const limit = clampedInt(q.limit, 1, 40, 20);
    const unfiltered = filters.channel === "all" && !filters.category && !filters.tag && !q.cursor;
    const [data, hot] = await Promise.all([
      loadTimeline({ ...filters, cursor: q.cursor || null, limit }),
      unfiltered ? loadHotStrip() : null,
    ]);
    // Any cache in front and the home page built from this answer share one absolute deadline.
    reply.header("X-Accel-Expires", `@${Math.floor(Date.now() / 1000) + 60}`);
    return send(req, reply, { ...data, hot }, english.timeline, { etagPrefix: "tl", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get(`${base}/pool`, siteHandler(async (req, reply) => {
    const q = looseQuery(req);
    const filters = parseFilters(q);
    const page = clampedInt(q.page, 1, 50, 1);
    const search = q.q?.trim() ? q.q.trim().slice(0, 200) : null;
    const tab = q.tab === "relevance" ? "relevance" : "time";
    return send(req, reply, await loadPool({ ...filters, q: search, tab, page }), english.pool, { etagPrefix: "pool", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  // An English page reads an article's original: no body is translated into English.
  app.get(`${base}/items/:id`, siteHandler(async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!ARTICLE_ID_PATTERN.test(id)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "item not found" });
    const result = await loadItemDetail(id, en ? "original" : "zh");
    if (result.kind === "gone") {
      return sendProblem(req, reply, { status: 410, title: "Gone", code: "withdrawn", detail: "item withdrawn", cacheControl: "public, max-age=60, s-maxage=3600", extensions: { error: "gone" } });
    }
    if (result.kind === "not_found") return sendProblem(req, reply, { status: 404, code: "not_found", detail: "item not found", cacheControl: "public, max-age=60" });
    if (ENGLISH) {
      result.item.enIndexable = result.item.indexable && !isChineseOriginItem(result.row) && await english.allEnglishReady(english.itemAtomicTexts(result.item));
    }
    const body = await shown(result.item, english.itemDetail);
    const enDemand = en && ENGLISH !== null && english.itemAtomicTexts(body).some(needsEnglish)
      && requestEnglishDemand(req, { kind: "item", id });
    const awaitingEn = enDemand || (ENGLISH !== null && result.item.indexable && !isChineseOriginItem(result.row) && !result.item.enIndexable);
    if (awaitingEn) reply.header("X-Accel-Expires", waitingEnglishDeadline());
    const ageMs = Date.now() - Date.parse(result.item.timelineAt ?? result.item.publishedAt ?? "");
    const cacheControl = awaitingEn
      ? `public, max-age=${WAITING_ENGLISH_SECONDS}, s-maxage=${WAITING_ENGLISH_SECONDS}, must-revalidate`
      : Number.isFinite(ageMs) && ageMs >= 24 * 3600_000
        ? "public, max-age=300, s-maxage=3600, must-revalidate"
        : "public, max-age=60, s-maxage=300, must-revalidate";
    return sendJsonWithEtag(req, reply, body, { etagPrefix: en ? "en-item" : "item", cacheControl });
  }));

  if (!en) {
    app.get(`${base}/items/:id/original`, siteHandler(async (req, reply) => {
      const id = (req.params as { id: string }).id;
      if (!ARTICLE_ID_PATTERN.test(id)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "item not found" });
      const result = await loadItemDetail(id, "original");
      if (result.kind === "gone") {
        return sendProblem(req, reply, { status: 410, title: "Gone", code: "withdrawn", detail: "item withdrawn", cacheControl: "public, max-age=60, s-maxage=3600", extensions: { error: "gone" } });
      }
      if (result.kind === "not_found") return sendProblem(req, reply, { status: 404, code: "not_found", detail: "item not found", cacheControl: "public, max-age=60" });
      if (ENGLISH) {
        result.item.enIndexable = result.item.indexable && !isChineseOriginItem(result.row) && await english.allEnglishReady(english.itemAtomicTexts(result.item));
      }
      const awaitingEn = ENGLISH !== null && result.item.indexable && !isChineseOriginItem(result.row) && !result.item.enIndexable;
      if (awaitingEn) reply.header("X-Accel-Expires", waitingEnglishDeadline());
      const ageMs = Date.now() - Date.parse(result.item.timelineAt ?? result.item.publishedAt ?? "");
      const cacheControl = awaitingEn
        ? `public, max-age=${WAITING_ENGLISH_SECONDS}, s-maxage=${WAITING_ENGLISH_SECONDS}, must-revalidate`
        : Number.isFinite(ageMs) && ageMs >= 24 * 3600_000
          ? "public, max-age=300, s-maxage=3600, must-revalidate"
          : "public, max-age=60, s-maxage=300, must-revalidate";
      return sendJsonWithEtag(req, reply, result.item, { etagPrefix: "item-original", cacheControl });
    }));
  }

  app.get(`${base}/stories/:publicId/followups`, siteHandler(async (req, reply) => {
    // The facts the page lists above (its row's of the day) are left out before the list is cut.
    const exclude = [...new Set((looseQuery(req).exclude ?? "").split(",").filter((id) => /^[A-Za-z0-9_-]{6,40}$/.test(id)))].slice(0, MAX_ALSO_FACTS + 1);
    const result = await loadStoryFollowups((req.params as { publicId: string }).publicId, undefined, exclude);
    if (!result) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "story not found" });
    return reply.header("Cache-Control", "no-store").send(await shown(result, english.followups));
  }));

  app.get(`${base}/groups/:factId/reports`, siteHandler(async (req, reply) => {
    const q = looseQuery(req);
    // The facts folded into the same timeline row, as the row names them; anything else is not a fact's id.
    const also = [...new Set((q.also ?? "").split(",").filter((id) => /^[A-Za-z0-9_-]{6,40}$/.test(id)))].sort().slice(0, MAX_ALSO_FACTS);
    const data = await loadGroupReports({ factPublicId: (req.params as { factId: string }).factId, ...(also.length ? { also } : {}), ...parseFilters(q) });
    if (!data) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "reading group unavailable" });
    return reply.header("Cache-Control", "no-store").send(await shown(data, english.groupReports));
  }));

  app.get(`${base}/items/availability`, siteHandler(async (req, reply) => {
    const ids = (looseQuery(req).ids ?? "").split(",").filter(Boolean);
    reply.header("Cache-Control", "no-store");
    return reply.send(await shown(await itemAvailability(ids), english.availability));
  }));

  app.get(`${base}/stats`, siteHandler(async (req, reply) => {
    return send(req, reply, await loadSiteStats(), english.stats, { etagPrefix: "stats", cacheControl: "public, max-age=300, s-maxage=300" });
  }));

  app.get(`${base}/topics`, siteHandler(async (req, reply) => {
    return send(req, reply, await listTopicSummaries(), english.topics, { etagPrefix: "topics", cacheControl: "public, max-age=300, s-maxage=300" });
  }));

  app.get(`${base}/search/suggestions`, siteHandler(async (req, reply) => {
    const body: SearchSuggestions = { topics: topicBrowseLinks(), hot: await hotSearchLinks() };
    return send(req, reply, body, english.suggestions, { etagPrefix: "suggestions", cacheControl: "public, max-age=30, s-maxage=30, must-revalidate" });
  }));

  app.get(`${base}/topics/:slug`, siteHandler(async (req, reply) => {
    const slug = (req.params as { slug: string }).slug;
    const page = Number(looseQuery(req).page ?? 1);
    const data = await loadTopicPage(slug, page);
    if (!data) {
      // A page past the end, as a topic's pages shrink, leads to its last page for now (307): the page comes
      // back as the topic grows. The web page follows, as it follows a merged story for good (308).
      const last = Number.isInteger(page) && page > 1 ? await topicLastPage(slug) : null;
      if (last !== null && page > last) {
        return reply.code(307).header("Location", `${base}/topics/${encodeURIComponent(slug)}?page=${last}`).header("Cache-Control", "public, max-age=60").send({ mergedInto: String(last) });
      }
      return sendProblem(req, reply, { status: 404, code: "not_found", detail: "topic page not found", cacheControl: "public, max-age=60" });
    }
    return send(req, reply, data, english.topicPage, {
      etagPrefix: "topic",
      cacheControl: page === 1 ? "public, max-age=300, s-maxage=3600" : "public, max-age=60, s-maxage=300",
    });
  }));

  app.get(`${base}/hot`, siteHandler(async (req, reply) => {
    // English cards are clipped once translated (english.hot): the Chinese is read whole.
    const data = await loadHot(en ? (text) => text : undefined);
    return send(req, reply, data, english.hot, { etagPrefix: "hot", cacheControl: "public, max-age=30, s-maxage=30" });
  }));

  app.get(`${base}/stories`, siteHandler(async (req, reply) => {
    const raw = looseQuery(req).page ?? "1";
    const page = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(page) || page < 1) {
      return sendProblem(req, reply, { status: 404, code: "not_found", detail: "stories page not found", cacheControl: "public, max-age=60" });
    }
    const data = en ? await english.loadStoriesArchiveEn(page) : await loadStoriesArchive(page);
    if (!data) {
      const last = en ? await english.storiesArchiveLastPageEn() : await storiesArchiveLastPage();
      if (page > last) {
        return reply.code(307).header("Location", `${base}/stories?page=${last}`).header("Cache-Control", "public, max-age=60").send({ mergedInto: String(last) });
      }
      return sendProblem(req, reply, { status: 404, code: "not_found", detail: "stories page not found", cacheControl: "public, max-age=60" });
    }
    return sendJsonWithEtag(req, reply, data, {
      etagPrefix: en ? "en-stories" : "stories",
      cacheControl: page > 1 ? "public, max-age=60, s-maxage=60" : "public, max-age=60, s-maxage=300",
    });
  }));

  app.get(`${base}/stories/:publicId`, siteHandler(async (req, reply) => {
    const publicId = (req.params as { publicId: string }).publicId;
    const found = await resolveStory(publicId);
    if (found.kind === "merged") {
      return reply.code(308).header("Location", `${base}/stories/${found.target}`).header("Cache-Control", "public, max-age=300").send({ mergedInto: found.target });
    }
    if (found.kind === "not_found") return sendProblem(req, reply, { status: 404, code: "not_found", detail: "story not found", cacheControl: "public, max-age=60" });
    const data = await loadStoryDetail(found.storyId);
    if (!data) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "story not public", cacheControl: "public, max-age=60" });
    if (ENGLISH) {
      data.enIndexable = data.sourceCount >= STORY_INDEX_MIN_SOURCES && await english.allEnglishReady(english.storyAtomicTexts(data));
    }
    const body = await shown(data, english.story);
    const storyMissingEn = en && ENGLISH !== null && (
      english.storyAtomicTexts(body).some(needsEnglish)
      || body.developments.some((d) => needsEnglish(d.title) || needsEnglish(d.representative.title))
      || body.officialReports.some((r) => needsEnglish(r.title))
      || body.timeline.some((r) => needsEnglish(r.title) || needsEnglish(r.summary))
    );
    const enDemand = storyMissingEn && requestEnglishDemand(req, { kind: "story", storyId: found.storyId });
    if (enDemand || (ENGLISH && data.sourceCount >= STORY_INDEX_MIN_SOURCES && !data.enIndexable)) {
      reply.header("X-Accel-Expires", waitingEnglishDeadline());
    }
    return sendJsonWithEtag(req, reply, body, { etagPrefix: en ? "en-story" : "story", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get(`${base}/reports/:kind`, siteHandler(async (req, reply) => {
    const kind = (req.params as { kind: string }).kind;
    if (!isReportKind(kind)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "unknown report kind" });
    const body: ReportIndexResponse = { kind, items: await listReports(kind) };
    return send(req, reply, body, english.reportIndex, { etagPrefix: "reports", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  // The latest report page needs its archive selector and the report in one HTTP request.
  app.get(`${base}/reports/:kind/latest-page`, siteHandler(async (req, reply) => {
    const kind = (req.params as { kind: string }).kind;
    if (!isReportKind(kind)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "unknown report kind" });
    const index = await listReports(kind);
    const report = index[0] ? await loadReport(kind, index[0].key) : null;
    if (ENGLISH && report) {
      report.enIndexable = await english.allEnglishReady(english.reportAtomicTexts(report));
      if (!report.enIndexable) reply.header("X-Accel-Expires", waitingEnglishDeadline());
    }
    const body: ReportLatestPage = { index: reportNavigation(kind, index, report?.key ?? ""), report };
    return send(req, reply, body, english.reportLatest, { etagPrefix: "report-latest", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get(`${base}/reports/:kind/navigation/:key`, siteHandler(async (req, reply) => {
    const { kind, key } = req.params as { kind: string; key: string };
    if (!isReportKind(kind) || !isReportKey(kind, key)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "report not found" });
    const body: ReportNavigationResponse = { items: await loadReportNavigation(kind, key) };
    return send(req, reply, body, english.reportNavigation, { etagPrefix: "report-navigation", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get(`${base}/reports/daily/months/:month`, siteHandler(async (req, reply) => {
    const { month } = req.params as { month: string };
    if (!monthRange(month)) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "month not found" });
    const body: ReportNavigationResponse = { items: await loadReportMonth("daily", month) };
    return send(req, reply, body, english.reportNavigation, { etagPrefix: "report-month", cacheControl: "public, max-age=60, s-maxage=60" });
  }));

  app.get(`${base}/reports/:kind/:key`, siteHandler(async (req, reply) => {
    const { kind, key } = req.params as { kind: string; key: string };
    if (!isReportKind(kind) || !isReportKey(kind, key)) {
      return sendProblem(req, reply, { status: 404, code: "not_found", detail: "report not found" });
    }
    const data = await loadReport(kind, key);
    if (!data) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "report not found", cacheControl: "public, max-age=60" });
    if (ENGLISH) data.enIndexable = await english.allEnglishReady(english.reportAtomicTexts(data));
    const awaitingEn = ENGLISH !== null && !data.enIndexable;
    if (awaitingEn) reply.header("X-Accel-Expires", waitingEnglishDeadline());
    const ageMs = Date.now() - Date.parse(data.generatedAt ?? "");
    const cacheControl = awaitingEn
      ? `public, max-age=${WAITING_ENGLISH_SECONDS}, s-maxage=${WAITING_ENGLISH_SECONDS}, must-revalidate`
      : Number.isFinite(ageMs) && ageMs >= 24 * 3600_000
        ? "public, max-age=300, s-maxage=3600, must-revalidate"
        : "public, max-age=120, s-maxage=300, must-revalidate";
    return send(req, reply, data, english.report, { etagPrefix: "report", cacheControl });
  }));
}
