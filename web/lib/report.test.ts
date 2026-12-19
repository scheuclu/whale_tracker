import assert from "node:assert/strict";
import { test } from "node:test";

import type { BasketDay, BasketModel } from "./basket.ts";
import { getDb } from "./db.ts";
import { QUOTING_RULES } from "./methodology.ts";
import { CONGRESS_RULE } from "./price-overlay.ts";
import * as q from "./queries.ts";
import * as r from "./report.ts";
import { LATE_FILINGS_MAX, getYearReport } from "./report-queries.ts";
import { getWeeklyCoverage } from "./weekly-queries.ts";

// The year report (/reports/<year>) is made to be cited by reporters, so
// its sentences are pinned to the data rules (ranges, no midpoint, the
// transcription quarantine, the congress-index wording) and its figures are
// reconciled with the queries every other page uses, on the committed
// database, the way lib/late.test.ts reconciles the late view.

/** Words no quotable congressional sentence may carry (CLAUDE.md, the `congress-index` and `track-record` rules). */
const FORBIDDEN = /\b(returns?|returned|profits?|alpha|portfolios?|beat the market|outperform\w*|est\.|estimated?|midpoints?|average)\b/i;

const COUNTS: r.FilingCounts = {
  filings: 10,
  house_filings: 8,
  senate_filings: 2,
  members: 7,
  trades: 120,
  buys: 60,
  sells: 55,
  volume_min: 1_200_000_00,
  volume_max: null,
  open_ended: 2,
  transcribed: 30,
};

const LATE: r.LateCounts = {
  trades: 120,
  filings: 10,
  measured_trades: 88,
  members_measured: 6,
  late_trades: 22,
  late_filings: 3,
  all_late_filings: 1,
  transcribed_trades: 30,
  transcribed_filings: 2,
  transcribed_only_members: 1,
};

/* ----------------------------------------------------------------- words */

test("the filings statement counts; the amount is a range, 'at least' when open-ended, scans left out by name", () => {
  const s = r.filingsStatement("In 2026", COUNTS);
  assert.equal(
    s,
    "In 2026, 7 members of Congress filed 10 periodic transaction reports (8 House, 2 Senate) covering 120 trades: 60 purchases, 55 sales and 5 exchanges."
  );
  assert.equal(r.filingsStatement("In 2026", COUNTS, true), "In 2026, 7 members of Congress filed 10 periodic transaction reports covering 120 trades.");
  const a = r.amountStatement(COUNTS);
  assert.match(a, /^Their disclosed brackets add up to at least \$1\.2M \(2 trades sit in an open-ended top bracket/);
  assert.match(a, /30 trades read from scanned paper filings are counted but not in that sum\.$/);
  assert.equal(
    r.amountStatement({ ...COUNTS, volume_max: 3_400_000_00, open_ended: 0, transcribed: 0 }),
    "Their disclosed brackets add up to $1.2M–$3.4M."
  );
  for (const x of [s, a]) assert.doesNotMatch(x, FORBIDDEN);
});

test("the late share is over measured trades, and what it leaves out is counted", () => {
  const s = r.lateStatement(LATE, 4, 15);
  assert.equal(
    s,
    "Of the trades with a measured delay, 25.0% (22 of 88) were disclosed more than 45 days after they were made, the STOCK Act's deadline. " +
      "They sit in 3 of the 10 filings, from 4 of the 6 members with a measured trade. The five largest late filings hold 15 of them."
  );
  assert.doesNotMatch(s, FORBIDDEN);
  const left = r.lateLeftOut(LATE)!;
  // 120 trades = 88 measured + 30 transcribed + 2 with contradictory dates.
  assert.match(left, /30 trades in 2 filings transcribed from scanned paper forms/);
  assert.match(left, /2 trades whose filed dates contradict each other/);
  assert.match(left, /1 member who files only on paper is in no late figure/);
  assert.equal(r.lateLeftOut({ ...LATE, measured_trades: 120, transcribed_trades: 0, transcribed_only_members: 0 }), null);
});

test("the late concentration counts the largest late filings' rows, and only when there are more of them", () => {
  const filings = [9, 1, 4, 2, 7, 3].map((k) => ({ late: new Array(k).fill(0) }));
  assert.equal(r.lateTopHeld(filings), 9 + 7 + 4 + 3 + 2);
  assert.equal(r.lateTopHeld(filings.slice(0, r.LATE_TOP_FILINGS)), null);
});

test("the most widely traded stock is said once when it leads both lists; ties are named together", () => {
  const msft = { ticker: "MSFT", asset_name: "Microsoft Corp", members: 15 };
  assert.equal(
    r.mostTradedStatement([msft], [{ ...msft, members: 21 }], 2026),
    "Microsoft Corp (MSFT) was both the most widely bought stock of 2026 (15 members) and the most widely sold (21 members)."
  );
  const tie = [
    { ticker: "AAPL", asset_name: "Apple Inc", members: 11 },
    { ticker: "NVDA", asset_name: "NVIDIA Corporation - Common Stock", members: 11 },
    { ticker: "META", asset_name: null, members: 9 },
  ];
  assert.equal(
    r.mostTradedStatement(tie, [{ ticker: "HD", asset_name: "Home Depot", members: 12 }], 2026),
    "Apple Inc (AAPL) and NVIDIA Corporation (NVDA) were the most widely bought stocks of 2026 (11 members each), and Home Depot (HD) was the most widely sold (12 members)."
  );
  // A top of one member is no "most widely".
  assert.equal(r.mostTradedStatement([{ ticker: "X", asset_name: null, members: 1 }], [], 2026), null);
});

const MODEL: BasketModel = {
  hold_sessions: 90,
  min_constituents: 20,
  start_date: "2026-01-14",
  through: "2026-12-17",
  provisional_after: "2026-11-02",
  decisions_bought: 10,
  decisions_sold: 10,
  min_entry_close: 1,
  decisions_under_floor: 0,
};

function day(date: string, bought: number, sold: number, spy: number): BasketDay {
  return { date, spy, bought_trade: bought, sold_trade: sold, bought_disclosure: 100, sold_disclosure: 100, n_bought_trade: 20, n_sold_trade: 20, n_bought_disclosure: 20, n_sold_disclosure: 20 };
}

test("Congress vs S&P 500 is quoted in the congress-index rule's words, stopping before the provisional sessions", () => {
  const days = [day("2026-01-14", 100, 100, 100), day("2026-06-01", 103, 104, 105), day("2026-11-02", 105.5, 108.2, 108.9), day("2026-12-17", 104.7, 106, 104.2)];
  const reading = r.indexReading(days, MODEL)!;
  assert.equal(
    reading.statement,
    "From Jan 14 to Nov 2, 2026, an equal-weight index of the stocks members of Congress bought moved +5.5%, against +8.9% for SPY; the stocks they sold moved +8.2%."
  );
  assert.equal(reading.through, "2026-11-02");
  assert.match(reading.provisional!, /^Through Dec 17, 2026, provisional because trades made after Nov 2 may not be filed yet: bought \+4\.7%, sold \+6\.0%, SPY \+4\.2%\.$/);
  assert.doesNotMatch(reading.statement, FORBIDDEN);
  assert.doesNotMatch(reading.provisional!, FORBIDDEN);
  // The rule's own form: "an equal-weight index of the stocks members of Congress bought moved N%… against M% for SPY".
  const rule = QUOTING_RULES.find((x) => x.id === "congress-index")!;
  assert.ok(rule.body.includes("an equal-weight index of the stocks members of Congress bought moved N%"));
  // A line wholly past the window quotes its last session and says the tail is provisional.
  const late = r.indexReading(days, { ...MODEL, provisional_after: "2026-01-01" })!;
  assert.equal(late.through, "2026-12-17");
  assert.match(late.provisional!, /provisional/);
  // Insiders get their own words, never "members of Congress".
  assert.match(r.indexReading(days, MODEL, "insiders")!.statement, /the stocks corporate insiders bought/);
});

test("the year's sessions are cut to its filing-date range", () => {
  const days = [day("2025-12-31", 1, 1, 1), day("2026-01-02", 1, 1, 1), day("2026-12-31", 1, 1, 1), day("2027-01-04", 1, 1, 1)];
  assert.deepEqual(
    r.yearDays(days, r.yearRange(2026)).map((d) => d.date),
    ["2026-01-02", "2026-12-31"]
  );
});

test("cluster alerts split at the rule change; the statement names what fired", () => {
  const alerts = [
    { id: 1, ticker: "BE", direction: "buy", politician_count: 1, window_days: 90, fired_at: "2026-09-07T14:20:14Z" },
    { id: 2, ticker: "PG", direction: "sell", politician_count: 3, window_days: 90, fired_at: "2026-10-16T23:07:22Z" },
    { id: 3, ticker: "MSFT", direction: "sell", politician_count: 4, window_days: 90, fired_at: "2026-12-16T19:38:30Z" },
  ];
  const { current, earlier } = r.splitClusterAlerts(alerts);
  assert.deepEqual(current.map((a) => a.id), [3]);
  assert.deepEqual(earlier.map((a) => a.id), [1, 2]);
  assert.equal(r.clusterStatement(current, 2026), "Under the current rule, 1 congressional cluster alert went out in 2026: MSFT, sold by 4 members (Dec 16).");
  assert.equal(r.clusterStatement([], 2026), "No congressional cluster alert has gone out in 2026 under the current rule.");
  assert.match(r.earlierClustersNote(earlier)!, /^2 earlier alerts \(Sep 7 to Oct 16, 2026\) went out under the rule before Oct 17, 2026/);
  assert.equal(
    r.clusterRuleText(CONGRESS_RULE),
    "at least 3 members trading the same stock the same way within 90 days of trade date, each with at least $15,001 in disclosed bracket floors (more than one lowest-bracket trade), and $500,000 between them by the midpoint estimate"
  );
});

test("the Form 4 statement is its own sentence, in counts, with the coverage start named", () => {
  const t = { filings: 9927, insiders: 5734, issuers: 2403, buys: 4085, sells: 21389 };
  assert.equal(
    r.insiderStatement(t, "2026-09-10", 2026, "open"),
    "Since the Form 4 record began on Sep 10, 2026, 5,734 corporate insiders at 2,403 companies have filed 9,927 Form 4s with $50,000 or more of open-market buying or selling in one direction: 4,085 purchases and 21,389 sales."
  );
  // No value: shares × price as filed is not safe to quote while a decimal slip can pass the stored flag.
  assert.doesNotMatch(r.insiderStatement({ ...t, buy_value: 1_050_765_202_302 } as typeof t, "2026-09-10", 2026, "open"), /\$\d+(\.\d)?[MBT]/);
  assert.match(r.insiderStatement(t, "2026-09-10", 2026, "settled"), /^From Sep 10, 2026, when the Form 4 record began, to the end of 2026, .* filed /);
  assert.match(r.insiderStatement(t, "2026-01-01", 2026, "settled"), /^In 2026, /);
});

test("a citation carries the title, the date of the data and the canonical URL with the finding's anchor", () => {
  const c = r.citation({ year: 2026, id: "late-filings", statement: "Of the trades…", asOf: "2026-12-18", siteName: "FatCat Watch" });
  assert.match(c.url, /\/reports\/2026#late-filings$/);
  assert.equal(c.line, `FatCat Watch, “2026 in congressional stock trading,” data as of Dec 18, 2026. ${c.url}`);
  assert.equal(c.copy, `“Of the trades…” — ${c.line}`);
  const whole = r.citation({ year: 2026, id: null, statement: "x", asOf: null, siteName: "FatCat Watch" });
  assert.match(whole.url, /\/reports\/2026$/);
});

test("the year is open through Dec 31, settling for a week, then settled", () => {
  assert.equal(r.yearState(2026, "2026-12-19"), "open");
  assert.equal(r.yearState(2026, "2026-12-31"), "open");
  assert.equal(r.yearState(2026, "2027-01-07"), "settling");
  assert.equal(r.yearState(2026, "2027-01-08"), "settled");
  assert.equal(r.yearSettlesOn(2026), "2027-01-07");
});

test("every finding has a unique anchor and links to a quoting rule on /methodology", () => {
  const ids = r.FINDINGS.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length);
  const rules = new Set(QUOTING_RULES.map((x) => x.id));
  for (const f of r.FINDINGS) {
    assert.match(f.id, /^[a-z0-9-]+$/);
    assert.ok(rules.has(f.method), `${f.id}: /methodology#${f.method} exists`);
  }
});

test("a share of counts has one decimal, and none of nothing", () => {
  assert.equal(r.percent(1543, 5829), "26.5%");
  assert.equal(r.percent(0, 10), "0.0%");
  assert.equal(r.percent(1, 0), "—");
});

/* ------------------------------------------------- the committed database */

const YEAR = 2026;
const RANGE = r.yearRange(YEAR);

test("the year's counts reconcile with the politicians tiles, the late view and the feed", async () => {
  const d = await getYearReport(YEAR);
  assert.ok(d.totals.trades > 0, "the committed database has 2026 filings");
  // One set of rows: the weekly totals, the late totals and the feed's own totals.
  assert.equal(d.late.trades, d.totals.trades);
  assert.equal(d.late.filings, d.totals.filings);
  assert.equal(d.members.members, d.totals.members, "getPoliticianTotals groups members as the recap does");
  assert.equal(d.members.transcribed, d.totals.transcribed);
  assert.equal(d.late.transcribed_trades, d.totals.transcribed);
  const feed = await q.getTransactionTotals({ filedFrom: RANGE.from, filedTo: RANGE.to });
  assert.equal(feed.trades, d.totals.trades);
  assert.equal(feed.volume_min, d.totals.volume_min);
  assert.equal(feed.volume_max, d.totals.volume_max);
  assert.equal(d.monthly.reduce((n, m) => n + m.trades, 0), d.totals.trades);
});

test("the year's late figures reconcile the way the late view's do", async () => {
  const d = await getYearReport(YEAR);
  const members = await q.getLateMembers(100_000, RANGE);
  const late = d.late.late_trades;
  assert.ok(late > 0 && d.late.measured_trades > late);
  assert.equal(d.members.late_trades, late, "the tiles' late trades");
  assert.equal(d.totals.late_trades, late, "the recap's late trades");
  assert.equal(d.monthly.reduce((n, m) => n + m.late_trades, 0), late, "the monthly series");
  assert.equal(d.monthly.reduce((n, m) => n + m.measured_trades, 0), d.late.measured_trades, "measured, month by month");
  assert.equal(members.reduce((n, m) => n + m.late_count, 0), late, "the member ranking");
  assert.equal(members.length, d.members.members_late, "one ranked row per member late");
  assert.ok(d.lateFilings.length < LATE_FILINGS_MAX, "every late filing of the year was read");
  assert.equal(d.lateFilings.length, d.late.late_filings);
  assert.equal(d.lateFilings.reduce((n, f) => n + f.late.length, 0), late, "the late filings' own rows");
});

test("measured, transcribed and self-contradictory rows account for every trade of the year", async () => {
  const d = await getYearReport(YEAR);
  const db = await getDb();
  const { n } = db
    .prepare(
      `SELECT COUNT(*) AS n FROM transactions t JOIN filings f ON f.id = t.filing_id
       WHERE f.status IN ${q.COUNTED} AND f.filing_date >= ? AND f.filing_date <= ?
         AND NOT ${q.TRANSCRIBED} AND (${q.DISCLOSURE_DELAY}) IS NULL`
    )
    .get(RANGE.from, RANGE.to) as { n: number };
  assert.equal(d.late.measured_trades + d.late.transcribed_trades + n, d.late.trades);
});

test("a filing-date range is only a cut: over the whole corpus it changes nothing", async () => {
  const c = await getWeeklyCoverage();
  const all = { from: c.first!, to: c.last! };
  assert.deepEqual(await q.getPoliticianTotals(all), await q.getPoliticianTotals());
  assert.deepEqual(await q.getLateTotals(all), await q.getLateTotals());
  assert.deepEqual(await q.getLateMonthly(all), await q.getLateMonthly());
  assert.deepEqual(await q.getLateMembers(500, all), await q.getLateMembers(500));
});

test("the year's lists, clusters and index read as the page says", async () => {
  const d = await getYearReport(YEAR);
  for (const list of [d.bought, d.sold]) {
    assert.ok(list.length > 0);
    for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].members >= list[i].members, "most members first");
  }
  const { current, earlier } = r.splitClusterAlerts(d.clusters);
  assert.equal(current.length + earlier.length, d.clusters.length);
  for (const a of current) assert.ok(a.politician_count >= CONGRESS_RULE.minPeople, `alert ${a.id} meets today's rule`);
  for (const a of [...d.clusters, ...d.insiderClusters]) assert.equal(a.fired_at.slice(0, 4), String(YEAR));
  assert.ok(d.basket.available, "the committed database has the Congress vs S&P 500 line");
  if (!d.basket.available) return;
  const days = r.yearDays(d.basket.days, d.range);
  const reading = r.indexReading(days, d.basket.model)!;
  assert.match(reading.statement, /^From .+, an equal-weight index of the stocks members of Congress bought moved [+−]?\d+(\.\d)?%, against [+−]?\d+(\.\d)?% for SPY; the stocks they sold moved [+−]?\d+(\.\d)?%\.$/);
  assert.ok(reading.through <= d.basket.model.provisional_after || reading.through === days[days.length - 1].date);
});

test("no quotable sentence on the committed data carries a forbidden word", async () => {
  const d = await getYearReport(YEAR);
  const state = r.yearState(YEAR, "2026-12-19");
  const period = r.periodPhrase(YEAR, state, d.coverage.last);
  const sentences = [
    r.filingsStatement(period, d.totals),
    r.amountStatement(d.totals),
    r.mostTradedStatement(d.bought, d.sold, YEAR) ?? "",
    r.lateStatement(d.late, d.members.members_late, r.lateTopHeld(d.lateFilings)),
    r.lateLeftOut(d.late) ?? "",
    r.clusterStatement(r.splitClusterAlerts(d.clusters).current, YEAR),
    d.insider ? r.insiderStatement(d.insider, d.coverage.insiderFirst, YEAR, state) : "",
  ];
  if (d.basket.available) sentences.push(r.indexReading(r.yearDays(d.basket.days, d.range), d.basket.model)!.statement);
  for (const s of sentences) assert.doesNotMatch(s, FORBIDDEN, s);
  // The open-ended top bracket is in the corpus: the amount must say "at least".
  if (d.totals.volume_max == null) assert.match(r.amountStatement(d.totals), /at least/);
});
