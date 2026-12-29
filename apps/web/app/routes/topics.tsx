import { useRef, useState } from "react";
import { Link, useNavigate } from "../lib/link";
import { badge, chip, dateLabel, normalizeTopic, typeLabel } from "../features/topics/identity";
import { useLoaderData } from "react-router";
import { SITE, withSubject } from "@aihot/site";
import { ENGLISH } from "@aihot/contracts/english";
import { topicDefinition, topicName } from "@aihot/contracts/taxonomy";
import type { Route } from "./+types/topics";
import type { TopicSummary, TopicsResponse } from "@aihot/contracts/site";
import { cachedPage, loadOr404, pagePathname } from "../lib/api.server";
import { pageReuse } from "../lib/page-reuse";
import { breadcrumbLd, listPath, pageMeta, siteUrl, titled } from "../lib/seo";
import { IconArrowRight, IconSearch } from "../components/icons";
import { IntentLink } from "../components/ui/IntentLink";
import { ShareButton } from "../components/ui/ShareButton";
import { BrandMark } from "../components/BrandMark";
import { PhoneBar } from "../components/shell/PhoneBar";
import { navUp } from "../components/shell/nav";
import type { Screen } from "../components/shell/screens";
import { apiIn, L, localeOf, localizePath, translator, useLocale, useT } from "../lib/i18n";

export const handle: Screen = { home: navUp("/topics").tab, name: L("主题", "Topics") };
export { pageHeaders as headers } from "../lib/api.server";
export const { clientLoader, shouldRevalidate } = pageReuse<typeof loader>();

export async function loader({ request }: { request: Request }) {
  return cachedPage(600, await loadOr404<TopicsResponse>(apiIn("/topics", localeOf(pagePathname(request))), { signal: request.signal }));
}

export function meta({ loaderData, location }: Route.MetaArgs) {
  const locale = localeOf(location.pathname);
  const t = translator(locale);
  const title = loaderData?.topics.some(topic => topic.history)
    ? t(withSubject("主题发展历程"), `${SITE.subject} Topics and Timelines`)
    : t(SITE.topicsTitle, ENGLISH?.topicsTitle ?? SITE.topicsTitle);
  if (!loaderData) return [{ title: titled(title) }];
  const topics = loaderData.topics.filter(topic => topic.group !== "genre");
  const indexed = topics.filter(topic => topic.indexable);
  const historyCount = topics.filter(topic => topic.history).length;
  const base = siteUrl();
  // The page builds its structured data itself: addresses in its language.
  const url = (path: string) => `${base}${localizePath(path, locale)}`;
  return pageMeta({
    locale,
    title,
    description: historyCount ? t(
      `从第一步到最新进展，按时间查阅 ${historyCount} 个${withSubject("主题")}的发展历程、关键转折和原始出处。`,
      `Explore the origins, turning points and primary sources behind ${historyCount} ${SITE.subject} topics.`,
    ) : t("按主题浏览精选报道和最新动态。", "Browse top picks and recent coverage by topic."),
    path: "/topics",
    image: "/og/pages/topics.png",
    jsonLd: [
      {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        "@id": `${url("/topics")}#collection`,
        url: url("/topics"),
        name: t(withSubject("主题"), `${SITE.subject} Topics`),
        inLanguage: locale === "en" ? "en" : SITE.locale,
        isPartOf: { "@id": `${url("/")}#website` },
        mainEntity: {
          "@type": "ItemList",
          numberOfItems: indexed.length,
          itemListElement: indexed.map((topic, i) => ({ "@type": "ListItem", position: i + 1, name: topicName(topic.slug, topic.name, locale), url: url(`/topics/${topic.slug}`) })),
        },
      },
      breadcrumbLd([{ name: SITE.name, path: "/" }, { name: L("主题", "Topics"), path: "/topics" }], locale),
    ],
  });
}

const BACK = { to: "/more", label: L("我的", "Me") };

function TopicCard({ topic, needle }: { topic: TopicSummary; needle: string }) {
  const t = useT();
  const locale = useLocale();
  const card = topic.history;
  const name = card?.name ?? topicName(topic.slug, topic.name, locale);
  const matchedAlias = needle && !normalizeTopic(name).includes(needle)
    ? card?.aliases.find(alias => normalizeTopic(alias).includes(needle)) : undefined;
  return (
    <IntentLink viewTransition to={`/topics/${topic.slug}`} className="group card card-hover flex h-full min-w-0 flex-col gap-3.5 p-4 sm:p-5">
      <div className="flex items-center gap-2.5">
        {topic.brand && <BrandMark brand={topic.brand} size={24} />}
        <h2 className="min-w-0 text-ui-heading-sm font-bold leading-snug tracking-tight text-ink transition-colors group-hover:text-accent sm:text-ui-heading">
          {name}
        </h2>
        {card && <span className={badge}>{t(typeLabel[card.type])}</span>}
        <IconArrowRight size={17} className="ml-auto shrink-0 text-ink-4 group-hover:text-accent" />
      </div>
      {matchedAlias && <p className="-mt-1.5 text-ui-label text-ink-3 [overflow-wrap:anywhere]">
        {t(`匹配到“${matchedAlias}”`, `Matched “${matchedAlias}”`)}
      </p>}
      {card ? (
        <div className="text-ui-body-sm leading-relaxed text-ink-2">
          {[card.first, card.last].map((e, i) => (
            <div key={i} className={`relative grid grid-cols-[6.25rem_1fr] gap-x-1 pl-4 ${i ? "" : "pb-1.5 before:absolute before:inset-y-0 before:left-[3px] before:translate-y-3 before:border-l before:border-line-strong"}`}>
              <span aria-hidden="true" className={`absolute left-0 top-2 size-2 rounded-full border border-accent ${i ? "bg-accent" : "bg-surface"}`} />
              <time className="num text-ui-label leading-relaxed text-ink-4" dateTime={e.date}>{dateLabel(e.date)}</time>
              <span>{e.title}</span>
            </div>
          ))}
        </div>
      ) : <p className="line-clamp-2 text-ui-body-sm text-ink-3">{topic.latest?.title ?? topicDefinition(topic.slug, topic.definition, locale)}</p>}
    </IntentLink>
  );
}

const categories = [
  ["all", L("全部", "All")], ["company", L("公司", "Companies")],
  ["product", L("产品", "Products")], ["model", L("模型", "Models")], ["field", L("技术与协议", "Technologies")],
] as const;

export default function TopicsPage() {
  const t = useT();
  const locale = useLocale();
  const { topics } = useLoaderData<typeof loader>();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("all");
  const search = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const needle = normalizeTopic(q);
  const archive = topics.filter(topic => topic.group === "genre");
  const subjects = topics.filter(topic => topic.group !== "genre");
  const indexed = subjects.filter(topic => topic.history || topic.indexable);
  const visible = indexed.length ? indexed : subjects;
  const history = visible.some(topic => topic.history);
  const share = { path: "/topics", title: t(withSubject("主题"), `${SITE.subject} Topics`) };
  const matches = visible.filter(topic => {
    const type = topic.history?.type ?? topic.group;
    if (filter !== "all" && filter !== type && !(filter === "field" && type === "protocol")) return false;
    return !needle || [topic.slug, topic.name, topicName(topic.slug, topic.name, locale), topic.history?.name ?? "", ...topic.history?.aliases ?? []]
      .some(alias => normalizeTopic(alias).includes(needle));
  });
  const available = categories.filter(([key]) => key === "all" || visible.some(v => (v.history?.type ?? v.group) === key || (key === "field" && v.history?.type === "protocol")));
  return (
    <div className="pb-10">
      <PhoneBar back={BACK} title={t("主题", "Topics")} actions={!needle && <ShareButton {...share} iconOnly />} />
      <header className="mx-auto max-w-2xl pb-6 pt-7 text-center lg:pb-10 lg:pt-10">
        <h1 data-page-title="" className="text-ui-title-1 font-bold leading-tight tracking-tight text-ink lg:text-ui-title-6">{history ? t("你想了解什么的历史？", "What would you like to explore?") : t("浏览主题", "Browse topics")}</h1>
        {history && <p className="mt-2.5 text-ui-body-sm leading-relaxed text-ink-3 lg:text-ui-body-lg">{t("从最初的想法，到今天的样子。", "Follow an idea from its origins to the latest developments.")}</p>}
        <form className="mt-5 flex items-center gap-3 rounded-card border border-line-strong bg-surface px-4 py-1 text-accent focus-within:border-accent lg:mt-6" role="search"
          onSubmit={e => {
            e.preventDefault();
            const exact = matches.find(topic => [topic.slug, topic.history?.name ?? "", ...topic.history?.aliases ?? []].some(n => normalizeTopic(n) === needle));
            if (needle && matches.length) void navigate(`/topics/${(exact ?? matches[0]).slug}`);
            else if (needle) void navigate(listPath("/all", { q: q.trim() }));
            else search.current?.focus();
          }}>
          <IconSearch size={21} />
          <input ref={search} type="search" aria-label={t("搜索主题", "Search topics")} placeholder={t("搜索公司、产品、模型或技术协议", "Search companies, products, models or technologies")}
            value={q} onChange={e => setQ(e.target.value)} className="h-11 min-w-0 flex-1 bg-transparent text-ui-body-lg text-ink outline-none placeholder:text-ink-4" />
        </form>
      </header>
      <div className="mb-4 flex items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("主题分类", "Topic categories")}>
          {available.map(([key, label]) => (
            <button key={key} type="button" onClick={() => setFilter(key)} aria-pressed={filter === key}
              className={`rounded-full px-2.5 py-2 text-ui-label font-medium transition-colors sm:px-4 sm:text-ui-body-sm ${filter === key ? "bg-ink text-surface" : "text-ink-2 hover:bg-bg-sunk"}`}>{t(label)}</button>
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="sr-only text-ui-label text-ink-4 sm:not-sr-only" role="status">
            {t(`${matches.length} 个主题`, matches.length === 1 ? "1 topic" : `${matches.length} topics`)}
          </span>
          {!needle && <ShareButton {...share} className="hidden lg:block" />}
        </div>
      </div>
      <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:gap-4">
        {matches.map(topic => <li key={topic.slug} className="min-w-0"><TopicCard topic={topic} needle={needle} /></li>)}
      </ul>
      {matches.length === 0 && (
        <div className="py-10 text-center text-ui-body text-ink-3" role="status">
          <p>{t("没有找到符合条件的主题", "No matching topics")}</p>
          {q.trim() && <Link className="mt-3 inline-block font-medium text-accent" to={listPath("/all", { q: q.trim() })}>{t(`搜索“${q.trim()}”的全部报道`, `Find all coverage of “${q.trim()}”`)} →</Link>}
        </div>
      )}
      {archive.length > 0 && <section className="mt-10 border-t border-line pt-5">
        <h2 className="mb-3 text-ui-label font-medium text-ink-3">{t("按内容类型浏览精选", "Browse top picks by format")}</h2>
        <div className="flex flex-wrap gap-2">{archive.map(a => <Link className={chip} key={a.slug} to={`/topics/${a.slug}`}>{topicName(a.slug, a.name, locale)}</Link>)}</div>
      </section>}
    </div>
  );
}
