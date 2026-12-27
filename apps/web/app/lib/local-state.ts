// Reader state kept in this browser. Existing readers' keys and saved formats must stay readable as-is.
import type { StarredItem } from "@aihot/contracts/sync";
import { parsePoolTab, poolTabValue, type PoolChoices } from "@aihot/contracts/pool-filters";
import { ARTICLE_ID_PATTERN } from "@aihot/contracts/taxonomy";
import { useEffect, useSyncExternalStore } from "react";
import { beijingDate } from "@aihot/contracts/time";
import { isLocalStorageEvent, readJson, readRaw, writeRaw } from "./browser-storage.ts";
import { L, pagePath, type Phrase } from "./i18n.ts";
import { watchMediaQuery } from "./media-query.ts";

export const KEYS = {
  starred: "aihot-starred-items",
  read: "aihot-read-items",
  unreadOnly: "aihot-unread-only",
  theme: "aihot-theme",
  font: "aihot-font",
  changelogSeen: "aihot-changelog-seen-version",
  feedbackDraft: "aihot-feedback-draft-v1",
  recentSearches: "aihot-recent-searches",
  poolFilters: "aihot-pool-filters",
  englishHint: "aihot-english-hint-dismissed",
} as const;

const STARRED_LIMIT = 500;
const READ_LIMIT = 5000;
const RECENT_SEARCH_LIMIT = 10;
const RECENT_SEARCH_MAX_CHARS = 200;
const IMPORT_MAX_CHARS = 2_000_000;

// change notification (same tab via events, other tabs via the storage event)
const listeners = new Map<string, Set<() => void>>();
let subscribers = 0;
function emit(key?: string) {
  for (const [subscribedKey, callbacks] of listeners) {
    if (key === undefined || key === subscribedKey) for (const callback of callbacks) callback();
  }
}
function onStorage(event: StorageEvent) {
  if (!isLocalStorageEvent(event)) return;
  if (event.key === null || event.key === KEYS.font) unsavedFont = undefined;
  if (event.key === null || event.key === KEYS.unreadOnly) unsavedUnreadOnly = undefined;
  if (event.key === null) cache.clear();
  else cache.delete(event.key);
  // Clear the snapshot once, before notifying all cards. Each key is parsed at most once.
  emit(event.key ?? undefined);
}
function subscribeKey(key: string) {
  return (listener: () => void) => {
    let callbacks = listeners.get(key);
    if (!callbacks) listeners.set(key, callbacks = new Set());
    callbacks.add(listener);
    if (subscribers++ === 0) window.addEventListener("storage", onStorage);
    return () => {
      callbacks.delete(listener);
      if (callbacks.size === 0) listeners.delete(key);
      if (--subscribers === 0) window.removeEventListener("storage", onStorage);
    };
  };
}
const subscribeStarred = subscribeKey(KEYS.starred);
const subscribeRead = subscribeKey(KEYS.read);
const subscribeUnreadOnly = subscribeKey(KEYS.unreadOnly);
const subscribeTheme = subscribeKey(KEYS.theme);
const subscribeFont = subscribeKey(KEYS.font);
const subscribeChangelog = subscribeKey(KEYS.changelogSeen);
const subscribeRecentSearches = subscribeKey(KEYS.recentSearches);

// Snapshot cache so useSyncExternalStore gets stable references between changes.
const cache = new Map<string, unknown>();
function cached<T>(key: string, compute: () => T): T {
  if (!cache.has(key)) cache.set(key, compute());
  return cache.get(key) as T;
}
function invalidate(key: string) {
  cache.delete(key);
  emit(key);
}

/**
 * One JSON-backed localStorage key, sharing the single cross-tab storage listener (with isLocalStorageEvent filtering).
 * Returns `none` during SSR/hydration; when storage is blocked or full, keeps this visit's last saved value in memory.
 */
export function createLocalStore<T>(key: string, parse: (raw: unknown) => T, none: T) {
  let unsaved: { value: T } | null = null;
  const current = (): T => (unsaved ? unsaved.value : cached(key, () => parse(readJson(key))));
  const reread = () => {
    if (!unsaved) cache.delete(key);
  };
  const onKey = subscribeKey(key);
  const subscribe = (listener: () => void) => {
    // Another tab may have changed it while nothing here was subscribed.
    if (!listeners.get(key)?.size) reread();
    return onKey(listener);
  };
  return {
    use: (): T => useSyncExternalStore(subscribe, current, () => none),
    /** Calls `listener` on every change, in this tab or another, for code outside React (e.g. account sync). */
    watch: subscribe,
    /** Re-reads storage before a change, so one made in another tab is not overwritten. */
    fresh: (): T => {
      reread();
      return current();
    },
    /** Saves it; the page keeps the change for this visit even when the browser will not store it. */
    save: (next: T): boolean => {
      const saved = writeRaw(key, JSON.stringify(next));
      unsaved = saved ? null : { value: next };
      if (saved) cache.set(key, next);
      else cache.delete(key);
      emit(key);
      return saved;
    },
  };
}

/** Only an explicitly applied field/score choice, never the search or a visited URL. */
export function saveLastPoolFilters({ fields, minScore }: PoolChoices) {
  const value = poolTabValue({ fields, minScore });
  if (value) writeRaw(KEYS.poolFilters, value);
}

export function readLastPoolFilters(): PoolChoices | null {
  const { tab: _tab, ...choices } = parsePoolTab(readRaw(KEYS.poolFilters));
  return choices.fields || choices.minScore !== undefined ? choices : null;
}

// starred
type StoredStar = Pick<StarredItem, "id" | "title"> & Record<string, unknown>;

function isStoredStar(v: unknown): v is StoredStar {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.id === "string" && ARTICLE_ID_PATTERN.test(o.id) && typeof o.title === "string";
}

// A parseable instant can still overflow when shifted into the page's display timezone.
function isDisplayableDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    beijingDate(value);
    return true;
  } catch {
    return false;
  }
}

function normalizeStarred(v: StoredStar): StarredItem {
  return {
    id: v.id,
    title: v.title,
    summary: typeof v.summary === "string" ? v.summary : null,
    sourceName: typeof v.sourceName === "string" ? v.sourceName : "",
    savedAt: isDisplayableDate(v.savedAt) ? v.savedAt : new Date().toISOString(),
    publishedAt: isDisplayableDate(v.publishedAt) ? v.publishedAt : null,
    score: typeof v.score === "number" ? v.score : null,
    aiSelected: v.aiSelected === true,
  };
}

export function getStarred(): StarredItem[] {
  return cached(KEYS.starred, () => {
    const parsed = readJson(KEYS.starred);
    return Array.isArray(parsed) ? parsed.filter(isStoredStar).map(normalizeStarred) : [];
  });
}

const starredSetCache = { items: null as StarredItem[] | null, ids: new Set<string>() };
function isStarred(id: string): boolean {
  const items = getStarred();
  if (starredSetCache.items !== items) {
    starredSetCache.items = items;
    starredSetCache.ids = new Set(items.map((item) => item.id));
  }
  return starredSetCache.ids.has(id);
}

export function toggleStar(item: Omit<StarredItem, "savedAt">): boolean {
  if (starredUnreadable()) return false;
  // Read this key again before editing: a different tab's storage event can still be on its way.
  cache.delete(KEYS.starred);
  const list = getStarred();
  const exists = list.some((s) => s.id === item.id);
  const next = exists ? list.filter((s) => s.id !== item.id) : [{ ...item, savedAt: new Date().toISOString() }, ...list].slice(0, (list.length > STARRED_LIMIT ? list.length + 1 : STARRED_LIMIT));
  const saved = writeRaw(KEYS.starred, JSON.stringify(next));
  invalidate(KEYS.starred);
  return saved && !exists;
}

/** Calls `listener` whenever the stars change, in this tab or another, for code outside React (a sync). */
export const watchStarred = (listener: () => void) => subscribeStarred(listener);

/** Stores this list as the stars, newest first; false when nothing was saved. */
// Account merges can exceed the ordinary 500-item local window; never trim an imported account snapshot.
export function replaceStarred(items: StarredItem[]): boolean {
  const saved = writeRaw(KEYS.starred, JSON.stringify(items));
  invalidate(KEYS.starred);
  return saved;
}

export function removeStar(id: string) {
  if (starredUnreadable()) return;
  cache.delete(KEYS.starred);
  writeRaw(KEYS.starred, JSON.stringify(getStarred().filter((s) => s.id !== id)));
  invalidate(KEYS.starred);
}

/** Puts back a star just removed (收藏 page), as it was: its own savedAt, at its place among the newer and older ones. */
export function restoreStar(item: StarredItem): boolean {
  if (starredUnreadable()) return false;
  cache.delete(KEYS.starred);
  const list = getStarred();
  if (list.some((s) => s.id === item.id)) return true;
  // Full again since it was taken out (an import filled the place): it stays out, as a new star would not fit either.
  if (list.length >= STARRED_LIMIT) return false;
  const at = list.findIndex((s) => s.savedAt < item.savedAt);
  const next = at < 0 ? [...list, item] : [...list.slice(0, at), item, ...list.slice(at)];
  const saved = writeRaw(KEYS.starred, JSON.stringify(next));
  invalidate(KEYS.starred);
  return saved;
}

// read items (LRU, newest first)
export function getReadIds(): string[] {
  return cached(KEYS.read, () => {
    const parsed = readJson(KEYS.read);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && ARTICLE_ID_PATTERN.test(v)).slice(0, READ_LIMIT) : [];
  });
}

const readSetCache = { ids: null as string[] | null, set: new Set<string>() };
function getReadSet(): Set<string> {
  const ids = getReadIds();
  if (readSetCache.ids !== ids) {
    readSetCache.ids = ids;
    readSetCache.set = new Set(ids);
  }
  return readSetCache.set;
}

export function markRead(id: string) {
  if (!ARTICLE_ID_PATTERN.test(id)) return;
  cache.delete(KEYS.read);
  const ids = getReadIds();
  if (ids[0] === id) return;
  const next = [id, ...ids.filter((v) => v !== id)].slice(0, READ_LIMIT);
  writeRaw(KEYS.read, JSON.stringify(next));
  invalidate(KEYS.read);
}

// Keep a reader's filter choice independently of a particular list's saved scroll position.
let unsavedUnreadOnly: boolean | undefined;
function getUnreadOnly(): boolean {
  return unsavedUnreadOnly ?? (readRaw(KEYS.unreadOnly) === "true");
}
export function setUnreadOnly(value: boolean) {
  unsavedUnreadOnly = writeRaw(KEYS.unreadOnly, value ? "true" : null) ? undefined : value;
  emit(KEYS.unreadOnly);
}
export function useUnreadOnly(): boolean {
  return useSyncExternalStore(subscribeUnreadOnly, getUnreadOnly, () => false);
}

// appearance
export type FontPreference = "browser" | null;
let unsavedFont: FontPreference | undefined;

export function getFontPreference(): FontPreference {
  return unsavedFont !== undefined ? unsavedFont : readRaw(KEYS.font) === "browser" ? "browser" : null;
}

export function setFontPreference(pref: FontPreference) {
  // A denied write still leaves the choice usable in this tab, like an unsaved preference.
  unsavedFont = writeRaw(KEYS.font, pref) ? undefined : pref;
  emit(KEYS.font);
}

export type ThemePreference = "light" | "dark" | null;

export function getThemePreference(): ThemePreference {
  const v = readRaw(KEYS.theme);
  return v === "light" || v === "dark" ? v : null;
}

export function setThemePreference(pref: ThemePreference) {
  writeRaw(KEYS.theme, pref);
  invalidate(KEYS.theme);
}

export function resolvedTheme(pref: ThemePreference = getThemePreference()): "light" | "dark" {
  if (pref) return pref;
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

export const THEME_COLOR = { light: "#faf9f6", dark: "#13191c" } as const;

/** Puts a theme on the page: the document's data-theme and the browser's theme colour. */
export function applyTheme(theme: "light" | "dark", followsSystem: boolean) {
  document.documentElement.setAttribute("data-theme", theme);
  // The two theme-color tags answer the system scheme; a chosen theme sets both to its own colour.
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const scheme = meta.getAttribute("media")?.includes("dark") ? "dark" : "light";
    meta.content = followsSystem ? THEME_COLOR[scheme] : THEME_COLOR[theme];
  }
}

/**
 * Keeps the page on the reader's theme after the first paint: a choice made in another tab or by an
 * import, and the system switching between light and dark while the page follows it.
 */
export function useAppearanceSync() {
  const pref = useThemePreference();
  const font = useFontPreference();
  useEffect(() => {
    document.documentElement.setAttribute("data-font", getFontPreference() ?? "system");
  }, [font]);
  useEffect(() => {
    // Read the stored choice itself: during hydration the hook still reports the server's "none".
    const current = getThemePreference();
    applyTheme(resolvedTheme(current), current === null);
    if (current !== null) return;
    let query: MediaQueryList;
    try {
      query = window.matchMedia("(prefers-color-scheme: dark)");
    } catch {
      return;
    }
    const onChange = () => applyTheme(query.matches ? "dark" : "light", true);
    return watchMediaQuery(query, onChange);
  }, [pref]);
}

/**
 * Calls `onChange` once the page shows another appearance, for drawings that read their colours and fonts
 * from it: "theme" when the colours change (the reader's choice, or the system's while the page follows
 * it), "font" when the font preference does. Returns the unsubscribe.
 */
export function watchAppearance(onChange: (change: "theme" | "font") => void): () => void {
  const observer = new MutationObserver((records) => {
    for (const change of new Set(records.map((r) => (r.attributeName === "data-font" ? "font" : "theme")))) onChange(change);
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-font"] });
  return () => observer.disconnect();
}

/** Inline script run before paint so the first frame already has the reader's appearance. */
export const APPEARANCE_BOOT_SCRIPT = `(function(){var f='system';try{f=localStorage.getItem('${KEYS.font}')==='browser'?'browser':'system'}catch(e){}document.documentElement.setAttribute('data-font',f);try{var t=localStorage.getItem('${KEYS.theme}');if(t==='light'||t==='dark'){var c=t==='dark'?'${THEME_COLOR.dark}':'${THEME_COLOR.light}';document.querySelectorAll('meta[name="theme-color"]').forEach(function(m){m.content=c})}else{t=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}document.documentElement.setAttribute('data-theme',t)}catch(e){document.documentElement.setAttribute('data-theme','light')}})();`;

// changelog red dot
function getChangelogSeen(): string | null {
  const v = readRaw(KEYS.changelogSeen);
  return v && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) ? v : null;
}

export function setChangelogSeen(version: string) {
  writeRaw(KEYS.changelogSeen, version);
  invalidate(KEYS.changelogSeen);
}

// recent searches (newest first, at most RECENT_SEARCH_LIMIT; this browser only)
function getRecentSearches(): string[] {
  return cached(KEYS.recentSearches, () => {
    const parsed = readJson(KEYS.recentSearches);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.trim() !== "").slice(0, RECENT_SEARCH_LIMIT) : [];
  });
}

/** Puts a search first (the same words in another case replace the older entry). */
export function addRecentSearch(query: string) {
  const q = query.trim().slice(0, RECENT_SEARCH_MAX_CHARS);
  if (!q) return;
  const rest = getRecentSearches().filter((v) => v.toLowerCase() !== q.toLowerCase());
  writeRaw(KEYS.recentSearches, JSON.stringify([q, ...rest].slice(0, RECENT_SEARCH_LIMIT)));
  invalidate(KEYS.recentSearches);
}

export function clearRecentSearches() {
  writeRaw(KEYS.recentSearches, null);
  invalidate(KEYS.recentSearches);
}

// the page the reader was on (feedback records where a problem was seen)
const LAST_PAGE_KEY = "aihot:last-page";
const NOT_A_PLACE = /^\/(feedback|more|admin)([/?#]|$)/;

/** Called on every in-site navigation: remembers the latest real page, never feedback, "更多" or the admin, in either language. */
export function rememberPage(path: string) {
  if (!NOT_A_PLACE.test(pagePath(path))) writeRaw(LAST_PAGE_KEY, path, "session");
}

export function lastPage(): string | null {
  const v = readRaw(LAST_PAGE_KEY, "session");
  return v && v.startsWith("/") && !v.startsWith("//") ? v : null;
}

// export / import (version 1)
export interface ExportBundle {
  version: 1;
  starred: StarredItem[];
  read: string[];
  theme: "light" | "dark" | "auto" | null;
  font?: "system" | "browser";
}

export function exportBundle(): ExportBundle {
  const pref = getThemePreference();
  return { version: 1, starred: getStarred(), read: getReadIds(), theme: pref ?? "auto", font: getFontPreference() ?? "system" };
}

export interface ImportReport {
  starredAdded: number;
  starredSkipped: number;
  readAdded: number;
  readSkipped: number;
  themeApplied: boolean;
  fontApplied: boolean;
  /** The stars were saved but the read marks could not be (storage full or unavailable). */
  readFailed: boolean;
}

/** An import that wrote nothing, and why, in both languages: the page shows the reason in its own. */
export class ImportError extends Error {
  readonly reason: Phrase;
  constructor(reason: Phrase) {
    super(reason.zh);
    this.reason = reason;
  }
}

/** Merge: existing stars are not overwritten, read ids are unioned, appearance only if unset. */
export function importBundle(text: string): ImportReport {
  if (text.length > IMPORT_MAX_CHARS) throw new ImportError(L("文件太大，导入不了。", "This file is too large to import."));
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ImportError(L("打不开这个文件。请选之前从收藏页导出的备份文件。", "Couldn't open this file. Choose a backup you exported from Saved."));
  }
  const d = data as Partial<ExportBundle>;
  if (!d || typeof d !== "object" || d.version !== 1) throw new ImportError(L("这不是收藏备份文件。请选之前从收藏页导出的那个文件。", "This isn't a Saved backup. Choose the file you exported from Saved."));
  return mergeLocalData({
    starred: Array.isArray(d.starred) ? d.starred : [],
    read: Array.isArray(d.read) ? d.read : [],
    theme: d.theme ?? null,
    font: d.font ?? null,
  });
}

/** Stored stars that cannot be read (not JSON, not a list): an import must not write over them. */
function starredUnreadable(): boolean {
  const raw = readRaw(KEYS.starred);
  if (!raw) return false;
  try {
    return !Array.isArray(JSON.parse(raw));
  } catch {
    return true;
  }
}

function mergeLocalData(incoming: { starred: unknown[]; read: unknown[]; theme: unknown; font?: unknown }): ImportReport {
  // The reader's own data stays recoverable (export it, or fix it) rather than replaced by the import.
  if (starredUnreadable()) throw new ImportError(L("这台设备上已有的收藏数据无法读取，为避免覆盖，这次没有导入。", "Couldn't read the saved items on this device. Nothing was imported so your data isn't overwritten."));
  cache.clear();
  const current = getStarred();
  const have = new Set(current.map((s) => s.id));
  const additions: StarredItem[] = [];
  let starredSkipped = 0;
  for (const s of incoming.starred) {
    if (!isStoredStar(s)) { starredSkipped++; continue; }
    if (have.has(s.id)) continue;
    have.add(s.id);
    additions.push(normalizeStarred(s));
  }
  const room = Math.max(0, STARRED_LIMIT - current.length);
  const accepted = additions.slice(0, room);
  starredSkipped += additions.length - accepted.length;
  const mergedStarred = [...current, ...accepted].sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt));
  // An import is reported only after it was written; a failure here leaves the browser as it was.
  if (!writeRaw(KEYS.starred, JSON.stringify(mergedStarred))) throw new ImportError(L("浏览器存储已满或不可用，这次没有导入任何内容。", "Browser storage is full or unavailable, so nothing was imported."));

  const readIds = getReadIds();
  const readHave = new Set(readIds);
  const readAdditions: string[] = [];
  let readSkipped = 0;
  for (const id of incoming.read) {
    if (typeof id !== "string" || !ARTICLE_ID_PATTERN.test(id)) { readSkipped++; continue; }
    if (readHave.has(id)) continue;
    readHave.add(id);
    readAdditions.push(id);
  }
  const readRoom = Math.max(0, READ_LIMIT - readIds.length);
  readSkipped += Math.max(0, readAdditions.length - readRoom);
  const readFailed = !writeRaw(KEYS.read, JSON.stringify([...readIds, ...readAdditions.slice(0, readRoom)]));

  let themeApplied = false;
  if (!getThemePreference() && (incoming.theme === "light" || incoming.theme === "dark")) {
    themeApplied = writeRaw(KEYS.theme, incoming.theme);
  }
  const fontApplied = !getFontPreference() && incoming.font === "browser" && writeRaw(KEYS.font, "browser");
  cache.clear();
  emit();
  return { starredAdded: accepted.length, starredSkipped, readAdded: readFailed ? 0 : Math.min(readAdditions.length, readRoom), readSkipped, themeApplied, fontApplied, readFailed };
}

/** Imports from elsewhere (the site's modules') merge through the same path. */
export { mergeLocalData };

// React hooks
const EMPTY_STARRED: StarredItem[] = [];
const EMPTY_SET = new Set<string>();

export function useStarred(): StarredItem[] {
  return useSyncExternalStore(subscribeStarred, getStarred, () => EMPTY_STARRED);
}

export function useIsStarred(id: string): boolean {
  return useSyncExternalStore(subscribeStarred, () => isStarred(id), () => false);
}

export function useReadSet(): Set<string> {
  return useSyncExternalStore(subscribeRead, getReadSet, () => EMPTY_SET);
}

export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribeTheme, getThemePreference, () => null);
}

export function useFontPreference(): FontPreference {
  return useSyncExternalStore(subscribeFont, getFontPreference, () => null);
}

export function useChangelogSeen(): string | null {
  return useSyncExternalStore(subscribeChangelog, getChangelogSeen, () => null);
}

const NO_SEARCHES: string[] = [];
export function useRecentSearches(): string[] {
  return useSyncExternalStore(subscribeRecentSearches, getRecentSearches, () => NO_SEARCHES);
}
