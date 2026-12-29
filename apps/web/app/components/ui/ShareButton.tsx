// A single quiet entry point. A link alone copies in one click. Multiple choices live in a
// keyboard-friendly menu or the phone's sheet. Never ask the browser to share until a tap.
import { lazy, Suspense, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconCopy, IconDownload, IconImage, IconShare } from "../icons";
import { isPhone, PHONE_MEDIA } from "../shell/screens";
import { Menu, MenuItem } from "./Menu";
import { Sheet } from "./Sheet";
import { Toast, useToast } from "./Toast";
import { watchMediaQuery } from "../../lib/media-query";
import { useHydrated } from "../../lib/hydration";
import { copyText } from "../../lib/clipboard";
import { useLocale, useT } from "../../lib/i18n";
import { inWeChat, sharesBySheet, shareUrl } from "../../lib/share";

const PosterSheet = lazy(() => import("./PosterSheet"));
type Poster = string | (() => Promise<Blob>);

interface Props {
  title: string;
  path: string;
  poster?: Poster;
  posterLabel?: string;
  posterHint?: string;
  linkHint?: string;
  label?: string;
  className?: string;
  triggerClassName?: string;
  trigger?: ReactNode;
  iconOnly?: boolean;
  markdown?: string;
}

interface Action {
  label: string;
  hint?: string;
  describedBy?: string;
  icon: ReactNode;
  run?: () => void;
  download?: string;
}

function subscribe(resize: () => void) {
  return watchMediaQuery(matchMedia(PHONE_MEDIA), resize);
}

export function ShareButton(props: Props) {
  const locale = useLocale();
  // A dialog opened on one article, issue or filtered board must not migrate to the next.
  return <ShareControl key={locale + props.path} {...props} />;
}

function ShareControl({ title, path, poster, posterLabel, posterHint, linkHint, label, iconOnly, trigger, triggerClassName, className, markdown }: Props) {
  const t = useT();
  const locale = useLocale();
  const [toast, notify] = useToast();
  const [manual, setManual] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [preview, setPreview] = useState<{ source: Poster; open: boolean } | null>(null);
  const hydrated = useHydrated();
  const phone = useSyncExternalStore(subscribe, isPhone, () => false);
  const name = label ?? t("分享", "Share");
  const url = shareUrl(path, locale);
  const copy = async () => {
    try {
      await copyText(url);
      notify(t("链接已复制", "Link copied"));
    } catch {
      setManual(true);
    }
  };
  const share = async () => {
    try {
      await navigator.share({ title, url });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      await copy();
    }
  };
  const id = useId();
  const linkDescription = linkHint ? id + "-link" : undefined;
  const actions: Action[] = [];
  if (hydrated && sharesBySheet()) actions.push({ label: t("分享链接", "Share link"), icon: <IconShare />, describedBy: linkDescription, run: share });
  actions.push({ label: t("复制链接", "Copy link"), icon: <IconCopy />, hint: linkHint, describedBy: linkDescription, run: copy });
  if (poster) actions.push({
    label: posterLabel ?? t("生成分享海报", "Share as image"), icon: <IconImage />, hint: posterHint, describedBy: posterHint ? id + "-poster" : undefined,
    run: () => setPreview({ source: poster, open: true }),
  });
  if (markdown) {
    actions.push(hydrated && inWeChat() ? {
      label: t("复制 Markdown", "Copy as Markdown"), icon: <IconDownload />,
      run: async () => {
        try {
          const res = await fetch(markdown);
          if (!res.ok) throw new Error(String(res.status));
          await copyText(await res.text());
          notify(t("Markdown 已复制", "Markdown copied"));
        } catch {
          notify(t("复制失败，请在浏览器中打开后导出", "Couldn't copy. Open this page in a browser to export it."), true);
        }
      },
    } : { label: t("导出 Markdown", "Export as Markdown"), icon: <IconDownload />, download: markdown });
  }

  const button = trigger ?? <><IconShare size={iconOnly ? 20 : 16} />{!iconOnly && t("分享", "Share")}</>;
  const style = triggerClassName ?? `press inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full text-ui-label font-medium text-ink-3 transition-colors hover:bg-bg-sunk hover:text-ink aria-expanded:bg-bg-sunk aria-expanded:text-ink ${iconOnly ? "size-11" : "h-11 px-3 lg:h-8 touch:h-11"}`;
  const multiple = actions.length > 1;
  const description = (a: Action) => (
    <span className="block min-w-0 text-left font-medium">
      {a.label}
      {a.hint && <span id={a.describedBy} className="mt-1 block text-pretty text-ui-caption-lg font-normal leading-snug text-ink-3">{a.hint}</span>}
    </span>
  );
  const control = !multiple || phone ? (
    <button type="button" aria-label={name} aria-describedby={multiple ? undefined : linkDescription}
      title={multiple ? name : linkHint ?? label ?? t("复制链接", "Copy link")} aria-haspopup={multiple ? "dialog" : undefined}
      onClick={multiple ? () => setSheet(true) : copy} className={style}>
      {button}
      {!multiple && linkHint && <span id={linkDescription} hidden>{linkHint}</span>}
    </button>
  ) : (
    <Menu label={name} trigger={button} triggerClassName={style}>
      {(close) => actions.map(a => (
        <MenuItem key={a.label} label={a.label} describedBy={a.describedBy} icon={a.icon} href={a.download} download={!!a.download}
          onSelect={() => { close(); a.run?.(); }}>
          {description(a)}
        </MenuItem>
      ))}
    </Menu>
  );
  return (
    <>
      {className ? <div className={className}>{control}</div> : control}
      {phone && multiple && (
        <Sheet open={sheet} onClose={() => setSheet(false)} title={name}>
          <div className="px-2">
            {actions.map(a => {
              const row = "flex min-h-14 w-full items-center gap-3.5 rounded-tile px-3 py-3 text-ui-body-lg text-ink active:bg-bg-sunk";
              const inner = <><span className="grid size-9 shrink-0 place-items-center rounded-full bg-bg-sunk text-ink-2">{a.icon}</span>{description(a)}</>;
              return a.download ? (
                <a key={a.label} className={row} href={a.download} download onClick={() => setSheet(false)}>{inner}</a>
              ) : (
                <button key={a.label} className={row} type="button" aria-label={a.label} aria-describedby={a.describedBy}
                  onClick={() => { setSheet(false); a.run?.(); }}>{inner}</button>
              );
            })}
          </div>
        </Sheet>
      )}
      {manual && (
        <Sheet open onClose={() => setManual(false)} centered title={t("复制链接", "Copy link")}>
          <label className="block px-5 text-ui-label text-ink-3">
            {t("浏览器未允许自动复制，请选中下方链接复制。", "Automatic copying is unavailable. Select and copy the link below.")}
            <input readOnly value={url} onFocus={e => e.target.select()} onClick={e => e.currentTarget.select()}
              className="mt-3 h-11 w-full rounded-control border border-line bg-surface px-3 text-base text-ink" />
          </label>
        </Sheet>
      )}
      {preview && (
        <Suspense fallback={null}>
          <PosterSheet source={preview.source} id={path.split(/[?#]/)[0]!.replace(/^\/(?:items|story)\/|^\//, "").replace(/\//g, "-")} title={title}
            open={preview.open} onClose={() => setPreview({ ...preview, open: false })} />
        </Suspense>
      )}
      {toast && createPortal(<Toast text={toast} />, document.body)}
    </>
  );
}
