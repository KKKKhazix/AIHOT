import { useId, useMemo, useState, type ReactNode } from "react";
import type { HeatPoint, StoryDetail } from "@aihot/contracts/site";
import { BEIJING_OFFSET_MS, beijingDate, beijingTime } from "@aihot/contracts/time";
import { formatCount, monthDay, monthDayTime } from "../../lib/format";
import { useEntrance } from "../../lib/hydration";
import { L, useLocale, useT, type Locale } from "../../lib/i18n";
import { PillTabs } from "../../components/ui/Tabs";
import { areaPath, curvePath, heatNote, heatRuns, type Pt } from "../hot/curve";
import { useSwapped } from "../../lib/motion";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BEIJING = BEIJING_OFFSET_MS;

function niceStep(max: number): number {
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw || 1));
  return ([1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? raw) || 1;
}

// Start with the same day as the ranking card. Longer ranges include the story's earlier history.
const RANGES = [
  { hours: 24, label: L("24 小时", "24 hours") },
  { hours: 72, label: L("3 天", "3 days") },
  { hours: 168, label: L("7 天", "7 days") },
] as const;

const num = formatCount;

/** The points of the last `hours` before the latest one. */
function inRange(points: HeatPoint[], hours: number): HeatPoint[] {
  if (!points.length) return [];
  const end = Date.parse(points[points.length - 1]!.hour);
  return points.filter((p) => Date.parse(p.hour) >= end - hours * HOUR);
}

/** Only ranges that show a different set of points (a young story fills one range at most). */
function distinctRanges(points: HeatPoint[]) {
  const seen = new Set<string>();
  return RANGES.filter((r) => {
    const shown = inRange(points, r.hours);
    const key = `${shown.length}:${shown[0]?.hour ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Read the value available at yesterday's displayed minute, even when just outside
 * the 24-hour plot. Never carry a reading past its next expected sample. */
function previousDay(points: HeatPoint[], end: number) {
  const target = Math.floor((end - 24 * HOUR) / MINUTE);
  for (let i = points.length - 1; i >= 0; i--) {
    const point = points[i]!;
    const minute = Math.floor(Date.parse(point.hour) / MINUTE);
    if (minute <= target) return target - minute < (point.sampled || point.reconstructed ? 5 : 60) ? point : null;
  }
  return null;
}

// A young story can have a whole burst of updates between two hours. Use minute ticks then.
// At midnight use the short calendar date, with fewer labels visible on a phone.
function timeTicks(t0: number, t1: number, locale: Locale) {
  const span = (t1 - t0) / MINUTE;
  const step = ([1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880].find((s) => span / s <= 6) ?? 4320) * MINUTE;
  const out: Array<{ t: number; label: string; wide: boolean }> = [];
  const start = Math.floor(t0 / MINUTE) * MINUTE;
  for (let t = Math.ceil((start + BEIJING) / step) * step - BEIJING; t <= t1; t += step) {
    const time = beijingTime(t);
    out.push({ t: Math.max(t, t0), label: time === "00:00" ? monthDay(beijingDate(t), t, locale) : time, wide: out.length % 2 === 1 });
  }
  if (out.length <= 3) for (const tick of out) tick.wide = false;
  return out;
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 max-sm:row-span-2 max-sm:grid max-sm:grid-rows-subgrid">
      <dt className="text-ui-caption text-ink-4">{label}</dt>
      <dd className="mt-1.5 flex flex-wrap content-start items-baseline gap-x-1.5 gap-y-0.5">{children}</dd>
    </div>
  );
}

export function HeatChart({ points: all, rankingHeat }: { points: HeatPoint[]; rankingHeat?: StoryDetail["whyHot"]["rankingHeat"] }) {
  const t = useT();
  const locale = useLocale();
  const wash = `heat${useId().replace(/[^\w-]/g, "")}`;
  const [active, setActive] = useState<number | null>(null);
  const ranges = useMemo(() => distinctRanges(all), [all]);
  const [hours, setHours] = useState<number>(24);
  const range = ranges.find((r) => r.hours === hours) ?? RANGES[0];
  // Another time range redraws the curve in place: the new one fades in over where the old one was.
  const switched = useSwapped(range.hours);
  const points = useMemo(() => inRange(all, range.hours), [all, range]);
  const entrance = useEntrance();

  const geometry = useMemo(() => {
    if (!points.length) return null;
    const seen = points.map((p) => ({ t: Date.parse(p.hour), p }));
    const last = seen[seen.length - 1]!;
    const peak = seen.reduce((a, b) => (b.p.heat > a.p.heat ? b : a));
    const dayAgo = previousDay(all, last.t);
    const change = dayAgo && dayAgo.heat > 0 ? Math.round(((last.p.heat - dayAgo.heat) / dayAgo.heat) * 100) : null;

    const step = niceStep(peak.p.heat);
    const top = Math.max(step, Math.ceil(peak.p.heat / step) * step);
    const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
    const t0 = seen[0]!.t;
    const span = Math.max(1, last.t - t0);
    // Use elapsed time, including gaps, on both the curve and its hit targets.
    const x = (t: number) => ((t - t0) / span) * 100;
    const y = (v: number) => (1 - v / top) * 100;
    const runs = heatRuns(points).map((run) => run.map((p): Pt => [x(Date.parse(p.hour)), y(p.heat)]));
    const line = runs.map(curvePath).join("");
    const area = runs.map((r) => areaPath(r, 100)).join("");
    return { seen, last, peak, dayAgo, change, ticks, x, y, line, area, labels: timeTicks(t0, last.t, locale) };
  }, [all, points, locale]);
  const reading = rankingHeat ?? (geometry && { heat: geometry.last.p.heat, computedAt: geometry.last.p.hour });
  const headline = reading && (
    <Stat label={rankingHeat ? t("榜单热度", "Ranking heat") : t("最近热度", "Latest heat")}>
      <span className="mono text-ui-heading-lg-sm font-semibold leading-none tracking-[-0.02em] text-ink">{num(Math.round(reading.heat), locale)}</span>
      <time className="num text-ui-caption text-ink-4" dateTime={reading.computedAt}>{monthDayTime(reading.computedAt, locale)}{!rankingHeat && heatNote(geometry?.last.p, t)}</time>
    </Stat>
  );
  if (!geometry) {
    return (
      <>
        {headline && <dl className="mb-4">{headline}</dl>}
        <p className="rounded-tile bg-bg-sunk px-4 py-8 text-center text-ui-label text-ink-4">{t("数据还在积累中，暂时画不出趋势。", "Not enough data yet to draw a trend.")}</p>
      </>
    );
  }
  const { seen, last, peak, dayAgo, change, ticks, x, y, line, area, labels } = geometry;
  const cur = active !== null ? seen[active] : null;
  const latestValue = num(Math.round(last.p.heat), locale) + heatNote(last.p, t);
  const peakValue = num(Math.round(peak.p.heat), locale) + heatNote(peak.p, t);
  const pick = (clientX: number, rect: DOMRect) => {
    const px = ((clientX - rect.left) / rect.width) * 100;
    // A week has over 2,000 samples. Find the nearest one without scanning the
    // entire series for each pointer move, including when a time slot is missing.
    let lo = 0, hi = seen.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (px <= (x(seen[mid]!.t) + x(seen[mid + 1]!.t)) / 2) hi = mid;
      else lo = mid + 1;
    }
    setActive(lo);
  };
  const at = (s: { t: number; p: HeatPoint }) => ({ left: `${x(s.t)}%`, top: `${y(s.p.heat)}%` });

  const summary = (
    <div className="flex flex-col-reverse gap-4 sm:flex-row sm:items-start sm:justify-between">
      <dl className="grid grid-cols-3 gap-x-5 sm:flex sm:gap-x-10">
        {headline}
        <Stat label={t("区间峰值", "Peak")}>
          <span className="mono text-ui-heading-lg-sm font-semibold leading-none tracking-[-0.02em] text-ink">{num(Math.round(peak.p.heat), locale)}</span>
          <time className="num text-ui-caption text-ink-4" dateTime={peak.p.hour}>{monthDayTime(peak.p.hour, locale)}{heatNote(peak.p, t)}</time>
        </Stat>
        <Stat label={t("近 24 小时变化", "24-hour change")}>
          <span className={`mono text-ui-heading-lg-sm font-semibold leading-none tracking-[-0.02em] ${change === null ? "text-ink-4" : change > 0 ? "text-hot" : "text-ink"}`}>
            {change === null ? "–" : `${change > 0 ? "+" : ""}${change}%`}
          </span>
          {change !== null && dayAgo && (
            <time className="num text-ui-caption text-ink-4" dateTime={dayAgo.hour}>
              {t("较 ", "vs ")}{monthDayTime(dayAgo.hour, locale)}{heatNote(dayAgo, t)}
            </time>
          )}
        </Stat>
      </dl>
      {ranges.length > 1 && (
        <PillTabs
          size="xs"
          layoutId="heat-range"
          label={t("时间范围", "Time range")}
          active={String(range.hours)}
          onSelect={(key) => {
            setActive(null);
            setHours(Number(key));
          }}
          items={ranges.map((r) => ({ key: String(r.hours), label: t(r.label) }))}
          className="shrink-0 self-start"
        />
      )}
    </div>
  );
  if (seen.length === 1) {
    return (
      <>
        {summary}
        <p className="mt-4 text-ui-caption text-ink-4">{t("有下一条记录后即可查看走势。", "The trend will appear after the next reading.")}</p>
      </>
    );
  }

  return (
    <div>
      {summary}

      <div className="relative mt-6 h-[176px] pl-9 sm:h-[216px] lg:h-[236px]">
        {ticks.map((v) => (
          <span key={v} className="num absolute left-0 w-7 -translate-y-1/2 text-right text-ui-caption-sm leading-none text-ink-4" style={{ top: `${y(v)}%` }} aria-hidden="true">
            {num(v, locale)}
          </span>
        ))}
        <div
          className="relative size-full touch-pan-y select-none rounded-mark outline-offset-4"
          role="img"
          aria-label={t(`热度走势：最近一次 ${latestValue}，区间峰值 ${peakValue}`, `Heat over time: latest ${latestValue}, peak ${peakValue}`)}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") setActive((a) => Math.min(seen.length - 1, a === null ? seen.length - 1 : a + 1));
            else if (e.key === "ArrowLeft") setActive((a) => Math.max(0, a === null ? seen.length - 1 : a - 1));
            else if (e.key === "Escape") setActive(null);
            else return;
            e.preventDefault();
          }}
          onPointerMove={(e) => pick(e.clientX, e.currentTarget.getBoundingClientRect())}
          onPointerDown={(e) => pick(e.clientX, e.currentTarget.getBoundingClientRect())}
          onPointerLeave={(e) => e.pointerType === "mouse" && setActive(null)}
          onPointerCancel={() => setActive(null)}
          onBlur={() => setActive(null)}
        >
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible" aria-hidden="true">
            {ticks.map((v) => (
              <line key={v} x1="0" x2="100" y1={y(v)} y2={y(v)} stroke={v === 0 ? "var(--line-strong)" : "var(--line-soft)"} vectorEffect="non-scaling-stroke" />
            ))}
          </svg>
          <svg key={range.hours} viewBox="0 0 100 100" preserveAspectRatio="none" className={`absolute inset-0 size-full overflow-visible text-accent ${switched ? "anim-fade-in" : entrance ? "anim-reveal" : ""}`} aria-hidden="true">
            <defs>
              <linearGradient id={wash} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stopColor="currentColor" stopOpacity="0.2" />
                <stop offset="1" stopColor="currentColor" stopOpacity="0" />
              </linearGradient>
            </defs>
            <path d={area} fill={`url(#${wash})`} />
            <path d={line} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          </svg>
          {/* The reading under the pointer fades in once, then follows the pointer as it moves. */}
          {cur && (
            <>
              <span className="anim-fade-in pointer-events-none absolute inset-y-0 w-px -translate-x-1/2 bg-line-strong" style={{ left: `${x(cur.t)}%` }} />
              <span className="anim-fade-in pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-2 ring-surface" style={at(cur)} />
            </>
          )}
          {/* The latest reading stays on the curve's end: it steps aside while the pointer reads the curve and is back
              at once after, its first appearance waiting for the curve to be drawn to it. */}
          <span className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 transition-opacity ${cur ? "opacity-0" : ""}`} style={at(last)}>
            <span className={`grid size-5 place-items-center rounded-full bg-accent/20 ${entrance ? "anim-fade-in" : ""}`} style={entrance ? { animationDelay: "650ms" } : undefined}>
              <span className="size-2.5 rounded-full bg-accent ring-2 ring-surface" />
            </span>
          </span>
          {cur && (
            <div
              className={`anim-fade-in pointer-events-none absolute z-10 w-max max-w-full rounded-control border border-line bg-raised px-2.5 py-1.5 text-ui-caption shadow-[var(--shadow-pop)] ${y(cur.p.heat) < 50 ? "bottom-0" : "top-0"}`}
              style={{ left: `${x(cur.t)}%`, transform: `translateX(-${x(cur.t)}%)` }}
            >
              <div className="num text-ink-4">{monthDayTime(cur.p.hour, locale)}{heatNote(cur.p, t)}</div>
              <div className="text-ink-2">
                {t("热度 ", "Heat ")}<b className="num font-semibold text-ink">{t(cur.p.heat.toFixed(1), cur.p.heat.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }))}</b>
                <span className="mx-1 text-ink-4">·</span>
                <span className="num">{num(cur.p.participants, locale)}</span>{t(" 位参与者", cur.p.participants === 1 ? " participant" : " participants")}
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="relative ml-9 mt-2.5 h-4" aria-hidden="true">
        {labels.map(({ t, label, wide }) => {
          const left = x(t);
          return (
            <span
              key={t}
              className={`num absolute whitespace-nowrap text-ui-caption-sm leading-none text-ink-4 ${left < 6 ? "" : left > 94 ? "-translate-x-full" : "-translate-x-1/2"} ${wide ? "max-sm:hidden" : ""}`}
              style={{ left: `${left}%` }}
            >
              {label}
            </span>
          );
        })}
      </div>
      <p className="mt-4 text-ui-caption leading-relaxed text-ink-4">
        {t(
          "事件活跃期间，每 5 分钟记录一次热度，最多可回看 7 天。缺少记录的时段会留空。",
          "Heat is recorded every 5 minutes while a story is active. You can view up to 7 days of history. Gaps indicate missing readings.",
        )}
      </p>
    </div>
  );
}
