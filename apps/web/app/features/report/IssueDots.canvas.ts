import type { ReportKind } from "@aihot/contracts/reports";
import { watchAppearance } from "../../lib/local-state";
import { MOTION, easeOutBack, reducedMotion } from "../../lib/motion";
import { KIND_PATH, type periodGrid } from "./format";

export const ISSUE_DOT_ROW = 20;
const TAU = Math.PI * 2;
const INTRO_MS = 700;

export function mountIssueDots(
  canvas: HTMLCanvasElement,
  grid: ReturnType<typeof periodGrid>,
  rows: number,
  kind: ReportKind,
  introduced: { current: boolean },
  navigate: (to: string) => void,
): () => void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return () => {};
  const { cells, columns } = grid;
  const still = reducedMotion();
  const intro = !still && !introduced.current;
  introduced.current = true;
  let width = 0;
  let cw = 0;
  let hovered = -1;
  const swell = new Float32Array(cells.length);
  let drawnAt = 0;
  let started = 0;
  let frame = 0;
  let disposed = false;
  let colors = { ink: "#000", accent: "#000", idle: "#ccc" };

  const readColors = () => {
    const root = getComputedStyle(document.documentElement);
    colors = {
      ink: root.getPropertyValue("--ink").trim() || "#000",
      accent: root.getPropertyValue("--accent").trim() || "#000",
      idle: root.getPropertyValue("--line-strong").trim() || "#ccc",
    };
  };
  const size = () => {
    width = canvas.clientWidth;
    if (!width) {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      return;
    }
    cw = width / columns;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(rows * ISSUE_DOT_ROW * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  const draw = (now: number) => {
    frame = 0;
    if (disposed || !width) return;
    const t = intro ? Math.min(1, (now - started) / INTRO_MS) : 1;
    const step = still ? 1 : 1 - Math.exp(-(drawnAt ? now - drawnAt : 16) / (MOTION.feedback / 3));
    drawnAt = now;
    let settling = false;
    ctx.clearRect(0, 0, width, rows * ISSUE_DOT_ROW);
    const unit = Math.min(cw, ISSUE_DOT_ROW);
    cells.forEach((c, i) => {
      if (c.state === "pad") return;
      const p = Math.min(1, Math.max(0, t * 1.6 - (i / cells.length) * 0.6));
      if (p <= 0) return;
      const target = i === hovered ? 1 : 0;
      swell[i] = swell[i]! + (target - swell[i]!) * step;
      if (Math.abs(target - swell[i]!) > 0.01) settling = true;
      const grow = easeOutBack(p) * (1 + 0.4 * swell[i]!);
      const x = ((i % columns) + 0.5) * cw;
      const y = (Math.floor(i / columns) + 0.5) * ISSUE_DOT_ROW;
      const r = (c.state === "current" ? 0.26 : c.state === "issue" ? 0.17 : 0.08) * unit * grow;
      ctx.fillStyle = c.state === "current" ? colors.accent : c.state === "issue" ? colors.ink : colors.idle;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
      if (c.state === "current") {
        ctx.globalAlpha = 0.4;
        ctx.strokeStyle = colors.accent;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(x, y, unit * 0.42 * easeOutBack(p), 0, TAU);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    });
    if (t < 1 || settling) frame = requestAnimationFrame(draw);
    else drawnAt = 0;
  };
  const redraw = () => {
    if (width && !frame) frame = requestAnimationFrame(draw);
  };

  const cellAt = (e: PointerEvent | MouseEvent) => {
    const box = canvas.getBoundingClientRect();
    const col = Math.floor((e.clientX - box.left) / cw);
    const row = Math.floor((e.clientY - box.top) / ISSUE_DOT_ROW);
    const i = row * columns + col;
    return col >= 0 && col < columns && i >= 0 && i < cells.length ? i : -1;
  };
  const onMove = (e: PointerEvent) => {
    const i = cellAt(e);
    const c = cells[i];
    const open = !!c && c.state === "issue";
    canvas.style.cursor = open ? "pointer" : "default";
    canvas.title = c && c.state !== "pad" ? c.label : "";
    const next = c && c.state !== "none" && c.state !== "pad" ? i : -1;
    if (next !== hovered) {
      hovered = next;
      redraw();
    }
  };
  const onLeave = () => {
    hovered = -1;
    canvas.title = "";
    redraw();
  };
  const onClick = (e: MouseEvent) => {
    const c = cells[cellAt(e)];
    if (c?.key && c.state === "issue") navigate(`${KIND_PATH[kind]}/${c.key}`);
  };

  const resize = new ResizeObserver(() => {
    size();
    redraw();
  });
  const recolour = () => {
    readColors();
    redraw();
  };

  readColors();
  size();
  started = performance.now();
  redraw();
  resize.observe(canvas);
  const unwatch = watchAppearance((change) => change === "theme" && recolour());
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerleave", onLeave);
  canvas.addEventListener("click", onClick);
  return () => {
    disposed = true;
    if (frame) cancelAnimationFrame(frame);
    resize.disconnect();
    unwatch();
    canvas.removeEventListener("pointermove", onMove);
    canvas.removeEventListener("pointerleave", onLeave);
    canvas.removeEventListener("click", onClick);
  };
}
