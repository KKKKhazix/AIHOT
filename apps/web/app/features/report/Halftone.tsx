// The date in the masthead's 报眼 as a signal board: the real text stays in SSR HTML for search,
// screen readers, and immediate first paint; the halftone Canvas engine loads lazily when idle.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { mountWhenIdleVisible } from "../../lib/lazy-canvas";

export function Halftone({ seed, className = "", children }: { seed: string; className?: string; children: ReactNode }) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    const label = textRef.current;
    const canvas = canvasRef.current;
    if (!host || !label || !canvas) return;
    return mountWhenIdleVisible(host, async () => {
      const { mountHalftone } = await import("./Halftone.canvas");
      return mountHalftone(host, label, canvas, seed, () => setDrawn(true));
    });
  }, [seed]);

  return (
    <span ref={hostRef} className={`relative inline-block ${className}`}>
      <span ref={textRef} className={`transition-opacity duration-(--dur-move) ${drawn ? "opacity-0" : ""}`}>
        {children}
      </span>
      <canvas ref={canvasRef} aria-hidden="true" className={`absolute left-0 top-0 size-0 transition-opacity duration-(--dur-move) ${drawn ? "opacity-100" : "opacity-0"}`} />
    </span>
  );
}
