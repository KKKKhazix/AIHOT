// Server-rendered content must be visible without JavaScript, and the first client render must match it.
// Entrance animations therefore only play, and lists only restore a saved state at once, for components
// mounted after hydration (client-side navigation, loaded-more content).
import { useEffect, useState } from "react";

let hydrated = false;

/** True once the page has hydrated: a component mounting now is not part of the server's HTML. */
export function isHydrated(): boolean {
  return hydrated;
}

/** True once the page has hydrated: false during SSR and the initial client render, true immediately on later navigations. */
export function useHydrated(): boolean {
  const [ready, setReady] = useState(isHydrated);
  useEffect(() => {
    if (!ready) setReady(true);
  }, []);
  return ready;
}

/** True when this component mounted after the first hydration, so an entrance animation is safe. */
export function useEntrance(): boolean {
  const [entrance] = useState(isHydrated);
  return entrance;
}

/**
 * The ref for an <img> the server may render, so its fallback also covers a failure before hydration: React
 * attaches onError only when the page hydrates, so an image that has already failed by then never reports it and
 * the broken-image box stays (open-source #674). On mount, an image that is done loading with no width is asked
 * to decode, and onError runs when that rejects; decode rather than the width alone decides, because an SVG with
 * no size of its own can also report width 0 when it is fine.
 */
export function failedBeforeHydration(onError: () => void) {
  return (img: HTMLImageElement | null) => {
    if (img?.complete && img.naturalWidth === 0) img.decode().catch(onError);
  };
}

export function useHydratedFlag() {
  useEffect(() => {
    hydrated = true;
  }, []);
}

const CRAWLER_UA = /\b(?:Googlebot|Bingbot|Baiduspider|YisouSpider|Sogou|360Spider|YandexBot|Applebot|DuckDuckBot|OAI-SearchBot|PerplexityBot|Claude-SearchBot|GPTBot|ClaudeBot|Bytespider|PetalBot)\b/i;

/**
 * True when running inside a known search or AI crawler user-agent. Used only to skip post-hydration
 * scroll fetches and floating prompt bars without changing main visible content.
 */
export function isCrawlerUserAgent(): boolean {
  return typeof navigator !== "undefined" && CRAWLER_UA.test(navigator.userAgent);
}
