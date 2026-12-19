import { getDb } from "./db";
import { CLUSTER_ALERT_KINDS, isClusterAlert } from "./disclosure-window";
import { getAlerts, type AlertRow } from "./alert-queries";
import { ISSUER_SELECT, getInsiderTotals, type InsiderTotals, type IssuerRow } from "./insider-queries";
import {
  COUNTED,
  DISCLOSURE_DELAY,
  LATE,
  MID,
  OPEN_ENDED,
  TRANSCRIBED,
  VOLUME_MAX,
  VOL_MIN,
  getTransactions,
  hasTable,
  type FiledRange,
  type TransactionRow,
} from "./queries";
import { formatWeek, isoWeekOf, shiftWeek, weekRange, compareWeeks, type IsoWeek } from "./iso-week";

/**
 * The weekly recap (`/weekly`, `/weekly/<YYYY>-W<ww>`): what became public
 * in one ISO week, Monday to Sunday by **filing date**. By filing date
 * because that is when a trade became public, and because a closed week's
 * set of filings then stays put (a late filing lands in the week it was
 * filed, never back in an old one) — where a week of trade dates keeps
 * filling for 45 days and more.
 *
 * No new definition lives here. Every figure is built from the query
 * layer's own fragments: `COUNTED`, `TRANSCRIBED`, `VOL_MIN` / `VOLUME_MAX`
 * / `MID` (the disclosed range and the midpoint estimate, transcribed rows
 * excluded), `DISCLOSURE_DELAY` and `LATE` (trade date → filing date, past 45 days) from
 * queries.ts; `ISSUER_SELECT` and `getInsiderTotals` (shares × reported price,
 * implausible rows worth nothing) from insider-queries.ts. The rows
 * come from `getTransactions` and `getAlerts` themselves. weekly.test.ts
 * reconciles the week's totals with `getTransactionTotals` and the archive
 * with the whole corpus. Congressional and Form 4 figures are fetched and
 * returned apart and never added together.
 */

export type { FiledRange } from "./queries";

/** The week's congressional rows: counted filings dated inside the range. */
const IN_WEEK = `f.status IN ${COUNTED} AND f.filing_date >= ? AND f.filing_date <= ?`;
const BUY = `t.action = 'purchase'`;
const SELL = `t.action IN ('sale','sale_partial')`;
/** How every member list groups: the roster name, else the name on the PDF. */
const MEMBER = `COALESCE(p.full_name, f.filer_name)`;
const FROM_ROWS = `FROM transactions t
       JOIN filings f ON f.id = t.filing_id
       LEFT JOIN politicians p ON p.id = t.politician_id`;

export type WeekTotals = {
  filings: number;
  house_filings: number;
  senate_filings: number;
  members: number;
  trades: number;
  tickers: number;
  buys: number;
  sells: number;
  /** Sum of the disclosed floors of the counted, non-transcribed rows. */
  volume_min: number;
  /** Sum of the ceilings; NULL once a row is in the open-ended top bracket. */
  volume_max: number | null;
  /** Counted rows in an open-ended top bracket (`OPEN_ENDED`): why `volume_max` is NULL. */
  open_ended: number;
  /** Bracket midpoints: an estimate, never quoted on the page or in its metadata. */
  volume_mid: number;
  /** Rows read from scanned paper filings: counted as trades, in no amount. */
  transcribed: number;
  /** Rows disclosed more than 45 days after the trade (`LATE`). */
  late_trades: number;
  late_filings: number;
  /** When the newest of the week's filings first reached the pipeline. */
  last_added: string | null;
};

const TOTALS_SELECT = `SELECT COUNT(DISTINCT f.id) AS filings,
              COUNT(DISTINCT CASE WHEN f.chamber = 'house' THEN f.id END) AS house_filings,
              COUNT(DISTINCT CASE WHEN f.chamber = 'senate' THEN f.id END) AS senate_filings,
              COUNT(DISTINCT ${MEMBER}) AS members,
              COUNT(*) AS trades,
              COUNT(DISTINCT CASE WHEN t.ticker != '' THEN t.ticker END) AS tickers,
              COALESCE(SUM(${BUY}), 0) AS buys,
              COALESCE(SUM(${SELL}), 0) AS sells,
              COALESCE(SUM(COALESCE(${VOL_MIN}, 0)), 0) AS volume_min,
              ${VOLUME_MAX} AS volume_max,
              COALESCE(SUM(${OPEN_ENDED}), 0) AS open_ended,
              COALESCE(SUM(COALESCE(${MID}, 0)), 0) AS volume_mid,
              COALESCE(SUM(${TRANSCRIBED}), 0) AS transcribed,
              COALESCE(SUM(CASE WHEN ${LATE} THEN 1 ELSE 0 END), 0) AS late_trades,
              COUNT(DISTINCT CASE WHEN ${LATE} THEN f.id END) AS late_filings,
              MAX(f.first_seen_at) AS last_added`;

/** SUM over no rows is NULL: an empty week's range is $0–$0, not open-ended. */
function emptyRange<T extends { trades: number; volume_max: number | null }>(row: T): T {
  return row.trades === 0 ? { ...row, volume_max: 0 } : row;
}

export async function getWeekTotals(range: FiledRange): Promise<WeekTotals> {
  const db = await getDb();
  const row = db
    .prepare(`${TOTALS_SELECT} ${FROM_ROWS} WHERE ${IN_WEEK}`)
    .get(range.from, range.to) as WeekTotals;
  return emptyRange(row);
}

export type WeekTicker = {
  ticker: string;
  asset_name: string | null;
  /** Distinct members trading it this way, grouped like every member list. */
  members: number;
  trades: number;
  volume_min: number;
  volume_max: number | null;
  transcribed: number;
};

/**
 * The week's tickers in one direction: most members first, then most
 * trades, then the larger disclosed floor. Ranked on counts and floors, so
 * no midpoint orders the list either.
 */
export async function getWeekTickers(range: FiledRange, direction: "buy" | "sell", limit = 5): Promise<WeekTicker[]> {
  const db = await getDb();
  return db
    .prepare(
      `SELECT t.ticker,
              MIN(t.asset_name) AS asset_name,
              COUNT(DISTINCT ${MEMBER}) AS members,
              COUNT(*) AS trades,
              SUM(COALESCE(${VOL_MIN}, 0)) AS volume_min,
              ${VOLUME_MAX} AS volume_max,
              SUM(${TRANSCRIBED}) AS transcribed
       ${FROM_ROWS}
       WHERE ${IN_WEEK} AND t.ticker IS NOT NULL AND t.ticker != ''
         AND ${direction === "buy" ? BUY : SELL}
       GROUP BY t.ticker
       ORDER BY members DESC, trades DESC, volume_min DESC, t.ticker
       LIMIT ?`
    )
    .all(range.from, range.to, limit) as WeekTicker[];
}

export type WeekFiling = {
  filing_id: number;
  doc_id: string;
  chamber: string | null;
  filing_date: string;
  pdf_url: string;
  member_name: string;
  bioguide_id: string | null;
  party: string | null;
  state: string | null;
  district: string | null;
  trades: number;
  buys: number;
  sells: number;
  volume_min: number;
  volume_max: number | null;
  transcribed: number;
  /** Longest and shortest trade → filing delay on the filing (`DISCLOSURE_DELAY`); NULL
   *  when no row's dates allow one. */
  max_delay: number | null;
  min_delay: number | null;
  /** Rows past the 45-day deadline (`LATE`). */
  late_trades: number;
};

/**
 * Every filing of the week, one row each, the longest wait from trade to
 * filing first. A week holds ten or so filings, so all of them are listed.
 */
export async function getWeekFilings(range: FiledRange): Promise<WeekFiling[]> {
  const db = await getDb();
  return db
    .prepare(
      `SELECT f.id AS filing_id, f.doc_id, f.chamber, f.filing_date, f.pdf_url,
              ${MEMBER} AS member_name,
              MAX(p.bioguide_id) AS bioguide_id, MAX(p.party) AS party,
              MAX(p.state) AS state, MAX(p.district) AS district,
              COUNT(*) AS trades,
              SUM(${BUY}) AS buys,
              SUM(${SELL}) AS sells,
              SUM(COALESCE(${VOL_MIN}, 0)) AS volume_min,
              ${VOLUME_MAX} AS volume_max,
              SUM(${TRANSCRIBED}) AS transcribed,
              MAX(${DISCLOSURE_DELAY}) AS max_delay,
              MIN(${DISCLOSURE_DELAY}) AS min_delay,
              SUM(CASE WHEN ${LATE} THEN 1 ELSE 0 END) AS late_trades
       ${FROM_ROWS}
       WHERE ${IN_WEEK}
       GROUP BY f.id
       ORDER BY max_delay IS NULL, max_delay DESC, f.filing_date DESC, f.id DESC`
    )
    .all(range.from, range.to) as WeekFiling[];
}

/**
 * The week's largest disclosed trades, by bracket floor — the feed's own
 * row query (`getTransactions`) cut to the week, transcribed rows left out:
 * a box read off a scan does not rank against filed brackets.
 */
export async function getWeekLargestTrades(range: FiledRange, limit = 6): Promise<TransactionRow[]> {
  return getTransactions({
    filedFrom: range.from,
    filedTo: range.to,
    transcribed: "exclude",
    order: "amount",
    limit,
  });
}

/**
 * The cluster alerts sent during the week (UTC day of `fired_at`), oldest
 * first. The digest's selection (lib/disclosure-window.ts): the two cluster
 * kinds, by the day they were sent.
 */
export async function getWeekClusterAlerts(range: FiledRange): Promise<{ congress: AlertRow[]; insider: AlertRow[] }> {
  const rows = (
    await Promise.all(
      CLUSTER_ALERT_KINDS.map((kind) => getAlerts({ kind, since: range.from, until: range.to, limit: 1_000 }))
    )
  )
    .flat()
    .filter(isClusterAlert)
    .sort((a, b) => a.fired_at.localeCompare(b.fired_at) || a.id - b.id);
  return {
    congress: rows.filter((a) => a.kind === "cluster"),
    insider: rows.filter((a) => a.kind === "insider_cluster"),
  };
}

/* ------------------------------------------------------------------ Form 4 */

export type InsiderWeek = {
  totals: InsiderTotals;
  /** Issuers by value bought (shares × reported price), largest first. */
  bought: IssuerRow[];
  sold: IssuerRow[];
};

/**
 * The week's Form 4 side, by filing date like the congressional side and
 * never added to it. Null when the database has no insider tables yet.
 */
export async function getInsiderWeek(range: FiledRange, limit = 5): Promise<InsiderWeek | null> {
  const db = await getDb();
  if (!hasTable(db, "insider_filings")) return null;
  const issuers = (value: string) =>
    db
      .prepare(
        `SELECT * FROM (
         ${ISSUER_SELECT}
         WHERE f.status IN ${COUNTED} AND f.filing_date >= ? AND f.filing_date <= ?
         GROUP BY f.issuer_cik)
         WHERE ${value} > 0
         ORDER BY ${value} DESC, trades DESC
         LIMIT ?`
      )
      .all(range.from, range.to, limit) as IssuerRow[];
  // buy_value / sell_value are ISSUER_SELECT's own BUY_VALUE / SELL_VALUE.
  return { totals: await getInsiderTotals(range), bought: issuers("buy_value"), sold: issuers("sell_value") };
}

/** The first and last filing date of each source, for the archive's bounds. */
export async function getWeeklyCoverage(): Promise<{ first: string | null; last: string | null; insiderFirst: string | null }> {
  const db = await getDb();
  const congress = db
    .prepare(`SELECT MIN(filing_date) AS first, MAX(filing_date) AS last FROM filings WHERE status IN ${COUNTED}`)
    .get() as { first: string | null; last: string | null };
  const insiderFirst = hasTable(db, "insider_filings")
    ? ((db.prepare(`SELECT MIN(filing_date) AS d FROM insider_filings WHERE status IN ${COUNTED}`).get() as { d: string | null }).d)
    : null;
  return { ...congress, insiderFirst };
}

/* ----------------------------------------------------------------- archive */

export type ArchiveWeek = Omit<WeekTotals, "house_filings" | "senate_filings" | "last_added" | "volume_mid" | "tickers"> & {
  week: IsoWeek;
  /** `2026-W49`. */
  key: string;
  start: string;
  end: string;
  last_added: string | null;
  /** The newest filing date in the week, for the sitemap. */
  last_filed: string | null;
};

/**
 * Every week from the first counted filing to the week containing `today`,
 * newest first — including weeks with no filing, which say so rather than
 * vanish. Bucketed in SQL on the filing date's Monday (SQLite has no ISO
 * week), labelled here.
 */
export async function getWeeklyArchive(today: string): Promise<ArchiveWeek[]> {
  const db = await getDb();
  const monday = `date(f.filing_date, '-' || ((CAST(strftime('%w', f.filing_date) AS INTEGER) + 6) % 7) || ' days')`;
  const rows = db
    .prepare(
      `SELECT ${monday} AS monday,
              COUNT(DISTINCT f.id) AS filings,
              COUNT(DISTINCT ${MEMBER}) AS members,
              COUNT(*) AS trades,
              COALESCE(SUM(${BUY}), 0) AS buys,
              COALESCE(SUM(${SELL}), 0) AS sells,
              COALESCE(SUM(COALESCE(${VOL_MIN}, 0)), 0) AS volume_min,
              ${VOLUME_MAX} AS volume_max,
              COALESCE(SUM(${OPEN_ENDED}), 0) AS open_ended,
              COALESCE(SUM(${TRANSCRIBED}), 0) AS transcribed,
              COALESCE(SUM(CASE WHEN ${LATE} THEN 1 ELSE 0 END), 0) AS late_trades,
              COUNT(DISTINCT CASE WHEN ${LATE} THEN f.id END) AS late_filings,
              MAX(f.first_seen_at) AS last_added,
              MAX(f.filing_date) AS last_filed
       ${FROM_ROWS}
       WHERE f.status IN ${COUNTED} AND f.filing_date IS NOT NULL
       GROUP BY monday
       ORDER BY monday`
    )
    .all() as (Omit<ArchiveWeek, "week" | "key" | "start" | "end"> & { monday: string })[];
  if (!rows.length) return [];

  const byKey = new Map(rows.map((r) => [formatWeek(isoWeekOf(r.monday)), r]));
  const first = isoWeekOf(rows[0].monday);
  const current = isoWeekOf(today);
  // A filing dated in the future (a typo) must not stretch the archive past today.
  const out: ArchiveWeek[] = [];
  for (let w = current; compareWeeks(w, first) >= 0; w = shiftWeek(w, -1)) {
    const key = formatWeek(w);
    const { start, end } = weekRange(w);
    const r = byKey.get(key);
    out.push(
      r
        ? { ...emptyRange(r), week: w, key, start, end }
        : {
            week: w,
            key,
            start,
            end,
            filings: 0,
            members: 0,
            trades: 0,
            buys: 0,
            sells: 0,
            volume_min: 0,
            volume_max: 0,
            open_ended: 0,
            transcribed: 0,
            late_trades: 0,
            late_filings: 0,
            last_added: null,
            last_filed: null,
          }
    );
  }
  return out;
}

/* ------------------------------------------------------------------ recap */

export type WeeklyRecap = {
  week: IsoWeek;
  range: FiledRange;
  totals: WeekTotals;
  bought: WeekTicker[];
  sold: WeekTicker[];
  largest: TransactionRow[];
  filings: WeekFiling[];
  clusters: AlertRow[];
  insider: InsiderWeek | null;
  insiderClusters: AlertRow[];
  coverage: { first: string | null; last: string | null; insiderFirst: string | null };
};

/** Everything one week's page shows, each part from its own query. */
export async function getWeeklyRecap(week: IsoWeek): Promise<WeeklyRecap> {
  const { start, end } = weekRange(week);
  const range = { from: start, to: end };
  const [totals, bought, sold, largest, filings, alerts, insider, coverage] = await Promise.all([
    getWeekTotals(range),
    getWeekTickers(range, "buy"),
    getWeekTickers(range, "sell"),
    getWeekLargestTrades(range),
    getWeekFilings(range),
    getWeekClusterAlerts(range),
    getInsiderWeek(range).catch(() => null),
    getWeeklyCoverage(),
  ]);
  return {
    week,
    range,
    totals,
    bought,
    sold,
    largest,
    filings,
    clusters: alerts.congress,
    insider,
    insiderClusters: alerts.insider,
    coverage,
  };
}
