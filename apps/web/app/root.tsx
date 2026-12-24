import {
  isRouteErrorResponse, Links, Meta, Outlet, Scripts, ScrollRestoration, useLoaderData, useLocation, useNavigation, useRevalidator, useRouteError, useRouteLoaderData, type ShouldRevalidateFunction,
} from "react-router";
import { latestVersion } from "./lib/changelog-version.server";
import { SITE } from "@aihot/site";
import { RingMark } from "@aihot/site/brand/Logo.tsx";
import { useEffect, useState, type ReactNode } from "react";
import type { Route } from "./+types/root";
import "./app.css";
import { Sidebar } from "./components/shell/Sidebar";
import { TabBar } from "./components/shell/TabBar";
import { PullToRefresh } from "./components/shell/PullToRefresh";
import { usePageTransition } from "./components/shell/transitions";
import { useDisclosureMotion } from "./lib/disclosure";
import { useQuietScrollbars } from "./lib/scrollbars";
import { SearchOverlay } from "./features/search/SearchOverlay";
import { BackToTop, NavigationProgress, refreshAsked } from "./components/shell/Chrome";
import { EnglishHint } from "./components/shell/EnglishHint";
import { buttonClass } from "./components/ui/Controls";
import { rememberPage, APPEARANCE_BOOT_SCRIPT, THEME_COLOR, useAppearanceSync } from "./lib/local-state";
import { streamsLoaderScript, TEXT_ENCODER_STREAM_BOOT_SCRIPT } from "./lib/stream-compat";
import streamsPonyfillUrl from "web-streams-polyfill/dist/ponyfill.js?url&no-inline";
import { documentRead } from "./lib/api.server";
import { useHydrated, useHydratedFlag } from "./lib/hydration";
import { titled } from "./lib/seo";
import { webModules } from "./site-modules";
import { Link } from "./lib/link";
import { feedPath, localeOf, translator, useLocale, useT } from "./lib/i18n";

// Runs before route modules (including English labels evaluated on import) and web-vitals.
// Older Blink shells lack Array.prototype.at even when the rest of the page hydrates.
const ARRAY_AT = 'if(!Array.prototype.at)Object.defineProperty(Array.prototype,"at",{configurable:true,writable:true,value:function at(i){var n=this.length,k=Math.trunc(+i)||0;if(k<0)k+=n;if(k>=0&&k<n)return this[k]}})';

export const links: Route.LinksFunction = () => [
  { rel: "icon", href: "/favicon.ico", sizes: "any" },
  { rel: "icon", type: "image/png", href: "/icon.png" },
  { rel: "apple-touch-icon", href: "/apple-icon.png" },
  { rel: "manifest", href: "/manifest.webmanifest" },
];

/** The release rendering this document: once a newer one is deployed, a render error reloads the page (entry.client). */
export function loader({ request, context }: Route.LoaderArgs) {
  for (const m of webModules()) {
    const headers = m.root?.documentHeaders?.(request);
    if (headers) context.set(documentRead, { ...context.get(documentRead), ...headers });
  }
  return { changelogVersion: latestVersion, release: process.env.AIHOT_RELEASE ?? null };
}

export const shouldRevalidate: ShouldRevalidateFunction = () => false;

export function Layout({ children }: { children: React.ReactNode }) {
  const site = useRouteLoaderData<typeof loader>("root");
  const [documentRelease] = useState(site?.release ?? null);
  const locale = useLocale();
  const t = useT();
  return (
    <html lang={locale === "en" ? "en" : SITE.locale} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        {documentRelease && <meta name="aihot-release" content={documentRelease} />}
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <meta name="theme-color" media="(prefers-color-scheme: light)" content={THEME_COLOR.light} />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content={THEME_COLOR.dark} />
        <meta name="apple-mobile-web-app-title" content={SITE.name} />
        <script dangerouslySetInnerHTML={{ __html: ARRAY_AT }} />
        <script dangerouslySetInnerHTML={{ __html: streamsLoaderScript(streamsPonyfillUrl) }} />
        <script dangerouslySetInnerHTML={{ __html: TEXT_ENCODER_STREAM_BOOT_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: APPEARANCE_BOOT_SCRIPT }} />
        {webModules().map((m) => m.root?.bootScript && <script key={m.name} dangerouslySetInnerHTML={{ __html: m.root.bootScript }} />)}
        <Meta />
        <Links />
        <link rel="alternate" type="application/rss+xml" title={t(`${SITE.name} — 精选`, `${SITE.name} — Top Picks`)} href={feedPath("/feed.xml", locale)} />
      </head>
      <body>
        {children}
        <ScrollRestoration getKey={(location) => location.key} />
        <Scripts />
      </body>
    </html>
  );
}

/** Only a page nobody matched falls back to this; every page names itself. */
export function meta({ error, location }: Route.MetaArgs) {
  if (!error) return [];
  const t = translator(localeOf(location.pathname));
  const status = isRouteErrorResponse(error) ? error.status : 500;
  const label = status === 410
    ? t("页面已下架", "Page removed")
    : status === 404
      ? t("页面不存在", "Page not found")
      : t("暂时无法加载", "Can't load this page");
  return [{ title: titled(label) }, { name: "robots", content: "noindex" }];
}

/** Sidebar, main column and phone tab bar around a page (or an error). */
function SiteShell({ changelogVersion, children }: { changelogVersion: string | null; children: ReactNode }) {
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const asked = revalidator.state === "loading" && refreshAsked.current;
  const t = useT();
  // The phone search and pull-to-refresh are client-side, mounted once the page is interactive.
  const interactive = useHydrated();
  return (
    // The desktop shell also opens on large phones held sideways, where the notch takes a side: the whole
    // shell keeps clear of it (the phone shell does so through its gutters).
    <div className="flex min-h-dvh lg:pl-[env(safe-area-inset-left)] lg:pr-[env(safe-area-inset-right)]">
      <NavigationProgress active={navigation.state === "loading" || asked} immediate={asked} />
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[70] focus:rounded-control focus:bg-surface focus:px-3 focus:py-2">
        {t("跳到正文", "Skip to content")}
      </a>
      <Sidebar changelogVersion={changelogVersion} />
      {/* Phone shell (≤ 699px): each page's top bar (PhoneBar), one centred column, the tab bar below.
          Desktop: the page fills the main area up to the list width (--page-max-wide), centred beyond it. */}
      <main id="main" className="min-w-0 flex-1 pb-[calc(72px+env(safe-area-inset-bottom))] lg:px-5 lg:pb-[72px] lg:pt-6 wide:px-7">
        <div className="mx-auto w-full max-w-[640px] pl-[var(--gutter-l)] pr-[var(--gutter-r)] lg:max-w-[var(--page-max-wide)] lg:px-0">
          {webModules().map((m) => m.root?.Top && <m.root.Top key={m.name} />)}
          {children}
        </div>
      </main>
      <TabBar changelogVersion={changelogVersion} />
      {interactive && <SearchOverlay />}
      {interactive && <PullToRefresh />}
      <BackToTop />
      <EnglishHint />
    </div>
  );
}

export default function App() {
  const meta = useLoaderData<typeof loader>();
  useHydratedFlag();
  useAppearanceSync();
  const { pathname, search } = useLocation();
  useEffect(() => rememberPage(pathname + search), [pathname, search]);
  usePageTransition();
  useDisclosureMotion();
  useQuietScrollbars();
  // iOS Safari only shows :active (pressed) styles once the document listens for touches.
  useEffect(() => {
    const noop = () => {};
    document.addEventListener("touchstart", noop, { passive: true });
    return () => document.removeEventListener("touchstart", noop);
  }, []);
  // Module admin pages (ModulePage.admin) have their own chrome.
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return <Outlet />;
  return (
    <>
      <SiteShell changelogVersion={meta.changelogVersion}>
        <Outlet />
      </SiteShell>
      {webModules().map((m) => m.root?.Bottom && <m.root.Bottom key={m.name} />)}
    </>
  );
}

export function ErrorBoundary() {
  useAppearanceSync();
  const error = useRouteError();
  const site = useRouteLoaderData<typeof loader>("root");
  const { pathname, search, hash } = useLocation();
  const t = useT();
  const status = isRouteErrorResponse(error) ? error.status : 500;
  const missing = status === 404 || status === 410;
  const gone = status === 410;
  useEffect(() => {
    if (!isRouteErrorResponse(error)) {
      (window as Window & { __aihotReportError?: (err: unknown, phase: string) => void }).__aihotReportError?.(error, "boundary");
    }
  }, [error]);
  const body = (
    <div className="flex min-h-[70vh] items-center justify-center px-2 py-16">
      <div className="max-w-sm text-center">
        <RingMark className="mx-auto mb-5 size-10 text-accent" />
        <div className="mono text-ui-caption text-ink-4">{status}</div>
        <h1 className="mt-1.5 text-ui-heading font-bold text-ink">
          {gone ? t("这条内容已下架", "This page has been removed") : missing ? t("找不到这个页面", "Page not found") : t("暂时无法加载", "Can't load this page")}
        </h1>
        <p className="mt-2 text-ui-label-lg leading-relaxed text-ink-3">
          {gone
            ? t("这条内容已经下架或撤回，可以去看看最新动态。", "This page has been removed or withdrawn. Browse the latest news instead.")
            : missing
              ? t("链接可能有误，或者这条内容已经下架。", "The link may be wrong, or this page has been taken down.")
              : t("页面暂时无法显示，请重新加载后再试。", "Something went wrong while loading this page. Reload and try again.")}
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2.5">
          {!missing && <Link reloadDocument to={pathname + search + hash} className={buttonClass("primary")}>
            {t("重新加载", "Reload")}
          </Link>}
          <Link reloadDocument to="/" className={buttonClass(missing ? "primary" : "secondary")}>
            {t("回到精选", "Back to Top Picks")}
          </Link>
          <Link reloadDocument to="/all" className={buttonClass("secondary")}>
            {t("浏览全部动态", "Browse all news")}
          </Link>
        </div>
      </div>
    </div>
  );
  // Admin errors stay out of the site's shell too.
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return body;
  // The modules' parts after the page stay: a gray page's 404 is where someone on the preview list signs in.
  return (
    <>
      <SiteShell changelogVersion={site?.changelogVersion ?? null}>{body}</SiteShell>
      {webModules().map((m) => m.root?.Bottom && <m.root.Bottom key={m.name} />)}
    </>
  );
}
