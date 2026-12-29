import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { shortDay, weekName, weekRange } from "@/lib/iso-week";
import { range, usd } from "@/lib/format";
import { clip, pageCard, pageMetadata } from "@/lib/seo";
import { SITE_NAME, absoluteUrl, plural } from "@/lib/site";
import { breadcrumbLd } from "@/lib/structured-data";
import { citation, weekPath, weeklyReportLd } from "@/lib/weekly";
import { SectionTitle, StatTile } from "../../charts";
import { Disclosure } from "../../disclosure";
import { JsonLd } from "../../json-ld";
import { PAGE_STACK, PageHeader, Quiet } from "../../page-header";
import { ShareControl } from "../../share-control";
import { loadWeek, type LoadedWeek } from "../load";
import { CopyQuote } from "../weekly-client";
import { IndexWeek } from "../index-week";
import { ClusterList, FilingList, IssuerList, LargestTrades, QuoteTile, TickerList, WeekNav, WeekStatus } from "../weekly-ui";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ week: string }> };

/**
 * One week of the recap, `/weekly/2026-W49`: what became public that week,
 * by filing date. A permanent URL meant to be linked and quoted, so the page
 * leads with a sentence a writer can lift as it stands and says where the
 * week stands (in progress, settling, settled).
 *
 * A non-canonical spelling moves to the canonical one and an unknown week is
 * a 404 — both as the member page does them: every page streams behind
 * app/loading.tsx, so the move goes out as a meta refresh and the 404 as a
 * noindexed page.
 */
async function resolve(props: Props): Promise<LoadedWeek> {
  const { week } = await props.params;
  const load = await loadWeek(week);
  if (load.kind === "redirect") permanentRedirect(load.to);
  if (load.kind === "missing") notFound();
  return load;
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const w = await resolve(props);
  const path = weekPath(w.key);
  return pageMetadata({
    title: `${w.title} (week ${w.week.week})`,
    description: clip(w.summary, 200),
    path,
    card: pageCard(
      path,
      `${SITE_NAME} weekly recap for ${weekName(w.week)}: ${plural(w.recap.totals.members, "member")} of Congress, ${plural(w.recap.totals.trades, "trade")} disclosed, ${w.recap.totals.buys} buys and ${w.recap.totals.sells} sells`
    ),
  });
}

export default async function WeekPage(props: Props) {
  const w = await resolve(props);
  const { recap, week, key, state } = w;
  const t = recap.totals;
  const path = weekPath(key);
  const url = absoluteUrl(path);
  const { start, end } = weekRange(week);
  const priced = t.trades - t.transcribed;

  return (
    <div className={PAGE_STACK}>
      <JsonLd
        data={[
          breadcrumbLd([
            { name: SITE_NAME, path: "/" },
            { name: "Weekly recap", path: "/weekly" },
            { name: weekName(week), path },
          ]),
          weeklyReportLd({ key, title: w.title, summary: w.summary, start, end, lastAdded: t.last_added }),
        ]}
      />
      <PageHeader
        back={{ href: "/weekly", label: "All weeks" }}
        share={<ShareControl url={url} text={w.summary} />}
        eyebrow={`Weekly recap · ${weekName(week)}`}
        title={w.title}
        subtitle="What members of Congress disclosed buying and selling, counted by the day each report was filed."
      >
        <QuoteTile summary={w.summary}>
          <CopyQuote citation={citation(w.summary, url, SITE_NAME)} week={key} />
          <WeekStatus week={week} state={state} lastAdded={t.last_added} />
        </QuoteTile>
        <section aria-label="The week in figures" className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-6">
          <StatTile
            label="Filings"
            value={t.filings.toLocaleString("en-US")}
            hint={`${t.house_filings} House · ${t.senate_filings} Senate`}
          />
          <StatTile label="Members" value={t.members.toLocaleString("en-US")} hint="who filed trades" />
          <StatTile
            label="Trades"
            value={t.trades.toLocaleString("en-US")}
            hint={`${t.buys.toLocaleString("en-US")} bought · ${t.sells.toLocaleString("en-US")} sold`}
          />
          <StatTile
            label="Late trades"
            value={t.late_trades.toLocaleString("en-US")}
            hint={t.late_trades ? `past 45 days · in ${plural(t.late_filings, "filing")}` : "none past 45 days"}
          />
          <StatTile
            className="col-span-2"
            label="Disclosed range"
            value={priced > 0 ? range(t.volume_min, t.volume_max) : "—"}
            hint={[
              priced === 0
                ? "no filed amount this week"
                : t.volume_max == null
                  ? `at least · ${plural(t.open_ended, "trade")} in an open-ended top bracket`
                  : "bracket floors to ceilings, summed",
              t.transcribed ? `${plural(t.transcribed, "scanned row")} not summed` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
        </section>
      </PageHeader>

      <section className="grid gap-8 lg:grid-cols-2 lg:gap-5" aria-label="Most traded tickers">
        <div className="flex min-w-0 flex-col [&>:last-child]:flex-1">
          <SectionTitle kicker="By members, then trades">Most bought</SectionTitle>
          <TickerList rows={recap.bought} direction="buy" />
        </div>
        <div className="flex min-w-0 flex-col [&>:last-child]:flex-1">
          <SectionTitle kicker="By members, then trades">Most sold</SectionTitle>
          <TickerList rows={recap.sold} direction="sell" />
        </div>
      </section>

      <section aria-labelledby="largest-title">
        <SectionTitle kicker="Largest disclosed brackets">
          <span id="largest-title">The big tickets</span>
        </SectionTitle>
        <LargestTrades rows={recap.largest} />
        <Disclosure
          size="sm"
          className="mt-3"
          lead="Ranked by the bracket's floor. Each amount is the range the filer ticked, not a figure they reported; a “≥” bracket has no ceiling."
        />
      </section>

      <section aria-labelledby="filers-title">
        <SectionTitle
          kicker="Trade date to filing date, longest wait first"
          right={<span>{plural(recap.filings.length, "filing")}</span>}
        >
          <span id="filers-title">Who filed</span>
        </SectionTitle>
        <FilingList rows={recap.filings} />
        <Disclosure
          size="sm"
          className="mt-3"
          lead="The STOCK Act gives members 45 days from a trade to disclose it. A late filing is a paperwork fact, not evidence of wrongdoing."
        />
      </section>

      <section aria-labelledby="clusters-title">
        <SectionTitle
          kicker="From the alert log"
          right={
            <a href="/alerts?kind=cluster" className="ink-link text-[13px]">
              Alert log →
            </a>
          }
        >
          <span id="clusters-title">Clusters</span>
        </SectionTitle>
        {recap.clusters.length ? (
          <ClusterList rows={recap.clusters} insider={false} />
        ) : (
          <Quiet>No congressional cluster alert went out this week.</Quiet>
        )}
      </section>

      <IndexWeek start={start} />

      <InsiderWeek w={w} />

      <section aria-labelledby="about-title" className="space-y-4">
        <SectionTitle>
          <span id="about-title">About this recap</span>
        </SectionTitle>
        <Disclosure lead="Weeks run Monday to Sunday by filing date: the day a report reached the House Clerk or the Senate, which is when its trades became public.">
          <p>
            A late filing counts in the week it was filed, never back in the week of its trades, so a past week stays put.
            The one exception is a report posted after its own filing date: the House Clerk sometimes publishes a few days
            late, and a source outage can hold one up longer. A week is called settled a week after it ends, and the page
            always says when its last filing was added.
          </p>
          <p>
            Congressional amounts are the brackets members tick (for example $1,001–$15,000), so every total here is a
            range, and an open-ended top bracket makes it “at least” its floor. Trades read from scanned paper filings are
            counted but left out of every amount. No midpoint estimate appears on this page.
          </p>
          <p>
            Form 4 values are shares × the reported price and are never added to the congressional figures.{" "}
            <a href="/methodology" className="ink-link">
              How to read and quote the data
            </a>
            .
          </p>
        </Disclosure>
        <WeekNav week={week} hasPrevious={w.hasPrevious} hasNext={w.hasNext} className="pt-2" />
      </section>
    </div>
  );
}

/**
 * The week's Form 4 side, under its own heading and with its own figures:
 * corporate insiders are a different dataset (shares × reported price, a
 * two-business-day deadline) and nothing here is added to the congressional
 * figures above.
 */
function InsiderWeek({ w }: { w: LoadedWeek }) {
  const { recap } = w;
  const first = recap.coverage.insiderFirst;
  const { end } = weekRange(w.week);
  const before = !first || end < first;
  const partial = first && first > recap.range.from && first <= end;
  const ins = recap.insider;
  const t = ins?.totals;

  return (
    <section aria-labelledby="insiders-title" className="border-t border-border pt-10 sm:pt-12">
      <SectionTitle kicker="SEC Form 4 · corporate insiders · kept apart">
        <span id="insiders-title">Meanwhile, in the C-suite</span>
      </SectionTitle>
      <Disclosure
        className="mb-5"
        lead="Officers, directors and 10% owners buying and selling their own companies' stock in the open market, from Form 4 filings dated this week. Values are shares × the reported price; none of it is added to the congressional figures above."
      />
      {before || !ins || !t ? (
        <Quiet>
          {first ? `Form 4 coverage starts ${shortDay(first, true)}, after this week.` : "No Form 4 data yet."}
        </Quiet>
      ) : (
        <div className="space-y-8">
          {partial ? <Quiet>Form 4 coverage starts {shortDay(first, true)}, part way through this week.</Quiet> : null}
          <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
            <StatTile label="Form 4 filings" value={t.filings.toLocaleString("en-US")} hint={`${plural(t.issuers, "company", "companies")}`} />
            <StatTile label="Insiders" value={t.insiders.toLocaleString("en-US")} hint="primary reporting owners" />
            <StatTile
              label="Bought"
              value={usd(t.buy_value)}
              hint={`${plural(t.buys, "purchase")} · shares × reported price`}
            />
            <StatTile label="Sold" value={usd(t.sell_value)} hint={`${plural(t.sells, "sale")} · shares × reported price`} />
          </div>
          {t.unpriced || t.implausible ? (
            <Quiet className="-mt-4">
              {[
                t.unpriced ? `${plural(t.unpriced, "row")} filed without a price` : null,
                t.implausible ? `${plural(t.implausible, "row")} whose price as filed looks mistyped` : null,
              ]
                .filter(Boolean)
                .join(" and ")}{" "}
              {t.unpriced + t.implausible === 1 ? "is" : "are"} counted as trades but in neither value.
            </Quiet>
          ) : null}
          <div className="grid gap-8 lg:grid-cols-2 lg:gap-5">
            <div className="flex min-w-0 flex-col [&>:last-child]:flex-1">
              <SectionTitle kicker="By value, shares × reported price">Insiders bought</SectionTitle>
              <IssuerList rows={ins.bought} direction="buy" />
            </div>
            <div className="flex min-w-0 flex-col [&>:last-child]:flex-1">
              <SectionTitle kicker="By value, shares × reported price">Insiders sold</SectionTitle>
              <IssuerList rows={ins.sold} direction="sell" />
            </div>
          </div>
          <div>
            <SectionTitle
              kicker="From the alert log"
              right={
                <a href="/alerts?kind=insider_cluster" className="ink-link text-[13px]">
                  Alert log →
                </a>
              }
            >
              Insider clusters
            </SectionTitle>
            {recap.insiderClusters.length ? (
              <ClusterList rows={recap.insiderClusters} insider />
            ) : (
              <Quiet>No insider cluster alert went out this week.</Quiet>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
