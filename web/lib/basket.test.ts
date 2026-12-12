import assert from "node:assert/strict";
import { test } from "node:test";
import { gapText, longDay, monthTicks, moveText, spreadLabels } from "./basket.ts";
import { getBasket } from "./basket-queries.ts";
import { QUOTING_RULES } from "./methodology.ts";

test("a level reads as its move since the start, signed", () => {
  assert.equal(moveText(118.24), "+18.2%");
  assert.equal(moveText(94.96), "−5.0%");
  assert.equal(moveText(100), "0.0%");
  assert.equal(moveText(231.4), "+131%");
  assert.equal(gapText(118.2, 112), "+6.2 pts");
  assert.equal(gapText(109, 112), "−3.0 pts");
});

test("end labels are pushed apart, in order, and stay inside the plot", () => {
  assert.deepEqual(spreadLabels([50, 52, 120], 14, 0, 200), [50, 64, 120]);
  // Crowded against the bottom edge: the stack moves up, order kept.
  assert.deepEqual(spreadLabels([195, 190, 198], 14, 0, 200), [186, 172, 200]);
  assert.deepEqual(spreadLabels([2, 1], 14, 10, 200), [24, 10]);
});

test("the x axis marks each month's first session", () => {
  const dates = ["2025-12-30", "2025-12-31", "2026-01-02", "2026-01-05", "2026-02-02", "2026-03-02"];
  assert.deepEqual(monthTicks(dates), [
    { index: 2, label: "Jan ’26" },
    { index: 4, label: "Feb" },
    { index: 5, label: "Mar" },
  ]);
  assert.deepEqual(monthTicks(dates, 2).map((t) => t.index), [2, 5]);
  assert.equal(longDay("2026-12-11"), "Dec 11, 2026");
});

test("the query tolerates a database from before the baskets, and never a half line", async () => {
  const basket = await getBasket();
  if (!basket.available) return;
  assert.ok(basket.days.length >= 2);
  const first = basket.days[0];
  // Everything is rebased to 100 on the first session.
  for (const k of ["spy", "bought_trade", "sold_trade", "bought_disclosure", "sold_disclosure"] as const) {
    assert.ok(Math.abs(first[k] - 100) < 1e-9, k);
  }
  assert.equal(first.date, basket.model.start_date);
  assert.equal(basket.days[basket.days.length - 1].date, basket.model.through);
  assert.ok(first.n_bought_trade >= basket.model.min_constituents);
});

test("the index has its quoting rule, and it rules out the portfolio reading", () => {
  const rule = QUOTING_RULES.find((r) => r.id === "congress-index");
  assert.ok(rule);
  assert.match(rule.body, /not .*portfolio/);
  assert.match(rule.body, /provisional/);
});

const DAY = (date: string, level: number, n = 25) => ({
  date,
  spy: 100 + (level - 100) / 2,
  bought_trade: level,
  sold_trade: 200 - level,
  bought_disclosure: level + 1,
  sold_disclosure: 199 - level,
  n_bought_trade: n,
  n_sold_trade: n + 1,
  n_bought_disclosure: n + 2,
  n_sold_disclosure: n + 3,
});

test("a spark path spans the box, low values at the bottom, and can draw a slice", async () => {
  const { sparkPath, levelExtent, provisionalStart, monthlySessions } = await import("./basket.ts");
  assert.equal(sparkPath([100, 110, 90], { w: 100, h: 50 }, 90, 110), "M0.0 25.0L50.0 0.0L100.0 50.0");
  assert.equal(sparkPath([100, 110, 90], { w: 100, h: 50, x: 10, y: 5 }, 90, 110, 1, 2), "M60.0 5.0L110.0 55.0");
  const days = [DAY("2026-01-30", 100), DAY("2026-02-02", 104), DAY("2026-02-27", 96), DAY("2026-03-02", 102), DAY("2026-03-03", 103)];
  assert.deepEqual(levelExtent(days, ["bought_trade", "sold_trade"]), [96, 104]);
  assert.equal(provisionalStart(days, "2026-02-27"), 3);
  assert.equal(provisionalStart(days, "2026-03-03"), -1);
  assert.deepEqual(monthlySessions(days).map((d) => d.date), ["2026-01-30", "2026-02-02", "2026-03-02", "2026-03-03"]);
});

test("the API's index body is the stored levels, as moves and gaps, never re-derived", async () => {
  const { congressIndexJson } = await import("./api-v1.ts");
  assert.deepEqual(congressIndexJson({ available: false }), { dataset: "congress", available: false });
  const days = [DAY("2026-01-14", 100), DAY("2026-02-02", 104.04), DAY("2026-03-02", 103.333)];
  const model = {
    hold_sessions: 90,
    min_constituents: 20,
    start_date: "2026-01-14",
    through: "2026-03-02",
    provisional_after: "2026-02-10",
    decisions_bought: 40,
    decisions_sold: 50,
    min_entry_close: 1,
    decisions_under_floor: 3,
  };
  const body = congressIndexJson({ available: true, model, days });
  assert.ok(body.available);
  assert.equal(body.latest.date, "2026-03-02");
  assert.deepEqual(body.latest.sp500, { level: 101.67, move_pct: 1.7 });
  assert.deepEqual(body.latest.bought.after_trade, { level: 103.33, move_pct: 3.3, vs_sp500_pts: 1.7, stocks_held: 25 });
  assert.deepEqual(body.latest.sold.after_disclosure, { level: 95.67, move_pct: -4.3, vs_sp500_pts: -6, stocks_held: 28 });
  assert.deepEqual(body.series.map((d) => d.provisional), [false, false, true]);
  assert.equal(body.decisions.left_out_under_entry_floor, 3);
  assert.equal(congressIndexJson({ available: true, model, days }, "none").series.length, 0);
  // Never the vocabulary the quoting rule forbids, in any key.
  assert.doesNotMatch(JSON.stringify(Object.keys(body.latest.bought.after_trade)), /return|profit|alpha/);
});

test("the endpoint answers in either state, and refuses an unknown sampling", async () => {
  const { buildCongressIndex } = await import("./api-v1.ts");
  const { getBasket } = await import("./basket-queries.ts");
  const res = await buildCongressIndex("https://x.test", new URLSearchParams({ series: "monthly" }));
  assert.equal(res.status, 200);
  const body = res.body as { data: { available: boolean; latest?: { date: string } }; meta: { notices?: string[]; page: string } };
  assert.equal(body.meta.page, "https://x.test/rankings?view=index");
  const basket = await getBasket();
  assert.equal(body.data.available, basket.available);
  if (basket.available) assert.equal(body.data.latest!.date, basket.model.through);
  else assert.match(body.meta.notices!.join(" "), /being computed/);
  const bad = await buildCongressIndex("https://x.test", new URLSearchParams({ series: "hourly" }));
  assert.equal(bad.status, 400);
});

test("the insider index is the same body under its own name, never Congress's", async () => {
  const { basketIndexJson, buildInsiderIndex } = await import("./api-v1.ts");
  const { getBasket } = await import("./basket-queries.ts");
  assert.deepEqual(basketIndexJson({ available: false }, "daily", "insiders"), { dataset: "insiders", available: false });
  const days = [DAY("2026-09-15", 100), DAY("2026-10-01", 97)];
  const model = {
    hold_sessions: 90,
    min_constituents: 20,
    start_date: "2026-09-15",
    through: "2026-10-01",
    provisional_after: "2026-09-24",
    decisions_bought: 10,
    decisions_sold: 30,
    min_entry_close: 1,
    decisions_under_floor: 2,
  };
  const body = basketIndexJson({ available: true, model, days }, "daily", "insiders");
  assert.ok(body.available);
  assert.equal(body.dataset, "insiders");
  assert.match(body.measure, /never combine it with the congressional index/);
  assert.match(body.rule.provisional_note, /two business days/);
  const res = await buildInsiderIndex("https://x.test", new URLSearchParams({ series: "none" }));
  assert.equal(res.status, 200);
  const data = (res.body as { data: { dataset: string; available: boolean }; meta: { page: string } });
  assert.equal(data.data.dataset, "insiders");
  assert.equal(data.data.available, (await getBasket("insiders")).available);
  assert.equal(data.meta.page, "https://x.test/rankings?view=insider-index");
});

// The same figures as WEEK_LEVELS in tests/test_basket.py: the weekly recap
// page and the Python surfaces (the X post, the digest) must read a week alike.
const WEEK = [
  { date: "2026-12-04", spy: 101.0, bought: 102.0, sold: 99.0 },
  { date: "2026-12-07", spy: 102.0, bought: 101.0, sold: 100.0 },
  { date: "2026-12-11", spy: 103.02, bought: 101.49, sold: 100.98 },
].map((r) => ({
  date: r.date,
  spy: r.spy,
  bought_trade: r.bought,
  sold_trade: r.sold,
  bought_disclosure: r.bought,
  sold_disclosure: r.sold,
  n_bought_trade: 30,
  n_sold_trade: 30,
  n_bought_disclosure: 30,
  n_sold_disclosure: 30,
}));

test("a week is its last session against the one before it, as the Python surfaces read it", async () => {
  const { weekMoves, changeText } = await import("./basket.ts");
  const model = {
    hold_sessions: 90,
    min_constituents: 20,
    start_date: "2026-01-14",
    through: "2026-12-11",
    provisional_after: "2026-10-27",
    decisions_bought: 100,
    decisions_sold: 100,
    min_entry_close: 1,
    decisions_under_floor: 0,
  };
  const w = weekMoves(WEEK, model, "2026-12-07")!;
  assert.deepEqual([w.first, w.last, w.complete, w.provisional], ["2026-12-07", "2026-12-11", true, true]);
  assert.deepEqual([changeText(w.bought), changeText(w.sold), changeText(w.spy)], ["−0.5%", "+2.0%", "+2.0%"]);
  assert.equal(weekMoves(WEEK, model, "2026-11-30"), null); // no session before it
  assert.equal(weekMoves(WEEK, model, "2026-12-14"), null); // nothing in it yet
  assert.equal(weekMoves(WEEK.slice(0, 2), { ...model, through: "2026-12-09" }, "2026-12-07")!.complete, false);
  assert.equal(changeText(-0.0004), "0.0%");
});
