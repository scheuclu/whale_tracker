/**
 * The site's hook, in one place: the landing page's headline and the
 * default share card (app/page.tsx, app/opengraph-image.tsx) say the same
 * thing. The first impression is the alert (you will know when they
 * trade); the track record is the reason to care whom you follow, below
 * it. Its wording rules still apply wherever it is quoted
 * (lib/methodology.ts, `track-record`): the stock's move after the trade,
 * never anyone's profit, returns, alpha or "best trader"; not advice; not
 * evidence of wrongdoing.
 */

/** Two lines: the second is set in the secondary grey. */
export const HOOK_HEADLINE = ["When Congress trades,", "you’ll know."] as const;

/** The line under the headline: what the email is, and what it costs. */
export const HOOK_SUBLINE =
  "One email the morning after a member of Congress discloses a stock trade, with a heads-up when several members or company insiders pile into the same stock. Free, no password.";

/** The public X account that posts the alert log (src/whale/xpost.py). */
export const X_ACCOUNT = "@fatcatwatching";
export const X_ACCOUNT_URL = "https://x.com/fatcatwatching";
