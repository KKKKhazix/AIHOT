// Articles and stories have stable server PNGs. Boards and reports capture the public snapshot
// in the reader's tab, so later updates cannot change what is shared.
import { useEffect, useState } from "react";
import { SITE } from "@aihot/site";
import { Sheet } from "./Sheet";
import { IconDownload, IconShare } from "../icons";
import { useT } from "../../lib/i18n";
import { inWeChat } from "../../lib/share";

export default function PosterSheet({ source, id, title, open, onClose }: {
  source: string | (() => Promise<Blob>);
  id: string;
  title: string;
  open: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const [image, setImage] = useState<{ src: string; blob?: Blob } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [shareFailed, setShareFailed] = useState(false);
  const [canShareFile, setCanShareFile] = useState(false);
  const ready = loaded && !failed && !!image;
  const wechat = inWeChat();
  const filename = `${SITE.mcpPrefix}-${id}.png`;

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    let url: string | undefined;
    setLoaded(false);
    setFailed(false);
    setShareFailed(false);
    try {
      setCanShareFile(!!navigator.share && !!navigator.canShare?.({ files: [new File([], filename, { type: "image/png" })] }));
    } catch {
      setCanShareFile(false);
    }
    if (typeof source === "string") setImage({ src: source });
    else source().then(blob => {
      if (disposed) return;
      url = URL.createObjectURL(blob);
      setImage({ src: url, blob });
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
      setImage(null);
    };
  }, [open, source, filename]);

  async function share() {
    if (!image) return;
    try {
      let blob = image.blob;
      if (!blob) {
        const response = await fetch(image.src);
        if (!response.ok) throw new Error(String(response.status));
        blob = await response.blob();
      }
      await navigator.share({ files: [new File([blob], filename, { type: "image/png" })], title });
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) setShareFailed(true);
    }
  }

  return (
    <Sheet open={open} onClose={onClose} title={t("分享海报", "Share as image")} centered>
      <div className="flex flex-col items-center px-5 sm:px-7">
        <div className="relative aspect-[3/4] w-full max-w-[min(360px,calc((88dvh-200px)*0.75))] overflow-hidden rounded-card border border-line bg-bg-sunk">
          {!loaded && !failed && <div className="skeleton absolute inset-0 rounded-none" />}
          {failed ? (
            <p className="absolute inset-0 grid place-items-center px-6 text-center text-ui-label text-ink-3">{t("海报生成失败，请稍后再试。", "Couldn't create the image. Please try again later.")}</p>
          ) : image && (
            <img
              src={image.src}
              alt={t(`${title} · 分享海报`, `${title} · share image`)}
              className={`size-full object-contain transition-[opacity,scale] duration-(--dur-move) ${loaded ? "scale-100 opacity-100" : "scale-[0.985] opacity-0"}`}
              onLoad={() => setLoaded(true)}
              onError={() => setFailed(true)}
            />
          )}
        </div>
        {!failed && <p className="mt-3 text-ui-caption-lg text-ink-3">
          {shareFailed ? t("无法直接分享，请先保存图片", "Save the image to share it.") : wechat ? t("长按图片保存或分享", "Long-press the image to save or share it.") : t("长按或右键图片可复制", "Long-press or right-click the image to copy it.")}
        </p>}
        {(!wechat || canShareFile) && (
          <div className="mt-3 flex w-full max-w-[360px] gap-2">
            {!wechat && (
              <a
                href={ready ? image.src : undefined}
                download={filename}
                aria-disabled={ready ? undefined : true}
                className="press inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-full bg-accent text-ui-body-sm font-medium text-accent-contrast hover:bg-accent-ink aria-disabled:pointer-events-none aria-disabled:opacity-40 lg:h-10 touch:h-11 sm:text-ui-label-lg"
              >
                <IconDownload size={15} />{t(" 保存图片", " Save image")}
              </a>
            )}
            {canShareFile && (
              <button type="button" onClick={share} disabled={!ready} className="press inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-full border border-line-strong bg-surface text-ui-body-sm font-medium text-ink hover:border-ink-4 disabled:pointer-events-none disabled:opacity-40 lg:h-10 touch:h-11 sm:text-ui-label-lg">
                <IconShare size={15} />{t(" 分享", " Share")}
              </button>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}
