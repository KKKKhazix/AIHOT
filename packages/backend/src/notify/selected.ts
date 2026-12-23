// Selected-item pushes to the content groups. One card per event a day: a short same-title lease
// holds back concurrent duplicates until grouping settles the fact, and the event with the Beijing
// day of the report's news time (the fact when it belongs to no event, the article when it has no fact) is the
// dedupe identity per target, so the first of an event's reports to reach a group that day is its card
// and the event's other facts of the day stay on the site. An independent selected source (the owner's
// own articles) stands apart as on the site: each of its articles is sent once, and it neither takes nor
// waits for the card of its event or its fact. A digest naming one event only goes under that event's card
// of the day, as home folds it under the event's row: once the event has its card that day the digest is not
// sent on its own; arriving first, it is sent and never takes the event's card, so the event's own news still
// gets one. A report that reached us days after it was posted also goes under a card its event was sent since
// then, so catching up after an outage does not announce yesterday's launch again.
// Old, backfilled or silenced items are never pushed.
import { addDays, beijingDate } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { sha256 } from "../lib/ids.ts";
import { isIndependentSelectedSource } from "../publication/rules.ts";
import { deliverContent } from "./deliver.ts";
import { selectedContent } from "./selected-content.ts";

const LEASE_MS = 10 * 60_000;

export type PushOutcome =
  | { status: "pushed" | "skipped"; reason?: string; targets?: Array<{ target: string; status: string }> }
  | { status: "retry"; after: Date; reason: string };

function normalizedTitle(t: string) {
  return t.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

export async function pushSelected(articleId: string, now = new Date()): Promise<PushOutcome> {
  const content = await selectedContent(articleId, now);
  if (content.status !== "ready") return content;
  const r = content.article;

  // Same-title lease: a concurrent report with the same headline waits for grouping.
  const leaseKey = `selected-title:${sha256(normalizedTitle(r.title)).slice(0, 24)}`;
  const [lease] = await sql<{ holder: string }[]>`
    INSERT INTO delivery_leases (lease_key, holder, expires_at) VALUES (${leaseKey}, ${articleId}, ${new Date(now.getTime() + LEASE_MS)})
    ON CONFLICT (lease_key) DO UPDATE SET holder = CASE WHEN delivery_leases.expires_at < ${now} THEN EXCLUDED.holder ELSE delivery_leases.holder END,
      expires_at = CASE WHEN delivery_leases.expires_at < ${now} THEN EXCLUDED.expires_at ELSE delivery_leases.expires_at END
    RETURNING holder`;
  if (lease && lease.holder !== articleId && !r.fact_id) return { status: "retry", after: new Date(now.getTime() + 2 * 60_000), reason: "same title in flight" };

  // The identity is written with the delivery, so what was sent for an event that day still stands when
  // its report is regrouped afterwards; a delivery that failed keeps it too, and is sent again by hand.
  // The day is the report's news time (its arrival, or the moment a partner article was placed): one
  // held back and selected again after regrouping, past midnight, is still a side of its own day.
  const own = isIndependentSelectedSource(r.source_id);
  const byEvent = r.story_id !== null && !own;
  const hosted = !byEvent && !own ? r.digest_story : null;
  const day = beijingDate(r.timeline_at);
  const eventKey = (story: number, on = day) => `selected:story:${story}:${on}`;
  const dedupeKey = byEvent ? eventKey(r.story_id!) : r.fact_id && !own ? `selected:fact:${r.fact_id}` : `selected:article:${articleId}`;
  // A merge moves the facts into the surviving event, not the deliveries: the card an event merged into
  // this one sent that day is this event's card of the day.
  const story = byEvent ? r.story_id : hosted;
  const stories = story === null ? [] : [story, ...(await sql<{ id: number }[]>`SELECT id FROM stories WHERE merged_into = ${story}`).map((s) => s.id)];
  const heldBy = stories.map((id) => eventKey(id)).filter((key) => key !== dedupeKey);
  // The days from the one it was posted on until it reached us: a card the event was sent on one of them told this news.
  const toldBy: string[] = [];
  for (let on = beijingDate(r.posted_at ?? r.timeline_at); on < day; on = addDays(on, 1)) toldBy.push(...stories.map((id) => eventKey(id, on)));
  // Across days the fact still gets one card: reports grouped into this fact after one of them was sent
  // (under an earlier fact, or on an earlier day) still count as sent, and a sibling among the current
  // members that was sent, may have been, or failed and may still be sent by hand stops the push. The
  // owner's own articles are nobody's sibling: their cards stand beside the news they discuss.
  const siblings = r.fact_id && !own
    ? (await sql<{ article_id: string; source_id: string }[]>`
        SELECT fa.article_id, a.source_id FROM fact_articles fa JOIN articles a ON a.id = fa.article_id
        WHERE fa.fact_id = ${r.fact_id} AND fa.article_id <> ${articleId}`).filter((x) => !isIndependentSelectedSource(x.source_id)).map((x) => x.article_id)
    : [];
  const targets = await deliverContent({ subjectKind: "selected", subjectId: articleId, dedupeKey, heldBy, toldBy, contentAt: r.discovered_at, card: content.card, dingtalk: content.dingtalk, siblings });
  return { status: targets.some((t) => t.status === "sent") ? "pushed" : "skipped", targets, reason: targets.length ? undefined : "no new target" };
}
