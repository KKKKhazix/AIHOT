import type { ImgHTMLAttributes } from "react";

/**
 * Proxied responsive image. Keeps the Picture component surface for callers while serving WebP/JPEG
 * renditions directly without requesting separate -avif variants.
 */
export function Picture({ srcSet, sizes, ...img }: ImgHTMLAttributes<HTMLImageElement>) {
  return <img srcSet={srcSet} sizes={sizes} {...img} />;
}
