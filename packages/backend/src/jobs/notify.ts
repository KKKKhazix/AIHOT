// Content pushes: newly selected items, and the images they need prepared first.
import type { PgBoss } from "pg-boss";
import { feishuBusyUntil } from "../notify/feishu.ts";
import { pushSelected } from "../notify/selected.ts";
import { prepareArticleMedia, warmShareImage } from "./media.ts";
import { convertAnimated, convertAvif, prepareGifVideo } from "../media/images.ts";
import { enqueue, QUEUES, work } from "./queue.ts";

const MAX_RETRIES = 6;

export async function registerNotifyJobs(boss: PgBoss) {
  await work(boss, QUEUES.notifySelected, { localConcurrency: 1, pollingIntervalSeconds: 5 }, async ({ articleId, attempt = 0 }) => {
    if (!attempt) await warmShareImage(articleId);
    // Checked just before sending, after the image wait. Every content group waits out Feishu's busy
    // minute together, so the groups stay in step. The article's own key keeps each postponed push
    // queued: the queue holds one waiting job per key, and a keyless job would turn the next away.
    const busy = feishuBusyUntil(new Date());
    if (busy) {
      await enqueue(QUEUES.notifySelected, { articleId, attempt }, { singletonKey: `selected:${articleId}`, startAfter: busy });
      return { status: "retry", after: busy, reason: "feishu busy minute" };
    }
    const outcome = await pushSelected(articleId);
    if (outcome.status === "retry" && attempt < MAX_RETRIES) {
      await enqueue(QUEUES.notifySelected, { articleId, attempt: attempt + 1 }, { singletonKey: `selected:${articleId}`, startAfter: outcome.after });
    }
    return outcome;
  });

  await work(boss, QUEUES.prepareMedia, { localConcurrency: 1, pollingIntervalSeconds: 5 }, async (data) =>
    "articleId" in data ? prepareArticleMedia(data.articleId)
      : data.format === "mp4" ? await prepareGifVideo(data.url)
      : data.format === "avif" ? { avifSaved: await convertAvif(data.url, data.mode) }
      : { animatedSaved: await convertAnimated(data.url, data.mode) });
}
