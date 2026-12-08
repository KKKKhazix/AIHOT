// What folds under a card: the event's other developments of the day, and the other reports of the news
// the card stands for. Desktop expands each inline; phones use one sheet for both.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router";
import { Collapse } from "../../components/ui/Presence";
import { Sheet } from "../../components/ui/Sheet";
import type { GroupInfo, GroupReport, GroupReportsResponse, TimelineFilters } from "@aihot/contracts/site";
import { IconArrowUpRight, IconChevronDown, IconChevronRight } from "../../components/icons";
import { beijingTime } from "@aihot/contracts/time";
import { monthDayTime } from "../../lib/format";
import { useReadSet } from "../../lib/local-state";
import { readTone } from "./parts";
import { isReload } from "../../lib/restore";
import { listPath, filterParams } from "../../lib/seo";
import { sessionCache } from "../../lib/session-cache";
import { Link } from "../../lib/link";
import { apiIn, useLocale, useT, type Locale, type Translate } from "../../lib/i18n";

/** The reports of the card's fact and of the event's facts folded with it. */
const reportsUrl = (group: GroupInfo, filters: TimelineFilters | undefined, locale: Locale) =>
  listPath(apiIn(`/groups/${encodeURIComponent(group.factId)}/reports`, locale), { ...(filters ? filterParams(filters) : {}), also: group.alsoFactIds?.join(",") });

const labelOf = (group: GroupInfo, t: Translate) => {
  const others = group.additionalSourceCount;
  return others > 0
    ? t(`另外 ${others} 家也报道了`, `Also covered by ${others} other ${others === 1 ? "source" : "sources"}`)
    : t(`${group.reportCount} 篇报道`, `${group.reportCount} ${group.reportCount === 1 ? "report" : "reports"}`);
};

const developmentsLabel = (count: number, t: Translate) => t(`${count} 条进展`, `${count} ${count === 1 ? "update" : "updates"}`);

/** A card names its other reports once its fact has any. */
export const showsSources = (group: GroupInfo | null | undefined): group is GroupInfo => !!group && (group.additionalSourceCount > 0 || group.reportCount > 1);

// What was left open in each history entry, with what it showed (null: still loading): back from an
// item finds it open again. In memory for back within the app; in session storage for a page the
// browser reloaded on back/forward.
const openGroups = sessionCache<{ savedAt: number; groups: Record<string, GroupReport[] | null> }>("aihot:open-groups:", 30 * 60 * 1000);

/** Keeps what an open group shows for its history entry; `undefined` forgets a closed one. */
function remember(entry: string, key: string, reports: GroupReport[] | null | undefined) {
  const groups = openGroups.peek(entry)?.groups;
  // Most groups are never opened: nothing to read or write for them.
  if (reports === undefined && !(groups && key in groups)) return;
  const next = { ...(groups ?? openGroups.read(entry)?.groups) };
  if (reports === undefined) delete next[key];
  else next[key] = reports;
  openGroups.set(entry, { savedAt: Date.now(), groups: next });
}

/**
 * A fact's reports under the list's filters, read by `load`. Read `again` (on return), the rows shown stay
 * until the new ones arrive, and a group with no reports left shows none. A card without a group has none to read.
 */
function useReports(url: string | null, saved: GroupReport[] | null = null) {
  const [state, setState] = useState({ url, reports: saved, loading: false, error: false });
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [url]);
  const current = state.url === url ? state : { url, reports: null, loading: false, error: false };
  const load = async (again = false) => {
    if (!url) return;
    request.current?.abort();
    const controller = (request.current = new AbortController());
    setState((s) => ({ url, reports: s.url === url ? s.reports : null, loading: true, error: false }));
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok && !(again && res.status === 404)) throw new Error(String(res.status));
      const reports = res.ok ? ((await res.json()) as GroupReportsResponse).reports : [];
      if (!controller.signal.aborted) setState({ url, reports, loading: false, error: false });
    } catch {
      if (!controller.signal.aborted) setState((s) => ({ ...s, loading: false, error: !s.reports }));
    }
  };
  const restore = (reports: GroupReport[] | null) => setState({ url, reports, loading: false, error: false });
  return { ...current, load, restore };
}

function Toggle({ open, onToggle, children }: { open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onToggle();
      }}
      className={`relative z-10 inline-flex items-center gap-0.5 transition-colors hover:text-accent text-ui-caption-lg ${open ? "text-accent" : "text-ink-4"}`}
    >
      {children}
      <IconChevronDown size={13} className={`turn ${open ? "rotate-180" : ""}`} />
    </button>
  );
}

/** Under the line of toggles, whichever it belongs to. `keep`: its links stay in the page while it is folded. */
function Panel({ open, keep = false, children }: { open: boolean; keep?: boolean; children: ReactNode }) {
  return (
    <Collapse open={open} keep={keep} className="relative z-10 order-last w-full">
      <div className="mt-2 rounded-control bg-well px-3 py-2">{children}</div>
    </Collapse>
  );
}

/**
 * While the reports load, placeholder rows of the same height as the rows they stand for, as many as there are
 * (up to six), so the panel opens to about its final size and the reports land in place.
 */
function LoadState({ loading, error, onRetry, empty, rows, tall = false }: { loading: boolean; error: boolean; onRetry: () => void; empty: boolean; rows: number; tall?: boolean }) {
  const t = useT();
  const n = Array.from({ length: Math.max(1, Math.min(6, rows)) }, (_, i) => i);
  if (loading && empty) {
    return tall ? (
      <ul aria-hidden="true" className="divide-y divide-line-soft">
        {n.map((i) => (
          <li key={i} className="py-3">
            <span className="skeleton block w-28 text-ui-caption-lg">&nbsp;</span>
            <span className="skeleton mt-1.5 block text-ui-body leading-[1.3]">&nbsp;</span>
            <span className="skeleton mt-1 block w-2/3 text-ui-body leading-[1.3]">&nbsp;</span>
          </li>
        ))}
      </ul>
    ) : (
      <ul aria-hidden="true">
        {n.map((i) => (
          <li key={i} className="flex items-baseline gap-2 py-1.5 text-ui-label">
            <span className="skeleton w-[108px] shrink-0">&nbsp;</span>
            <span className="skeleton min-w-0 flex-1">&nbsp;</span>
          </li>
        ))}
      </ul>
    );
  }
  if (error) return <button type="button" onClick={onRetry} className="min-h-11 py-1 text-ui-caption-lg text-hot lg:min-h-0 touch:min-h-11">{t("加载失败，重试", "Couldn't load. Retry")}</button>;
  return null;
}

/** "N 条进展": the event's other developments of the day, each at the time it was first reported. */
function Developments({ developments, parentId }: { developments: GroupReport[]; parentId: string }) {
  const entry = useLocation().key;
  const key = `developments|${parentId}`;
  const [open, setOpen] = useState(() => openGroups.peek(entry)?.groups[key] !== undefined);
  // After the browser reloaded the page on back/forward, what was open comes back open (see GroupSources).
  useEffect(() => {
    if (openGroups.peek(entry)?.groups[key] === undefined && !isReload() && openGroups.read(entry)?.groups[key] !== undefined) setOpen(true);
  }, [entry, key]);
  useEffect(() => {
    remember(entry, key, open ? [] : undefined);
  }, [entry, key, open]);
  const read = useReadSet();
  const t = useT();
  return (
    <>
      <Toggle open={open} onToggle={() => setOpen(!open)}>{developmentsLabel(developments.length, t)}</Toggle>
      {/* These reports have no card of their own on the list: folded, their links are still what a crawler follows from it. */}
      <Panel open={open} keep>
        <ul>
          {developments.map((d) => (
            <li key={d.id} className="flex items-baseline gap-3 py-[5px] text-ui-label">
              <time dateTime={d.timelineAt} className="mono w-[38px] shrink-0 text-ui-caption-lg text-ink-4">{beijingTime(d.timelineAt)}</time>
              <Link viewTransition to={`/items/${d.id}`} className={`min-w-0 flex-1 truncate transition-colors hover:text-accent ${readTone(read.has(d.id), "text-ink-2")}`}>
                {d.title}
              </Link>
              <span className="max-w-[40%] shrink-0 truncate text-ui-caption-lg text-ink-4">{d.source.name}</span>
            </li>
          ))}
        </ul>
      </Panel>
    </>
  );
}

/** "另外 N 家也报道了": the other reports of the news the card stands for, behind a toggle. `listed`: reports the card already names. */
function Sources({ group, listed, filters, parentId }: { group: GroupInfo; listed: ReadonlySet<string>; filters?: TimelineFilters; parentId: string }) {
  const entry = useLocation().key;
  const key = `${group.factId}|${parentId}`;
  const saved = openGroups.peek(entry)?.groups[key];
  const [open, setOpen] = useState(saved !== undefined);
  const url = reportsUrl(group, filters, useLocale());
  const reports = useReports(url, saved);
  // The list refreshed under an open panel and the row now folds other facts: their reports are another
  // address, which nothing has read yet.
  const lastUrl = useRef(url);
  useEffect(() => {
    if (lastUrl.current === url) return;
    lastUrl.current = url;
    if (open) void reports.load();
  }, [url]);
  // Back in this history entry, an open group comes back open and is read once more; so after the browser
  // reloaded the page on back/forward (never on a reader's reload, which asks for a fresh list).
  useEffect(() => {
    const inMemory = openGroups.peek(entry)?.groups[key];
    const restored = inMemory !== undefined ? inMemory : isReload() ? undefined : openGroups.read(entry)?.groups[key];
    if (restored === undefined) return;
    if (inMemory === undefined) {
      setOpen(true);
      reports.restore(restored);
    }
    void reports.load(true);
  }, [entry, key]);
  useEffect(() => {
    remember(entry, key, open ? reports.reports : undefined);
  }, [entry, key, open, reports.reports]);
  const others = (reports.reports ?? []).filter((r) => r.id !== parentId && !listed.has(r.id));
  const read = useReadSet();
  const t = useT();
  return (
    <>
      <Toggle
        open={open}
        onToggle={() => {
          setOpen(!open);
          if (!open && !reports.reports && !reports.loading) void reports.load();
        }}
      >
        {labelOf(group, t)}
      </Toggle>
      <Panel open={open}>
        <ul className="divide-y divide-line-soft">
          {others.map((r) => (
            <li key={r.id} className="anim-fade-in flex items-baseline gap-2 py-1.5 text-ui-label">
              <span className="w-[108px] shrink-0 truncate text-ink-4">{r.source.name}</span>
              <Link viewTransition to={`/items/${r.id}`} className={`min-w-0 flex-1 truncate transition-colors hover:text-accent ${readTone(read.has(r.id), "text-ink-2")}`}>
                {r.title}
              </Link>
              <a href={r.originalUrl} target="_blank" rel="noopener noreferrer" aria-label={t("打开原文", "Open original")} className="shrink-0 text-ink-4 transition-colors hover:text-accent">
                <IconArrowUpRight size={13} />
              </a>
            </li>
          ))}
        </ul>
        <LoadState loading={reports.loading} error={reports.error} empty={others.length === 0} onRetry={() => reports.load()} rows={group.additionalSourceCount} />
      </Panel>
    </>
  );
}

/** Desktop: one quiet line of toggles under the card's text, and under it the panel of whichever is open. */
export function GroupSources({ group, developments, filters, parentId }: { group?: GroupInfo | null; developments?: GroupReport[]; filters?: TimelineFilters; parentId: string }) {
  // The developments are listed by name: the other reports do not repeat them.
  const listed = useMemo(() => new Set(developments?.map((d) => d.id)), [developments]);
  return (
    <div className="flex flex-wrap items-center gap-x-[18px]">
      {!!developments?.length && <Developments developments={developments} parentId={parentId} />}
      {showsSources(group) && <Sources group={group} listed={listed} filters={filters} parentId={parentId} />}
    </div>
  );
}

/** Phones: the same developments and other reports as the desktop expansions, in one sheet. */
export function GroupButton({ group, developments, filters, parentId }: { group?: GroupInfo | null; developments?: GroupReport[]; filters?: TimelineFilters; parentId: string }) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const t = useT();
  const sources = showsSources(group) ? group : null;
  const label = [developments?.length ? developmentsLabel(developments.length, t) : null, sources ? labelOf(sources, t) : null].filter(Boolean).join(" · ");
  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setMounted(true);
          setOpen(true);
        }}
        aria-expanded={open}
        aria-haspopup="dialog"
        className="relative z-10 mt-2 flex min-h-11 w-full items-center justify-between rounded-tile bg-well px-3 py-2 text-left text-ui-caption-lg text-ink-4 transition-colors active:bg-bg-muted lg:hidden"
      >
        {label}
        <IconChevronRight size={14} />
      </button>
      {mounted && <GroupSheet open={open} onClose={() => setOpen(false)} group={sources} developments={developments ?? []} filters={filters} parentId={parentId} />}
    </>
  );
}

function SheetRow({ report, read }: { report: GroupReport; read: boolean }) {
  const t = useT();
  const locale = useLocale();
  return (
    <li className="anim-fade-in flex items-start gap-2 py-3">
      <Link viewTransition to={`/items/${report.id}`} className="min-w-0 flex-1 active:opacity-60">
        <span className="block text-ui-caption-lg text-ink-4">
          {report.source.name} · <span className="num">{monthDayTime(report.timelineAt, locale)}</span>
        </span>
        <span className={`mt-0.5 line-clamp-2 text-ui-body leading-[1.5] ${readTone(read, "text-ink-2")}`}>{report.title}</span>
      </Link>
      <a href={report.originalUrl} target="_blank" rel="noopener noreferrer" aria-label={t("打开原文", "Open original")} className="-mr-2 grid size-11 shrink-0 place-items-center rounded-full text-ink-4 active:bg-bg-sunk">
        <IconArrowUpRight size={16} />
      </a>
    </li>
  );
}

function GroupSheet({ open, onClose, group, developments, filters, parentId }: {
  open: boolean;
  onClose: () => void;
  group: GroupInfo | null;
  developments: GroupReport[];
  filters?: TimelineFilters;
  parentId: string;
}) {
  const locale = useLocale();
  const url = group ? reportsUrl(group, filters, locale) : null;
  const reports = useReports(url);
  // Opened, or the row under the open sheet now folds other facts (another address to read).
  useEffect(() => {
    if (open && group && !reports.reports && !reports.loading && !reports.error) void reports.load();
  }, [open, url]);
  // The developments are listed first, by name: the other reports do not repeat them.
  const listed = new Set([parentId, ...developments.map((d) => d.id)]);
  const others = (reports.reports ?? []).filter((r) => !listed.has(r.id));
  const read = useReadSet();
  const t = useT();
  const title = !developments.length ? t("这件事的其他报道", "Other reports on this story")
    : group ? t("这件事的进展和其他报道", "Updates and other reports on this story") : t("这件事的进展", "Updates on this story");
  return (
    <Sheet open={open} onClose={onClose} title={title}>
      <div className="px-5">
        {developments.length > 0 && (
          <ul className="divide-y divide-line-soft">
            {developments.map((d) => <SheetRow key={d.id} report={d} read={read.has(d.id)} />)}
          </ul>
        )}
        {group && (
          <>
            {developments.length > 0 && <h3 className="mt-2 border-t border-line pt-4 text-ui-caption-lg font-semibold text-ink-3">{labelOf(group, t)}</h3>}
            <ul className="divide-y divide-line-soft">
              {others.map((r) => <SheetRow key={r.id} report={r} read={read.has(r.id)} />)}
            </ul>
            <div className="py-2">
              <LoadState loading={reports.loading} error={reports.error} empty={others.length === 0} onRetry={() => reports.load()} rows={group.additionalSourceCount} tall />
            </div>
          </>
        )}
      </div>
    </Sheet>
  );
}
