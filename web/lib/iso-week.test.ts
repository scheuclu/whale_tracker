import assert from "node:assert/strict";
import { test } from "node:test";

import {
  formatWeek,
  isoWeekOf,
  parseWeek,
  settlesOn,
  shiftWeek,
  weekLabel,
  weekRange,
  weekState,
  weeksInYear,
} from "./iso-week.ts";

// The weekly recap's URLs are ISO weeks; a week that maps to the wrong
// seven days would put filings under a page that claims other dates.

test("ISO week numbers match the calendar, including the year edges", () => {
  assert.deepEqual(isoWeekOf("2026-11-30"), { year: 2026, week: 49 }); // Monday
  assert.deepEqual(isoWeekOf("2026-12-06"), { year: 2026, week: 49 }); // Sunday
  assert.deepEqual(isoWeekOf("2026-12-07"), { year: 2026, week: 50 });
  // 2026-01-01 is a Thursday: week 1 of 2026 starts Mon 2025-12-29.
  assert.deepEqual(isoWeekOf("2026-01-01"), { year: 2026, week: 1 });
  assert.deepEqual(isoWeekOf("2025-12-29"), { year: 2026, week: 1 });
  // 2027-01-01 is a Friday: it belongs to 2026's last week, W53.
  assert.deepEqual(isoWeekOf("2027-01-01"), { year: 2026, week: 53 });
  assert.deepEqual(isoWeekOf("2027-01-04"), { year: 2027, week: 1 });
  assert.equal(weeksInYear(2026), 53);
  assert.equal(weeksInYear(2027), 52);
});

test("a week runs Monday to Sunday and round-trips through its date", () => {
  assert.deepEqual(weekRange({ year: 2026, week: 49 }), { start: "2026-11-30", end: "2026-12-06" });
  assert.deepEqual(weekRange({ year: 2026, week: 1 }), { start: "2025-12-29", end: "2026-01-04" });
  assert.deepEqual(weekRange({ year: 2026, week: 53 }), { start: "2026-12-28", end: "2027-01-03" });
  for (let week = 1; week <= weeksInYear(2026); week++) {
    const { start, end } = weekRange({ year: 2026, week });
    assert.deepEqual(isoWeekOf(start), { year: 2026, week });
    assert.deepEqual(isoWeekOf(end), { year: 2026, week });
  }
});

test("week segments parse strictly and format canonically", () => {
  assert.deepEqual(parseWeek("2026-W49"), { year: 2026, week: 49 });
  assert.deepEqual(parseWeek("2026-w5"), { year: 2026, week: 5 });
  assert.equal(formatWeek({ year: 2026, week: 5 }), "2026-W05");
  assert.equal(parseWeek("2027-W53"), null, "2027 has 52 weeks");
  assert.equal(parseWeek("2026-W00"), null);
  assert.equal(parseWeek("2026-49"), null);
  assert.equal(parseWeek("1999-W10"), null);
  assert.equal(parseWeek("2026-W49x"), null);
});

test("shifting crosses year boundaries", () => {
  assert.deepEqual(shiftWeek({ year: 2026, week: 53 }, 1), { year: 2027, week: 1 });
  assert.deepEqual(shiftWeek({ year: 2026, week: 1 }, -1), { year: 2025, week: 52 });
  assert.deepEqual(shiftWeek({ year: 2026, week: 49 }, -48), { year: 2026, week: 1 });
});

test("a week is open until its Sunday, then settles a week later", () => {
  const w49 = { year: 2026, week: 49 };
  assert.equal(weekState(w49, "2026-11-29"), "future");
  assert.equal(weekState(w49, "2026-11-30"), "open");
  assert.equal(weekState(w49, "2026-12-06"), "open");
  assert.equal(weekState(w49, "2026-12-07"), "settling");
  assert.equal(weekState(w49, "2026-12-13"), "settling");
  assert.equal(settlesOn(w49), "2026-12-13");
  assert.equal(weekState(w49, "2026-12-14"), "settled");
});

test("labels name the dates, with both years across a New Year", () => {
  assert.equal(weekLabel({ year: 2026, week: 49 }), "Nov 30 – Dec 6, 2026");
  assert.equal(weekLabel({ year: 2026, week: 53 }), "Dec 28, 2026 – Jan 3, 2027");
  assert.equal(weekLabel({ year: 2026, week: 49 }, " to "), "Nov 30 to Dec 6, 2026");
  assert.equal(weekLabel({ year: 2026, week: 48 }), "Nov 23–29, 2026");
  assert.equal(weekLabel({ year: 2026, week: 48 }, " to "), "Nov 23 to Nov 29, 2026");
  assert.equal(weekLabel({ year: 2026, week: 48 }, " – ", false), "Nov 23–29");
  assert.equal(weekLabel({ year: 2026, week: 53 }, " – ", false), "Dec 28 – Jan 3");
});
