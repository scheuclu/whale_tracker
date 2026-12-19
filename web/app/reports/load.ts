import { cache } from "react";
import { todayIso } from "@/lib/feed";
import { filingsStatement, mostTradedStatement, periodPhrase, reportSummary, yearState } from "@/lib/report";
import { getYearReport, type YearReportData } from "@/lib/report-queries";

/**
 * One year's report data, once per request for the page, its metadata and
 * its card, with the quotable summary the three share.
 */
export const loadYearReport = cache(async (year: number): Promise<{ data: YearReportData; summary: string; today: string }> => {
  const today = todayIso();
  const data = await getYearReport(year);
  const state = yearState(year, today);
  const last = data.coverage.last;
  const through = last ? (last < data.range.to ? last : data.range.to) : null;
  const summary = reportSummary({
    filings: filingsStatement(periodPhrase(year, state, through), data.totals, true),
    late: data.late,
    mostTraded: mostTradedStatement(data.bought, data.sold, year),
  });
  return { data, summary, today };
});
