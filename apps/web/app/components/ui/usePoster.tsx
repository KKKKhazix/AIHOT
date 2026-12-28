import { lazy, Suspense, useState } from "react";
import { ogPath, useLocale } from "../../lib/i18n";

const PosterSheet = lazy(() => import("./PosterSheet"));

/** Load on first use, then keep the sheet mounted for its closing transition. */
export function usePoster(kind: "item" | "story", id: string, title: string) {
  const path = kind === "story" ? `/og/stories/posters/${id}.png` : `/og/posters/${id}.png`;
  const src = ogPath(path, useLocale());
  const [sheet, setSheet] = useState<{ src: string; open: boolean } | null>(null);
  return {
    openPoster: () => setSheet({ src, open: true }),
    poster: sheet?.src === src && (
      <Suspense fallback={null}>
        <PosterSheet key={src} src={src} id={id} title={title} open={sheet.open} onClose={() => setSheet({ src, open: false })} />
      </Suspense>
    ),
  };
}
