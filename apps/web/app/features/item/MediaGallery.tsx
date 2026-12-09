import { useRef, useState } from "react";
import type { MediaView } from "@aihot/contracts/site";
import { IconPlay } from "../../components/icons";
import { Lightbox } from "../../components/ui/Lightbox";
import { Picture } from "../../components/ui/Picture";
import { useT } from "../../lib/i18n";

/** A round play mark over a video's still. */
function PlayMark() {
  return (
    <span className="absolute inset-0 grid place-items-center" aria-hidden="true">
      <span className="grid size-11 place-items-center rounded-full bg-black/55 text-white ring-1 ring-white/30 backdrop-blur-sm transition-transform group-hover:scale-105">
        <IconPlay size={16} className="ml-0.5" />
      </span>
    </span>
  );
}

/**
 * The post's pictures as tiles, all of them (X allows up to nine; list cards show four). Images open in
 * a viewer that steps through them; videos are only a still in our data, so they open the original post.
 */
export function MediaGallery({ media, postUrl }: { media: MediaView[]; postUrl: string }) {
  const t = useT();
  const [open, setOpen] = useState<number | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const shown = media.slice(0, 9);
  const images = shown.filter((m) => m.kind !== "video");
  const single = shown.length === 1;
  const tile = `group relative overflow-hidden rounded-tile border border-line-soft bg-bg-sunk ${single ? "max-w-[420px]" : "aspect-[16/10]"}`;
  return (
    <>
      <div ref={grid} className={`mt-5 grid gap-2 ${single ? "grid-cols-1" : shown.length === 2 || shown.length === 4 ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3"}`}>
        {shown.map((m, i) => {
          const hero = i === 0;
          const baseSizes = single
            ? "(min-width: 460px) 420px, calc(100vw - 32px)"
            : "(min-width: 800px) 248px, (min-width: 640px) calc(33.333vw - 19px), calc(50vw - 24px)";
          const img = (
            <Picture
              src={m.poster ?? m.url}
              srcSet={m.srcSet}
              sizes={hero ? baseSizes : `auto, ${baseSizes}`}
              width={m.width ?? undefined}
              height={m.height ?? undefined}
              decoding="async"
              alt={m.alt ?? ""}
              loading={hero ? "eager" : "lazy"}
              fetchPriority={hero ? "high" : undefined}
              className={`block w-full object-cover transition-transform duration-(--dur-move) group-hover:scale-[1.02] ${single ? "max-h-[360px]" : "h-full"}`}
              style={single && m.width && m.height ? { aspectRatio: `${m.width} / ${m.height}` } : undefined}
            />
          );
          const imageIndex = m.kind === "video" ? -1 : images.indexOf(m);
          return m.kind === "video" ? (
            <a key={`${m.url}#${i}`} href={postUrl} target="_blank" rel="noopener noreferrer" aria-label={t("打开原推播放视频", "Play the video on X")} className={tile}>
              {img}
              <PlayMark />
            </a>
          ) : (
            <button key={`${m.url}#${i}`} type="button" onClick={() => setOpen(imageIndex)} aria-label={m.alt ? t(`查看大图：${m.alt}`, `View full size: ${m.alt}`) : t("查看大图", "View full size")} className={`${tile} cursor-zoom-in`}>
              {img}
            </button>
          );
        })}
      </div>
      <Lightbox images={images.map((m) => ({ src: m.fullUrl ?? m.url, alt: m.alt }))} index={open} onIndex={setOpen} onClose={() => setOpen(null)} origin={(i) => grid.current?.querySelectorAll("button")[i]} />
    </>
  );
}
