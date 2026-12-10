// The about page's signal river: keeps exact SSR container height and overlay children while
// lazily loading the Canvas renderer when visible and idle.
import { useEffect, useRef, type ReactNode } from "react";
import { useT } from "../../lib/i18n";
import { mountWhenIdleVisible } from "../../lib/lazy-canvas";

export interface RiverSource {
  name: string;
  kind: string;
  heatOnly: boolean;
}

/** Stage boundaries as fractions of the width: 采集 | 归并 | 精选 | 成刊. */
export const STAGES = [0, 0.25, 0.5, 0.75, 1] as const;

export function SignalRiver({
  sources,
  focus,
  onArrive,
  className = "",
  children,
}: {
  sources: RiverSource[];
  focus: number | null;
  onArrive?: () => void;
  className?: string;
  children?: ReactNode;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelRef = useRef<HTMLDivElement>(null);
  const focusRef = useRef(focus);
  const arriveRef = useRef(onArrive);
  const redrawRef = useRef<() => void>(() => {});
  arriveRef.current = onArrive;
  const t = useT();

  useEffect(() => {
    focusRef.current = focus;
    redrawRef.current();
  }, [focus]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    const label = labelRef.current;
    if (!wrap || !canvas || !label) return;
    return mountWhenIdleVisible(wrap, async () => {
      const { mountSignalRiver } = await import("./SignalRiver.canvas");
      return mountSignalRiver({ wrap, canvas, label, sources, t, focusRef, arriveRef, redrawRef });
    });
  }, [sources, t]);

  return (
    <div ref={wrapRef} className={`relative ${className}`}>
      <canvas ref={canvasRef} aria-hidden="true" className="absolute inset-0 size-full" />
      <div ref={labelRef} hidden className="pointer-events-none absolute left-0 top-0 z-10 max-w-[240px] rounded-control bg-raised px-2.5 py-1.5 shadow-[var(--shadow-pop)] ring-1 ring-line">
        <div className="truncate text-ui-caption-lg font-semibold text-ink" />
        <div className="mt-0.5 truncate text-ui-caption-md text-ink-4" />
      </div>
      {children}
    </div>
  );
}
