// A short line over the page's foot saying what a press did (链接已复制), gone after a moment.
import { useEffect, useState } from "react";
import { Presence } from "./Presence";

export interface ToastAction { label: string; run: () => void }

/**
 * The line and what shows it: up for a moment, longer for one that says something went wrong. Shown again while it
 * is up, it stays for its full time again.
 */
export function useToast(): [string | null, (text: string, problem?: boolean, action?: ToastAction) => void, ToastAction | undefined] {
  const [toast, setToast] = useState<{ text: string; problem: boolean; action?: ToastAction } | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.action ? 5000 : toast.problem ? 2400 : 1600);
    return () => clearTimeout(t);
  }, [toast]);
  return [toast?.text ?? null, (text, problem = false, action) => setToast({ text, problem, action }), toast?.action];
}

export function Toast({ text, action }: { text: string | null; action?: ToastAction }) {
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(80px+env(safe-area-inset-bottom))] z-50 flex justify-center lg:bottom-8">
      <Presence show={!!text} motion="float">
        <div role="status" className="rounded-full bg-ink px-4 py-2 text-ui-label text-bg shadow-[var(--shadow-pop)]">
          {text}
          {action && <button type="button" onClick={action.run} className="pointer-events-auto -my-2 -mr-3 ml-1 min-h-11 px-3 font-semibold underline underline-offset-4">{action.label}</button>}
        </div>
      </Presence>
    </div>
  );
}
