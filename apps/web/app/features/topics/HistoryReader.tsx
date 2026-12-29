import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { TopicActivity, TopicHistory, TopicPage, TopicReport } from "@aihot/contracts/site";
import { beijingDate } from "@aihot/contracts/time";
import { IconArrowUpRight, IconCalendar, IconChevronDown, IconSearch } from "../../components/icons";
import { BrandMark } from "../../components/BrandMark";
import { EmptyState } from "../../components/ui/Page";
import { isHydrated } from "../../lib/hydration";
import { readSnapshot, restoreAnchor, useSaveOnLeave } from "../../lib/restore";
import { useLocation } from "react-router";
import { Link, useNavigate } from "../../lib/link";
import { apiIn, L, useLocale, useT } from "../../lib/i18n";
import { badge, chip, dateLabel, normalizeTopic, onShortTimeline, typeLabel } from "./identity";

type Change = TopicHistory["events"][number];
const kinds = {
  news: L("动态", "News"), guide: L("实践", "Guides"), review: L("评测", "Reviews"),
  opinion: L("观点", "Opinion"), integration: L("应用与接入", "Integrations"),
};
const active = "bg-accent-soft text-accent";
const marker = "absolute -left-1 top-1.5 size-2.5 rounded-full border border-accent ring-4 ring-surface sm:top-2";
const dateInput = "h-10 min-w-0 rounded-control border border-line bg-surface px-2 text-ui-label text-ink";
const UPDATES_PER_PAGE = 24;
const num = (i: number) => String(i + 1).padStart(2, "0");

function Sources({ reports, event }: { reports: TopicReport[]; event?: Change }) {
  const t = useT();
  const source = event?.url;
  return (
    <details data-evidence={event ? event.date + event.url : reports[0]?.id} className="group/evidence mt-2 text-ui-label leading-relaxed">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-accent hover:underline [&::-webkit-details-marker]:hidden">
        {event && event.source}
        {event && <span>·</span>}
        {!event ? t(`另 ${reports.length} 篇相关报道`, `${reports.length} more ${reports.length === 1 ? "report" : "reports"}`)
          : reports.length ? t(`${reports.length} 篇报道`, `${reports.length} ${reports.length === 1 ? "report" : "reports"}`) : t("查看来源", "View source")}
        <IconChevronDown size={14} className="shrink-0 group-open/evidence:rotate-180" />
      </summary>
      <div className="mt-2 divide-y divide-line-soft rounded-control bg-bg px-3 text-ui-body-sm text-ink-2">
        {source && (source.startsWith("/") ?
          <Link className="block py-2 hover:text-accent" to={source}>{t("查看原报道", "Read the original report")}</Link> :
          <a className="flex items-center gap-1 py-2 hover:text-accent" href={source} target="_blank" rel="noopener noreferrer">
            {t("原始来源", "Original source")} · {event.source}<IconArrowUpRight size={14} />
          </a>)}
        {reports.map(row => <Link key={row.id} className="block py-2 hover:text-accent" to={`/items/${row.id}`}>
          <span className="mr-2 text-ui-caption text-ink-4">
            {!event && <time className="num mr-2" dateTime={row.date}>{dateLabel(row.date)}</time>}{row.source}
          </span>{row.title}
        </Link>)}
      </div>
    </details>
  );
}

function Milestone({ event }: { event: Change }) {
  return (
    <li className="relative grid min-w-0 grid-cols-1 gap-y-1 pb-6 pl-5 last:pb-0 sm:grid-cols-[7rem_1fr] sm:gap-x-5 sm:pl-0">
      <time className="num text-ui-label leading-relaxed text-ink-4 sm:text-ui-body-sm sm:leading-7" dateTime={event.date}>{dateLabel(event.date)}</time>
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <span aria-hidden="true" className={`${marker} sm:left-[6.9rem] ${event.major ? "bg-accent" : "bg-surface"}`} />
        <h3 className="text-ui-body-lg font-semibold leading-relaxed text-ink sm:text-ui-heading-sm">{event.title}</h3>
        <p className="mt-1 text-ui-body-sm leading-[1.8] text-ink-2 sm:text-ui-body">{event.change}</p>
        <Sources event={event} reports={event.links} />
      </div>
    </li>
  );
}

function Related({ history }: { history: TopicHistory }) {
  const t = useT();
  return <nav aria-label={t("相关主题", "Related topics")}>
    <h2 className="mb-3 text-ui-label font-medium text-ink-3">{t("相关主题", "Related topics")}</h2>
    <div className="flex flex-wrap gap-2">
      {history.related.map(r => <Link key={r.slug} className={chip} to={`/topics/${r.slug}`}>{r.name}</Link>)}
    </div>
  </nav>;
}

const firstDay = (d: string) => d.length === 4 ? d + "-01-01" : d.length === 7 ? d + "-01" : d;
const lastDay = (d: string) => d.length === 4 ? d + "-12-31" : d.length === 7 ? d + "-31" : d;
const compare = (a: { date: string }, b: { date: string }, desc: boolean) => (desc ? -1 : 1) * a.date.localeCompare(b.date);

interface ReadingPosition {
  slug: string; recent: boolean; latest: boolean; query: string; major: boolean; desc: boolean;
  year: string; dates: boolean; from: string; until: string; kind: string; limit: number; open: string[];
}

function Reading({ history, recent, slug, latest }: { history: TopicHistory; recent: boolean; slug: string; latest: boolean }) {
  const t = useT();
  const locale = useLocale();
  const [activity, setActivity] = useState<TopicActivity>();
  const [failed, setFailed] = useState(false);
  // Keep the reader's controls on Back, never a cached copy of a withdrawn headline.
  const { key } = useLocation();
  const [snapshot] = useState(() => {
    const item = isHydrated() && readSnapshot<ReadingPosition>(key);
    return item && item.data?.slug === slug && item.data.recent === recent && item.data.latest === latest ? item : null;
  });
  const saved = snapshot?.data;
  const [query, setQuery] = useState(saved?.query ?? "");
  const [major, setMajor] = useState(saved?.major ?? !latest);
  const [desc, setDesc] = useState(saved?.desc ?? true);
  const [year, setYear] = useState(saved?.year ?? "");
  const [dates, setDates] = useState(saved?.dates ?? false);
  const [from, setFrom] = useState(saved?.from ?? "");
  const [until, setUntil] = useState(saved?.until ?? "");
  const [kind, setKind] = useState(saved?.kind ?? "");
  const [limit, setLimit] = useState(saved?.limit ?? UPDATES_PER_PAGE);
  const controls = { slug, recent, latest, query, major, desc, year, dates, from, until, kind, limit };
  const position = useRef(controls);
  position.current = controls;
  useSaveOnLeave(key, () => ({
    ...position.current,
    open: Array.from(document.querySelectorAll<HTMLDetailsElement>("details[data-evidence][open]"), el => el.dataset.evidence!),
  }));
  useLayoutEffect(() => {
    if (!snapshot || (recent && !activity)) return;
    const open = new Set(snapshot.data.open);
    for (const el of document.querySelectorAll<HTMLDetailsElement>("details[data-evidence]")) {
      if (open.has(el.dataset.evidence!)) el.open = true;
    }
    restoreAnchor(null, snapshot.scrollY);
  }, [snapshot, recent, activity]);
  const firstAdded = useRef<HTMLElement>(null);
  // New articles appear before Show more. Leaving focus on the button would skip all of them.
  useEffect(() => {
    const article = firstAdded.current;
    if (!article) return;
    article.querySelector("a")?.focus({ preventScroll: true });
    article.scrollIntoView({ block: "nearest" });
  }, [limit]);
  const { events } = history;
  useEffect(() => {
    if (!recent) return;
    const controller = new AbortController();
    void fetch(apiIn(`/topics/${slug}/activity`, locale), { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status));
        return await response.json() as TopicActivity;
      }).then(result => { if (!controller.signal.aborted) setActivity(result); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [recent, slug, locale]);
  const q = normalizeTopic(query);
  const narrowed = !!(q || from || until || year || kind);
  const valid = !from || !until || from <= until;
  const matches = (date: string, text: string[]) => (!year || date.startsWith(year))
    && (!from || lastDay(date) >= from) && (!until || firstDay(date) <= until)
    && (!q || text.some(value => normalizeTopic(value).includes(q)));
  const years = [...new Set(events.map(e => e.date.slice(0, 4)))];
  const stages = [...new Set(events.map(e => e.stage))];
  const filtered = events.filter((e, i) => (narrowed || !major || onShortTimeline(e, i, events)) && matches(e.date, [e.stage, e.title, e.change, e.source, e.date, ...e.links.map(r => r.title)]));
  // History already has a canonical order, including changes on the same day.
  if (desc) {
    filtered.reverse();
    years.reverse();
  }
  const chapters = [...new Set(filtered.map(e => e.stage))];
  const news = (activity?.events ?? []).flatMap(event => {
    if (kind && event.kind !== kind) return [];
    // A date and a phrase must match the same report. Show that report as
    // the direct link, keeping the original lead reachable in the disclosure.
    const hit = (r: TopicReport) => matches(r.date, [r.title, r.source, r.date]);
    if (hit(event)) return [event];
    const lead = event.more.find(hit);
    return lead ? [{ ...lead, kind: event.kind, more: [event, ...event.more.filter(r => r !== lead)] }] : [];
  }).sort((a, b) => compare(a, b, desc));
  const withLatest = major && !narrowed && !events.at(-1)?.major;
  const count = recent ? news.length : filtered.length;
  function clearDates() { setFrom(""); setUntil(""); setYear(""); setDates(false); }
  function reset() { clearDates(); setQuery(""); setKind(""); setLimit(UPDATES_PER_PAGE); }
  return (
    <>
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <label className="flex h-10 w-full min-w-0 items-center gap-2 rounded-control border border-line bg-surface px-3 text-ink-4 focus-within:border-accent sm:w-64">
          <IconSearch size={16} className="shrink-0" />
          <input type="search" value={query} onChange={e => { setQuery(e.target.value); setLimit(UPDATES_PER_PAGE); }}
            aria-label={t("在主题内搜索", "Search this topic")}
            placeholder={recent ? t("搜索相关动态", "Search updates") : t("搜索全部历史节点", "Search the full timeline")}
            className="min-w-0 flex-1 bg-transparent text-ui-body-lg text-ink outline-none placeholder:text-ink-4 sm:text-ui-body-sm" />
        </label>
        {recent ? (
          <select className={dateInput} value={kind} aria-label={t("动态类型", "Filter by type")} onChange={e => { setKind(e.target.value); setLimit(UPDATES_PER_PAGE); }}>
            <option value="">{t("所有动态", "All updates")}</option>
            {[...new Set(activity?.events.map(e => e.kind))].map(k => <option key={k} value={k}>{t(kinds[k])}</option>)}
          </select>
        ) : !narrowed && (
          <button type="button" onClick={() => setMajor(!major)} className={`${chip} h-10 ${major ? active : ""}`}>
            {major ? t("展开全部历程", "Full timeline") : t("收起历程", "Show less")}
          </button>
        )}
        <button type="button" aria-expanded={dates} className={`${chip} h-10 gap-1.5 ${dates ? active : ""}`}
          onClick={() => { if (dates) clearDates(); else { setYear(""); setDates(true); } }}>
          <IconCalendar size={15} className="hidden sm:block" />{t("日期范围", "Dates")}
        </button>
        <select className={`${dateInput} ml-auto cursor-pointer hover:border-accent`} value={desc ? "desc" : "asc"}
          aria-label={recent ? t("动态排序", "Sort updates") : t("历程排序", "Sort timeline")}
          onChange={e => setDesc(e.target.value === "desc")}>
          <option value="desc">{t("最新在前", "Newest first")}</option>
          <option value="asc">{t("最早在前", "Oldest first")}</option>
        </select>
      </div>
      {dates && <div className="mt-3 flex flex-wrap gap-2 text-ui-label text-ink-3">
        <label className="flex items-center gap-1">{t("从", "From")}<input type="date" value={from} min={activity?.since} max={activity?.through} className={dateInput} onChange={e => setFrom(e.target.value)} /></label>
        <label className="flex items-center gap-1">{t("到", "To")}<input type="date" value={until} min={activity?.since} max={activity?.through} className={dateInput} onChange={e => setUntil(e.target.value)} /></label>
      </div>}
      <div className="my-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 text-ui-label text-ink-3">
        <span role="status" className="num">
          {recent ? activity && t(`近 30 天 · ${count} 条动态`, `Last 30 days · ${count} updates`)
            : withLatest ? t(`${count - 1} 个关键变化和最新进展`, `${count - 1} ${count === 2 ? "highlight" : "highlights"} and the latest update`)
            : major && !narrowed ? t(`${count} 个关键变化`, `${count} highlights`) : t(`${count} 个节点`, `${count} milestones`)}
          {recent && count > UPDATES_PER_PAGE && <span className="sr-only">{t(`，已显示 ${Math.min(count, limit)} 条`, `, showing ${Math.min(count, limit)}`)}</span>}
          {narrowed && <button type="button" className="ml-3 text-accent hover:underline" onClick={reset}>{t("清除筛选", "Clear filters")}</button>}
        </span>
        {!recent && years.length > 1 && <select className="h-9 rounded-control border border-line bg-surface px-2 text-ui-label text-ink-2 sm:hidden"
          aria-label={t("按年份筛选", "Filter by year")} value={year} onChange={e => { clearDates(); setYear(e.target.value); }}>
          <option value="">{t("全部年份", "All years")}</option>
          {years.map(y => <option key={y}>{y}</option>)}
        </select>}
        {!recent && years.length > 1 && <div role="group" aria-label={t("按年份筛选", "Filter by year")} className="hidden flex-wrap items-center gap-1 sm:flex">
          <span className="mr-1">{t("年份", "Year")}</span>
          {years.map(y => <button key={y} type="button" className={`num rounded-mark px-2 py-1.5 hover:text-accent ${year === y ? active : ""}`}
            aria-pressed={year === y} onClick={() => { clearDates(); setYear(year === y ? "" : y); }}>{y}</button>)}
        </div>}
      </div>
      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[13rem_minmax(0,1fr)]">
        <aside className="sticky top-24 hidden xl:block">
          {!recent && chapters.length > 0 && <nav aria-label={t("发展阶段", "Chapters")} className="mb-5 border-b border-line pb-4">
            <h2 className="mb-2 text-ui-label font-medium text-ink-3">{t("发展阶段", "Chapters")}</h2>
            {chapters.map((stage, i) => <button type="button" key={stage} className="flex w-full gap-2 py-2 text-left text-ui-body-sm leading-relaxed text-ink-2 hover:text-accent"
              onClick={() => {
                const chapter = document.getElementById(`chapter-${i}`);
                chapter?.querySelector("h2")?.focus({ preventScroll: true });
                chapter?.scrollIntoView({ block: "start" });
              }}>
              <span className="num text-ink-4">{num(stages.indexOf(stage))}</span>{stage}
            </button>)}
          </nav>}
          <Related history={history} />
        </aside>
        <div className="card min-w-0 divide-y divide-line-soft px-4 sm:px-7">
          {failed ? <EmptyState title={t("暂时无法加载动态，请重新打开相关动态。", "Could not load updates. Reopen this tab to try again.")} />
            : recent && !activity ? <p className="py-8 text-center text-ink-3" role="status">{t("正在读取相关报道…", "Loading updates…")}</p>
            : recent && !narrowed && !count ? <EmptyState title={t("近 30 天没有其他相关报道", "No other coverage in the last 30 days")} />
            : !valid || !count ? <EmptyState title={!valid ? t("开始日期不能晚于结束日期", "Start date must come first") : t("这个范围没有匹配的记录", "No matching entries")} />
            : recent ? <>
              {news.slice(0, limit).map((r, i) => <article className="scroll-mt-24 py-5" key={r.id}
                ref={limit > UPDATES_PER_PAGE && i === limit - UPDATES_PER_PAGE ? firstAdded : undefined}>
                <div className="flex flex-wrap items-center gap-2 text-ui-label text-ink-3">
                  <time className="num" dateTime={r.date}>{dateLabel(r.date)}</time> · {r.source} <span className={badge}>{t(kinds[r.kind])}</span>
                </div>
                <h3 className="mt-2 text-ui-body-lg font-semibold leading-relaxed text-ink"><Link className="hover:text-accent" to={`/items/${r.id}`}>{r.title}</Link></h3>
                {r.more.length > 0 && <Sources reports={r.more} />}
              </article>)}
              {count > limit && <button type="button" className="w-full py-4 text-ui-body-sm font-medium text-accent" onClick={() => setLimit(limit + UPDATES_PER_PAGE)}>{t("查看更多动态", "Show more")}</button>}
            </> : chapters.map((stage, i) => (
              <section key={stage} id={`chapter-${i}`} className="scroll-mt-24 py-6">
                <h2 tabIndex={-1} className="mb-5 flex items-baseline gap-3 text-ui-heading-sm font-bold leading-snug text-accent">
                  <span className="num text-ui-label font-medium">{num(stages.indexOf(stage))}</span>{stage}
                </h2>
                <ol className="relative before:absolute before:inset-y-2 before:left-0 before:border-l before:border-line sm:before:left-28">
                  {filtered.filter(e => e.stage === stage).map(e => <Milestone event={e} key={e.date + e.title} />)}
                </ol>
              </section>
            ))}
        </div>
        <div className="xl:hidden"><Related history={history} /></div>
      </div>
      <p className="mt-6 text-ui-label leading-relaxed text-ink-4">
        {recent ? t("日期按北京时间显示。同一事件或同一批评测的报道可展开查看。", "Dates use Beijing time. Expand related reports from the same event or review series.")
          : t("日期以原始来源为准。仅能确认年份或月份时，保留原有精度。", "Dates follow the source. Some early records specify only a year or month.")}
      </p>
    </>
  );
}

export function HistoryReader({ history, topic, children }: { history: TopicHistory; topic: TopicPage["topic"]; children: ReactNode }) {
  const card = topic.history!;
  const t = useT();
  const navigate = useNavigate();
  const { hash } = useLocation();
  const [view, changeView] = useState("history");
  const [latestRequest, setLatestRequest] = useState(0);
  // Fragments never reach the server. Read them after hydration, including on Back from page two.
  useEffect(() => {
    const key = hash.slice(1);
    changeView(["latest", "activity", "archive"].includes(key) ? key : "history");
  }, [hash]);
  function setView(next: string) {
    if (next === "latest" && view === "latest") {
      setLatestRequest(n => n + 1);
      return;
    }
    changeView(next);
    void navigate({ hash: next === "history" ? "" : "#" + next }, { replace: true, preventScrollReset: true });
  }
  const last = history.events.at(-1)!;
  const tabs = [["history", t("发展历程", "Timeline")], ["activity", t("相关动态", "Updates")], ["archive", t("精选归档", "Top picks")]];
  return (
    <>
      <header className="pb-5 pt-3 lg:pt-1">
        <div className="flex flex-wrap items-center gap-3">
          {topic.brand && <BrandMark brand={topic.brand} size={34} />}
          <h1 data-page-title="" className="text-ui-title-4 font-bold leading-tight tracking-tight text-ink lg:text-ui-title-6">{card.name}</h1>
          <span className={badge}>{t(typeLabel[card.type])}</span>
        </div>
        <p className="mt-3 max-w-3xl text-ui-body-sm leading-[1.8] text-ink-2 sm:text-ui-body lg:text-ui-body-lg">{history.intro}</p>
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-ui-label text-ink-4">
          <button type="button" className="hover:text-accent" onClick={() => setView("latest")}>{t("最近历史节点", "Latest milestone")} <time className="num text-accent underline decoration-dotted underline-offset-4" dateTime={last.date}>{dateLabel(last.date)}</time></button>
          {topic.latest && <button type="button" className="hover:text-accent" onClick={() => setView("archive")}>{t("最新精选", "Latest pick")} <time className="num text-accent underline decoration-dotted underline-offset-4" dateTime={topic.latest.at}>{dateLabel(beijingDate(topic.latest.at))}</time></button>}
        </div>
      </header>
      <nav className="flex gap-5 border-b border-line sm:gap-8" aria-label={t("阅读方式", "View")}>
        {tabs.map(([key, label]) => {
          const selected = key === (view === "latest" ? "history" : view);
          return <button key={key} type="button" onClick={() => setView(key)} aria-pressed={selected}
            className={`-mb-px flex items-baseline gap-1 border-b-2 pb-3 pt-2 text-ui-body font-semibold transition-colors hover:text-accent sm:text-ui-body-lg ${selected ? "border-accent text-accent" : "border-transparent text-ink-3"}`}>
            {label}{key !== "activity" && <span className="num text-ui-label font-normal">{key === "history" ? history.events.length : topic.total}</span>}
          </button>;
        })}
      </nav>
      {view !== "archive" && <Reading key={view + latestRequest} slug={topic.slug} history={history} recent={view === "activity"} latest={view === "latest"} />}
      <div hidden={view !== "archive"} className="mt-5">{children}</div>
    </>
  );
}
