import type { AlertRow } from "./alert-queries";
import { getBasket, type Basket } from "./basket-queries";
import { getInsiderTotals, type InsiderTotals } from "./insider-queries";
import {
  getLateFilings,
  getLateMonthly,
  getLateTotals,
  getPoliticianTotals,
  type FiledRange,
  type LateFiling,
  type LateMonthRow,
  type LateTotals,
  type PoliticianTotals,
} from "./queries";
import { yearRange } from "./report";
import {
  getWeekClusterAlerts,
  getWeekTickers,
  getWeekTotals,
  getWeeklyCoverage,
  type WeekTicker,
  type WeekTotals,
} from "./weekly-queries";

/**
 * Everything the year report (`/reports/<year>`) shows, each part from a
 * query a page already uses, cut to the year's filing dates. No new
 * definition lives here:
 *
 * - the year's counts and disclosed range: `getWeekTotals` (the weekly
 *   recap's totals, for a range of a year instead of a week);
 * - members and members late: `getPoliticianTotals` (the politicians tiles);
 * - the late share and what it leaves out: `getLateTotals` and
 *   `getLateMonthly` (the late view), over `MEASURED` rows, and the late
 *   filings with their late rows (`getLateFilings`), kept to the year;
 * - the most widely bought and sold stocks: `getWeekTickers` (distinct
 *   members, then trades, then the disclosed floor);
 * - the clusters sent: `getWeekClusterAlerts` (the two cluster kinds, by
 *   the day they were sent), for the year;
 * - Congress vs S&P 500 and Insiders vs S&P 500: `getBasket`, stored levels;
 * - the Form 4 side: `getInsiderTotals` (its counts; the report quotes no
 *   Form 4 value), kept apart and never added to a congressional figure.
 *
 * lib/report-queries.test.ts reconciles these with each other on the
 * committed database the way lib/late.test.ts does for the late view.
 */

export type YearReportData = {
  year: number;
  range: FiledRange;
  totals: WeekTotals;
  members: PoliticianTotals;
  late: LateTotals;
  /** Months of the year, by month filed. */
  monthly: LateMonthRow[];
  /** Every filing of the year with a late trade, newest first, with its late rows. */
  lateFilings: LateFiling[];
  bought: WeekTicker[];
  sold: WeekTicker[];
  /** Cluster alerts sent in the year, oldest first. */
  clusters: AlertRow[];
  insiderClusters: AlertRow[];
  basket: Basket;
  insiderBasket: Basket;
  /** Null when the database has no Form 4 tables. */
  insider: InsiderTotals | null;
  coverage: { first: string | null; last: string | null; insiderFirst: string | null };
};

/** How many tickers each "most traded" list names. */
export const REPORT_TICKERS = 8;

/**
 * Late filings read for the year (`getLateFilings` counts filings, newest
 * first, never cutting one's rows). The whole corpus held 63 on 2026-12-19;
 * the test fails if the year's ever reach this, so the list is never cut.
 */
export const LATE_FILINGS_MAX = 5_000;

export async function getYearReport(year: number): Promise<YearReportData> {
  const range = yearRange(year);
  const [totals, members, late, monthly, lateFilings, bought, sold, alerts, basket, insiderBasket, insider, coverage] = await Promise.all([
    getWeekTotals(range),
    getPoliticianTotals(range),
    getLateTotals(range),
    getLateMonthly(range),
    getLateFilings(LATE_FILINGS_MAX),
    getWeekTickers(range, "buy", REPORT_TICKERS),
    getWeekTickers(range, "sell", REPORT_TICKERS),
    getWeekClusterAlerts(range),
    getBasket("congress").catch((): Basket => ({ available: false })),
    getBasket("insiders").catch((): Basket => ({ available: false })),
    getInsiderTotals(range).catch(() => null),
    getWeeklyCoverage(),
  ]);
  return {
    year,
    range,
    totals,
    members,
    late,
    monthly,
    lateFilings: lateFilings.filter((f) => f.filing_date != null && f.filing_date >= range.from && f.filing_date <= range.to),
    bought,
    sold,
    clusters: alerts.congress,
    insiderClusters: alerts.insider,
    basket,
    insiderBasket,
    insider,
    coverage,
  };
}
