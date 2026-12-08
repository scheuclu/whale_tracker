import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

// The LOOP filing once the pipeline has migrated the committed database to
// schema 20, which adds the within-filing price check to the stored
// `implausible` flag. That cannot be in the committed file until the
// workflow next runs, so this migrates a scratch copy with the Python
// package (its own src/, not whatever the venv has installed) and reads it
// through the pages' queries. Its own file because node:test runs each file
// in its own process, which is what lets TRADES_DB_FILE be set before
// lib/db.ts is first imported. Runs only where the Python venv exists; CI's
// web job has no Python.

const python = path.resolve("..", ".venv", "bin", "python");
const src = path.resolve("..", "src");
const committed = path.resolve("..", "data", "trades.sqlite3");
const skip =
  fs.existsSync(python) && fs.existsSync(committed) ? false : "needs ../.venv and the committed database";

const LOOP_ACCESSION = "0001733547-26-000004";
const SLIP_CENTS = 322_644_850_500; // 15,893,835 × $203.00
const REAL_CENTS = 12_102_150; // 596,165 × $0.2030

test("LOOP's $203.00 row leaves every total; its $0.2030 row stays", { skip }, async () => {
  const before = new Database(committed, { readonly: true });
  const loop = before
    .prepare(
      `SELECT t.id, t.price_per_share, t.implausible FROM insider_transactions t
       JOIN insider_filings f ON f.id = t.filing_id WHERE f.accession = ? ORDER BY t.id`
    )
    .all(LOOP_ACCESSION) as { id: number; price_per_share: number; implausible: number }[];
  const version = (before.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  before.close();
  if (loop.length !== 2) return; // a database without the filing has nothing to show here

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "whale-mistyped-"));
  const file = path.join(dir, "trades.sqlite3");
  fs.copyFileSync(committed, file);
  try {
    execFileSync(python, ["-c", "import sys; from pathlib import Path; from whale import db; db.connect(Path(sys.argv[1])).close()", file], {
      stdio: "pipe",
      env: { ...process.env, PYTHONPATH: src },
    });
    process.env.TRADES_DB_FILE = file;
    const { getDb } = await import("./db.ts");
    const iq = await import("./insider-queries.ts");
    const { getInsiderWeek } = await import("./weekly-queries.ts");
    const { insiderTradeJson } = await import("./api-v1.ts");

    const db = await getDb();
    assert.ok((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version >= 20);
    const flags = db
      .prepare("SELECT implausible FROM insider_transactions WHERE id IN (?, ?) ORDER BY id")
      .all(loop[0].id, loop[1].id)
      .map((r) => (r as { implausible: number }).implausible);
    assert.deepEqual(flags, [1, 0], "the $203.00 row flagged, the $0.2030 row (close $0.153 that day) not");

    const issuer = await iq.getInsiderIssuer("LOOP");
    assert.ok(issuer);
    assert.equal(issuer.buy_value, REAL_CENTS, "LOOP bought $121k, not $3.2B");
    assert.equal(issuer.unpriced_buys, 1, "the slipped row is counted as a trade with no usable value");

    // The weekly recap of the week LOOP was filed in (2026-W49).
    const week = await getInsiderWeek({ from: "2026-11-30", to: "2026-12-06" }, 1_000);
    assert.ok(week);
    const row = week.bought.find((r) => r.ticker === "LOOP");
    assert.equal(row?.buy_value, REAL_CENTS);
    assert.notEqual(week.bought[0]?.ticker, "LOOP", "no longer the week's top insider buy");
    assert.ok(week.totals.buy_value < SLIP_CENTS, "the Bought tile no longer holds the slip");

    const trades = await iq.getInsiderTrades({ ticker: "LOOP", limit: 100 });
    const slip = trades.find((t) => t.id === loop[0].id);
    assert.ok(slip);
    assert.equal(insiderTradeJson(slip).value_usd, null);
    assert.equal(insiderTradeJson(slip).counted_in_totals, false);
    assert.equal(slip.price_per_share, 203, "still shown as filed");

    // Exactly the slip left the headline total, if the committed file did not already flag it.
    if (version < 20 && loop[0].implausible !== 1) {
      const raw = new Database(committed, { readonly: true });
      const was = raw
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN t.action = 'purchase' AND t.implausible IS NOT 1 THEN t.amount_exact_cents END), 0) AS v
           FROM insider_transactions t JOIN insider_filings f ON f.id = t.filing_id
           WHERE f.status IN ('parsed', 'notified', 'backfilled')`
        )
        .get() as { v: number };
      raw.close();
      assert.equal((await iq.getInsiderTotals()).buy_value, was.v - SLIP_CENTS);
    }

    // And the invariant the committed-database test waits for holds on the migrated copy.
    const contradicted = db
      .prepare(
        `SELECT f.accession FROM insider_transactions t JOIN insider_filings f ON f.id = t.filing_id
         WHERE f.status IN ('parsed', 'notified', 'backfilled') AND t.implausible IS NOT 1
           AND t.amount_exact_cents IS NOT NULL AND t.price_per_share > 0
         GROUP BY f.id, t.action, lower(trim(COALESCE(t.security_title, '')))
         HAVING MAX(t.price_per_share) > 20 * MIN(t.price_per_share)`
      )
      .all();
    assert.deepEqual(contradicted, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
