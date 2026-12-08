import { cache } from "react";
import { todayIso } from "@/lib/feed";
import { compareWeeks, formatWeek, isoWeekOf, parseWeek, shiftWeek, weekLabel, weekState, type IsoWeek, type WeekState } from "@/lib/iso-week";
import { getWeeklyRecap, type WeeklyRecap } from "@/lib/weekly-queries";
import { weeklySummary } from "@/lib/weekly";

export type LoadedWeek = {
  week: IsoWeek;
  key: string;
  state: WeekState;
  recap: WeeklyRecap;
  summary: string;
  /** "Congress trading, Nov 30 – Dec 6, 2026": the h1 and the title. */
  title: string;
  hasPrevious: boolean;
  hasNext: boolean;
};

export type WeekLoad = { kind: "redirect"; to: string } | { kind: "missing" } | ({ kind: "ok" } & LoadedWeek);

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * One week's page data, once per request for the page, its metadata and its
 * card. A segment spelled otherwise (`2026-w49`, `2026-W5`) moves to the
 * canonical `2026-W49`; a week before the first counted filing, or one that
 * has not started, is missing — the archive lists every week in between,
 * empty ones included.
 */
export const loadWeek = cache(async (segment: string): Promise<WeekLoad> => {
  const raw = decode(segment);
  const week = parseWeek(raw);
  if (!week) return { kind: "missing" };
  const key = formatWeek(week);
  if (key !== raw) return { kind: "redirect", to: `/weekly/${key}` };

  const today = todayIso();
  const state = weekState(week, today);
  if (state === "future") return { kind: "missing" };

  const recap = await getWeeklyRecap(week);
  if (!recap.coverage.first) return { kind: "missing" };
  const first = isoWeekOf(recap.coverage.first);
  if (compareWeeks(week, first) < 0) return { kind: "missing" };

  const summary = weeklySummary({
    week,
    state,
    totals: recap.totals,
    topBought: recap.bought[0] ?? null,
    topSold: recap.sold[0] ?? null,
  });
  return {
    kind: "ok",
    week,
    key,
    state,
    recap,
    summary,
    title: `Congress trading, ${weekLabel(week)}`,
    hasPrevious: compareWeeks(shiftWeek(week, -1), first) >= 0,
    hasNext: weekState(shiftWeek(week, 1), today) !== "future",
  };
});
