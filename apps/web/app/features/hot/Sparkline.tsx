import { useId } from "react";
import type { HeatPoint } from "@aihot/contracts/site";
import { areaPath, curvePath, heatNote, heatRuns, type Pt } from "./curve";
import { useT } from "../../lib/i18n";

// Cover the same observed interval as the story's 24-hour view, including gaps.
export function Sparkline({ points = [], className = "h-6 w-[88px]" }: { points?: HeatPoint[]; className?: string }) {
  const id = `spark${useId().replace(/[^\w-]/g, "")}`;
  const t = useT();
  if (points.length < 2) return <span className={`block ${className}`} aria-hidden="true" />;
  const start = Date.parse(points[0]!.hour);
  const last = points.at(-1)!;
  const span = Math.max(1, Date.parse(last.hour) - start);
  const peak = points.reduce((a, b) => b.heat > a.heat ? b : a);
  const latestValue = Math.round(last.heat) + heatNote(last, t);
  const peakValue = Math.round(peak.heat) + heatNote(peak, t);
  const runs = heatRuns(points).map(run => run.map((p): Pt => [
    (Date.parse(p.hour) - start) / span * 100,
    (1 - p.heat / (peak.heat || 1)) * 100,
  ]));
  const dot = `M100 ${runs.at(-1)!.at(-1)![1]}h0`;
  const gaps = runs.length > 1;
  return (
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" className={`overflow-visible text-accent ${className}`} role="img" aria-label={t(`近 24 小时热度走势，最新 ${latestValue}，峰值 ${peakValue}${gaps ? "，部分时段缺少数据" : ""}`, `Heat over the last 24 hours: latest ${latestValue}, peak ${peakValue}${gaps ? ", some readings missing" : ""}`)}>
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity="0.2" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      {runs.map((pts) => (
        <path key={`a${pts[0]![0]}`} d={areaPath(pts, 100)} fill={`url(#${id})`} />
      ))}
      {runs.map((pts) => (
        <path key={`l${pts[0]![0]}`} d={curvePath(pts)} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      ))}
      <path d={dot} stroke="currentColor" strokeOpacity="0.18" strokeWidth="11" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      <path d={dot} stroke="var(--surface)" strokeWidth="6.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      <path d={dot} stroke="currentColor" strokeWidth="4.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
