// A short line over the page's foot saying what a press did (链接已复制), gone after a moment.
import { useEffect, useState } from "react";
import { Presence } from "./Presence";

/**
 * The line and what shows it: up for a moment, longer for one that says something went wrong. Shown again while it
 * is up, it stays for its full time again.
 */
export function useToast(): [string | null, (text: string, problem?: boolean) => void] {
  const [toast, setToast] = useState<{ text: string; problem: boolean } | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.problem ? 2400 : 1600);
    return () => clearTimeout(t);
  }, [toast]);
  return [toast?.text ?? null, (text, problem = false) => setToast({ text, problem })];
}

export function Toast({ text }: { text: string | null }) {
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(80px+env(safe-area-inset-bottom))] z-50 flex justify-center lg:bottom-8">
      <Presence show={!!text} motion="float">
        <div role="status" className="rounded-full bg-ink px-4 py-2 text-ui-label text-bg shadow-[var(--shadow-pop)]">
          {text}
        </div>
      </Presence>
    </div>
  );
}
