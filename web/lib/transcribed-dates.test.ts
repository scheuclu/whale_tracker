import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as q from "./queries.ts";
import { getCoverage } from "./api-queries.ts";
import { getDb } from "./db.ts";

// A transcribed row's dates are a vision model's reading and nothing checks
// them: by 2026-12-08 it had read a typed "01/21/2026" as 2016 across
// McCaul's February filing (and 2026 as 2020–2024 on others), and the late
// ranking's top three worst delays were those misreads. So a transcribed row
// has no delay, is never late, and bounds no first or last trade date. These
// run against the committed database, like every query test.

const here = path.dirname(fileURLToPath(import.meta.url));

/** Members whose every counted trade was transcribed, straight from SQL. */
async function paperOnlyMembers(): Promise<string[]> {
  const db = await getDb();
  return (
    db
      .prepare(
        `SELECT COALESCE(p.full_name, f.filer_name) AS name
         FROM transactions t JOIN filings f ON f.id = t.filing_id
         LEFT JOIN politicians p ON p.id = t.politician_id
         WHERE f.status IN ${q.COUNTED}
         GROUP BY name HAVING SUM(${q.TRANSCRIBED}) = COUNT(*)`
      )
      .all() as { name: string }[]
  ).map((r) => r.name);
}

test("a transcribed row carries no delay, no lag and no 'as filed' flag", async () => {
  const rows = await q.getTransactions({ transcribed: "only", limit: 5000 });
  assert.ok(rows.length > 0, "the committed database has transcribed rows");
  for (const r of rows) {
    assert.equal(r.transcribed, 1);
    assert.equal(r.delay_days, null, `row ${r.id}: no delay from a model's reading`);
    assert.equal(r.lag_days, null, `row ${r.id}: no lag either`);
    assert.equal(r.dates_inconsistent, 0, `row ${r.id}: a misreading is not the filer's typo`);
  }
});

test("the misread members no longer lead the late ranking, and no paper-only filer is in it", async () => {
  const [members, paperOnly] = await Promise.all([q.getLateMembers(10_000), paperOnlyMembers()]);
  const ranked = new Set(members.map((m) => m.member_name));
  // The three whose "worst delays" (3,693, 2,220 and 1,873 days) were years
  // misread from scans, checked against the scans on 2026-12-08.
  for (const name of ["Michael T. McCaul", 'Charles J. "Chuck" Fleischmann', "Diana Harshbarger"]) {
    assert.ok(!ranked.has(name), `${name} is not ranked late on transcribed dates`);
  }
  for (const name of paperOnly) assert.ok(!ranked.has(name), `${name} files only on paper: unmeasured`);
  for (const m of members) {
    assert.ok(m.measured_trades >= m.late_count, `${m.member_name}: late within measured`);
    assert.ok(m.measured_trades <= m.trades, `${m.member_name}: measured within trades`);
  }
});

test("the worst delay is the longest measured one, never a scan's", async () => {
  const db = await getDb();
  const late = await q.getLateTotals();
  const textOnly = db
    .prepare(
      `SELECT MAX(${q.DELAY}) AS worst FROM transactions t JOIN filings f ON f.id = t.filing_id
       WHERE f.status IN ${q.COUNTED} AND NOT ${q.TRANSCRIBED}`
    )
    .get() as { worst: number | null };
  assert.equal(late.worst_delay, textOnly.worst);
  const members = await q.getLateMembers(10_000);
  assert.equal(Math.max(...members.map((m) => m.worst_delay)), late.worst_delay);
});

test("late totals account for every trade: measured, transcribed, or dated against itself", async () => {
  const db = await getDb();
  const [late, totals, monthly] = await Promise.all([q.getLateTotals(), q.getPoliticianTotals(), q.getLateMonthly()]);
  const contradictory = db
    .prepare(
      `SELECT COUNT(*) AS n FROM transactions t JOIN filings f ON f.id = t.filing_id
       WHERE f.status IN ${q.COUNTED} AND NOT ${q.TRANSCRIBED} AND (${q.DISCLOSURE_DELAY}) IS NULL`
    )
    .get() as { n: number };
  assert.equal(late.measured_trades + late.transcribed_trades + contradictory.n, late.trades);
  assert.equal(late.transcribed_trades, totals.transcribed, "the same quarantine as the volume figures");
  assert.ok(late.transcribed_filings > 0 && late.transcribed_filings < late.filings);
  assert.equal(
    monthly.reduce((n, m) => n + m.measured_trades, 0),
    late.measured_trades,
    "the monthly denominators sum to the tiles'"
  );
  assert.ok(late.members_measured >= totals.members_late && late.members_measured <= totals.members);
  assert.equal(late.transcribed_only_members, (await paperOnlyMembers()).length);
  for (const m of monthly) assert.ok(m.late_trades <= m.measured_trades, `${m.month}: late within measured`);
});

test("a paper-only filer's record has no first or last trade date and no delay", async () => {
  const [name] = await paperOnlyMembers();
  assert.ok(name, "the committed database has a member who files only on paper");
  const detail = await q.getPoliticianDetail(name);
  assert.ok(detail && detail.trades > 0 && detail.transcribed === detail.trades);
  assert.equal(detail.first_tx_date, null);
  assert.equal(detail.last_tx_date, null);
  assert.equal(detail.avg_delay, null);
  assert.equal(detail.avg_lag, null);
  assert.equal(detail.late_count, 0);
  const [hit] = (await q.searchMembers(name, 5)).filter((m) => m.member_name === name);
  assert.equal(hit.last_tx_date, null);
  assert.equal(hit.transcribed, detail.trades);
});

test("the coverage span starts at the first measured trade date, not a misread one", async () => {
  const db = await getDb();
  const c = await getCoverage();
  const first = db
    .prepare(
      `SELECT MIN(t.tx_date) AS d FROM transactions t JOIN filings f ON f.id = t.filing_id
       WHERE f.status IN ${q.COUNTED} AND NOT ${q.TRANSCRIBED}`
    )
    .get() as { d: string };
  assert.equal(c.congress.first_trade_date, first.d);
  assert.notEqual(c.congress.first_trade_date, "2016-01-02", "McCaul's misread scan date");
});

test("congressional query modules never use the plain DELAY, which has no transcription test", () => {
  // `DELAY` keeps its plain meaning only because the Form 4 trade list reads
  // its delay with it (insider tables have no parse_method). Every module
  // that queries congressional rows must use `DISCLOSURE_DELAY`.
  const files = fs
    .readdirSync(here)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("insider-"));
  assert.ok(files.includes("queries.ts") && files.includes("weekly-queries.ts"));
  for (const f of files) {
    const src = fs.readFileSync(path.join(here, f), "utf8");
    assert.ok(!src.includes("${DELAY}"), `${f} interpolates the plain DELAY`);
  }
});
