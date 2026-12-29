import { useId } from "react";
import type { HeatPoint } from "@aihot/contracts/site";
import { heatTrend, usePlotWidth } from "./curve";
import { useT } from "../../lib/i18n";

// Cover the same observed interval as the story's 24-hour view, including gaps.
export function Sparkline({ points = [], className = "h-6 w-[88px]" }: { points?: HeatPoint[]; className?: string }) {
  const id = `spark${useId().replace(/[^\w-]/g, "")}`;
  const t = useT();
  const { ref, width } = usePlotWidth(104);
  if (points.length < 2) return <span className={`block ${className}`} aria-hidden="true" />;
  const last = points.at(-1)!;
  const peak = points.reduce((a, b) => b.heat > a.heat ? b : a);
  const latestValue = Math.round(last.heat);
  const peakValue = Math.round(peak.heat);
  const { line, area, gaps } = heatTrend(points, width, peak.heat || 1);
  const dot = `M100 ${(1 - last.heat / (peak.heat || 1)) * 100}h0`;
  return (
    <svg ref={ref} viewBox="0 0 100 100" preserveAspectRatio="none" className={`overflow-visible text-accent ${className}`} role="img" aria-label={t(`近 24 小时热度走势，最新 ${latestValue}，峰值 ${peakValue}${gaps ? "，部分时段缺少数据" : ""}`, `Heat over the last 24 hours: latest ${latestValue}, peak ${peakValue}${gaps ? ", some readings missing" : ""}`)}>
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity="0.2" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      <path d={dot} stroke="currentColor" strokeOpacity="0.18" strokeWidth="11" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      <path d={dot} stroke="var(--surface)" strokeWidth="6.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      <path d={dot} stroke="currentColor" strokeWidth="4.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
