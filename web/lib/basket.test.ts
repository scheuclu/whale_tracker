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
