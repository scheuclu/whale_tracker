import assert from "node:assert/strict";
import { test } from "node:test";

import { getDb } from "./db.ts";
import * as iq from "./insider-queries.ts";
import { getInsiderPeople } from "./insider-people.ts";
import { getInsiderWeek } from "./weekly-queries.ts";
import { insiderTradeJson } from "./api-v1.ts";
import { MISTYPED_PRICE_NOTE, QUOTING_RULES } from "./methodology.ts";

// A Form 4 row flagged `implausible` at ingest — a value beyond belief, or a
// price its own filing contradicts (LOOP filed 15,893,835 shares at $203.00
// beside 596,165 at $0.2030, a $3.2B "director buy" of a $0.15 stock) — is
// shown as filed and counted in no total. The flag is derived once in Python
// (stats.form4_is_implausible, stats.form4_mistyped_rows); every query here
// only reads it. These tests reconcile each insider figure on the committed
// database with the rows the flag leaves in.

const COUNTED = "('parsed', 'notified', 'backfilled')";

type Sums = { buy: number; sell: number; flagged_rows: number; flagged_value: number };

async function sums(where = "", params: unknown[] = []): Promise<Sums> {
  const db = await getDb();
  return db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN t.action = 'purchase' AND t.implausible IS NOT 1 THEN t.amount_exact_cents END), 0) AS buy,
              COALESCE(SUM(CASE WHEN t.action = 'sale' AND t.implausible IS NOT 1 THEN t.amount_exact_cents END), 0) AS sell,
              COALESCE(SUM(t.implausible = 1), 0) AS flagged_rows,
              COALESCE(SUM(CASE WHEN t.implausible = 1 THEN t.amount_exact_cents END), 0) AS flagged_value
       FROM insider_transactions t JOIN insider_filings f ON f.id = t.filing_id
       WHERE f.status IN ${COUNTED} ${where}`
    )
    .get(...params) as Sums;
}

test("the committed database holds flagged rows, so leaving them out is not a no-op", async () => {
  const all = await sums();
  assert.ok(all.flagged_rows > 0 && all.flagged_value > 0);
});

test("the headline totals, the issuer list and the people list leave every flagged row out", async () => {
  const [want, totals, issuers, people] = await Promise.all([
    sums(),
    iq.getInsiderTotals(),
    iq.getInsiderIssuers(undefined, 1_000_000),
    getInsiderPeople(1_000_000),
  ]);
  assert.equal(totals.buy_value, want.buy);
  assert.equal(totals.sell_value, want.sell);
  assert.equal(totals.implausible, want.flagged_rows);
  assert.equal(issuers.reduce((n, r) => n + r.buy_value, 0), want.buy, "issuer list, bought");
  assert.equal(issuers.reduce((n, r) => n + r.sell_value, 0), want.sell, "issuer list, sold");
  // People count primary owners only; every stored filing has one.
  const db = await getDb();
  const ownerless = db
    .prepare(
      `SELECT COUNT(*) AS n FROM insider_filings f WHERE f.status IN ${COUNTED}
         AND NOT EXISTS (SELECT 1 FROM insider_filing_owners o WHERE o.filing_id = f.id AND o.owner_index = 0)`
    )
    .get() as { n: number };
  if (ownerless.n === 0) {
    assert.equal(people.reduce((n, r) => n + r.bought, 0), want.buy, "people list, bought");
    assert.equal(people.reduce((n, r) => n + r.sold, 0), want.sell, "people list, sold");
  }
});

test("the weekly recap's Bought and Sold, and its largest issuers, leave the flagged rows out", async () => {
  const db = await getDb();
  // The week of the largest flagged row, wherever it falls in the data.
  const worst = db
    .prepare(
      `SELECT f.filing_date FROM insider_transactions t JOIN insider_filings f ON f.id = t.filing_id
       WHERE f.status IN ${COUNTED} AND t.implausible = 1 ORDER BY t.amount_exact_cents DESC LIMIT 1`
    )
    .get() as { filing_date: string };
  const day = new Date(`${worst.filing_date}T00:00:00Z`);
  const monday = new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * 86_400_000);
  const range = {
    from: monday.toISOString().slice(0, 10),
    to: new Date(monday.getTime() + 6 * 86_400_000).toISOString().slice(0, 10),
  };
  const [want, week] = await Promise.all([
    sums("AND f.filing_date >= ? AND f.filing_date <= ?", [range.from, range.to]),
    getInsiderWeek(range, 1_000),
  ]);
  assert.ok(week, "the committed database has the insider tables");
  assert.ok(want.flagged_rows > 0, `the week of ${worst.filing_date} has a flagged row`);
  assert.equal(week.totals.buy_value, want.buy);
  assert.equal(week.totals.sell_value, want.sell);
  for (const r of [...week.bought, ...week.sold]) {
    const one = await sums(
      "AND f.issuer_cik = ? AND f.filing_date >= ? AND f.filing_date <= ?",
      [r.issuer_cik, range.from, range.to]
    );
    assert.equal(r.buy_value, one.buy, `${r.ticker ?? r.issuer_cik}: bought`);
    assert.equal(r.sell_value, one.sell, `${r.ticker ?? r.issuer_cik}: sold`);
  }
});

test("the sector and monthly series leave the flagged rows out", async () => {
  const [want, sectors, monthly] = await Promise.all([sums(), iq.getInsiderSectors(), iq.getInsiderMonthly(240)]);
  if (sectors.length) {
    assert.equal(sectors.reduce((n, r) => n + r.buy_value, 0), want.buy);
    assert.equal(sectors.reduce((n, r) => n + r.sell_value, 0), want.sell);
  }
  // The monthly series is by trade month and stops at today: compare with the same rows.
  const dated = await sums("AND t.tx_date >= ? AND t.tx_date <= date('now')", [`${monthly[0].month}-01`]);
  assert.equal(monthly.reduce((n, m) => n + m.buy_value, 0), dated.buy);
  assert.equal(monthly.reduce((n, m) => n + m.implausible, 0), dated.flagged_rows);
});

test("a flagged row reaches the API as filed, with no value and out of the totals", async () => {
  const db = await getDb();
  const row = db
    .prepare(
      `SELECT t.id, f.ticker FROM insider_transactions t JOIN insider_filings f ON f.id = t.filing_id
       WHERE f.status IN ${COUNTED} AND t.implausible = 1 AND f.ticker IS NOT NULL
       ORDER BY t.amount_exact_cents DESC LIMIT 1`
    )
    .get() as { id: number; ticker: string };
  const trades = await iq.getInsiderTrades({ ticker: row.ticker, limit: 10_000 });
  const trade = trades.find((t) => t.id === row.id);
  assert.ok(trade, "the flagged row is listed on its ticker's page");
  const json = insiderTradeJson(trade);
  assert.equal(json.implausible, true);
  assert.equal(json.value_usd, null, "unknown, never the as-filed product");
  assert.equal(json.counted_in_totals, false);
  assert.ok(json.shares != null && json.price_per_share_usd != null, "shares and price as filed");
});

test("the note says what the flag means, and the quoting rule says it too", () => {
  assert.equal(MISTYPED_PRICE_NOTE, "price as filed looks mistyped; value not counted");
  const rule = QUOTING_RULES.find((r) => r.id === "insider-values");
  assert.ok(rule && /looks mistyped/.test(rule.short) && /contradict/.test(rule.body));
});

// Once the pipeline has migrated the committed database to schema 20, no
// filing may hold two counted values for one security and direction more
// than 20× apart: the within-filing rule flags one side. Before that
// migration the committed file still carries LOOP unflagged, so the check
// waits for it (lib/insider-mistyped-migrated.test.ts runs it on a migrated
// copy where the Python package is available).
async function schemaVersion(): Promise<number> {
  const db = await getDb();
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

test("no filing keeps two counted prices of one security more than 20× apart", async (t) => {
  if ((await schemaVersion()) < 20) {
    t.skip("the committed database predates schema 20; the pipeline's next run migrates it");
    return;
  }
  const db = await getDb();
  const groups = db
    .prepare(
      `SELECT f.accession, t.action, lower(trim(COALESCE(t.security_title, ''))) AS title,
              MIN(t.price_per_share) AS lo, MAX(t.price_per_share) AS hi
       FROM insider_transactions t JOIN insider_filings f ON f.id = t.filing_id
       WHERE f.status IN ${COUNTED} AND t.implausible IS NOT 1
         AND t.amount_exact_cents IS NOT NULL AND t.price_per_share > 0
       GROUP BY f.id, t.action, title
       HAVING hi > 20 * lo`
    )
    .all() as { accession: string; action: string; lo: number; hi: number }[];
  assert.deepEqual(groups, []);
});
