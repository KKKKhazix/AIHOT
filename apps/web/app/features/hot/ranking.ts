import type { HeatPoint, StoryDetail } from "@aihot/contracts/site";

// Navigation carries the public reading the reader clicked, never a change to the share URL.
// Both the home strip and the board carry the day of observations up to that edition.
export function hotLinkState(publicId: string | null, rank: number, heat: number, computedAt: string | null, participants: number, history?: HeatPoint[]) {
  return publicId && computedAt ? { publicId, rank, rankingHeat: { heat, computedAt }, participants, history } : null;
}

export function storyReading(story: StoryDetail, state: ReturnType<typeof hotLinkState>) {
  const points = story.heatHistory ?? story.heat;
  if (!state || state.publicId !== story.publicId) return { ...story.whyHot, points };

  const { rank, rankingHeat, participants, history } = state;
  const { computedAt, heat } = rankingHeat;
  // The detail can be cached either side of the clicked ranking. Keep older history, never
  // points from a newer board or two readings at the join.
  const end = Date.parse(computedAt);
  const start = history?.length ? end - 24 * 3600_000 : end;
  const older = points.filter(p => Date.parse(p.hour) < start);
  const clicked = history?.length ? history : [{ hour: computedAt, heat, participants }];
  return { rank, rankingHeat, points: older.concat(clicked) };
}
