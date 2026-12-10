// The dot grid in the masthead's 报眼, beside the date: the header and sized canvas stay in SSR;
// the interactive Canvas engine loads lazily when visible and idle (skipped on mobile where hidden).
import { useEffect, useMemo, useRef } from "react";
import type { ReportNavigationEntry, ReportKind } from "@aihot/contracts/reports";
import { mountWhenIdleVisible } from "../../lib/lazy-canvas";
import { periodGrid } from "./format";
import { useNavigate } from "../../lib/link";
import { useLocale, useT } from "../../lib/i18n";

const ROW = 20;

export function IssueDots({ kind, reportKey, issueNumber, index, className = "" }: { kind: ReportKind; reportKey: string; issueNumber: number; index: ReportNavigationEntry[]; className?: string }) {
  const locale = useLocale();
  const t = useT();
  const grid = useMemo(() => periodGrid(kind, reportKey, index, issueNumber, locale), [kind, reportKey, index, issueNumber, locale]);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const navigate = useNavigate();
  const rows = Math.ceil(grid.cells.length / grid.columns);
  const introduced = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    return mountWhenIdleVisible(canvas, async () => {
      const { mountIssueDots } = await import("./IssueDots.canvas");
      return mountIssueDots(canvas, grid, rows, kind, introduced, navigate);
    });
  }, [grid, rows, kind, navigate]);

  return (
    <div className={className}>
      <div className="flex items-baseline justify-between text-ui-caption-sm text-ink-4">
        <span className={`font-semibold ${t("tracking-[0.2em]", "uppercase tracking-[0.08em]")} text-ink-2`}>{grid.title}</span>
        <span className="num">{grid.note}</span>
      </div>
      {grid.heads && (
        <div className="mt-2 grid text-center text-ui-micro-7 leading-none text-ink-4" style={{ gridTemplateColumns: `repeat(${grid.columns}, minmax(0, 1fr))` }}>
          {/* By place: the English heads repeat letters (M T W T F S S). */}
          {grid.heads.map((h, i) => (
            <span key={i}>{h}</span>
          ))}
        </div>
      )}
      <canvas ref={canvasRef} aria-hidden="true" className="mt-1 block w-full" style={{ height: rows * ROW }} />
    </div>
  );
}
