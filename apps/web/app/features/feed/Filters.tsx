// Feed filters: the channel and category choice (a row of tabs on desktop, a sheet behind the bar's filter
// button on phones), the phone bar of 精选 and 全部, and search.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Form, useLocation, useNavigation, useSearchParams } from "react-router";
import { CATEGORY_KEYS, categoryLabel, channelLabel, displayTagIn, type CategoryKey, type ChannelKey } from "@aihot/contracts/taxonomy";
import { POOL_FIELDS } from "@aihot/contracts/pool-filters";
import { ITEM_COPY, SITE } from "@aihot/site";
import { IconChevronLeft, IconChevronRight, IconClose, IconFilter, IconSearch } from "../../components/icons";
import { PoolFilterForm, PoolFilterSummary, appliedPoolFilters, choiceLabels } from "./PoolFilters";
import { Presence } from "../../components/ui/Presence";
import { PillTabs } from "../../components/ui/Tabs";
import { ChoiceTick, Sheet, sheetChoice } from "../../components/ui/Sheet";
import { Wordmark } from "@aihot/site/brand/Logo.tsx";
import { BarButton, PhoneBar } from "../../components/shell/PhoneBar";
import { openSearch } from "../search/SearchOverlay";
import { feedListPath } from "../../lib/seo";
import { Link, useNavigate } from "../../lib/link";
import { localizePath, pagePath, useLocale, useT, type Locale } from "../../lib/i18n";

export { PoolFilterButton, PoolFilterSummary } from "./PoolFilters";

/**
 * The feed's quick filter (精选 and 全部动态 alike): none, 一手, or a category. One choice at a time: picking
 * 一手 clears the category and picking a category clears 一手. Older 资讯 / X links still filter; the
 * choice then shows as none.
 */
function filterOptions(base: string, params: URLSearchParams, noneLabel: string, locale: Locale) {
  const option = (key: string, label: string, patch: Partial<Record<"category" | "channel", string | null>>) => {
    const to = feedListPath(base, params, patch);
    // Filtered feed views are noindex; keep crawler focus on the unfiltered list.
    return { key, label, to, rel: to.includes("?") ? "nofollow" : undefined };
  };
  return [
    option("all", noneLabel, { category: null, channel: null }),
    option("firstParty", channelLabel("firstParty", locale), { category: null, channel: "firstParty" }),
    ...CATEGORY_KEYS.map((k) => option(k, categoryLabel(k, locale), { category: k, channel: null })),
  ];
}

function filterKey(category: CategoryKey | null, channel: ChannelKey): string {
  return channel === "firstParty" ? "firstParty" : (category ?? "all");
}

/** Desktop: the filter as a row of tabs beside the search field. */
export function CategoryTabs({ base, category, channel = "all", layoutId, className = "" }: { base: string; category: CategoryKey | null; channel?: ChannelKey; layoutId: string; className?: string }) {
  const [params] = useSearchParams();
  const t = useT();
  const items = filterOptions(base, params, t("全部", "All"), useLocale()).map((o) => ({ ...o, prefetchOnPress: true }));
  return <PillTabs items={items} active={filterKey(category, channel)} layoutId={layoutId} label={t("筛选", "Filter")} className={className} />;
}

/**
 * The phone bar of 精选 and 全部: the brand, the 精选 | 全部 switch (a filter in use carries over), and
 * buttons for the filter sheet and search.
 */
export function FeedBar({ base, category, channel }: { base: "/" | "/all"; category: CategoryKey | null; channel: ChannelKey }) {
  const [params] = useSearchParams();
  const t = useT();
  const scope = (to: string) => {
    const href = feedListPath(to, params, { q: null, tab: null, ...(base === "/" ? { fields: null, minScore: null } : {}) });
    return { to: href, rel: href.includes("?") ? "nofollow" : undefined };
  };
  return (
    <>
      <PhoneBar
        leading={
          <Link to="/" aria-label={t(`${SITE.name} 首页`, `${SITE.name} home`)} className="flex h-11 items-center pl-2.5 pr-2 text-ink max-[319px]:hidden">
            <Wordmark size={17} />
          </Link>
        }
        center={
          <PillTabs
            size="sm"
            layoutId="feed-scope"
            label={t("看精选或全部", "Top Picks or All")}
            active={base === "/" ? "featured" : "all"}
            items={[
              { key: "featured", label: t("精选", "Top Picks"), ...scope("/"), resetScroll: true, prefetchOnPress: true },
              { key: "all", label: t("全部", "All"), ...scope("/all"), resetScroll: true, prefetchOnPress: true },
            ]}
          />
        }
        actions={
          <>
            <FilterButton base={base} category={category} channel={channel} />
            <SearchButton />
          </>
        }
      />
    </>
  );
}

/** Phones: the bar's filter button and its sheet (the feed bars, and a search's results bar). */
export function FilterButton({ base, category, channel }: { base: string; category: CategoryKey | null; channel: ChannelKey }) {
  const t = useT();
  const { key } = useLocation();
  const [params] = useSearchParams();
  const [sheet, setSheet] = useState(false);
  useEffect(() => setSheet(false), [key]);
  const filtered = filterKey(category, channel) !== "all" || (base === "/all" && !!appliedPoolFilters(params));
  return (
    <>
      <BarButton label={filtered ? t("筛选（已选）", "Filter (on)") : t("筛选", "Filter")} on={filtered} aria-haspopup="dialog" aria-expanded={sheet} onClick={() => setSheet(true)}>
        <IconFilter size={21} />
        {filtered && <span aria-hidden="true" className="absolute right-[9px] top-[9px] size-[7px] rounded-full bg-accent ring-2 ring-bg" />}
      </BarButton>
      <FilterSheet open={sheet} onClose={() => setSheet(false)} base={base} active={filterKey(category, channel)} />
    </>
  );
}

/** Phones: the filter as a sheet of options, the one in use ticked; choosing one applies it. */
function FilterSheet({ open, onClose, base, active }: { open: boolean; onClose: () => void; base: string; active: string }) {
  const [params] = useSearchParams();
  const t = useT();
  const locale = useLocale();
  const [screen, setScreen] = useState<"fields" | "quick" | null>(null);
  const editing = screen === "fields";
  const step = useRef<HTMLButtonElement>(null);
  const advanced = base === "/all" && (POOL_FIELDS.length > 0 || ITEM_COPY.showScore);
  const applied = advanced ? appliedPoolFilters(params) : null;
  const label = !ITEM_COPY.showScore ? t("技术方向", "Tech fields") : POOL_FIELDS.length
    ? t("技术方向与评分", "Tech fields and score") : t("最低 AI 评分", "Minimum AI score");
  // The sheet keeps its focus trap and opener while changing screens. Focus the back button
  // when entering, and the row that opened the editor when returning to quick filters.
  useLayoutEffect(() => {
    if (!open) setScreen(null);
    else if (screen) step.current?.focus();
  }, [screen, open]);

  return (
    <Sheet open={open} onClose={onClose} title={editing ? (
      <span className="flex items-center gap-1">
        <button ref={step} type="button" aria-label={t("返回筛选", "Back to filters")} onClick={() => setScreen("quick")}
          className="-ml-3 grid size-11 place-items-center rounded-full text-accent active:bg-bg-sunk">
          <IconChevronLeft size={22} />
        </button>
        {label}
      </span>
    ) : t("筛选", "Filter")}>
      {editing ? <PoolFilterForm onClose={onClose} /> : (
        <ul className="mx-4 divide-y divide-line-soft">
          {advanced && (
            <li>
              <button ref={step} type="button" onClick={() => setScreen("fields")} className={`-mx-2 flex min-h-12 w-[calc(100%+16px)] items-center gap-2 rounded-tile px-2 text-left text-ui-body-lg active:bg-bg-sunk ${applied ? "text-accent" : "text-ink"}`}>
                <span className="shrink-0">{label}</span>
                <span className="ml-auto truncate text-ui-caption-lg">{applied && choiceLabels(applied, locale).summary}</span>
                <IconChevronRight className="shrink-0 text-ink-4" size={17} />
              </button>
            </li>
          )}
          {filterOptions(base, params, t("不限", "Any"), locale).map((o) => {
            const on = o.key === active;
            return (
              <li key={o.key}>
                <Link
                  to={o.to}
                  rel={o.rel}
                  // The choice in use only closes the sheet: following it again would reload the list and lose the place.
                  onClick={(e) => {
                    if (on) e.preventDefault();
                    onClose();
                  }}
                  aria-current={on ? "true" : undefined}
                  className={`-mx-2 rounded-tile px-2 ${sheetChoice(on)}`}
                >
                  {o.label}
                  {on && <ChoiceTick />}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Sheet>
  );
}

/** Phones: the filter and tag in use as chips under the bar; each one clears itself when tapped. */
export function ActiveFilters({ base, category, channel, tag }: { base: string; category: CategoryKey | null; channel: ChannelKey; tag: string | null }) {
  const [params] = useSearchParams();
  const t = useT();
  const locale = useLocale();
  const label = channel === "firstParty" ? channelLabel("firstParty", locale) : category ? categoryLabel(category, locale) : null;
  const shownTag = tag ? displayTagIn(tag, locale) : null;
  const extra = base === "/all" && appliedPoolFilters(params);
  if (!label && !tag && !extra) return null;
  const chip = "inline-flex min-h-11 max-w-full items-center gap-1 rounded-full bg-accent-soft pl-3 pr-2 text-ui-label font-medium text-accent transition-opacity active:opacity-60";
  const clearFilter = feedListPath(base, params, { category: null, channel: null });
  const clearTag = feedListPath(base, params, { tag: null });
  return (
    <div className={`flex pb-3 pt-1 lg:hidden ${extra ? "scrollbar-none items-center gap-1.5 overflow-x-auto [&>a]:shrink-0" : "flex-wrap gap-2"}`}>
      {extra && <PoolFilterSummary phone />}
      {label && (
        <Link to={clearFilter} rel={clearFilter.includes("?") ? "nofollow" : undefined} aria-label={t(`取消筛选：${label}`, `Clear filter: ${label}`)} className={chip}>
          {t(<>只看{label}</>, <>{label} only</>)}
          <IconClose size={14} strokeWidth={2} />
        </Link>
      )}
      {tag && (
        <Link to={clearTag} rel={clearTag.includes("?") ? "nofollow" : undefined} aria-label={shownTag ? t(`取消标签：${shownTag}`, `Clear tag: ${shownTag}`) : t("取消标签筛选", "Clear tag filter")} className={chip}>
          <span className="truncate">{shownTag ? `#${shownTag}` : t("标签筛选", "Tag filter")}</span>
          <IconClose size={14} strokeWidth={2} className="shrink-0" />
        </Link>
      )}
    </div>
  );
}

/** Desktop: beside a tag list's title (#标签), the way back to the list without it (phones have the chip above). */
export function TagClear({ base, tag }: { base: string; tag: string }) {
  const [params] = useSearchParams();
  const t = useT();
  const shown = displayTagIn(tag, useLocale());
  const to = feedListPath(base, params, { tag: null });
  return (
    <Link to={to} rel={to.includes("?") ? "nofollow" : undefined} aria-label={shown ? t(`取消标签：${shown}`, `Clear tag: ${shown}`) : t("取消标签筛选", "Clear tag filter")} title={t("取消标签", "Clear tag")} className="hidden size-8 place-items-center rounded-full text-ink-4 transition-colors hover:bg-bg-sunk hover:text-ink lg:grid touch:size-11">
      <IconClose size={16} />
    </Link>
  );
}

/** Phones: the magnifier in a bar; the search opens over the page with the keyboard up. */
function SearchButton() {
  const t = useT();
  return (
    <BarButton label={t("搜索", "Search")} onClick={(event) => openSearch("", event.currentTarget)}>
      <IconSearch size={21} />
    </BarButton>
  );
}

function useSlashFocus(ref: React.RefObject<HTMLInputElement | null>) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest('[role="dialog"]')) return;
      if (e.key === "/" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || (e.target as HTMLElement)?.isContentEditable)) {
        e.preventDefault();
        ref.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ref]);
}

/** Desktop search field (GET /all?q=…): at the end of the filter row as the same grey track, at the height of md tabs, with a "/" hint. */
export function SearchField({ defaultValue = "", keep = {} }: { defaultValue?: string; keep?: Record<string, string | null> }) {
  const [value, setValue] = useState(defaultValue);
  const navigation = useNavigation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const t = useT();
  const locale = useLocale();
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => setValue(defaultValue), [defaultValue]);
  useSlashFocus(inputRef);
  const searching = navigation.state === "loading" && !!navigation.location && pagePath(navigation.location.pathname) === "/all" && !!new URLSearchParams(navigation.location.search).get("q");
  const hidden = Object.entries(keep).map(([k, v]) => (v ? <input key={k} type="hidden" name={k} value={v} /> : null));

  return (
    <Form
      method="get"
      action={localizePath("/all", locale)}
      role="search"
      // An empty field searches nothing: from a list it stays put; on a search's results it leaves the search,
      // keeping the list's filter.
      onSubmit={(e) => {
        if (value.trim()) return;
        e.preventDefault();
        if (defaultValue) navigate(feedListPath("/all", params, { q: null, tab: null }));
      }}
      className="group relative w-full shrink-0 lg:w-60"
    >
      {hidden}
      <label htmlFor="site-search" className="sr-only">
        {t("搜索标题和摘要", "Search titles and summaries")}
      </label>
      <IconSearch size={16} className={`pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 transition-colors ${searching ? "text-accent" : "text-ink-4 group-focus-within:text-ink-3"}`} />
      <input
        ref={inputRef}
        id="site-search"
        name="q"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={t("搜索标题、摘要…", "Search titles, summaries…")}
        maxLength={200}
        autoComplete="off"
        className="h-[42px] w-full rounded-full bg-well pl-10 pr-10 text-ui-body-lg text-ink outline-none ring-1 ring-inset ring-line-soft transition-[background-color,box-shadow] placeholder:text-ink-4 hover:ring-line-strong focus:bg-surface focus:shadow-[0_0_0_3px_var(--accent-soft)] focus:ring-accent sm:text-ui-body-sm"
      />
      {/* The clear button and the shortcut hint take turns in one place, one fading out as the other fades in. */}
      <Presence show={!!value} motion="fade">
        <span className="absolute right-3 top-1/2 grid -translate-y-1/2">
          <button
            type="button"
            aria-label={t("清空", "Clear")}
            onClick={() => {
              setValue("");
              inputRef.current?.focus();
            }}
            className="relative grid size-6 place-items-center rounded-full text-ink-4 transition-colors before:absolute before:-inset-[10px] before:content-[''] hover:bg-bg-sunk hover:text-ink"
          >
            <IconClose size={13} />
          </button>
        </span>
      </Presence>
      <Presence show={!value} motion="fade">
        <kbd className="mono pointer-events-none absolute right-4 top-1/2 hidden -translate-y-1/2 rounded-mark border border-line-strong bg-surface px-1.5 text-ui-micro-8 leading-4 text-ink-4 lg:block">/</kbd>
      </Presence>
    </Form>
  );
}
