// Reject non-content images at ingestion and public reads: extracted bodies can mislabel tracking
// endpoints and video pages as illustrations. Existing saved bodies follow the same rule.
import { isVideoPageUrl } from "./video-url.ts";

const TRACKING_HOSTS = new Set([
  "ids4.ad.gt", "ids.ad.gt", "secure.adnxs.com", "sync.1rx.io", "ssum-sec.casalemedia.com",
  "sync.smartadserver.com", "token.rubiconproject.com", "image2.pubmatic.com", "sync.go.sonobi.com", "onetag-sys.com",
]);

// Baseten's 3840-wide optimizer returns INVALID_IMAGE_OPTIMIZE_REQUEST for these
// 1200px diagrams. Fetch the embedded asset once. The published URL remains the
// identity for signatures, review, caching and revocation.
export function originalImageSource(url: string): string {
  const prefix = "https://www.baseten.co/_next/image/?url=";
  if (!url.startsWith(prefix)) return url;
  const asset = new URL(url).searchParams.get("url");
  if (!asset || !/^https:\/\/www\.datocms-assets\.com\/104802\/\d+-[\w.-]+\.png\?auto=format&w=1200$/.test(asset)) return url;
  return url === `${prefix}${encodeURIComponent(asset)}&w=3840&q=75` ? asset : url;
}

export function isNonArticleImage(src: string, width?: string, height?: string): boolean {
  if (/^data:/i.test(src) && !/^data:image\/[a-z0-9.+-]+[;,]/i.test(src)) return true;
  if (width !== undefined && height !== undefined && Number(width) <= 1 && Number(height) <= 1) return true;
  try {
    if (TRACKING_HOSTS.has(new URL(src).hostname)) return true;
  } catch {
    return false;
  }
  // A video page is HTML, never image bytes. The same hosts also serve real icons and thumbnails, and
  // video links and video elements are outside this image-only exclusion.
  return isVideoPageUrl(src);
}
