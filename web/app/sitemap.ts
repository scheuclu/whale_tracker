import type { MetadataRoute } from "next";
import { getFilingSpan, getSitemapMembers, getSitemapTickers } from "@/lib/entities";
import { memberHref, tickerHref } from "@/lib/format";
import { absoluteUrl } from "@/lib/site";
import { PRIVACY_UPDATED, TERMS_UPDATED } from "@/lib/legal";
import { todayIso } from "@/lib/feed";
import { weekState } from "@/lib/iso-week";
import { getWeeklyArchive } from "@/lib/weekly-queries";
import { weekPath } from "@/lib/weekly";
import { REPORT_YEARS, reportPath } from "@/lib/report";

/**
 * Every indexable page: home, the section pages, every member and every
 * ticker with a counted trade. `lastModified` is the newest filing date
 * behind the page — a real data date, never the time of the request.
 *
 * One file, not an index: the protocol allows 50,000 URLs per sitemap, and
 * the corpus is ~150 members and ~900 tickers (2026-10). Switch to
 * `generateSitemaps` if the ticker count ever nears 40,000.
 *
 * Search, filtered/sorted variants and the per-scan pages are left out on
 * purpose: they are `noindex` or canonicalise elsewhere.
 */
export const revalidate = 3600;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  let members: Awaited<ReturnType<typeof getSitemapMembers>> = [];
  let tickers: Awaited<ReturnType<typeof getSitemapTickers>> = [];
  let weeks: Awaited<ReturnType<typeof getWeeklyArchive>> = [];
  let last: string | null = null;
  const today = todayIso();
  try {
    const [m, t, span, w] = await Promise.all([getSitemapMembers(), getSitemapTickers(), getFilingSpan(), getWeeklyArchive(today)]);
    members = m;
    tickers = t;
    last = span.last;
    weeks = w;
  } catch {
    /* no database at build time: the static sections still list */
  }
  const lastModified = last ?? undefined;
  const section = (path: string, priority: number): MetadataRoute.Sitemap[number] => ({
    url: absoluteUrl(path),
    lastModified,
    changeFrequency: "daily",
    priority,
  });

  return [
    section("/", 1),
    section("/feed", 0.9),
    section("/politicians", 0.9),
    section("/tickers", 0.9),
    section("/insiders", 0.8),
    section("/rankings", 0.8),
    section("/rankings?view=index", 0.7),
    section("/rankings?view=insider-index", 0.5),
    section("/rankings?view=active", 0.6),
    section("/rankings?view=late", 0.7),
    section("/rankings?view=trends", 0.6),
    section("/methodology", 0.6),
    section("/alerts", 0.5),
    section("/weekly", 0.7),
    // The year reports: made to be cited, so ranked with the section pages.
    ...REPORT_YEARS.map((y) => section(reportPath(y), 0.8)),
    section("/pipeline", 0.4),
    section("/scans", 0.3),
    // Dated by their own last change, not the data (lib/legal.ts).
    { url: absoluteUrl("/privacy"), lastModified: PRIVACY_UPDATED, changeFrequency: "yearly", priority: 0.2 },
    { url: absoluteUrl("/terms"), lastModified: TERMS_UPDATED, changeFrequency: "yearly", priority: 0.2 },
    { url: absoluteUrl("/contact"), changeFrequency: "yearly", priority: 0.2 },
    ...members.map((m) => ({
      url: absoluteUrl(memberHref(m.name, m.bioguide_id)),
      lastModified: m.last_filed ?? undefined,
      changeFrequency: "weekly" as const,
      priority: 0.8,
    })),
    // Weekly recaps with a filing in them, dated by their newest filing; a
    // settled week is not expected to change (lib/iso-week.ts, SETTLE_DAYS).
    ...weeks
      .filter((w) => w.trades > 0)
      .map((w) => ({
        url: absoluteUrl(weekPath(w.key)),
        lastModified: w.last_filed ?? undefined,
        changeFrequency: (weekState(w.week, today) === "settled" ? "yearly" : "daily") as "yearly" | "daily",
        priority: 0.6,
      })),
    ...tickers.map((t) => ({
      url: absoluteUrl(tickerHref(t.ticker)),
      lastModified: t.last_filed ?? undefined,
      changeFrequency: "weekly" as const,
      priority: 0.6,
    })),
  ];
}
