/**
 * ISO 8601 weeks for the weekly recap (`/weekly/<YYYY>-W<ww>`): Monday to
 * Sunday, week 1 being the week that holds the year's first Thursday, so
 * `2026-W49` is Mon 2026-11-30 to Sun 2026-12-06 and a week near New Year
 * can belong to the neighbouring year (2027-W53 does not exist; 2026-W53
 * does). Calendar dates only (YYYY-MM-DD), computed in UTC so no time zone
 * moves a day. Pure: the tests import it directly.
 */

export type IsoWeek = { year: number; week: number };

const DAY = 86_400_000;
/** The years a week URL may name. The corpus starts in 2026; anything far
 *  outside this is a typo, not a week to render. */
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function utc(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

function ymd(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Monday = 0 … Sunday = 6. */
function weekday(ms: number): number {
  return (new Date(ms).getUTCDay() + 6) % 7;
}

export function isIsoDate(s: string | null | undefined): s is string {
  return !!s && ISO_DATE.test(s) && !Number.isNaN(utc(s)) && ymd(utc(s)) === s;
}

/** The ISO week a calendar date falls in. */
export function isoWeekOf(date: string): IsoWeek {
  const t = utc(date);
  // The week's Thursday decides its year.
  const thursday = t + (3 - weekday(t)) * DAY;
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / DAY / 7) + 1;
  return { year, week };
}

/** 52 or 53: the week of Dec 28 is always the year's last. */
export function weeksInYear(year: number): number {
  return isoWeekOf(`${String(year).padStart(4, "0")}-12-28`).week;
}

/** The week's Monday and Sunday, inclusive. */
export function weekRange(w: IsoWeek): { start: string; end: string } {
  // Jan 4 is always in week 1.
  const jan4 = Date.UTC(w.year, 0, 4);
  const monday = jan4 - weekday(jan4) * DAY + (w.week - 1) * 7 * DAY;
  return { start: ymd(monday), end: ymd(monday + 6 * DAY) };
}

/** `2026-W49`: the URL segment and the archive's key. */
export function formatWeek(w: IsoWeek): string {
  return `${String(w.year).padStart(4, "0")}-W${String(w.week).padStart(2, "0")}`;
}

/**
 * A week URL segment, or null. Accepts `2026-W49`, and also `2026-w49` and
 * `2026-W5`, which the page sends on to the canonical spelling; a week the
 * year does not have (2027-W53) is null.
 */
export function parseWeek(segment: string): IsoWeek | null {
  const m = /^(\d{4})-[Ww](\d{1,2})$/.exec(segment.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const week = Number(m[2]);
  if (year < MIN_YEAR || year > MAX_YEAR) return null;
  if (week < 1 || week > weeksInYear(year)) return null;
  return { year, week };
}

/** The week `n` weeks after (negative: before) `w`. */
export function shiftWeek(w: IsoWeek, n: number): IsoWeek {
  return isoWeekOf(ymd(utc(weekRange(w).start) + n * 7 * DAY));
}

export function sameWeek(a: IsoWeek, b: IsoWeek): boolean {
  return a.year === b.year && a.week === b.week;
}

/** Negative when `a` is the earlier week. */
export function compareWeeks(a: IsoWeek, b: IsoWeek): number {
  return a.year - b.year || a.week - b.week;
}

/**
 * Days after a week's Sunday during which it may still gain a filing.
 * Weeks are counted by the filing date the report carries, and the House
 * Clerk sometimes posts a report a few days after that date: over the 77
 * filings dated 2026-10-18 to 2026-12-04, 69 reached the pipeline within
 * three days, every House filing within four, and only Senate reports
 * held up by the eFD outage of early November took longer (one 14 days).
 * After a week the page calls the week settled, and still says when its
 * last filing was added, so an outage-length delay shows rather than hides.
 */
export const SETTLE_DAYS = 7;

/**
 * Where a week stands on `today` (a US Eastern calendar date):
 * - `future`: it has not started;
 * - `open`: it is the current week, and its figures grow as filings arrive;
 * - `settling`: it has ended, but a filing dated in it may still be posted;
 * - `settled`: more than SETTLE_DAYS since it ended.
 */
export type WeekState = "future" | "open" | "settling" | "settled";

export function weekState(w: IsoWeek, today: string): WeekState {
  const { start, end } = weekRange(w);
  if (start > today) return "future";
  if (end >= today) return "open";
  return (utc(today) - utc(end)) / DAY <= SETTLE_DAYS ? "settling" : "settled";
}

/** The date a settling week settles: SETTLE_DAYS after its Sunday. */
export function settlesOn(w: IsoWeek): string {
  return ymd(utc(weekRange(w).end) + SETTLE_DAYS * DAY);
}

const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 6", or "Dec 6, 2026" with the year. */
export function shortDay(date: string, withYear = false): string {
  const [y, m, d] = date.split("-").map(Number);
  return `${MONTH[m - 1]} ${d}${withYear ? `, ${y}` : ""}`;
}

/**
 * The week in words: "Nov 30 – Dec 6, 2026", "Nov 23–29, 2026" inside one
 * month, and "Dec 28, 2026 – Jan 3, 2027" across a New Year. `sep` is the
 * joining dash (an en dash with spaces by default; " to " in running prose,
 * which always names both months). `withYear: false` drops the year for a
 * list that is already under one.
 */
export function weekLabel(w: IsoWeek, sep = " – ", withYear = true): string {
  const { start, end } = weekRange(w);
  const split = start.slice(0, 4) !== end.slice(0, 4);
  if (sep === " – " && start.slice(0, 7) === end.slice(0, 7)) {
    return `${shortDay(start)}–${Number(end.slice(8))}${withYear ? `, ${end.slice(0, 4)}` : ""}`;
  }
  return `${shortDay(start, split && withYear)}${sep}${shortDay(end, withYear)}`;
}

/** "Week 49, 2026": the eyebrow and the card's kicker. */
export function weekName(w: IsoWeek): string {
  return `Week ${w.week}, ${w.year}`;
}
