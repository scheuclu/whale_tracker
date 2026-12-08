import assert from "node:assert/strict";
import { test } from "node:test";

import * as aq from "./alert-queries.ts";
import { filedWithin, isClusterAlert } from "./disclosure-window.ts";
import { todayIso } from "./feed.ts";
import { getInsiderTotals } from "./insider-queries.ts";
import { weekState } from "./iso-week.ts";
import * as q from "./queries.ts";
import * as wq from "./weekly-queries.ts";
import { citation, weeklySummary, type SummaryTotals } from "./weekly.ts";

// The weekly recap is made to be quoted, so its sentence is pinned to the
// range rules, and its figures are reconciled with the queries every other
// page uses: a week must add up to the feed's own totals for the same
// filing dates, and the weeks to the whole corpus.

const W49 = { year: 2026, week: 49 };
const BASE: SummaryTotals = {
  filings: 9,
  members: 9,
  trades: 100,
  buys: 19,
  sells: 81,
  volume_min: 605_109_700,
  volume_max: 912_500_000,
  open_ended: 0,
  transcribed: 0,
  late_trades: 0,
};

/* ------------------------------------------------------------- sentence */

test("the summary quotes the disclosed range, never a midpoint", () => {
  const s = weeklySummary({ week: W49, state: "settled", totals: BASE });
  assert.equal(
    s,
    "From Nov 30 to Dec 6, 2026, 9 members of Congress filed 9 periodic transaction reports covering 100 trades (19 purchases and 81 sales), with disclosed brackets adding up to $6.1M–$9.1M."
  );
  assert.doesNotMatch(s, /est\.|estimate|midpoint|average/i);
});

test("an open-ended top bracket makes the total 'at least' its floor, with no ceiling", () => {
  const s = weeklySummary({ week: W49, state: "settling", totals: { ...BASE, volume_max: null, open_ended: 3 } });
  assert.match(s, /adding up to at least \$6\.1M \(3 trades sit in an open-ended top bracket\)/);
  assert.doesNotMatch(s, /\$9\.1M/);
});

test("transcribed rows are counted but kept out of the amount, and said to be", () => {
  const some = weeklySummary({ week: W49, state: "settled", totals: { ...BASE, transcribed: 7 } });
  assert.match(some, /7 trades read from scanned paper filings are counted but not in that sum/);
  const all = weeklySummary({ week: W49, state: "settled", totals: { ...BASE, transcribed: 100, volume_min: 0, volume_max: 0 } });
  assert.match(all, /all were read from scanned paper filings, so no amount is summed/);
  assert.doesNotMatch(all, /\$/);
});

test("the second sentence names only stocks traded by several members, and the late count", () => {
  const lone = weeklySummary({
    week: W49,
    state: "settled",
    totals: BASE,
    topBought: { ticker: "PEP", members: 1 },
    topSold: { ticker: "CVS", members: 1 },
  });
  assert.doesNotMatch(lone, /PEP|CVS/);
  const both = weeklySummary({
    week: W49,
    state: "settled",
    totals: { ...BASE, late_trades: 6 },
    topBought: { ticker: "NVDA", members: 2 },
    topSold: { ticker: "VZ", members: 3 },
  });
  assert.match(
    both,
    / NVDA was the most widely bought stock \(2 members\) and VZ the most widely sold \(3\), and 6 trades were disclosed more than 45 days after they were made\.$/
  );
  const one = weeklySummary({ week: W49, state: "settled", totals: { ...BASE, late_trades: 1 } });
  assert.match(one, / 1 trade was disclosed more than 45 days after it was made\.$/);
});

test("a week in progress says so, and an empty week reads as one", () => {
  const open = weeklySummary({ week: { year: 2026, week: 50 }, state: "open", totals: { ...BASE, members: 1, filings: 1 } });
  assert.match(open, /^In the week of Dec 7, 2026 so far, 1 member of Congress has filed 1 periodic transaction report/);
  const empty = weeklySummary({ week: W49, state: "settled", totals: { ...BASE, trades: 0, filings: 0, members: 0 } });
  assert.equal(empty, "From Nov 30 to Dec 6, 2026, no member of Congress filed a periodic transaction report that FatCat Watch could read.");
});

test("the copied citation carries the sentence, the site and the permanent URL", () => {
  assert.equal(
    citation("A sentence.", "https://www.fatcatwatch.com/weekly/2026-W49", "FatCat Watch"),
    "“A sentence.” (FatCat Watch, https://www.fatcatwatch.com/weekly/2026-W49)"
  );
});

/* ------------------------------------------------- against the database */

const today = todayIso();

async function closedWeeks(n: number) {
  const weeks = await wq.getWeeklyArchive(today);
  return weeks.filter((w) => weekState(w.week, today) !== "open" && w.trades > 0).slice(0, n);
}

test("a week's totals are the feed's own totals for the same filing dates", async () => {
  for (const w of await closedWeeks(8)) {
    const range = { from: w.start, to: w.end };
    const [mine, feed] = await Promise.all([
      wq.getWeekTotals(range),
      q.getTransactionTotals({ filedFrom: range.from, filedTo: range.to }),
    ]);
    assert.equal(mine.trades, feed.trades, w.key);
    assert.equal(mine.volume_min, feed.volume_min, w.key);
    assert.equal(mine.volume_max, feed.volume_max, w.key);
    assert.equal(mine.volume_mid, feed.volume_mid, w.key);
    assert.equal(mine.transcribed, feed.transcribed, w.key);
    // The open-ended count is exactly why a ceiling is unknown.
    assert.equal(mine.volume_max == null, mine.open_ended > 0, w.key);
  }
});

test("the archive's rows are the week pages' totals", async () => {
  for (const w of await closedWeeks(12)) {
    const t = await wq.getWeekTotals({ from: w.start, to: w.end });
    for (const k of ["filings", "members", "trades", "buys", "sells", "volume_min", "volume_max", "open_ended", "transcribed", "late_trades", "late_filings"] as const) {
      assert.equal(w[k], t[k], `${w.key} ${k}`);
    }
  }
});

test("the weeks add up to the whole corpus, late trades included", async () => {
  const [weeks, all, politicians, late] = await Promise.all([
    wq.getWeeklyArchive(today),
    q.getTransactionTotals(),
    q.getPoliticianTotals(),
    q.getLateTotals(),
  ]);
  const sum = (k: "trades" | "filings" | "late_trades" | "transcribed" | "volume_min") => weeks.reduce((n, w) => n + w[k], 0);
  assert.equal(sum("trades"), all.trades);
  assert.equal(sum("transcribed"), all.transcribed);
  assert.equal(sum("volume_min"), all.volume_min);
  // Every counted filing with a trade has a filing date, and one week. (A
  // counted filing with no row, a scan whose pages were all refused, is in
  // no trade figure anywhere, here included.)
  assert.equal(sum("filings"), late.filings);
  // Late is the same measure as /rankings?view=late and the member tiles.
  assert.equal(sum("late_trades"), politicians.late_trades);
  assert.equal(sum("late_trades"), late.late_trades);
  // Newest first, consecutive, no week twice.
  const keys = weeks.map((w) => w.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(weeks.every((w, i) => i === 0 || w.start < weeks[i - 1].start));
});

test("the filing list and the largest trades stay inside the week", async () => {
  for (const w of await closedWeeks(6)) {
    const range = { from: w.start, to: w.end };
    const [totals, filings, largest] = await Promise.all([
      wq.getWeekTotals(range),
      wq.getWeekFilings(range),
      wq.getWeekLargestTrades(range, 10),
    ]);
    assert.equal(filings.length, totals.filings, w.key);
    assert.equal(filings.reduce((n, f) => n + f.trades, 0), totals.trades, w.key);
    assert.equal(filings.reduce((n, f) => n + f.late_trades, 0), totals.late_trades, w.key);
    for (const r of largest) {
      assert.ok(filedWithin(r.filing_date, range.from, range.to), `${w.key} ${r.id}`);
      assert.equal(r.transcribed, 0, "a scanned row never ranks against filed brackets");
    }
    const floors = largest.map((r) => r.amount_exact_cents ?? r.amount_min_cents ?? 0);
    assert.deepEqual(floors, [...floors].sort((a, b) => b - a), w.key);
  }
});

test("the week's clusters are the digest's selection of the alert log", async () => {
  const log = await aq.getAlerts({ limit: 1_000_000 });
  for (const w of await closedWeeks(10)) {
    const mine = await wq.getWeekClusterAlerts({ from: w.start, to: w.end });
    const digest = log.filter((a) => isClusterAlert(a) && filedWithin(a.fired_at, w.start, w.end));
    assert.deepEqual(
      [...mine.congress, ...mine.insider].map((a) => a.id).sort((a, b) => a - b),
      digest.map((a) => a.id).sort((a, b) => a - b),
      w.key
    );
  }
});

test("the Form 4 weeks add up to the insider totals, and are never in the congressional ones", async () => {
  const weeks = await wq.getWeeklyArchive(today);
  const all = await getInsiderTotals();
  let filings = 0;
  let trades = 0;
  for (const w of weeks) {
    const t = await getInsiderTotals({ from: w.start, to: w.end });
    filings += t.filings;
    trades += t.trades;
  }
  // The archive starts at the first congressional filing (Jan 2026), before
  // Form 4 coverage (Sep 2026), so every insider filing falls in some week.
  assert.equal(filings, all.filings);
  assert.equal(trades, all.trades);
  const w = (await closedWeeks(1))[0];
  const recap = await wq.getWeeklyRecap(w.week);
  assert.equal(recap.totals.trades, w.trades, "insider rows never enter the congressional trade count");
});
