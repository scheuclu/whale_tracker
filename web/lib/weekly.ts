/**
 * The weekly recap's words: the quotable summary at the top of a week's
 * page (also its meta description and share text), and the small phrases
 * the page and its card share. No database access, so the tests pin the rules:
 *
 * - counts and disclosed ranges only, never a midpoint: this text is made
 *   to be copied into an article or a post, where an "est." would be lost;
 * - a total with an open-ended top bracket is "at least" its floor, never
 *   given a ceiling;
 * - trades read from scanned paper filings are counted but kept out of the
 *   amount, and the sentence says so;
 * - lateness is a count of trades past 45 days, stated as a reporting
 *   fact, with no adjective.
 */

import { range, usd } from "./format";
import { shortDay, weekLabel, weekRange, type IsoWeek, type WeekState } from "./iso-week";
import { STOCK_ACT_DEADLINE_DAYS } from "./queries";
import { absoluteUrl } from "./site";

export type SummaryTotals = {
  filings: number;
  members: number;
  trades: number;
  buys: number;
  sells: number;
  volume_min: number;
  volume_max: number | null;
  /** Rows in an open-ended top bracket: the reason `volume_max` is null. */
  open_ended: number;
  transcribed: number;
  late_trades: number;
};

export type SummaryTicker = { ticker: string; members: number };

function n(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

/** "From Nov 30 to Dec 6, 2026" / "In the week of Dec 7, 2026 so far". */
export function periodPhrase(week: IsoWeek, state: WeekState): string {
  if (state === "open" || state === "future") return `In the week of ${shortDay(weekRange(week).start, true)} so far`;
  return `From ${weekLabel(week, " to ")}`;
}

/** The disclosed total in prose: "$1.3M–$4.6M", or "at least $50M" when open-ended. */
export function disclosedTotal(min: number, max: number | null): string {
  return max == null ? `at least ${usd(min)}` : range(min, max);
}

/**
 * One or two sentences a writer can quote as they stand. The first carries
 * the week's counts and its disclosed range; the second, only when there is
 * one to make, the most widely traded stocks and the late count.
 */
export function weeklySummary({
  week,
  state,
  totals: t,
  topBought,
  topSold,
}: {
  week: IsoWeek;
  state: WeekState;
  totals: SummaryTotals;
  topBought?: SummaryTicker | null;
  topSold?: SummaryTicker | null;
}): string {
  const open = state === "open" || state === "future";
  const period = periodPhrase(week, state);
  if (t.trades === 0) {
    return open
      ? `${period}, no member of Congress has filed a periodic transaction report that FatCat Watch could read.`
      : `${period}, no member of Congress filed a periodic transaction report that FatCat Watch could read.`;
  }

  const who = n(t.members, "member");
  const verb = open ? (t.members === 1 ? "has filed" : "have filed") : "filed";
  const other = t.trades - t.buys - t.sells;
  const sides = [n(t.buys, "purchase"), n(t.sells, "sale"), ...(other > 0 ? [n(other, "exchange")] : [])];
  const split = sides.length === 2 ? sides.join(" and ") : `${sides.slice(0, -1).join(", ")} and ${sides[sides.length - 1]}`;

  const priced = t.trades - t.transcribed;
  let amount = "";
  if (priced > 0) {
    // A null ceiling means at least one counted row has no upper bound.
    const unbounded = Math.max(t.open_ended, 1);
    amount =
      t.volume_max == null
        ? `, with disclosed brackets adding up to at least ${usd(t.volume_min)} (${n(unbounded, "trade")} ${unbounded === 1 ? "sits" : "sit"} in an open-ended top bracket)`
        : `, with disclosed brackets adding up to ${range(t.volume_min, t.volume_max)}`;
    if (t.transcribed > 0) {
      amount += `; ${n(t.transcribed, "trade")} read from scanned paper filings ${t.transcribed === 1 ? "is" : "are"} counted but not in that sum`;
    }
  } else {
    amount = `; all were read from scanned paper filings, so no amount is summed`;
  }

  const first = `${period}, ${who} of Congress ${verb} ${n(t.filings, "periodic transaction report")} covering ${n(t.trades, "trade")} (${split})${amount}.`;

  const notes: string[] = [];
  const widely = (x: SummaryTicker | null | undefined) => (x && x.members >= 2 ? x : null);
  const b = widely(topBought);
  const s = widely(topSold);
  if (b && s) notes.push(`${b.ticker} was the most widely bought stock (${n(b.members, "member")}) and ${s.ticker} the most widely sold (${s.members})`);
  else if (b) notes.push(`${b.ticker} was the most widely bought stock (${n(b.members, "member")})`);
  else if (s) notes.push(`${s.ticker} was the most widely sold stock (${n(s.members, "member")})`);
  if (t.late_trades > 0) {
    notes.push(
      `${n(t.late_trades, "trade")} ${t.late_trades === 1 ? "was" : "were"} disclosed more than ${STOCK_ACT_DEADLINE_DAYS} days after ${t.late_trades === 1 ? "it was" : "they were"} made`
    );
  }
  if (!notes.length) return first;
  const second = notes.join(", and ");
  return `${first} ${second.charAt(0).toUpperCase()}${second.slice(1)}.`;
}

/** The citation a "Copy quote" button puts on the clipboard. */
export function citation(summary: string, url: string, siteName: string): string {
  return `“${summary}” (${siteName}, ${url})`;
}

/** "12–40 days", "40 days", or null when no row's dates allow a delay. */
export function delaySpan(min: number | null, max: number | null): string | null {
  if (max == null) return null;
  if (min == null || min === max) return n(max, "day");
  return `${min}–${max} days`;
}

/** A week's permanent path: `/weekly/2026-W49`. */
export function weekPath(key: string): string {
  return `/weekly/${key}`;
}

/**
 * schema.org JSON-LD for one week's page: a Report about the site's
 * Dataset, covering the week's seven days. Counts and ranges only, like
 * every surface (lib/structured-data.ts); the description is the quotable
 * summary itself. `dateModified` is the day the week's newest filing reached
 * the pipeline, so a page that gained a late-posted filing says so.
 */
export function weeklyReportLd({
  key,
  title,
  summary,
  start,
  end,
  lastAdded,
}: {
  key: string;
  title: string;
  summary: string;
  start: string;
  end: string;
  lastAdded: string | null;
}): Record<string, unknown> {
  const url = absoluteUrl(weekPath(key));
  return {
    "@context": "https://schema.org",
    "@type": "Report",
    "@id": `${url}#report`,
    name: title,
    headline: title,
    description: summary,
    url,
    inLanguage: "en-US",
    temporalCoverage: `${start}/${end}`,
    dateModified: lastAdded ? lastAdded.slice(0, 10) : undefined,
    isPartOf: { "@id": absoluteUrl("/#website") },
    publisher: { "@id": absoluteUrl("/#organization") },
    about: { "@id": absoluteUrl("/#dataset") },
    isAccessibleForFree: true,
  };
}
