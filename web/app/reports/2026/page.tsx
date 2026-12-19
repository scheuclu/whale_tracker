import type { Metadata } from "next";
import { reportPath, reportTitle } from "@/lib/report";
import { clip, pageCard, pageMetadata } from "@/lib/seo";
import { SITE_NAME } from "@/lib/site";
import { DataError } from "../../page-header";
import { loadYearReport } from "../load";
import { YearReport } from "../report-view";

export const dynamic = "force-dynamic";

const YEAR = 2026;

const DESCRIPTION =
  "The year in congressional stock trading, made to be cited: filings, trades and members, the late-filing share, the most widely traded stocks, Congress vs S&P 500 and clusters, each finding with its own link.";

/**
 * `/reports/2026`: a folder per year rather than a `[year]` segment, so an
 * unknown year is a real 404 (a `notFound()` behind app/loading.tsx goes out
 * as a 200). The page itself is app/reports/report-view.tsx.
 */
export async function generateMetadata(): Promise<Metadata> {
  let description = DESCRIPTION;
  try {
    description = clip((await loadYearReport(YEAR)).summary, 200);
  } catch {
    /* the static description */
  }
  return pageMetadata({
    title: reportTitle(YEAR),
    description,
    path: reportPath(YEAR),
    card: pageCard(
      reportPath(YEAR),
      `${SITE_NAME}: ${reportTitle(YEAR)} — members, trades, the late-filing share and filings, as counts`
    ),
  });
}

export default async function ReportPage() {
  let load;
  try {
    load = await loadYearReport(YEAR);
  } catch (err) {
    return <DataError error={err} />;
  }
  return <YearReport data={load.data} today={load.today} summary={load.summary} />;
}
