import type { HotEntryView } from "@aihot/contracts/site";
import { useT } from "../../lib/i18n";

/** Six-hour changes use the measured percentage even when the trend falls in the flat band. */
export function Delta({ trend, pct, className = "" }: { trend: HotEntryView["trend"]; pct: number | null; className?: string }) {
  const t = useT();
  const base = `inline-flex h-[22px] shrink-0 items-center gap-0.5 rounded-full px-2 text-ui-caption-md font-medium tabular-nums ${className}`;
  if (trend === "unknown") return <span className={`${base} bg-well text-ink-4`} title={t("部分来源更新稍慢，暂不与 6 小时前对比", "Some sources are delayed, so the 6-hour change isn't shown right now")}>{t("暂不比较", "Not comparable")}</span>;
  if (trend === "new" || pct === null) return null;
  const change = trend === "flat" ? pct : Math.round(pct);
  return (
    <span className={`${base} ${change > 0 ? "bg-hot-soft text-hot" : "bg-well text-ink-4"}`} title={t("较 6 小时前", "Compared with 6 hours ago")}>
      {change > 0 ? "↑ " : change < 0 ? "↓ " : ""}{Math.abs(change)}%
    </span>
  );
}
