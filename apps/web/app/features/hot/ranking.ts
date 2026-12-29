import type { StoryDetail } from "@aihot/contracts/site";

// The list and story can be cached across different ranking updates. Carry only the clicked
// reading on an in-app navigation, keeping the share URL independent of the ranking.
export function hotLinkState(publicId: string | null, rank: number, heat: number, computedAt: string | null) {
  return publicId && computedAt ? { publicId, rank, rankingHeat: { heat, computedAt } } : null;
}

export function storyReading(story: StoryDetail, state: ReturnType<typeof hotLinkState>) {
  return state?.publicId === story.publicId && state.rankingHeat ? state : story.whyHot;
}
