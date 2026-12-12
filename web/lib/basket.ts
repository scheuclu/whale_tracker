/**
 * Congress vs S&P 500: the pure half of the chart (app/rankings/index-chart.tsx).
 *
 * The line itself is derived once in Python (`stats.basket_levels`,
 * src/whale/basket.py) and only read here (lib/basket-queries.ts). Nothing in
 * this module computes a level: it turns stored levels into text and pixels.
 */

export type BasketClock = "trade" | "disclosure";
/** Whose decisions: members of Congress or corporate insiders. Never one line. */
export type BasketPopulation = "congress" | "insiders";

/** One session of the published line; every level is rebased to 100 at the start. */
export type BasketDay = {
  date: string;
  spy: number;
  bought_trade: number;
  sold_trade: number;
  bought_disclosure: number;
  sold_disclosure: number;
  n_bought_trade: number;
  n_sold_trade: number;
  n_bought_disclosure: number;
  n_sold_disclosure: number;
};

export type BasketModel = {
  /** Trading days a decision stays in its basket. */
  hold_sessions: number;
  min_constituents: number;
  start_date: string;
  through: string;
  /** Trade-clock sessions after this date may still gain trades not yet filed. */
  provisional_after: string;
  decisions_bought: number;
  decisions_sold: number;
  /** A stock enters only if it closed at or above this (USD) on its entry session. */
  min_entry_close: number;
  /** Decisions left out for entering under it. */
  decisions_under_floor: number;
};

export const BASKET_BASE = 100;

/** A level as its move since the start: 118.2 → "+18.2%". A stock index's move, never a return. */
export function moveText(level: number): string {
  const pct = level - BASKET_BASE;
  const text = Math.abs(pct) >= 100 ? pct.toFixed(0) : pct.toFixed(1);
  return `${pct > 0 ? "+" : pct < 0 ? "−" : ""}${text.replace("-", "")}%`;
}

/** The gap between two levels in points of the index: "+6.2 pts". */
export function gapText(level: number, bench: number): string {
  const d = level - bench;
  return `${d > 0 ? "+" : d < 0 ? "−" : ""}${Math.abs(d).toFixed(1)} pts`;
}

/**
 * Label positions that do not overlap: each wanted y, pushed apart to at
 * least `gap`, kept inside [min, max], order preserved.
 */
export function spreadLabels(wanted: number[], gap: number, min: number, max: number): number[] {
  const order = wanted.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  for (let k = 1; k < order.length; k++) order[k].y = Math.max(order[k].y, order[k - 1].y + gap);
  const over = order.length ? order[order.length - 1].y - max : 0;
  if (over > 0) for (const o of order) o.y -= over;
  for (let k = 0; k < order.length; k++) order[k].y = Math.max(order[k].y, min + k * gap);
  const out = new Array<number>(wanted.length);
  for (const o of order) out[o.i] = o.y;
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The first session of each month, for the x axis: `{ index, label }`, the year on January and the first tick. */
export function monthTicks(dates: string[], every = 1): { index: number; label: string }[] {
  const out: { index: number; label: string }[] = [];
  let seen = 0;
  for (let i = 1; i < dates.length; i++) {
    if (dates[i].slice(0, 7) === dates[i - 1].slice(0, 7)) continue;
    if (seen++ % every) continue;
    const month = Number(dates[i].slice(5, 7));
    const year = month === 1 || !out.length ? ` ’${dates[i].slice(2, 4)}` : "";
    out.push({ index: i, label: `${MONTHS[month - 1]}${year}` });
  }
  return out;
}

/** "2026-12-11" → "Dec 11, 2026". */
export function longDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

/** The five stored lines, for code that reads them all (the axis, the API). */
export const BASKET_LINES = ["spy", "bought_trade", "sold_trade", "bought_disclosure", "sold_disclosure"] as const;
export type BasketLine = (typeof BASKET_LINES)[number];

/** Lowest and highest level among `lines` over every session. */
export function levelExtent(days: BasketDay[], lines: readonly BasketLine[] = BASKET_LINES): [number, number] {
  let lo = BASKET_BASE;
  let hi = BASKET_BASE;
  for (const d of days)
    for (const k of lines) {
      if (d[k] < lo) lo = d[k];
      if (d[k] > hi) hi = d[k];
    }
  return [lo, hi];
}

/**
 * One line as an SVG path in a `w` × `h` box, sessions spread evenly across
 * the width and `lo`–`hi` mapped to the height. `from`/`to` draw a slice
 * (the provisional tail is drawn apart). For the small static charts: the
 * home-page tile and the share card.
 */
export function sparkPath(
  values: number[],
  box: { w: number; h: number; x?: number; y?: number },
  lo: number,
  hi: number,
  from = 0,
  to = values.length - 1
): string {
  const n = values.length - 1;
  const x0 = box.x ?? 0;
  const y0 = box.y ?? 0;
  const span = hi - lo || 1;
  let d = "";
  for (let i = from; i <= to; i++) {
    const x = x0 + (n ? (i / n) * box.w : 0);
    const y = y0 + (1 - (values[i] - lo) / span) * box.h;
    d += `${d ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
  }
  return d;
}

/** Index of the first session past `provisional_after`, or -1 when none is (the trade clock's revisable tail). */
export function provisionalStart(days: BasketDay[], provisionalAfter: string): number {
  return days.findIndex((d) => d.date > provisionalAfter);
}

/** The first session of each month and the last session: a series short enough for a chat answer. */
export function monthlySessions(days: BasketDay[]): BasketDay[] {
  const out = days.filter((d, i) => i === 0 || d.date.slice(0, 7) !== days[i - 1].date.slice(0, 7));
  const last = days[days.length - 1];
  if (last && out[out.length - 1] !== last) out.push(last);
  return out;
}

/** A fraction as a signed percentage: 0.0213 → "+2.1%", never "−0.0%". */
export function changeText(fraction: number): string {
  const v = Math.round(fraction * 1000) / 10;
  if (v === 0) return "0.0%";
  return `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}%`;
}

export type WeekMoves = {
  first: string;
  last: string;
  /** The line reaches the week's Friday (or past it). */
  complete: boolean;
  /** The week is inside the trade clock's provisional window. */
  provisional: boolean;
  bought: number;
  sold: number;
  spy: number;
};

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * How each trade-clock line moved over the week `monday`–`monday + 6`: the
 * week's last stored level against the last one before the week, minus one.
 * The same arithmetic as `basket.week_moves` in src/whale/basket.py (the X
 * post, the Telegram digest), tested on the same figures. Null when the line
 * has no session in the week or none before it.
 */
export function weekMoves(days: BasketDay[], model: BasketModel, monday: string): WeekMoves | null {
  const sunday = addDays(monday, 6);
  const inWeek = days.filter((d) => d.date >= monday && d.date <= sunday);
  const before = days.filter((d) => d.date < monday);
  if (!inWeek.length || !before.length) return null;
  const end = inWeek[inWeek.length - 1];
  const prev = before[before.length - 1];
  return {
    first: inWeek[0].date,
    last: end.date,
    complete: model.through >= addDays(monday, 4),
    provisional: end.date > model.provisional_after,
    bought: end.bought_trade / prev.bought_trade - 1,
    sold: end.sold_trade / prev.sold_trade - 1,
    spy: end.spy / prev.spy - 1,
  };
}
