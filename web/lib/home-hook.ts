/**
 * The site's hook, in one place: the landing page's headline and the
 * default share card (app/page.tsx, app/opengraph-image.tsx) say the same
 * thing. The track-record wording rules apply (lib/methodology.ts,
 * `track-record`): the stock's move after the trade, never anyone's profit,
 * returns, alpha or "best trader"; not advice; not evidence of wrongdoing.
 */

/** Two sentences: the second is set in the secondary grey. */
export const HOOK_HEADLINE = ["Congress trades stocks.", "See what the stocks did next."] as const;

/** The line under the headline. */
export const HOOK_SUBLINE =
  "We rank members of Congress by how the stocks they bought or sold moved against the S&P 500 afterwards: counted from the trade, and again from the day the public could see it.";
