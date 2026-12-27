// Extra filters on 全部动态. The address owns the applied choices. A panel edits a draft, so
// closing it does not reload the list or add the individual choices to the reader's history.
import { useEffect, useId, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import { parsePoolTab, poolTabValue, POOL_FIELDS, type PoolChoices } from "@aihot/contracts/pool-filters";
import { topicName } from "@aihot/contracts/taxonomy";
import { ITEM_COPY } from "@aihot/site";
import { IconCheck, IconClose, IconFilter, IconHistory } from "../../components/icons";
import { buttonClass } from "../../components/ui/Controls";
import { Presence } from "../../components/ui/Presence";
import { useLocale, useT, translator, type Locale } from "../../lib/i18n";
import { Link, useNavigate } from "../../lib/link";
import { readLastPoolFilters, saveLastPoolFilters } from "../../lib/local-state";
import { feedListPath } from "../../lib/seo";

const PRESETS = ["", "55", "65", "70"];

export function appliedPoolFilters(params: URLSearchParams) {
  const { fields, minScore } = parsePoolTab(params.get("tab"));
  return fields?.length || minScore !== undefined ? { fields, minScore } : null;
}

export function choiceLabels(value: PoolChoices, locale: Locale) {
  const t = translator(locale);
  const names = POOL_FIELDS.filter((f) => value.fields?.includes(f.slug)).map((f) => topicName(f.slug, f.name, locale));
  const fields = names.length > 2
    ? t(`${names[0]} 等 ${names.length} 个方向`, `${names[0]} +${names.length - 1}`)
    : names.join(t(" 或 ", " or "));
  const score = value.minScore !== undefined ? t(`≥ ${value.minScore} 分`, `≥ ${value.minScore}`) : "";
  return { fields, allNames: names.join(t("、", ", ")), score, summary: [fields, score].filter(Boolean).join(" · ") };
}

/** One row even with many fields. On phones these sit beside the existing category and tag chips. */
export function PoolFilterSummary({ phone = false }: { phone?: boolean }) {
  const [params] = useSearchParams();
  const t = useT();
  const locale = useLocale();
  const applied = appliedPoolFilters(params);
  if (!applied) return null;
  const { fields, allNames, score } = choiceLabels(applied, locale);
  const chip = "inline-flex h-11 shrink-0 items-center gap-1 rounded-full bg-accent-soft pl-3 pr-2 text-ui-label font-medium text-accent transition-opacity hover:opacity-80 active:opacity-60 lg:h-8 touch:h-11";
  const parts = (
    <>
      {fields && (
        <Link to={feedListPath("/all", params, { fields: null })} rel="nofollow" aria-label={t(`取消方向筛选：${allNames}`, `Clear fields: ${allNames}`)} title={allNames} className={`${chip} max-w-[48vw] lg:max-w-[60%]`}>
          <span className="truncate">{fields}</span>
          <IconClose className="shrink-0" size={14} strokeWidth={2} />
        </Link>
      )}
      {score && (
        <Link to={feedListPath("/all", params, { minScore: null })} rel="nofollow" aria-label={t(`取消最低评分：${score}`, `Clear minimum score: ${score}`)} className={chip}>
          {score}
          <IconClose size={14} strokeWidth={2} />
        </Link>
      )}
      {fields && score && (
        <Link to={feedListPath("/all", params, { fields: null, minScore: null })} rel="nofollow" aria-label={t("清空技术方向与评分", "Clear fields and score")} className="inline-flex h-11 shrink-0 items-center px-2 text-ui-label text-ink-3 hover:text-ink lg:h-8 touch:h-11">
          {t("清空", "Clear")}
        </Link>
      )}
    </>
  );
  return phone ? parts : <div className="mb-4 -mt-2 hidden items-center gap-2 lg:flex">{parts}</div>;
}

/** Desktop: a panel anchored to the title row, without displacing the search field or the list. */
export function PoolFilterButton() {
  const [params] = useSearchParams();
  const t = useT();
  const { key } = useLocation();
  // Reopening during the exit transition must mount a fresh draft, even at the same address.
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  const open = openedAt !== null;
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const applied = appliedPoolFilters(params);
  const close = () => {
    setOpenedAt(null);
    trigger.current?.focus({ preventScroll: true });
  };
  useEffect(() => setOpenedAt(null), [key]);
  useEffect(() => {
    if (!open) return;
    panel.current?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpenedAt(null);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  if (!POOL_FIELDS.length && !ITEM_COPY.showScore) return null;
  return (
    <div ref={root} className="relative ml-auto hidden shrink-0 lg:block" onKeyDown={(event) => {
      if (open && event.key === "Escape") { event.preventDefault(); close(); }
    }}>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(event) => setOpenedAt(open ? null : event.timeStamp)}
        className={`press inline-flex h-9 items-center gap-1.5 rounded-full border px-3.5 text-ui-label font-medium touch:h-11 ${applied || open ? "border-accent/35 bg-accent-soft text-accent" : "border-line-strong bg-surface text-ink-2 hover:border-ink-4 hover:text-ink"}`}
      >
        <IconFilter size={16} />
        {t("筛选", "Filter")}
      </button>
      <Presence show={open} motion="pop">
        <div ref={panel} id={id} role="dialog" tabIndex={-1} aria-label={t("筛选动态", "Filter news")}
          className="absolute right-0 top-[calc(100%+8px)] z-50 max-h-[calc(100dvh-110px)] w-[580px] origin-top-right overflow-y-auto overscroll-contain rounded-panel border border-line bg-raised shadow-[var(--shadow-pop)] outline-none">
          <PoolFilterForm key={openedAt} onClose={close} />
        </div>
      </Presence>
    </div>
  );
}

const option = (on: boolean) =>
  `press flex min-h-11 min-w-0 items-center justify-center gap-1 border px-1.5 py-1 text-ui-label leading-snug lg:min-h-9 touch:min-h-11 ${on
    ? "border-accent/60 bg-accent-soft font-semibold text-accent"
    : "border-transparent bg-well font-medium text-ink-2 hover:border-accent/50 hover:text-ink"}`;

/** The same draft editor in the desktop panel and the second screen of the phone's filter sheet. */
export function PoolFilterForm({ onClose }: { onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const applied = appliedPoolFilters(params);
  const [fields, setFields] = useState(applied?.fields ?? []);
  const initial = String(applied?.minScore ?? "");
  const [preset, setPreset] = useState(PRESETS.includes(initial) ? initial : "");
  const [custom, setCustom] = useState(PRESETS.includes(initial) ? "" : initial);
  const [last] = useState(() => applied ? null : readLastPoolFilters());
  const score = custom || preset;
  const invalid = score !== "" && (!/^\d{1,3}$/.test(score) || Number(score) > 100);
  const errorId = useId();

  const apply = (value: PoolChoices) => {
    onClose();
    saveLastPoolFilters(value);
    // Re-applying the current choices on page N should not lose the reader's place.
    if (poolTabValue(value) === poolTabValue(applied ?? {})) return;
    void navigate(feedListPath("/all", params, { fields: value.fields ?? null, minScore: value.minScore ?? null }));
  };

  return (
    <form
      className="px-4 pt-1 lg:px-5 lg:pt-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!invalid) apply({ fields: fields.length ? fields : undefined, minScore: score === "" ? undefined : Number(score) });
      }}
    >
      {last && (
        <button type="button" onClick={() => apply(last)} className="press mb-3 flex min-h-11 max-w-full items-center gap-1.5 rounded-full bg-accent-soft px-3 text-ui-label font-medium text-accent lg:min-h-9 touch:min-h-11">
          <IconHistory size={15} className="shrink-0" />
          <span className="truncate">{t("沿用上次", "Use last filters")} · {choiceLabels(last, locale).summary}</span>
        </button>
      )}
      {POOL_FIELDS.length > 0 && (
        <fieldset className="mb-4 min-w-0">
          <legend className="mb-2 text-ui-body-sm font-semibold text-ink">
            {t("技术方向", "Tech fields")}
            <span className="ml-2 text-ui-caption-lg font-normal text-ink-3">{t("可多选，符合任一即可", "Match any selection")}</span>
          </legend>
          <div className="grid grid-cols-2 gap-1.5 min-[432px]:grid-cols-3 min-[600px]:grid-cols-4 lg:gap-2">
            {POOL_FIELDS.map(({ slug, name }) => {
              const on = fields.includes(slug);
              return (
                <button key={slug} type="button" aria-pressed={on} className={`${option(on)} rounded-tile`}
                  onClick={() => setFields(on ? fields.filter((f) => f !== slug) : [...fields, slug])}>
                  {on && <IconCheck size={14} strokeWidth={2.5} className="shrink-0" />}
                  {topicName(slug, name, locale)}
                </button>
              );
            })}
          </div>
        </fieldset>
      )}
      {ITEM_COPY.showScore && (
        <fieldset className="mb-4 min-w-0">
          <legend className="mb-2 text-ui-body-sm font-semibold text-ink">
            {t("最低 AI 评分", "Minimum AI score")}
            <span className="ml-2 text-ui-caption-lg font-normal text-ink-3">{t("含所选分数", "Inclusive")}</span>
          </legend>
          <div className="grid grid-cols-[repeat(4,minmax(0,1fr))_minmax(74px,1.3fr)] gap-1.5 lg:gap-2">
            {PRESETS.map((value) => (
              <button key={value} type="button" aria-pressed={!custom && preset === value} className={`${option(!custom && preset === value)} rounded-full`}
                onClick={() => { setCustom(""); setPreset(value); }}>
                {value ? `${value}+` : t("不限", "Any")}
              </button>
            ))}
            <input
              type="text" inputMode="numeric" autoComplete="off" value={custom}
              onChange={(event) => { setCustom(event.target.value); setPreset(""); }}
              placeholder={t("自定义", "Custom")}
              aria-label={t("自定义最低 AI 评分，0 到 100 的整数", "Custom minimum AI score, whole number from 0 to 100")}
              aria-invalid={invalid} aria-describedby={invalid ? errorId : undefined}
              className={`num min-w-0 rounded-full border px-1 text-center text-ui-body-lg placeholder:text-ui-label placeholder:text-ink-3 focus:border-accent lg:text-ui-label touch:text-ui-body-lg ${invalid ? "border-hot text-hot" : custom ? "border-accent/60 bg-accent-soft text-accent" : "border-line-strong bg-surface text-ink"}`}
            />
          </div>
          {invalid && <p id={errorId} role="alert" className="mt-2 text-ui-label text-hot">{t("请输入 0 到 100 之间的整数", "Enter a whole number from 0 to 100.")}</p>}
        </fieldset>
      )}
      <div className="sticky bottom-0 flex items-center gap-1 border-t border-line-soft bg-surface pt-2 lg:bg-raised lg:py-3">
        <button type="button" className="mr-auto min-h-11 px-2 text-ui-label text-ink-3 hover:text-ink lg:min-h-9 touch:min-h-11"
          onClick={() => { setFields([]); setCustom(""); setPreset(""); }}>{t("重置", "Reset")}</button>
        <button type="button" className="min-h-11 px-3 text-ui-label text-ink-3 hover:text-ink lg:min-h-9 touch:min-h-11" onClick={onClose}>{t("取消", "Cancel")}</button>
        <button type="submit" disabled={invalid} className={buttonClass("primary")}>{t("查看动态", "View news")}</button>
      </div>
    </form>
  );
}
