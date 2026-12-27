import { useLoaderData } from "react-router";
import type { Route } from "./+types/report-latest";
import { REPORT_NAMES, REPORT_NAMES_EN, reportDateLabel, reportDateLabelEn, type ReportLatestPage } from "@aihot/contracts/reports";
import { EDITION_WHEN, SEO_TITLES, SITE, subjectAfter, withSubject } from "@aihot/site";
import { ENGLISH, WAITING_ENGLISH_SECONDS } from "@aihot/contracts/english";
import { cachedPage, loadOr404, pagePathname } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { breadcrumbLd, pageMeta, reportDescription, reportHubLd, titled } from "../lib/seo";
import { beijingDate } from "@aihot/contracts/time";
import { EmptyState } from "../components/ui/Page";
import { ReportLayout } from "../features/report/ReportLayout";
import { ReportPaper, reportOutline } from "../features/report/ReportPaper";
import { KIND_PATH, archiveGroups, feedLink, kindFromPath, reportScreen, trimReportForLoader } from "../features/report/format";
import type { Screen } from "../components/shell/screens";
import { apiIn, localeOf, translator, useLocale, useT } from "../lib/i18n";

export const handle: Screen = reportScreen;
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

export async function loader({ request }: Route.LoaderArgs) {
  const upstream = new Headers();
  const pathname = pagePathname(request);
  const kind = kindFromPath(pathname);
  const { index, report } = await loadOr404<ReportLatestPage>(apiIn(`/reports/${kind}/latest-page`, localeOf(pathname)), { responseHeaders: upstream, signal: request.signal });
  const ttl = report?.enIndexable === false ? Math.min(600, WAITING_ENGLISH_SECONDS) : 600;
  return cachedPage(ttl, { kind, report: report ? trimReportForLoader(report) : null, index, today: beijingDate(Date.now()) }, upstream);
}

export function meta({ loaderData, location }: Route.MetaArgs) {
  const locale = localeOf(location.pathname);
  const t = translator(locale);
  const kind = loaderData?.kind ?? kindFromPath(location.pathname);
  const name = t(withSubject(REPORT_NAMES[kind]), withSubject(REPORT_NAMES_EN[kind]));
  if (!loaderData) return [{ title: titled(name) }];
  const report = loaderData.report;
  // A permanent entry also tells readers when to come back. The issue itself leads with its headlines.
  const schedule = t(
    `${SITE.name} ${name}（北京时间${EDITION_WHEN[kind]} 出刊）。`,
    `${SITE.name}'s ${name} is published ${(ENGLISH?.editionWhen ?? EDITION_WHEN)[kind]}.`,
  );
  const summary = report && reportDescription(report, locale);
  const description = summary ? `${schedule}${t("", " ")}${summary}` : schedule;
  // One address however it was written (/daily/, a different case): the router matches them all.
  const path = KIND_PATH[kind];
  const title = report ? t(SEO_TITLES.latestReport(kind, reportDateLabel(kind, report.key)), (ENGLISH?.seoTitles ?? SEO_TITLES).latestReport(kind, reportDateLabelEn(kind, report.key))) : name;
  return [...pageMeta({
    locale,
    title,
    description,
    path,
    markdown: `/api/v1/agent/${kind}`,
    markdownEn: `/api/v1/agent/${kind}?lang=en`,
    image: `/og/pages/${kind}.png`,
    enIndexable: report?.enIndexable,
    // Keep the dated issue as the sole NewsArticle canonical; the latest hub is a CollectionPage pointing to it.
    jsonLd: [
      ...(report ? [reportHubLd(report, path, title, description, locale)] : []),
      breadcrumbLd([{ name: SITE.name, path: "/" }, { name, path }], locale),
    ],
  }), feedLink(kind, locale)];
}

export default function ReportLatestPage() {
  const { kind, report, index, today } = useLoaderData<typeof loader>();
  const locale = useLocale();
  const t = useT();
  return (
    // Another kind is another paper: a fresh layout, so an opened month, the titles it fetched and the outline
    // sheet do not follow the reader across — the daily and weekly archives group their issues by the same YYYY-MM.
    <ReportLayout key={kind} kind={kind} groups={archiveGroups(kind, index, locale)} current={report?.key ?? null} today={today} outline={report ? reportOutline(report, locale) : []}>
      {report ? <ReportPaper report={report} index={index} /> : <EmptyState title={t(subjectAfter("还没有发布", REPORT_NAMES[kind]), `No ${withSubject(REPORT_NAMES_EN[kind])} issues yet`)}>{t("第一期发布后会出现在这里。", "The first issue will appear here once it's out.")}</EmptyState>}
    </ReportLayout>
  );
}
