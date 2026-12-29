import type { HeatPoint } from "@aihot/contracts/site";
import type { Translate } from "../../lib/i18n";

export type Pt = readonly [x: number, y: number];

export function heatNote(point: HeatPoint | undefined, t: Translate) {
  return point?.reconstructed ? t(" · 回算", " · Recalculated") : "";
}

/** The next reading is due five minutes after a sample. Older history can span a quiet
 * hour plus a ranking tick, including the interval leading up to the very first sample. */
export function heatRuns(points: readonly HeatPoint[]): HeatPoint[][] {
  const runs: HeatPoint[][] = [];
  let due = -Infinity;
  for (const point of points) {
    const minute = Math.floor(Date.parse(point.hour) / 60_000);
    if (minute > due) runs.push([]);
    runs.at(-1)!.push(point);
    due = minute + (point.sampled || point.reconstructed ? 5 : 65);
  }
  return runs;
}

const f = (n: number) => +n.toFixed(2);

/** Monotone cubic through the points (Fritsch–Carlson tangents). One point is a dot for a round cap. */
export function curvePath(pts: readonly Pt[]): string {
  const n = pts.length;
  if (n === 0) return "";
  if (n === 1) return `M${f(pts[0]![0])} ${f(pts[0]![1])}h0`;
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) slope.push((pts[i + 1]![1] - pts[i]![1]) / (pts[i + 1]![0] - pts[i]![0] || 1));
  const tangent = pts.map((_, i) => {
    if (i === 0) return slope[0]!;
    if (i === n - 1) return slope[n - 2]!;
    const a = slope[i - 1]!;
    const b = slope[i]!;
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  let d = `M${f(pts[0]![0])} ${f(pts[0]![1])}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = pts[i]!;
    const [x1, y1] = pts[i + 1]!;
    const h = (x1 - x0) / 3;
    d += `C${f(x0 + h)} ${f(y0 + tangent[i]! * h)} ${f(x1 - h)} ${f(y1 - tangent[i + 1]! * h)} ${f(x1)} ${f(y1)}`;
  }
  return d;
}

/** The curve closed down to the baseline, for the wash under it; nothing for a single point. */
export function areaPath(pts: readonly Pt[], base: number): string {
  if (pts.length < 2) return "";
  return `${curvePath(pts)}L${f(pts[pts.length - 1]![0])} ${f(base)}L${f(pts[0]![0])} ${f(base)}Z`;
}
