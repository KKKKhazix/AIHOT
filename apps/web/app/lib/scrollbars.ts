// Side columns that scroll on their own (.scrollbar-thin, app.css) draw their scrollbar only while they move, as
// the system's own does where it may: at rest it would stand beside the column like a rule. One listener for the
// page: scrolling does not bubble, so it is heard on its way down.
import { useEffect } from "react";

/** How long after the last movement the scrollbar stays. */
const REST_MS = 900;

export function useQuietScrollbars(): void {
  useEffect(() => {
    const rests = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
    const moved = (event: Event) => {
      const column = event.target;
      if (!(column instanceof HTMLElement) || !column.classList.contains("scrollbar-thin")) return;
      column.dataset.scrolling = "";
      clearTimeout(rests.get(column));
      rests.set(column, setTimeout(() => delete column.dataset.scrolling, REST_MS));
    };
    document.addEventListener("scroll", moved, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", moved, { capture: true });
  }, []);
}
