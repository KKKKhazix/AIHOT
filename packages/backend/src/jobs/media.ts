// Images of a newly selected item, prepared as it is selected: feed card renditions and the article's
// lead cover/LCP image are warmed once as fast WebP/JPEG (avoiding heavy synchronous body-wide AVIF
// and ffmpeg encodes on the worker; AVIF variants and GIF videos generate on demand on first reader
// hit via /api/img-proxy -> QUEUES.prepareMedia), and the share image renders before content pushes.
import { createHash } from "node:crypto";
import { AVIF_MODE_SUFFIX } from "@aihot/contracts/site";
import { logError } from "../lib/log-error.ts";
import { convertAnimated, produceImage } from "../media/images.ts";
import { GIF_VIDEO_MODE } from "../media/imgproxy.ts";
import { renderOg } from "../media/og.ts";
import { loadItemDetail } from "../publication/detail.ts";
import { toFeedItemSummary } from "../publication/items.ts";
import { loadItemOgCard } from "../publication/og.ts";
import { enqueue, QUEUES } from "./queue.ts";

/** The (source, mode) pairs the proxy URLs in these public answers point at. AVIF variants are made on demand. */
export function proxiedRenditions(answers: unknown[]): Array<{ url: string; mode: string }> {
  const text = JSON.stringify(answers).replaceAll("&amp;", "&").replaceAll("\\u0026", "&");
  const seen = new Map<string, { url: string; mode: string }>();
  for (const m of text.matchAll(/\/api\/img-proxy\?u=([^&"\s\\]+)&mode=([a-z0-9-]+)/g)) {
    if (m[2]!.endsWith(AVIF_MODE_SUFFIX)) continue;
    const url = decodeURIComponent(m[1]!);
    seen.set(`${m[2]}|${url}`, { url, mode: m[2]! });
  }
  return [...seen.values()];
}

export async function prepareArticleMedia(articleId: string): Promise<{ renditions: number; failed: number; animatedSaved: number; avifSaved: number }> {
  const zh = await loadItemDetail(articleId);
  if (zh.kind !== "found") return { renditions: 0, failed: 0, animatedSaved: 0, avifSaved: 0 };
  let failed = 0;
  let animatedSaved = 0;
  // Warm feed card previews/avatars plus at most the lead/cover reading image for fast LCP;
  // remaining body images, AVIF variants and GIF->MP4 transcodes build lazily on first reader hit.
  const seen = new Map<string, { url: string; mode: string }>();
  for (const r of proxiedRenditions([toFeedItemSummary(zh.row)])) {
    if (r.mode !== GIF_VIDEO_MODE) seen.set(`${r.mode}|${r.url}`, r);
  }
  const lead = proxiedRenditions([zh.item]).find((r) => r.mode !== GIF_VIDEO_MODE && !seen.has(`${r.mode}|${r.url}`));
  if (lead) seen.set(`${lead.mode}|${lead.url}`, lead);
  const renditions = [...seen.values()];
  for (const { url, mode } of renditions) {
    try {
      const image = await produceImage(url, mode);
      if (image.type === "image/gif") animatedSaved += await convertAnimated(url, mode);
      if (image.pendingVideo) {
        const key = createHash("sha256").update(`${GIF_VIDEO_MODE}|${url}`).digest("hex");
        await enqueue(QUEUES.prepareMedia, { url, mode: GIF_VIDEO_MODE, format: "mp4" }, { singletonKey: `rendition:${key}` });
      }
    } catch {
      // The request path tries again (and answers 502) if the source is still unavailable.
      failed += 1;
    }
  }
  return { renditions: renditions.length, failed, animatedSaved, avifSaved: 0 };
}

/**
 * Renders the current public article card into the shared disk cache before chat apps unfurl the
 * pushed link. No serving process is required. Best effort.
 */
export async function warmShareImage(articleId: string): Promise<boolean> {
  try {
    const card = await loadItemOgCard(articleId);
    if (!card) return false;
    await renderOg(card);
    return true;
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", msg: "share image preparation failed", articleId, err: logError(error) }));
    return false;
  }
}
