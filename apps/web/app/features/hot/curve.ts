import { useCallback, useState } from "react";
import type { HeatPoint } from "@aihot/contracts/site";

type Pt = readonly [x: number, y: number];
const MINUTE = 60_000;

/** Use the same width on the server and during hydration, then follow the plot itself. */
export function usePlotWidth(initial: number) {
  const [width, setWidth] = useState(initial);
  const ref = useCallback((el: Element | null) => {
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setWidth(Math.ceil(entry.contentRect.width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

/** The next reading is due five minutes after a sample. Older history can span a quiet
 * hour plus a ranking tick, including the interval leading up to the very first sample. */
function heatRuns(points: readonly HeatPoint[]): Pt[][] {
  const runs: Pt[][] = [];
  let due = -Infinity;
  for (const point of points) {
    const time = Date.parse(point.hour);
    const minute = Math.floor(time / MINUTE);
    if (minute > due) runs.push([]);
    runs.at(-1)!.push([time, point.heat]);
    due = minute + (point.sampled || point.reconstructed ? 5 : 65);
  }
  return runs;
}

/** Triangular time weights. Stop at the peak so a steep rise can't pull the
 * following readings down into a dip that never happened. */
function localMean(run: Pt[], i: number, radius: number, peak: Pt) {
  const [time, heat] = run[i];
  let sum = heat, weight = 1;
  for (const direction of [-1, 1]) {
    for (let j = i + direction; run[j]; j += direction) {
      const w = 1 - Math.abs(run[j][0] - time) / radius;
      if (w <= 0) break;
      sum += w * run[j][1];
      weight += w;
      if (run[j] === peak) break;
    }
  }
  return sum / weight;
}

/** Each continuous run keeps its ends and peak at their exact times. On dense
 * plots the smoothing window covers at least the spacing between plotted points. */
export function heatTrend(points: readonly HeatPoint[], width: number, top: number) {
  const start = Date.parse(points[0].hour);
  const span = Math.max(1, Date.parse(points.at(-1)!.hour) - start);
  const spacing = 4 * span / width; // about one point per four CSS pixels
  const radius = Math.max(20 * MINUTE, 1.5 * spacing);
  const curves = heatRuns(points).map((run) => {
    const peak = run.reduce((a, b) => b[1] > a[1] ? b : a);
    const end = run.at(-1)![0];
    const trend: Pt[] = [];
    let previous = -Infinity;
    for (let i = 0; i < run.length; i++) {
      const [time, heat] = run[i];
      let value = heat;
      if (i > 0 && i < run.length - 1 && run[i] !== peak) {
        if (time - previous < spacing || end - time < spacing || Math.abs(time - peak[0]) < spacing) continue;
        value = localMean(run, i, radius, peak);
      }
      trend.push([(time - start) / span * 100, (1 - value / top) * 100]);
      previous = time;
    }
    return curve(trend);
  });
  return {
    gaps: curves.length > 1,
    line: curves.map(c => c.line).join(""),
    area: curves.map(c => c.area).join(""),
    // The cursor only visits original timestamps, never the gaps between runs.
    yAt: (x: number) => curves.find(c => x <= c.end)!.yAt(x),
  };
}

const f = (n: number) => +n.toFixed(2);

/** Monotone cubic through the points (Fritsch–Carlson tangents). One point is a dot for a round cap. */
function curve(pts: readonly Pt[]) {
  const n = pts.length;
  const end = pts[n - 1][0];
  let line = `M${f(pts[0][0])} ${f(pts[0][1])}`;
  if (n === 1) return { end, line: line + "h0", area: "", yAt: () => pts[0][1] };
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) slope.push((pts[i + 1]![1] - pts[i]![1]) / (pts[i + 1]![0] - pts[i]![0] || 1));
  const tangent = pts.map((_, i) => {
    if (i === 0) return slope[0]!;
    if (i === n - 1) return slope[n - 2]!;
    const a = slope[i - 1]!;
    const b = slope[i]!;
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  const segments = slope.map((_, i) => {
    const [x0, y0] = pts[i]!;
    const [x1, y1] = pts[i + 1]!;
    const h = (x1 - x0) / 3;
    const a = y0 + tangent[i]! * h, b = y1 - tangent[i + 1]! * h;
    line += `C${f(x0 + h)} ${f(a)} ${f(x1 - h)} ${f(b)} ${f(x1)} ${f(y1)}`;
    return { x0, y0, a, b, x1, y1 };
  });
  const area = `${line}L${f(end)} 100L${f(pts[0][0])} 100Z`;
  // The control points are at thirds along x, so the same cubic gives the
  // on-line cursor position even for a reading omitted from the path.
  function yAt(x: number) {
    const { x0, y0, a, b, x1, y1 } = segments.find(s => x <= s.x1)!;
    const t = (x - x0) / (x1 - x0 || 1), u = 1 - t;
    return u ** 3 * y0 + 3 * u * t * (u * a + t * b) + t ** 3 * y1;
  }
  return { end, line, area, yAt };
}
