import { ChevronRight } from "lucide-react";
import { todayIso } from "@/lib/feed";
import { range } from "@/lib/format";
import { weekLabel, weekState, type WeekState } from "@/lib/iso-week";
import { pageCard, pageMetadata } from "@/lib/seo";
import { SITE_NAME, plural } from "@/lib/site";
import { breadcrumbLd } from "@/lib/structured-data";
import { getWeekTickers, getWeeklyArchive, type ArchiveWeek } from "@/lib/weekly-queries";
import { weekPath, weeklySummary } from "@/lib/weekly";
import { cn } from "@/lib/utils";
import { SectionTitle } from "../charts";
import { GroupedList } from "../grouped-list";
import { JsonLd } from "../json-ld";
import { MoneyText } from "../money";
import { DataError, PAGE_STACK, PageHeader, Quiet } from "../page-header";
import { BUTTON_PRIMARY } from "../ui";
import { WeekLink } from "./weekly-client";
import { QuoteTile, WeekStatus } from "./weekly-ui";

export const dynamic = "force-dynamic";

export const metadata = pageMetadata({
  title: "This week in Congress trading: the weekly recap",
  description:
    "A permanent recap for every week of congressional stock-trade disclosures: who filed, what they bought and sold, the largest disclosed brackets and how long the paperwork took. Counted by filing date, amounts as the ranges filed.",
  path: "/weekly",
  card: pageCard("/weekly", "FatCat Watch weekly recap: congressional stock-trade disclosures, one page per week"),
});

/**
 * `/weekly`: every week of the recap, newest first, from the first counted
 * filing to the current week — a quiet week is listed as one, not skipped.
 * The latest closed week leads with its quotable summary, so the archive
 * is also the page that answers "what happened last week".
 */
export default async function WeeklyArchivePage() {
  const today = todayIso();
  let weeks: ArchiveWeek[];
  try {
    weeks = await getWeeklyArchive(today);
  } catch (err) {
    return <DataError error={err} />;
  }
  if (!weeks.length) {
    return (
      <div className={PAGE_STACK}>
        <PageHeader eyebrow="Weekly recap" title="This week in Congress trading" />
        <Quiet>No counted filing yet.</Quiet>
      </div>
    );
  }

  const states = new Map(weeks.map((w) => [w.key, weekState(w.week, today)]));
  const latest = weeks.find((w) => states.get(w.key) !== "open") ?? null;
  let latestSummary: string | null = null;
  if (latest) {
    const range = { from: latest.start, to: latest.end };
    const [bought, sold] = await Promise.all([getWeekTickers(range, "buy", 1), getWeekTickers(range, "sell", 1)]);
    latestSummary = weeklySummary({
      week: latest.week,
      state: states.get(latest.key)!,
      totals: latest,
      topBought: bought[0] ?? null,
      topSold: sold[0] ?? null,
    });
  }
  const maxTrades = Math.max(...weeks.map((w) => w.trades), 1);

  return (
    <div className={PAGE_STACK}>
      <JsonLd
        data={breadcrumbLd([
          { name: SITE_NAME, path: "/" },
          { name: "Weekly recap", path: "/weekly" },
        ])}
      />
      <PageHeader
        eyebrow="Weekly recap"
        title="This week in Congress trading"
        subtitle="One permanent page per week: who filed, what they bought and sold, the biggest disclosed brackets and how long the paperwork took. Counted by filing date, so a past week stays put."
      >
        {latest && latestSummary ? (
          <section aria-labelledby="latest-title" className="space-y-3">
            <h2 id="latest-title" className="apple-section-kicker">
              Latest week · {weekLabel(latest.week)}
            </h2>
            <QuoteTile summary={latestSummary}>
              <WeekLink
                href={weekPath(latest.key)}
                from="archive"
                to={latest.key}
                via="latest"
                className={cn(BUTTON_PRIMARY, "h-9 px-4")}
              >
                Read the recap
                <ChevronRight className="size-4" strokeWidth={2.2} aria-hidden />
              </WeekLink>
              <WeekStatus week={latest.week} state={states.get(latest.key)!} lastAdded={latest.last_added} />
            </QuoteTile>
          </section>
        ) : null}
      </PageHeader>

      <section aria-labelledby="weeks-title">
        <SectionTitle kicker="By filing date, newest first" right={<span>{plural(weeks.length, "week")}</span>}>
          <span id="weeks-title">Every week</span>
        </SectionTitle>
        <GroupedList>
          {weeks.map((w) => (
            <ArchiveRow key={w.key} w={w} state={states.get(w.key)!} maxTrades={maxTrades} />
          ))}
        </GroupedList>
      </section>
    </div>
  );
}

function ArchiveRow({ w, state, maxTrades }: { w: ArchiveWeek; state: WeekState; maxTrades: number }) {
  const priced = w.trades - w.transcribed;
  const pct = (w.trades / maxTrades) * 100;
  return (
    <li>
      <WeekLink
        href={weekPath(w.key)}
        from="archive"
        to={w.key}
        via="list"
        className="group grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-4 py-3 outline-none transition-colors duration-(--dur-fast) hover:bg-fill/40 focus-visible:bg-fill/40 sm:grid-cols-[10rem_minmax(0,1fr)_auto] sm:gap-x-6 sm:px-5"
      >
        <span className="col-start-1 row-start-1 min-w-0">
          <span className="block text-[14px] font-semibold text-foreground">{weekLabel(w.week, " – ", false)}</span>
          <span className="tabular block text-[12.5px] text-muted-foreground">
            Week {w.week.week}
            {state === "open" ? " · in progress" : state === "settling" ? " · settling" : ""}
          </span>
        </span>
        {/* Trades per week as a neutral bar: a count, so the mid grey, never a direction hue. */}
        <span aria-hidden className="col-span-2 col-start-1 row-start-2 h-1.5 overflow-hidden rounded-full bg-(--viz-track) sm:col-span-1 sm:col-start-2 sm:row-start-1">
          <span className="block h-full rounded-full bg-(--viz-seq)" style={{ width: `${w.trades ? Math.max(pct, 1.5) : 0}%` }} />
        </span>
        <span className="col-start-2 row-start-1 flex items-center gap-2 text-right sm:col-start-3">
          <span>
            <span className="tabular block whitespace-nowrap text-[13.5px] font-medium text-foreground">
              {w.trades ? `${plural(w.filings, "filing")} · ${plural(w.trades, "trade")}` : state === "open" ? "nothing filed yet" : "no filings"}
            </span>
            <span className="tabular block whitespace-nowrap text-[12.5px] text-muted-foreground">
              {w.trades ? (
                <>
                  {plural(w.members, "member")}
                  {priced > 0 ? (
                    <>
                      {" · "}
                      <MoneyText value={range(w.volume_min, w.volume_max)} />
                    </>
                  ) : null}
                </>
              ) : state === "open" ? (
                "so far this week"
              ) : (
                "a quiet week"
              )}
            </span>
          </span>
          <ChevronRight className="size-4 shrink-0 text-ink-3 transition-transform duration-(--dur-fast) group-hover:translate-x-0.5" aria-hidden />
        </span>
      </WeekLink>
    </li>
  );
}
