/**
 * The year report's words (`/reports/<year>`, today only 2026): the one-line
 * statement of each finding, the quotable summary at the top, the "How to
 * cite" line and its copy text. No database access, so the tests pin the
 * rules every sentence here follows:
 *
 * - counts, shares of counts and disclosed ranges only, never a midpoint:
 *   these sentences are made to be copied into an article, where an "est."
 *   would be lost;
 * - a total with an open-ended top bracket is "at least" its floor;
 * - trades read from scanned paper filings are counted but in no amount and
 *   no delay, and the sentence that leaves them out says how many;
 * - Congress vs S&P 500 is quoted the way the `congress-index` rule says:
 *   an equal-weight index of stocks moved N%, against M% for SPY — never a
 *   return, a profit, a portfolio or a market beaten; its provisional
 *   sessions are named as provisional;
 * - lateness is a reporting fact, stated as a count and a share, with no
 *   adjective; nobody is named;
 * - Form 4 figures are sentences of their own, never added to Congress.
 *
 * Every figure arrives computed by the queries the pages already use
 * (lib/report-queries.ts). Nothing here sums a bracket or divides a level:
 * the one arithmetic is a share of two counts, and a move read off a stored
 * index level (`moveText`).
 */

import { assetLabel } from "./asset-label";
import { longDay, moveText, type BasketDay, type BasketModel } from "./basket";
import { SETTLE_DAYS, shortDay } from "./iso-week";
import { STOCK_ACT_DEADLINE_DAYS, type FiledRange } from "./queries";
import { absoluteUrl } from "./site";
import { disclosedTotal } from "./weekly";

/** The years with a report. A year joins once its filings are in the database. */
export const REPORT_YEARS = [2026] as const;
export type ReportYear = (typeof REPORT_YEARS)[number];

export function reportPath(year: number): string {
  return `/reports/${year}`;
}

export function reportTitle(year: number): string {
  return `${year} in congressional stock trading`;
}

/** The year as filing dates: what became public in it, as the weekly recap counts a week. */
export function yearRange(year: number): FiledRange {
  return { from: `${year}-01-01`, to: `${year}-12-31` };
}

/**
 * Where the year stands on `today` (a US Eastern calendar date), as a week
 * does (lib/iso-week.ts): `open` while it runs and its figures grow,
 * `settling` for SETTLE_DAYS after Dec 31 while a filing dated in it may
 * still be posted, then `settled`.
 */
export type YearState = "open" | "settling" | "settled";

export function yearState(year: number, today: string): YearState {
  const end = `${year}-12-31`;
  if (today <= end) return "open";
  const days = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${end}T00:00:00Z`)) / 86_400_000;
  return days <= SETTLE_DAYS ? "settling" : "settled";
}

/** The day a settling year settles. */
export function yearSettlesOn(year: number): string {
  const d = new Date(Date.UTC(year, 11, 31 + SETTLE_DAYS));
  return d.toISOString().slice(0, 10);
}

/* --------------------------------------------------------------- findings */

export type FindingId = "filings" | "most-traded" | "late-filings" | "congress-vs-sp500" | "clusters" | "insiders";

/**
 * The findings, in page order. `id` is the anchor a citation links to: it
 * is permanent, so never rename one. `method` is the /methodology anchor
 * (a quoting rule's id) that says how the figure is measured.
 */
export const FINDINGS: { id: FindingId; title: string; method: string }[] = [
  { id: "filings", title: "The year in filings", method: "amounts-are-ranges" },
  { id: "most-traded", title: "The most widely traded stocks", method: "transcribed-excluded" },
  { id: "late-filings", title: "Late disclosures", method: "disclosure-delay" },
  { id: "congress-vs-sp500", title: "Congress vs S&P 500", method: "congress-index" },
  { id: "clusters", title: "Clusters", method: "not-advice" },
  { id: "insiders", title: "Corporate insiders (SEC Form 4)", method: "insider-values" },
];

export function finding(id: FindingId) {
  return FINDINGS.find((f) => f.id === id)!;
}

/* ------------------------------------------------------------------ words */

function n(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function list(items: string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * A share of two counts with one decimal: 1,543 of 5,829 → "26.5%". "—"
 * when there is nothing to divide by. The only arithmetic in this module.
 */
export function percent(part: number, of: number): string {
  if (!of) return "—";
  return `${((100 * part) / of).toFixed(1)}%`;
}

/** "In 2026 so far (filings through Dec 17)" while the year runs; "In 2026" after. */
export function periodPhrase(year: number, state: YearState, through: string | null): string {
  if (state !== "open") return `In ${year}`;
  return through ? `In ${year} so far (filings through ${shortDay(through)})` : `In ${year} so far`;
}

/* --------------------------------------------------------------- filings */

export type FilingCounts = {
  filings: number;
  house_filings: number;
  senate_filings: number;
  members: number;
  trades: number;
  buys: number;
  sells: number;
  volume_min: number;
  volume_max: number | null;
  open_ended: number;
  transcribed: number;
};

/**
 * Who filed how much: the counts only. `brief` drops the chamber split and
 * the sides, for the summary at the top of the page.
 */
export function filingsStatement(period: string, t: FilingCounts, brief = false): string {
  if (t.trades === 0) return `${period}, no member of Congress filed a periodic transaction report that FatCat Watch could read.`;
  if (brief) {
    return `${period}, ${n(t.members, "member")} of Congress filed ${n(t.filings, "periodic transaction report")} covering ${n(t.trades, "trade")}.`;
  }
  const other = t.trades - t.buys - t.sells;
  const sides = [n(t.buys, "purchase"), n(t.sells, "sale"), ...(other > 0 ? [n(other, "exchange")] : [])];
  return (
    `${period}, ${n(t.members, "member")} of Congress filed ${n(t.filings, "periodic transaction report")} ` +
    `(${t.house_filings.toLocaleString("en-US")} House, ${t.senate_filings.toLocaleString("en-US")} Senate) ` +
    `covering ${n(t.trades, "trade")}: ${list(sides)}.`
  );
}

/**
 * What the disclosed brackets add up to: a range, "at least" its floor when
 * a row has no ceiling, and the scanned rows that are counted but not in it.
 */
export function amountStatement(t: FilingCounts): string {
  const priced = t.trades - t.transcribed;
  if (priced <= 0) return "All of them were read from scanned paper filings, so no amount is summed.";
  const unbounded = Math.max(t.open_ended, 1);
  let s =
    t.volume_max == null
      ? `Their disclosed brackets add up to ${disclosedTotal(t.volume_min, null)} (${n(unbounded, "trade")} ${unbounded === 1 ? "sits" : "sit"} in an open-ended top bracket, which has no ceiling)`
      : `Their disclosed brackets add up to ${disclosedTotal(t.volume_min, t.volume_max)}`;
  if (t.transcribed > 0) {
    s += `; ${n(t.transcribed, "trade")} read from scanned paper filings ${t.transcribed === 1 ? "is" : "are"} counted but not in that sum`;
  }
  return `${s}.`;
}

/* ------------------------------------------------------------ most traded */

export type TickerCount = { ticker: string; asset_name: string | null; members: number };

/** "Microsoft Corp (MSFT)", or the bare symbol when the filed name says nothing more. */
export function stockName(t: TickerCount): string {
  const label = assetLabel(t.asset_name, { ticker: t.ticker });
  return label && label !== t.ticker ? `${label} (${t.ticker})` : t.ticker;
}

/** Every ticker tied at the top of a list ranked by members first. */
function leaders(rows: TickerCount[]): TickerCount[] {
  if (!rows.length || rows[0].members < 2) return [];
  return rows.filter((r) => r.members === rows[0].members);
}

/**
 * The most widely bought and sold stocks, by distinct members. A stock
 * that leads both lists is said once. Ties are named together (at most
 * three, then "N stocks"); a list whose top is a single member says nothing.
 */
export function mostTradedStatement(bought: TickerCount[], sold: TickerCount[], year: number): string | null {
  const b = leaders(bought);
  const s = leaders(sold);
  const names = (rows: TickerCount[]) => (rows.length <= 3 ? list(rows.map(stockName)) : `${rows.length} stocks`);
  const verb = (rows: TickerCount[]) => (rows.length === 1 ? "was" : "were");
  const each = (rows: TickerCount[], m: number) => `${n(m, "member")}${rows.length > 1 ? " each" : ""}`;
  if (b.length === 1 && s.length === 1 && b[0].ticker === s[0].ticker) {
    return `${stockName(b[0])} was both the most widely bought stock of ${year} (${n(b[0].members, "member")}) and the most widely sold (${n(s[0].members, "member")}).`;
  }
  const parts: string[] = [];
  if (b.length) parts.push(`${names(b)} ${verb(b)} the most widely bought ${b.length === 1 ? "stock" : "stocks"} of ${year} (${each(b, b[0].members)})`);
  if (s.length) parts.push(`${names(s)} ${verb(s)} the most widely sold (${each(s, s[0].members)})`);
  if (!parts.length) return null;
  return `${capital(parts.join(", and "))}.`;
}

/* ------------------------------------------------------------------- late */

export type LateCounts = {
  trades: number;
  filings: number;
  measured_trades: number;
  members_measured: number;
  late_trades: number;
  late_filings: number;
  all_late_filings: number;
  transcribed_trades: number;
  transcribed_filings: number;
  transcribed_only_members: number;
};

/** How many of the late trades the largest late filings hold: the catch-up reports. */
export const LATE_TOP_FILINGS = 5;

/**
 * The late trades the `LATE_TOP_FILINGS` largest late filings hold, from
 * the late view's own filing list (each filing with its late rows). Null
 * when there are no more late filings than that, where it would say nothing.
 */
export function lateTopHeld(filings: { late: unknown[] }[]): number | null {
  if (filings.length <= LATE_TOP_FILINGS) return null;
  return filings
    .map((f) => f.late.length)
    .sort((a, b) => b - a)
    .slice(0, LATE_TOP_FILINGS)
    .reduce((a, b) => a + b, 0);
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** The late share over measured trades, with where the late trades sit. */
export function lateStatement(late: LateCounts, membersLate: number, topHeld: number | null = null): string {
  if (!late.measured_trades) return "No trade in these filings has a measured disclosure delay.";
  const top =
    topHeld != null && late.late_trades
      ? ` The ${NUMBER_WORDS[LATE_TOP_FILINGS] ?? LATE_TOP_FILINGS} largest late filings hold ${topHeld.toLocaleString("en-US")} of them.`
      : "";
  return (
    `Of the trades with a measured delay, ${percent(late.late_trades, late.measured_trades)} ` +
    `(${late.late_trades.toLocaleString("en-US")} of ${late.measured_trades.toLocaleString("en-US")}) were disclosed ` +
    `more than ${STOCK_ACT_DEADLINE_DAYS} days after they were made, the STOCK Act's deadline. ` +
    `They sit in ${late.late_filings.toLocaleString("en-US")} of the ${late.filings.toLocaleString("en-US")} filings, ` +
    `from ${membersLate.toLocaleString("en-US")} of the ${late.members_measured.toLocaleString("en-US")} members with a measured trade.` +
    top
  );
}

/**
 * What the late share leaves out, in counts: the transcribed rows (their
 * dates are a model's reading) and the rows whose filed dates contradict
 * each other. The two and the measured rows are every trade
 * (transcribed-dates.test.ts holds the partition).
 */
export function lateLeftOut(late: LateCounts): string | null {
  const contradictory = late.trades - late.measured_trades - late.transcribed_trades;
  const parts: string[] = [];
  if (late.transcribed_trades > 0) {
    parts.push(
      `${n(late.transcribed_trades, "trade")} in ${n(late.transcribed_filings, "filing")} transcribed from scanned paper forms, whose dates are a model's reading`
    );
  }
  if (contradictory > 0) parts.push(`${n(contradictory, "trade")} whose filed dates contradict each other`);
  if (!parts.length) return null;
  const only = late.transcribed_only_members;
  const paper = only
    ? ` ${n(only, "member")} who ${only === 1 ? "files" : "file"} only on paper ${only === 1 ? "is" : "are"} in no late figure: unmeasured, not on time.`
    : "";
  return `Not measured, so in neither number: ${parts.join("; and ")}.${paper}`;
}

/* ------------------------------------------------------ Congress vs S&P */

/** The stored sessions inside the year: the line is drawn and quoted over these only. */
export function yearDays(days: BasketDay[], range: FiledRange): BasketDay[] {
  return days.filter((d) => d.date >= range.from && d.date <= range.to);
}

export type IndexReading = {
  /** The quotable sentence: the last session no new filing is expected to move. */
  statement: string;
  /** The provisional tail, said as provisional; null when the year has none. */
  provisional: string | null;
  /** The session the statement reads. */
  through: string;
};

/** "Jan 14 to Nov 2, 2026", or both years when they differ. */
function span(from: string, to: string): string {
  return from.slice(0, 4) === to.slice(0, 4) ? `${shortDay(from)} to ${longDay(to)}` : `${longDay(from)} to ${longDay(to)}`;
}

function moves(d: BasketDay): string {
  return `${moveText(d.bought_trade)}, against ${moveText(d.spy)} for SPY; the stocks they sold moved ${moveText(d.sold_trade)}`;
}

/** Whose stocks a line is: the two populations are never one line. */
const WHO = { congress: "members of Congress", insiders: "corporate insiders" } as const;

/**
 * Congress vs S&P 500 in the words of the `congress-index` rule, on the
 * trade clock. The statement reads the last session before the provisional
 * window (trades made after it may not be filed yet, so those sessions can
 * still be revised); the provisional tail is a sentence of its own, marked.
 * When the whole year is past the window, the statement is its last session.
 */
export function indexReading(days: BasketDay[], model: BasketModel, population: keyof typeof WHO = "congress"): IndexReading | null {
  if (days.length < 2) return null;
  const last = days[days.length - 1];
  const firm = days.filter((d) => d.date <= model.provisional_after);
  const anchor = firm.length >= 2 ? firm[firm.length - 1] : null;
  if (!anchor || anchor.date === last.date) {
    return {
      statement: `From ${span(model.start_date, last.date)}, an equal-weight index of the stocks ${WHO[population]} bought moved ${moves(last)}.`,
      provisional: last.date > model.provisional_after ? `Sessions after ${longDay(model.provisional_after)} are provisional: trades made then may not be filed yet.` : null,
      through: last.date,
    };
  }
  return {
    statement: `From ${span(model.start_date, anchor.date)}, an equal-weight index of the stocks ${WHO[population]} bought moved ${moves(anchor)}.`,
    provisional:
      `Through ${longDay(last.date)}, provisional because trades made after ${shortDay(model.provisional_after)} may not be filed yet: ` +
      `bought ${moveText(last.bought_trade)}, sold ${moveText(last.sold_trade)}, SPY ${moveText(last.spy)}.`,
    through: anchor.date,
  };
}

/* --------------------------------------------------------------- clusters */

/**
 * The day the congressional cluster rule became the one in config.yaml
 * (`alerts`: both thresholds, and a member counts only over the $15,001
 * floor). The 33 alerts sent between 2026-09-07 and 2026-10-17 went out
 * under the rule before it, where either threshold sufficed and a single
 * member could make a "cluster" (config.yaml's own note). They stay in the
 * alert log as sent; the report says how many and leaves them out of its
 * statement, since they would not fire today.
 */
export const CLUSTER_RULE_SINCE = "2026-10-17";

export type ClusterAlert = { id: number; ticker: string | null; direction: string | null; politician_count: number; window_days: number; fired_at: string };

/** Alerts sent under the current rule, and the ones sent before it. */
export function splitClusterAlerts<T extends ClusterAlert>(rows: T[]): { current: T[]; earlier: T[] } {
  return {
    current: rows.filter((a) => a.fired_at.slice(0, 10) >= CLUSTER_RULE_SINCE),
    earlier: rows.filter((a) => a.fired_at.slice(0, 10) < CLUSTER_RULE_SINCE),
  };
}

/** Whole dollars, as a rule states them: 1_500_100 → "$15,001". */
function dollars(cents: number): string {
  return `$${Math.round(cents / 100).toLocaleString("en-US")}`;
}

/**
 * The congressional cluster rule in words, from the constants the price
 * overlay mirrors from config.yaml (`CONGRESS_RULE`, which its test pins).
 * The volume threshold is compared against the midpoint estimate, and says so.
 */
export function clusterRuleText(rule: { windowDays: number; minPeople: number; minPersonFloorCents: number; minVolumeCents: number }): string {
  return (
    `at least ${rule.minPeople} members trading the same stock the same way within ${rule.windowDays} days of trade date, ` +
    `each with at least ${dollars(rule.minPersonFloorCents)} in disclosed bracket floors (more than one lowest-bracket trade), ` +
    `and ${dollars(rule.minVolumeCents)} between them by the midpoint estimate`
  );
}

/** The alerts sent before the current rule, in words: how many, when, and why they are not counted. */
export function earlierClustersNote(earlier: ClusterAlert[]): string | null {
  if (!earlier.length) return null;
  const days = earlier.map((a) => a.fired_at.slice(0, 10)).sort();
  return (
    `${n(earlier.length, "earlier alert")} (${shortDay(days[0])} to ${shortDay(days[days.length - 1], true)}) went out under the rule before ${shortDay(CLUSTER_RULE_SINCE, true)}, ` +
    `which needed only one of the two thresholds and let a single member count as a cluster. They stay in the alert log as sent and are not counted here.`
  );
}

/** "MSFT, sold by 4 members (Dec 16)". */
function alertPhrase(a: ClusterAlert): string {
  const side = a.direction === "buy" ? "bought" : a.direction === "sell" ? "sold" : "traded";
  return `${a.ticker ?? "a stock"}, ${side} by ${n(a.politician_count, "member")} (${shortDay(a.fired_at.slice(0, 10))})`;
}

export function clusterStatement(current: ClusterAlert[], year: number): string {
  if (!current.length) return `No congressional cluster alert has gone out in ${year} under the current rule.`;
  const tickers = new Set(current.map((a) => `${a.ticker}|${a.direction}`));
  if (current.length <= 3) {
    return `Under the current rule, ${n(current.length, "congressional cluster alert")} went out in ${year}: ${list(current.map(alertPhrase))}.`;
  }
  return `Under the current rule, ${n(current.length, "congressional cluster alert")} went out in ${year}, about ${n(tickers.size, "stock")}.`;
}

/* ---------------------------------------------------------------- Form 4 */

export type InsiderCounts = {
  filings: number;
  insiders: number;
  issuers: number;
  buys: number;
  sells: number;
};

/**
 * The Form 4 side in its own sentence: never a figure shared with Congress.
 * Counts only. A Form 4 value is shares × the price as filed, and the stored
 * `implausible` flag does not yet catch a filing whose own rows disagree on
 * the price (`stats.form4_prices_disagree`: Loop Industries, a $203.00 beside
 * $0.2030, $3.2B of a microcap), so a year's value total is not yet safe to
 * hand a reporter to quote. The insider pages show values with that caveat.
 */
export function insiderStatement(t: InsiderCounts, first: string | null, year: number, state: YearState): string {
  const partial = !!first && first > `${year}-01-01`;
  const open = state === "open";
  const period = partial
    ? open
      ? `Since the Form 4 record began on ${shortDay(first!, true)}`
      : `From ${shortDay(first!, true)}, when the Form 4 record began, to the end of ${year}`
    : open
      ? `In ${year} so far`
      : `In ${year}`;
  const verb = partial && open ? "have filed" : "filed";
  return (
    `${period}, ${n(t.insiders, "corporate insider")} at ${n(t.issuers, "company", "companies")} ${verb} ${n(t.filings, "Form 4")} ` +
    `with $50,000 or more of open-market buying or selling in one direction: ${n(t.buys, "purchase")} and ${n(t.sells, "sale")}.`
  );
}

/* --------------------------------------------------------- summary, cite */

/** The quotable lead: the year's counts, the late share, the most traded stock. */
export function reportSummary({
  filings,
  late,
  mostTraded,
}: {
  /** `filingsStatement(…, brief = true)`. */
  filings: string;
  late: LateCounts;
  mostTraded: string | null;
}): string {
  const parts = [filings];
  if (late.measured_trades) {
    parts.push(
      `Of the trades with a measured delay, ${percent(late.late_trades, late.measured_trades)} were disclosed more than ${STOCK_ACT_DEADLINE_DAYS} days after they were made.`
    );
  }
  if (mostTraded) parts.push(mostTraded);
  return parts.join(" ");
}

export type Cite = {
  /** The finding's anchor, or null for the report as a whole. */
  id: FindingId | null;
  /** Visible "How to cite" line. */
  line: string;
  /** What "Copy citation" puts on the clipboard: the statement in quotes, then the line. */
  copy: string;
  url: string;
};

/**
 * How to cite a finding (or the report): the site, the report's title, the
 * date of the data, and the canonical URL with the finding's anchor. The
 * date is part of it because the figures grow while the year is open.
 */
export function citation({
  year,
  id,
  statement,
  asOf,
  siteName,
}: {
  year: number;
  id: FindingId | null;
  statement: string;
  /** YYYY-MM-DD: the day the year's data last changed. */
  asOf: string | null;
  siteName: string;
}): Cite {
  const url = absoluteUrl(`${reportPath(year)}${id ? `#${id}` : ""}`);
  const line = asOf
    ? `${siteName}, “${reportTitle(year)},” data as of ${longDay(asOf)}. ${url}`
    : `${siteName}, “${reportTitle(year)}.” ${url}`;
  return { id, line, copy: `“${statement}” — ${line}`, url };
}

/**
 * schema.org JSON-LD for the report: a Report about the site's Dataset,
 * covering the year, like the weekly recap's (lib/weekly.ts). Counts and
 * ranges only; the description is the quotable summary.
 */
export function reportLd({
  year,
  summary,
  asOf,
}: {
  year: number;
  summary: string;
  asOf: string | null;
}): Record<string, unknown> {
  const url = absoluteUrl(reportPath(year));
  return {
    "@context": "https://schema.org",
    "@type": "Report",
    "@id": `${url}#report`,
    name: reportTitle(year),
    headline: reportTitle(year),
    description: summary,
    url,
    inLanguage: "en-US",
    temporalCoverage: `${year}-01-01/${year}-12-31`,
    dateModified: asOf ?? undefined,
    isPartOf: { "@id": absoluteUrl("/#website") },
    publisher: { "@id": absoluteUrl("/#organization") },
    about: { "@id": absoluteUrl("/#dataset") },
    isAccessibleForFree: true,
  };
}
