// Fixed renditions use the existing signed mode parameter. Responsive candidates reuse the same
// mode as previews and full-size viewers, so identical pixels have one browser/CDN address.
export const IMAGE_WIDTHS = {
  avatar: 96, card: 336, thumb: 720, full: 1600,
  "avatar-48": 48,
  "image-1200": 1200,
  reading: 1200,
} as const;

export type ProxyMode = keyof typeof IMAGE_WIDTHS;
export type ResponsiveImageKind = "avatar" | "card" | "hero";

export const RESPONSIVE_MODES = {
  avatar: ["avatar-48", "avatar"],
  card: ["card", "thumb"],
  // Shares the 1200px reading rendition with article bodies so hero covers and reading previews hit one cache entry.
  hero: ["thumb", "reading", "full"],
} as const satisfies Record<ResponsiveImageKind, readonly ProxyMode[]>;

/** Legacy AVIF-suffixed modes still accepted on verification and eviction; old -avif URLs now serve the base rendition. */
export const AVIF_MODES: readonly ProxyMode[] = [...new Set([...RESPONSIVE_MODES.card, ...RESPONSIVE_MODES.hero, "image-1200" as const])];
