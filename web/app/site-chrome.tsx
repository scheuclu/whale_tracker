"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { ThemeProvider } from "next-themes";
import { embedTheme, isEmbedPath } from "@/lib/embed";

/**
 * The parts of the root layout that differ on an embed (`/embed/*`,
 * lib/embed.ts). An embed is a page of this site shown inside another site's
 * iframe, so it renders without the site's header and footer — and with
 * them, without the account button, the watchlist pill and the footer's
 * account links, which are what read the reader's sign-in. One root layout
 * serves both: a second root layout would mean moving every page into a
 * route group.
 *
 * Decided on the pathname, which every client component can read during
 * server rendering, so the HTML is right before any script runs.
 */

/** The site's header, scroll observer and footer: everywhere but an embed. */
export function SiteChrome({ children }: { children: React.ReactNode }) {
  return isEmbedPath(usePathname()) ? null : children;
}

/** `<main>`: the page column on the site, the whole frame on an embed. */
export function SiteMain({ children }: { children: React.ReactNode }) {
  if (isEmbedPath(usePathname())) return <main className="embed-main">{children}</main>;
  // page-flow sets the section rhythm (globals.css): 32px apart on a phone, 48px from sm.
  return (
    <main className="page-flow mx-auto w-full max-w-[1080px] px-4 pb-20 pt-7 sm:px-6 sm:pb-28 sm:pt-12">{children}</main>
  );
}

const THEME = { attribute: "class", defaultTheme: "system", enableSystem: true, disableTransitionOnChange: true } as const;

/**
 * next-themes, once for the whole document (a nested ThemeProvider is a
 * pass-through). On an embed, `?theme=light|dark` forces the scheme, so a
 * publisher with a light-only page can ask for a light chart; without it
 * the embed follows the reader's system setting. A forced theme is never
 * saved: next-themes writes its storage key only when the reader switches,
 * and an embed has no switch.
 */
export function SiteThemeProvider({ children }: { children: React.ReactNode }) {
  return isEmbedPath(usePathname()) ? (
    <EmbedThemeProvider>{children}</EmbedThemeProvider>
  ) : (
    <ThemeProvider {...THEME}>{children}</ThemeProvider>
  );
}

/**
 * Only an embed reads the query string here: every embed renders per request
 * (`dynamic = "force-dynamic"`), so `useSearchParams` has the request's
 * values on the server. On a page that may be prerendered it would bail the
 * whole document out to client rendering, which is why it sits in its own
 * component rather than in SiteThemeProvider.
 */
function EmbedThemeProvider({ children }: { children: React.ReactNode }) {
  const forced = embedTheme(useSearchParams().get("theme"));
  return (
    <ThemeProvider {...THEME} forcedTheme={forced}>
      {children}
    </ThemeProvider>
  );
}
