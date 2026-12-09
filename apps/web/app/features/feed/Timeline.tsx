// The 精选 home's day-grouped feed: a time rail with cards on desktop, rows under grey day bars on phones.
// Keeps its place across back navigation and loads further pages. There is no "new items" prompt:
// readers refresh for the latest head — on phones also by tapping the tab again. The paged lists
// (DayList) share its day header and slot.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigation } from "react-router";
import { Collapse } from "../../components/ui/Presence";
import { ToggleChip } from "../../components/ui/Controls";
import type { TimelineCard, TimelineFilters, TimelineResponse } from "@aihot/contracts/site";
import { FeedItem } from "./FeedItem";
import { IntentLink } from "../../components/ui/IntentLink";
import { IconChevronDown } from "../../components/icons";
import { SITE } from "@aihot/site";
import { RingMark } from "@aihot/site/brand/Logo.tsx";
import { EmptyState } from "../../components/ui/Page";
import { beijingDate, beijingTime, monthDay, monthDayEn } from "@aihot/contracts/time";
import { byBeijingDay, formatCount, weekdayLong, weekdayShort } from "../../lib/format";
import { apiIn, useLocale, useT } from "../../lib/i18n";
import { isCrawlerUserAgent, isHydrated } from "../../lib/hydration";
import { MOTION } from "../../lib/motion";
import { getReadIds, markRead, setUnreadOnly, useReadSet, useUnreadOnly } from "../../lib/local-state";
import { filterParams, listPath } from "../../lib/seo";
import { isReload, readSnapshot, restoreAnchor, saveSnapshot, useSaveOnLeave } from "../../lib/restore";

const AUTO_BATCHES = 3;
// A loaded page's cards rise in one after another, this far apart, the later ones together.
const STAGGER_MS = 30;
const STAGGER_MAX = 8;

interface ListState {
  version: 2;
  cards: TimelineCard[];
  tagTopics?: Record<string, string>;
  nextCursor: string | null;
  dayCounts: Record<string, number>;
  collapsed: string[];
  batches: number;
}

/** What this browser has read, now. */
const readNow = () => new Set(getReadIds());

function fromResponse(r: TimelineResponse): ListState {
  return { version: 2, cards: r.cards, tagTopics: r.tagTopics, nextCursor: r.nextCursor, dayCounts: r.dayCounts, collapsed: [], batches: 1 };
}

/**
 * Sticky day header under the phone bar: a quiet row on desktop, a grey full-width bar on phones. `aside`
 * ends the row; on phones it sits beside the count unless `asideOnPhone` is false (a control: there the
 * whole bar is the fold button).
 */
export function DayHeader({ day, today, count, collapsed, onToggle, aside, asideOnPhone = true }: { day: string; today: string; count: number | null; collapsed?: boolean; onToggle?: () => void; aside?: React.ReactNode; asideOnPhone?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const date = t(monthDay(day, today), monthDayEn(day, today));
  const weekday = weekdayLong(day, locale);
  const short = weekdayShort(day, locale);
  const items = (n: number) => t(<><span className="num">{n}</span> 条</>, <><span className="num">{formatCount(n, "en")}</span> {n === 1 ? "item" : "items"}</>);
  const fold = collapsed ? t(`展开${date}`, `Expand ${date}`) : t(`收起${date}`, `Collapse ${date}`);
  const headingLabel = (
    <>
      {day === today && <span className="lg:hidden">{t("今天", "Today")} </span>}
      <time dateTime={day} className={day === today ? "text-ui-caption-lg font-normal text-ink-4 lg:text-ui-heading-sm lg:font-semibold lg:text-ink" : undefined}>
        {date}
      </time>
    </>
  );
  return (
    <div className="bleed sticky top-[var(--bar-h)] z-20 bg-daybar lg:mx-0 lg:bg-bg lg:px-0">
      <div className={`relative flex items-center gap-2 lg:h-11 lg:gap-3 ${onToggle ? "h-11" : "h-9"}`}>
        {onToggle && (
          <button type="button" onClick={onToggle} aria-expanded={!collapsed} aria-label={fold} className="absolute inset-0 lg:hidden" />
        )}
        <h2 className="flex items-center gap-2 whitespace-nowrap text-ui-body-sm font-bold text-ink lg:text-ui-heading-sm lg:font-semibold lg:leading-6">
          {onToggle ? (
            <button type="button" onClick={onToggle} aria-expanded={!collapsed} className="inline-flex items-center gap-2 text-left">
              {headingLabel}
            </button>
          ) : (
            headingLabel
          )}
        </h2>
        <span className="text-ui-caption-lg text-ink-4 lg:hidden">{short}</span>
        {onToggle && (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={!collapsed}
            aria-label={fold}
            className="hidden size-6 place-items-center justify-self-center rounded-full text-ink-4 transition-colors hover:bg-bg-sunk hover:text-ink lg:grid touch:size-11"
          >
            <IconChevronDown size={14} className={`turn ${collapsed ? "-rotate-90" : ""}`} />
          </button>
        )}
        <span className="hidden text-ui-label text-ink-4 lg:inline">
          {weekday}
          {count !== null && (
            <>
              {" · "}
              {items(count)}
            </>
          )}
        </span>
        <span className="ml-auto flex items-center gap-1 text-ui-caption-lg text-ink-4 lg:hidden">
          {asideOnPhone && aside}
          {count !== null && <span>{items(count)}</span>}
          {onToggle && <IconChevronDown size={15} className={`turn ${collapsed ? "-rotate-90" : ""}`} />}
        </span>
        {aside && <span className="ml-auto hidden text-ui-caption text-ink-4 lg:inline">{aside}</span>}
      </div>
    </div>
  );
}

/**
 * One dated slot: the time, the rail (desktop) and the item. As on the original timeline, the rail is a
 * 1px line from this node's centre to the next one's, so the day reads as one continuous thread.
 */
export function TimelineSlot({ at, children, fresh = false, delay = 0, dataKey }: { at: string; children: React.ReactNode; fresh?: boolean; delay?: number; dataKey?: string }) {
  return (
    <li
      data-card-key={dataKey}
      className={`group/slot bleed touch:has-[a:active]:bg-bg-sunk/70 lg:mx-0 lg:px-0 lg:touch:has-[a:active]:bg-transparent ${fresh ? "animate-fade-up" : ""}`}
      style={fresh ? { animationDelay: `${delay}ms` } : undefined}
    >
      {/* Phones: the row without the rail (the item shows its time); a hairline between rows. */}
      <div className="grid grid-cols-[minmax(0,1fr)] border-b border-line-soft py-3.5 group-last/slot:border-b-0 lg:grid-cols-[64px_22px_minmax(0,1fr)] lg:border-b-0 lg:py-0 lg:pb-3 lg:group-last/slot:pb-0">
        <time dateTime={at} className="mono hidden text-ink-3 lg:block lg:pt-[17px] lg:text-ui-caption-lg lg:font-semibold lg:leading-6">
          {beijingTime(at)}
        </time>
        <span aria-hidden="true" className="relative hidden lg:block">
          <span className="absolute -bottom-[41px] left-[10.5px] top-[29px] w-px bg-line-strong group-last/slot:hidden" />
          <span className="absolute left-[7.5px] top-[25.5px] size-[7px] rounded-full bg-accent shadow-[0_0_0_4px_var(--bg)] transition-transform group-hover/slot:scale-[1.15]" />
        </span>
        {children}
      </div>
    </li>
  );
}

export function Timeline({ initial, filters }: { initial: TimelineResponse; filters: TimelineFilters }) {
  const t = useT();
  const api = apiIn("/timeline", useLocale());
  const location = useLocation();
  const navigation = useNavigation();
  const readSet = useReadSet();
  const unreadOnly = useUnreadOnly();
  const historyKey = location.key;

  // Back navigation (client side): restore synchronously from the snapshot. A full reload restores
  // after hydration so the first client render matches the server HTML.
  const [state, setState] = useState<ListState>(() => {
    if (isHydrated()) {
      const snap = readSnapshot<ListState>(historyKey);
      if (snap?.data.version === 2 && snap.data.cards.length > 0) return snap.data;
    }
    return fromResponse(initial);
  });
  const restoredRef = useRef(false);
  // 只看未读: what had been read when this visit began (see unreadVisible below).
  const [readBefore, setReadBefore] = useState<Set<string> | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [freshKeys, setFreshKeys] = useState<Set<string>>(() => new Set());
  const freshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(freshTimer.current), []);
  const stateRef = useRef(state);
  stateRef.current = state;

  // Filters (i.e. the loader data) changed. A page still loading for the old filters is cancelled, and a
  // response that arrives anyway is dropped (it belongs to another list and cursor). Back or forward to a
  // filter already visited restores what that history entry had loaded and folded; a new one starts over.
  const filterKey = listPath(api, filterParams(filters));
  const lastFilterKey = useRef(filterKey);
  const pageRequest = useRef<AbortController | null>(null);
  useEffect(() => () => pageRequest.current?.abort(), []);
  useLayoutEffect(() => {
    if (lastFilterKey.current !== filterKey) {
      lastFilterKey.current = filterKey;
      pageRequest.current?.abort();
      pageRequest.current = null;
      setLoadingMore(false);
      setLoadError(false);
      const snap = readSnapshot<ListState>(historyKey);
      if (snap?.data.version === 2 && snap.data.cards.length > 0) {
        setState(snap.data);
        restoreAnchor(snap.anchor, snap.scrollY);
      } else {
        setState(fromResponse(initial));
      }
      setReadBefore(readNow());
    }
  }, [filterKey, initial, historyKey]);

  // The same list with new data (the tab tapped again at the top, or the brand tapped): start over from
  // the fresh head. A change of filters is handled above.
  const lastData = useRef({ initial, filterKey });
  useLayoutEffect(() => {
    const prev = lastData.current;
    lastData.current = { initial, filterKey };
    if (prev.initial === initial || prev.filterKey !== filterKey) return;
    pageRequest.current?.abort();
    pageRequest.current = null;
    setLoadingMore(false);
    setLoadError(false);
    setState(fromResponse(initial));
    setReadBefore(readNow());
  }, [initial, filterKey]);

  useLayoutEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    const snap = readSnapshot<ListState>(historyKey);
    if (!isHydrated()) {
      // A full load keeps the server's fresh list when the reader reloaded; after a back/forward
      // that reloaded the document, it restores the saved list and position.
      if (snap?.data.version === 2 && snap.data.cards.length > 0 && !isReload()) {
        setState(snap.data);
        requestAnimationFrame(() => restoreAnchor(snap.anchor, snap.scrollY));
      }
      return;
    }
    if (snap?.data.version === 2 && snap.data.cards.length > 0) restoreAnchor(snap.anchor, snap.scrollY);
  }, [historyKey]);

  // Save the snapshot whenever we leave this history entry.
  useEffect(() => {
    if (navigation.state === "loading" && navigation.location && navigation.location.key !== historyKey) {
      saveSnapshot(historyKey, stateRef.current);
    }
  }, [navigation.state, navigation.location, historyKey]);
  useSaveOnLeave(historyKey, () => stateRef.current);

  const loadMore = useCallback(async () => {
    const s = stateRef.current;
    if (!s.nextCursor || pageRequest.current) return;
    const key = listPath(api, filterParams(filters));
    const controller = new AbortController();
    pageRequest.current = controller;
    const current = () => lastFilterKey.current === key && !controller.signal.aborted;
    setLoadingMore(true);
    setLoadError(false);
    try {
      const res = await fetch(listPath(api, { ...filterParams(filters), cursor: s.nextCursor }), { signal: controller.signal });
      if (res.status === 400) {
        // Cursor no longer fits: start over from the head.
        const head = await fetch(key, { signal: controller.signal });
        if (!head.ok) throw new Error(String(head.status));
        if (current()) setState(fromResponse((await head.json()) as TimelineResponse));
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const page = (await res.json()) as TimelineResponse;
      if (!current()) return;
      setState((prev) => {
        const seen = new Set(prev.cards.map((c) => c.key));
        const added = page.cards.filter((c) => !seen.has(c.key));
        setFreshKeys(new Set(added.map((c) => c.key)));
        // They arrive once: a day folded and opened again, or the unread filter toggled, shows them without replaying it.
        clearTimeout(freshTimer.current);
        freshTimer.current = setTimeout(() => setFreshKeys(new Set()), STAGGER_MS * STAGGER_MAX + MOTION.move + 100);
        return {
          ...prev,
          cards: [...prev.cards, ...added],
          tagTopics: prev.tagTopics || page.tagTopics ? { ...prev.tagTopics, ...page.tagTopics } : undefined,
          nextCursor: page.nextCursor,
          dayCounts: { ...prev.dayCounts, ...page.dayCounts },
          batches: prev.batches + 1,
        };
      });
    } catch {
      if (current()) setLoadError(true);
    } finally {
      if (pageRequest.current === controller) {
        pageRequest.current = null;
        setLoadingMore(false);
      }
    }
  }, [filters]);

  // Auto-load a few batches when the sentinel nears the viewport, then hand over to a button.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !state.nextCursor || state.batches >= AUTO_BATCHES || isCrawlerUserAgent()) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void loadMore();
    }, { rootMargin: "900px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [state.nextCursor, state.batches, loadMore]);

  const today = beijingDate(Date.now());
  // 只看未读 hides cards read in this browser: an ordinary card by its own id, a reading group by any
  // of its selected reports, so a read representative does not hide the unread reports behind it.
  // A group kept that way is not drawn as read; its expansion marks which reports are unread.
  // What it hides is what had been read when the list opened (or was refreshed, or the filter turned on): a card
  // read on this visit stays where it is, drawn as read, so opening one (in this tab or a new one) does not pull
  // the list from under the reader. Coming back to the list is a new visit: the report just read is gone.
  useEffect(() => setReadBefore(readNow()), []);
  const hidden = readBefore ?? readSet;
  const unreadVisible = useCallback(
    (card: TimelineCard) => !hidden.has(card.item.id) || (card.group?.memberIds?.some((id) => !hidden.has(id)) ?? false),
    [hidden],
  );
  const unreadMember = (card: TimelineCard) => card.group?.memberIds?.some((id) => !readSet.has(id)) ?? false;
  const days = useMemo(
    () => byBeijingDay(unreadOnly ? state.cards.filter(unreadVisible) : state.cards, (c) => c.anchorAt),
    [state.cards, unreadOnly, unreadVisible],
  );

  const visibleCount = useMemo(() => days.reduce((n, d) => n + d.entries.length, 0), [days]);
  // With the filter on, a page whose cards are all read would show nothing: keep paging until
  // something is visible. It stops at the list's own automatic bound and leaves the rest to the
  // button, so loading keeps a clear edge and a manual way to continue.
  useEffect(() => {
    if (!unreadOnly || visibleCount > 0 || loadingMore || loadError) return;
    if (!state.nextCursor || state.batches >= AUTO_BATCHES) return;
    void loadMore();
  }, [unreadOnly, visibleCount, loadingMore, loadError, state.nextCursor, state.batches, loadMore]);

  // With 只看未读 on and cards on show, one press of 加载更多 keeps loading until something unread shows up or the
  // list ends (a few pages at most), so a press over pages that were all read is never answered by nothing. With
  // none on show, the list says the pages were all read and each press loads one more.
  const chase = useRef<{ from: number; left: number } | null>(null);
  const pressMore = () => {
    chase.current = unreadOnly && visibleCount > 0 ? { from: visibleCount, left: 4 } : null;
    void loadMore();
  };
  useEffect(() => {
    const c = chase.current;
    if (!c || loadingMore) return;
    if (loadError || !state.nextCursor || visibleCount > c.from || c.left <= 0) {
      chase.current = null;
      return;
    }
    c.left -= 1;
    void loadMore();
  }, [visibleCount, loadingMore, loadError, state.nextCursor, loadMore]);

  const toggleDay = (day: string) => {
    // Folded from inside (its date bar stuck at the top), the day is first brought back to its start, so the bar
    // stays where the reader pressed it and the days after rise to meet it.
    if (!stateRef.current.collapsed.includes(day)) {
      const section = document.querySelector<HTMLElement>(`section[aria-label="${day}"]`);
      const bar = section?.firstElementChild;
      if (section && bar instanceof HTMLElement) {
        const top = section.getBoundingClientRect().top;
        const stuck = bar.getBoundingClientRect().top;
        if (top < stuck - 1) window.scrollTo({ top: window.scrollY + top - stuck, behavior: "instant" });
      }
    }
    setState((s) => ({ ...s, collapsed: s.collapsed.includes(day) ? s.collapsed.filter((d) => d !== day) : [...s.collapsed, day] }));
  };

  let order = 0;
  const unreadToggle = (
    <ToggleChip on={unreadOnly} onToggle={() => { if (!unreadOnly) setReadBefore(readNow()); setUnreadOnly(!unreadOnly); }}>
      {t("只看未读", "Unread only")}
    </ToggleChip>
  );
  // Another category or tag on the way: the list it replaces dims until the new one is in, if it takes a moment
  // (a switch that lands at once does not flash).
  const switching = navigation.state === "loading" && !!navigation.location && navigation.location.pathname === location.pathname && navigation.location.search !== location.search;
  return (
    <div className={`relative transition-opacity ${switching ? "opacity-55 delay-150" : ""}`}>
      {/* Desktop puts it on the first date row; phones, and a list the filter left empty, keep its own row. */}
      <div className={`mb-2 flex justify-end ${days.length ? "lg:hidden" : ""}`}>{unreadToggle}</div>

      {days.length === 0 && !loadingMore && (
        <div className="lg:card">
          {unreadOnly ? (
            state.nextCursor ? (
              <EmptyState title={t("这批精选都读过了", "You've read all of these")}>
                {loadError
                  ? t("加载更早内容失败，点下方重试按钮继续查看。", "Couldn't load older picks. Try again below.")
                  : t("点下方“加载更多”，继续看更早的未读精选。", "Use “Load more” below for older unread picks.")}
              </EmptyState>
            ) : (
              <EmptyState title={t("没有未读的精选内容", "No unread top picks")}>{t("关掉「只看未读」可以看到全部内容。", "Turn off “Unread only” to see everything.")}</EmptyState>
            )
          ) : (
            <EmptyState title={t("这个筛选下还没有精选内容", "No top picks match this filter yet")}>{t("换个类别看看，或者去全部动态里找找。", `Try another category, or browse All ${SITE.subject} News.`)}</EmptyState>
          )}
        </div>
      )}

      {days.map(({ day, entries: cards }, dayIndex) => {
        const collapsed = state.collapsed.includes(day);
        // The server counts whole days; with the filter on, only the visible cards count.
        const count = unreadOnly ? cards.length : (state.dayCounts[day] ?? cards.length);
        return (
          <section key={day} aria-label={day} className="lg:mb-1">
            <DayHeader day={day} today={today} count={count} collapsed={collapsed} onToggle={() => toggleDay(day)} aside={dayIndex === 0 ? unreadToggle : undefined} asideOnPhone={false} />
            <Collapse open={!collapsed}>
                <ol className="lg:pt-1">
                  {cards.map((c) => {
                    const fresh = freshKeys.has(c.key);
                    const delay = fresh ? Math.min(order++, STAGGER_MAX) * STAGGER_MS : 0;
                    return (
                      <TimelineSlot key={c.key} dataKey={c.key} at={c.anchorAt} fresh={fresh} delay={delay}>
                        <FeedItem item={c.item} group={c.group} developments={c.developments} filters={filters} tagTopics={state.tagTopics} read={readSet.has(c.item.id) && !(unreadOnly && unreadMember(c))} onOpen={markRead} at={c.anchorAt} />
                      </TimelineSlot>
                    );
                  })}
                </ol>
            </Collapse>
          </section>
        );
      })}

      <div ref={sentinel} aria-hidden="true" />
      <FeedEnd loading={loadingMore} error={loadError} hasMore={!!state.nextCursor} manual={state.batches >= AUTO_BATCHES} empty={visibleCount === 0} onMore={pressMore} />
    </div>
  );
}

/** The foot of a paged list: loading, retry, "加载更多" after a few automatic pages, or the end, plus crawlable archive links. */
function FeedEnd({ loading, error, hasMore, manual, empty, onMore }: { loading: boolean; error: boolean; hasMore: boolean; manual: boolean; empty: boolean; onMore: () => void }) {
  const t = useT();
  return (
    // One height for every state, so the page does not move as the foot turns from loading to the button or the end.
    <div className="flex min-h-[84px] flex-col items-center justify-center gap-3 py-3">
      {loading ? (
        <span className="anim-fade-in inline-flex items-center gap-2 text-ui-caption-lg text-ink-4">
          <RingMark className="size-4 text-accent" spinning /> {t("加载中…", "Loading…")}
        </span>
      ) : error ? (
        <button type="button" onClick={onMore} className="anim-fade-in press h-11 rounded-full border border-hot/30 px-4 text-ui-label text-hot hover:bg-hot-soft lg:h-9 touch:h-11">
          {t("加载失败，重试", "Couldn't load. Retry")}
        </button>
      ) : hasMore ? (
        manual && (
          <button type="button" onClick={onMore} className="anim-fade-in press h-11 rounded-full border border-line-strong bg-surface px-5 text-ui-label font-medium text-ink-2 hover:border-ink-4 hover:text-ink lg:h-9 touch:h-11">
            {t("加载更多", "Load more")}
          </button>
        )
      ) : (
        !empty && <span className="text-ui-caption text-ink-4">{t("已经到底了", "That's everything")}</span>
      )}
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-ui-caption-lg text-ink-4">
        <IntentLink viewTransition to="/stories" className="transition-colors hover:text-accent">
          {t("浏览全部事件档案 →", "Browse stories archive →")}
        </IntentLink>
        <span aria-hidden="true" className="text-line-strong">·</span>
        <IntentLink viewTransition to="/daily/archive" className="transition-colors hover:text-accent">
          {t("历史日报存档 →", "Daily reports archive →")}
        </IntentLink>
      </div>
    </div>
  );
}
