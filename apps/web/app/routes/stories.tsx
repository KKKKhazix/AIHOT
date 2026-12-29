import { data, redirect, useLoaderData, useNavigation } from "react-router";
import type { Route } from "./+types/stories";
import type { StoriesArchiveResponse, StoryArchiveEntry } from "@aihot/contracts/site";
import { shortAddresses } from "@aihot/contracts/addresses";
import { ENGLISH } from "@aihot/contracts/english";
import { topicName } from "@aihot/contracts/taxonomy";
import { CARDS, SITE, subjectAfter, withSubject } from "@aihot/site";
import { cachedPage, loadOr404, pagePathname } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { breadcrumbLd, pageMeta, storiesArchiveLd, titled } from "../lib/seo";
import { formatCount, monthDayTime } from "../lib/format";
import { Pagination } from "../features/feed/DayList";
import { IntentLink } from "../components/ui/IntentLink";
import { Badge } from "../components/ui/Badge";
import { EmptyState } from "../components/ui/Page";
import { ShareButton } from "../components/ui/ShareButton";
import { BackLink } from "../components/shell/BackLink";
import { PhoneBar } from "../components/shell/PhoneBar";
import { navUp } from "../components/shell/nav";
import type { Screen } from "../components/shell/screens";
import { apiIn, L, localeOf, localizePath, pagePath, translator, useLocale, useT } from "../lib/i18n";

const UP = navUp("/hot");
export const handle: Screen = { home: UP.tab, name: L("事件档案", "Stories") };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

export async function loader({ params, request }: Route.LoaderArgs) {
  const upstream = new Headers();
  const page = params.page ? Number(params.page) : 1;
  if (params.page !== undefined && (!/^\d+$/.test(params.page) || page < 1)) {
    throw data({ message: "not_found" }, { status: 404 });
  }
  const locale = localeOf(pagePathname(request));
  const pageAt = (p: string) => localizePath(p === "1" ? "/stories" : `/stories/page/${p}`, locale);
  if (params.page === "1") throw redirect(pageAt("1"), 308);
  const archive = await loadOr404<StoriesArchiveResponse>(apiIn(`/stories?page=${page}`, locale), {
    responseHeaders: upstream,
    signal: request.signal,
    merged: pageAt,
  });
  return cachedPage(page > 1 ? 60 : 300, { data: archive }, upstream);
}

export function meta({ loaderData, location }: Route.MetaArgs) {
  const locale = localeOf(location.pathname);
  const t = translator(locale);
  if (!loaderData) return [{ title: titled(t("事件档案", "Stories archive")) }, { name: "robots", content: "noindex" }];
  const archive = loaderData.data;
  const { page, total, entries, latestAt } = archive;
  const path = page > 1 ? `/stories/page/${page}` : "/stories";
  const pageTitle = page > 1
    ? t(`${withSubject("事件档案")} · 第 ${page} 页`, `${SITE.subject} Stories Archive · Page ${page}`)
    : t(`${withSubject("事件档案")}：热点新闻追踪与事件时间线`, `${SITE.subject} Stories Archive: News Timelines and Coverage`);
  const description = page > 1
    ? t(
        `第 ${page} 页：按最新进展倒序归档的 ${total.toLocaleString("zh-CN")} 个多信源${withSubject("事件")}，附报道时间线与综述。`,
        `Page ${page} of ${total.toLocaleString("en-US")} multi-source ${SITE.subject} stories, ordered by latest coverage with timelines and digests.`,
      )
    : t(
        `回顾 ${total.toLocaleString("zh-CN")} 个${withSubject("事件")}，按最新进展排序。沿时间线追踪每件事的起因和后续，对照多家独立来源的报道。`,
        `Explore ${total.toLocaleString("en-US")} ${SITE.subject} stories, sorted by the latest developments. Trace each story from its first report and compare coverage across sources.`,
      );
  const crumbs = breadcrumbLd(
    [
      { name: SITE.name, path: "/" },
      { name: L(withSubject("事件档案"), `${SITE.subject} Stories`), path: "/stories" },
    ],
    locale,
  );
  return pageMeta({
    locale,
    title: pageTitle,
    description,
    path,
    // Sites without an archive card keep the default image in this language.
    image: (locale === "en" ? ENGLISH?.cards.stories : CARDS.stories) ? "/og/pages/stories.png" : undefined,
    noindex: page > 1,
    jsonLd: page > 1
      ? crumbs
      : [
          storiesArchiveLd({
            locale,
            path,
            name: pageTitle,
            description,
            dateModified: latestAt,
            entries: entries.map((e) => ({ publicId: e.publicId, title: e.title })),
          }),
          crumbs,
        ],
  });
}

function StoryArchiveCard({ entry }: { entry: StoryArchiveEntry }) {
  const t = useT();
  const locale = useLocale();
  return (
    <li className="group relative px-4 py-4 transition-colors hover:bg-bg-sunk/60 sm:px-5 lg:px-6 dark:hover:bg-bg-muted/35">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-ui-caption text-ink-4">
        {entry.status === "active" && <Badge tone="hot">{t("进行中", "Active")}</Badge>}
        {entry.status === "watching" && <Badge tone="amber">{t("持续跟踪", "Developing")}</Badge>}
        <span className="whitespace-nowrap">
          <span className="num font-semibold text-ink-3">{formatCount(entry.sourceCount, locale)}</span>
          {t(" 个来源", entry.sourceCount === 1 ? " source" : " sources")}
        </span>
        <span aria-hidden="true" className="text-line-strong">·</span>
        <span className="whitespace-nowrap">
          <span className="num font-semibold text-ink-3">{formatCount(entry.reportCount, locale)}</span>
          {t(" 篇报道", entry.reportCount === 1 ? " report" : " reports")}
        </span>
        {entry.latestAt && (
          <>
            <span aria-hidden="true" className="text-line-strong">·</span>
            <time dateTime={entry.latestAt} className="num whitespace-nowrap">
              {t(<>{monthDayTime(entry.latestAt)} 更新</>, <>Updated {monthDayTime(entry.latestAt, "en")} GMT+8</>)}
            </time>
          </>
        )}
      </div>

      <h2 className="mt-1.5 text-ui-body-lg font-semibold leading-[1.48] text-ink">
        <IntentLink
          viewTransition
          to={`/story/${entry.publicId}`}
          className="transition-colors after:absolute after:inset-0 after:content-[''] group-hover:text-accent"
        >
          {entry.title}
        </IntentLink>
      </h2>

      {entry.summary && (
        <p className="mt-1.5 line-clamp-2 text-ui-label leading-[1.7] text-ink-3">
          {shortAddresses(entry.summary)}
        </p>
      )}

      {entry.topics.length > 0 && (
        <div className="relative z-10 mt-2.5 flex flex-wrap gap-1.5">
          {entry.topics.map((topic) => (
            <IntentLink
              key={topic.slug}
              viewTransition
              to={`/topics/${topic.slug}`}
              className="inline-flex min-h-7 items-center rounded-full border border-line bg-bg-sunk/70 px-2.5 py-0.5 text-ui-caption text-ink-3 transition-colors hover:border-accent/40 hover:text-accent"
            >
              {topicName(topic.slug, topic.name, locale)}
            </IntentLink>
          ))}
        </div>
      )}
    </li>
  );
}

export default function StoriesArchivePage() {
  const t = useT();
  const { data: archive } = useLoaderData<typeof loader>();
  const { entries, page, pageCount, pageSize, total, latestAt } = archive;
  const href = (p: number) => (p <= 1 ? "/stories" : `/stories/page/${p}`);
  const title = t(withSubject("事件档案"), `${SITE.subject} Stories`);
  const share = { title: page > 1 ? t(`${title} · 第 ${page} 页`, `${title} · Page ${page}`) : title, path: href(page) };
  const first = (page - 1) * pageSize + 1;
  const last = first + entries.length - 1;
  const navigation = useNavigation();
  const paging = navigation.state === "loading" && !!navigation.location && pagePath(navigation.location.pathname).startsWith("/stories");
  return (
    <div className="pb-10">
      <PhoneBar back={{ to: "/hot", label: t("热点", "Trending") }} title={t("事件档案", "Stories")} actions={<ShareButton {...share} iconOnly />} />
      <div className="hidden items-center justify-between lg:flex">
        <BackLink to="/hot" label={t("返回热点榜", "Back to Trending")} showPrevious={false} />
        <ShareButton {...share} />
      </div>
      <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2 pb-5 pt-3 lg:pt-1">
        <div className="min-w-0 max-w-[760px]">
          <p className="text-ui-caption font-semibold tracking-[0.08em] text-accent">{t("多信源事件归档", "Multi-source event archive")}</p>
          <h1 data-page-title="" className="mt-1.5 text-ui-heading-lg font-bold leading-[1.3] tracking-[-0.01em] text-ink lg:text-ui-title-2">
            {title}
          </h1>
          <p className="mt-1.5 text-pretty text-ui-label-lg leading-relaxed text-ink-3">
            {t(
              <>
                {subjectAfter("由多家独立来源共同报道的", "事件")}，按最新进展倒序归档，共 <span className="num font-semibold text-ink-2">{total.toLocaleString("zh-CN")}</span> 个事件。
              </>,
              <>
                <span className="num font-semibold text-ink-2">{total.toLocaleString("en-US")}</span> multi-source {SITE.subject} {total === 1 ? "story" : "stories"} tracked with summaries and full coverage timelines.
              </>,
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-caption text-ink-4">
          {entries.length > 0 && (
            <span className="num whitespace-nowrap">
              {t(
                <>第 {first.toLocaleString("zh-CN")}–{last.toLocaleString("zh-CN")} 个 · 第 {page}/{pageCount} 页</>,
                <>Stories {first.toLocaleString("en-US")}–{last.toLocaleString("en-US")} · Page {page}/{pageCount}</>,
              )}
            </span>
          )}
          {latestAt && (
            <span>
              {t(
                <><time dateTime={latestAt} className="num">{monthDayTime(latestAt)}</time> 更新</>,
                <>Updated <time dateTime={latestAt} className="num">{monthDayTime(latestAt, "en")}</time> GMT+8</>,
              )}
            </span>
          )}
        </div>
      </header>

      <div className={`transition-opacity ${paging ? "opacity-55 delay-150" : ""}`}>
        {entries.length === 0 ? (
          <div className="card rounded-sheet">
            <EmptyState title={t("暂时还没有多信源事件", "No multi-source stories yet")}>
              {t("有多个来源共同报道的事件会归档在这里。", "Stories covered by multiple independent sources will be archived here.")}
            </EmptyState>
          </div>
        ) : (
          <ol className="card divide-y divide-line-soft overflow-hidden">
            {entries.map((entry) => (
              <StoryArchiveCard key={entry.publicId} entry={entry} />
            ))}
          </ol>
        )}
      </div>

      <Pagination archiveJumps page={page} pageCount={pageCount} href={href} />
    </div>
  );
}
