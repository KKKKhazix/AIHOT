// Defers loading and mounting decorative Canvas modules until the host nears the viewport and the
// browser is idle, keeping initial JS parse and first-paint frames free of decorative Canvas work.
// Elements hidden by CSS (e.g. desktop-only canvases on phones) never intersect and never download.

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

export function mountWhenIdleVisible(
  host: HTMLElement,
  load: () => Promise<(() => void) | void>,
  rootMargin = "160px",
): () => void {
  let disposed = false;
  let started = false;
  let cleanup: (() => void) | void;
  let idleId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let observer: IntersectionObserver | null = null;

  const run = () => {
    idleId = null;
    timerId = null;
    if (disposed || started) return;
    started = true;
    void load().then((stop) => {
      if (disposed) stop?.();
      else cleanup = stop;
    });
  };

  const schedule = () => {
    if (disposed || started || idleId !== null || timerId !== null) return;
    const w = window as IdleWindow;
    if (typeof w.requestIdleCallback === "function") {
      idleId = w.requestIdleCallback(run, { timeout: 600 });
    } else {
      timerId = setTimeout(run, 1);
    }
  };

  if (typeof IntersectionObserver === "function") {
    observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        observer?.disconnect();
        observer = null;
        schedule();
      }
    }, { rootMargin });
    observer.observe(host);
  } else {
    schedule();
  }

  return () => {
    disposed = true;
    observer?.disconnect();
    const w = window as IdleWindow;
    if (idleId !== null) w.cancelIdleCallback?.(idleId);
    if (timerId !== null) clearTimeout(timerId);
    cleanup?.();
  };
}
