import { useEffect, useId, useRef, useState, type KeyboardEvent as KeyEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Presence } from "../ui/Presence";
import { useHydrated } from "../../lib/hydration";
import { ThemeSwitch } from "./ThemeSwitch";
import { FontSelect } from "./FontSelect";
import { LanguageSwitch } from "./LanguageSwitch";
import { ENGLISH } from "@aihot/contracts/english";
import { webModules } from "../../site-modules";
import { useT } from "../../lib/i18n";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-10 items-center gap-3 px-3 touch:min-h-11">
      <span className="min-w-0 flex-1 text-ui-label text-ink-2">{label}</span>
      {children}
    </div>
  );
}

/**
 * 更多 at the foot of the desktop sidebar: one word, no icon (product decision 2026-11-24), opening a small
 * panel that holds the reader's account, the appearance and font settings and, on a site with an English edition,
 * the language switch, which the phone keeps under 我的.
 * The panel rises from the foot row it belongs to but hangs at the end of the page, outside the sidebar: in a
 * short window the sidebar scrolls, and a reader's touch browser cut the panel at its edge though it is fixed
 * (an unfolded foldable, 2026-12-11). Any scroll or resize closes it rather than leave it behind
 * the row it came from. Tab still runs 更多 → the panel → what follows 更多, as if the panel sat beside it; going
 * on past the panel closes it, as the site's other menus do, so Shift+Tab back from there lands on 更多.
 */
export function MoreMenu({ anchor }: { anchor: () => HTMLElement | null }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ left: number; bottom: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const live = useHydrated();
  const Account = webModules().find((m) => m.account)?.account;
  const controls = () => [...(panelRef.current?.querySelectorAll<HTMLElement>("button, select, a[href]") ?? [])];
  const intoPanel = (e: KeyEvent) => {
    if (!open || e.key !== "Tab" || e.shiftKey) return;
    e.preventDefault();
    controls()[0]?.focus();
  };
  // Leaving by its first control lands on 更多; by its last, the panel closes, focus goes back to 更多 and the
  // browser's own Tab carries on from there.
  const outOfPanel = (e: KeyEvent) => {
    if (e.key !== "Tab") return;
    const list = controls();
    if (e.target !== (e.shiftKey ? list[0] : list[list.length - 1])) return;
    if (e.shiftKey) e.preventDefault();
    else setOpen(false);
    triggerRef.current?.focus();
  };

  const toggle = () => {
    if (open) return setOpen(false);
    const r = (anchor() ?? triggerRef.current)?.getBoundingClientRect();
    if (r) setAt({ left: r.left, bottom: window.innerHeight - r.top + 8 });
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!panelRef.current?.contains(t) && !triggerRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onMove = () => setOpen(false);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    document.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={toggle}
        onKeyDown={intoPanel}
        className={`flex h-[34px] min-w-0 flex-1 items-center justify-center rounded-full border border-line text-ui-caption-lg transition-colors touch:h-11 ${
          open ? "bg-bg-sunk text-ink" : "text-ink-3 hover:bg-bg-sunk hover:text-ink"
        }`}
      >
        {t("更多", "More")}
      </button>
      {live && createPortal(<div inert={!open} aria-hidden={!open || undefined}>
        <Presence show={open} motion="pop">
          <div
            ref={panelRef}
            id={id}
            role="dialog"
            aria-label={t("更多", "More")}
            onKeyDown={outOfPanel}
            style={at ? { left: at.left, bottom: at.bottom } : undefined}
            className="fixed z-50 w-[236px] origin-bottom-left overflow-hidden rounded-tile border border-line bg-raised py-1 shadow-[var(--shadow-pop)]"
          >
            {Account && (
              <>
                {/* Its row opens the account panel and the menu steps aside. Focus moves to 更多 within the same
                    click, before the panel opens, so closing the panel brings it back there rather than to a row that
                    is gone. The menu closes as the click bubbles up, after the row's own handler: closed while the
                    click is still on its way down, a menu without its leaving animation (reduced motion) is gone at
                    once and the row's click with it (feedback #2936). */}
                <div onClick={() => { triggerRef.current?.focus(); setOpen(false); }}>
                  <Account place="menu" />
                </div>
                <div className="my-1 h-px bg-line-soft" />
              </>
            )}
            <Row label={t("外观", "Appearance")}>
              <ThemeSwitch compact className="w-24 touch:w-[138px]" />
            </Row>
            <Row label={t("字体", "Font")}>
              <FontSelect />
            </Row>
            {ENGLISH && (
              <Row label={t("语言", "Language")}>
                <LanguageSwitch compact className="w-[124px]" />
              </Row>
            )}
          </div>
        </Presence>
      </div>, document.body)}
    </>
  );
}
