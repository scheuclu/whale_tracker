import { ChevronRight } from "lucide-react";
import { longDay } from "@/lib/basket";
import { range as rangeText } from "@/lib/format";
import { shortDay } from "@/lib/iso-week";
import { QUOTING_RULES } from "@/lib/methodology";
import { axisLabel, dense, monthLabel } from "@/lib/months";
import { CONGRESS_RULE } from "@/lib/price-overlay";
import type { LateMonthRow } from "@/lib/queries";
import {
  FINDINGS,
  amountStatement,
  citation,
  clusterRuleText,
  clusterStatement,
  earlierClustersNote,
  filingsStatement,
  finding,
  indexReading,
  insiderStatement,
  lateLeftOut,
  lateStatement,
  lateTopHeld,
  mostTradedStatement,
  percent,
  periodPhrase,
  reportLd,
  reportPath,
  reportTitle,
  splitClusterAlerts,
  yearDays,
  yearSettlesOn,
  yearState,
  type Cite,
  type FindingId,
  type YearState,
} from "@/lib/report";
import type { YearReportData } from "@/lib/report-queries";
import { SITE_NAME, absoluteUrl, plural } from "@/lib/site";
import { breadcrumbLd } from "@/lib/structured-data";
import { cn } from "@/lib/utils";
import { Card, ColumnSeries, SectionTitle, StatTile } from "../charts";
import { Disclosure } from "../disclosure";
import { JsonLd } from "../json-ld";
import { PAGE_STACK, PageHeader, Quiet } from "../page-header";
import { INDEX_PATH, INSIDER_INDEX_PATH } from "../rankings/index-view";
import { IndexChart } from "../rankings/index-chart";
import { LATE_PATH } from "../rankings/late-view";
import { ShareControl } from "../share-control";
import { ResponsiveTable, StatusNote } from "../ui";
import { ClusterList, QuoteTile, TickerList } from "../weekly/weekly-ui";
import { CopyCitation } from "./report-client";

/*
 * `/reports/<year>` — the year in congressional stock trading, made to be
 * cited: every finding has a permanent anchor, a one-line statement in
 * plain English, a small chart where one helps, a link to how it is
 * measured, and a "How to cite" line with the canonical URL and the date of
 * the data. The words come from lib/report.ts (pure, tested), the figures
 * from lib/report-queries.ts, which only calls the queries the pages already
 * use. Congressional figures are counts and disclosed ranges, never a
 * midpoint; the Form 4 side has a section of its own and no figure in
 * common with Congress.
 */

const LINK = "ink-link";
const FOOT = "underline decoration-border-strong underline-offset-[3px] transition-colors duration-(--dur-fast) hover:text-foreground hover:decoration-current";

/** Where the year stands, as the weekly recap says where a week does. */
function YearStatus({ year, state, through, lastAdded }: { year: number; state: YearState; through: string | null; lastAdded: string | null }) {
  const added = lastAdded ? `last filing added ${shortDay(lastAdded.slice(0, 10), true)}` : null;
  const filed = through ? `filings through ${shortDay(through, true)}` : null;
  const facts = [filed, added].filter(Boolean).join(" · ");
  if (state === "open") {
    return (
      <StatusNote tone="attention" className="text-[13px] text-ink-2">
        In progress: grows as {year} filings arrive{facts ? ` · ${facts}` : ""}
      </StatusNote>
    );
  }
  if (state === "settling") {
    return (
      <StatusNote tone="attention" className="text-[13px] text-ink-2">
        Closed Dec 31 · a late-posted {year} filing may still join it until {shortDay(yearSettlesOn(year), true)}
        {added ? ` · ${added}` : ""}
      </StatusNote>
    );
  }
  return (
    <StatusNote tone="ok" className="text-[13px] text-ink-2">
      Settled{added ? ` · ${added}` : ""}
    </StatusNote>
  );
}

/**
 * The foot of every finding: how to cite it, a button that copies the
 * statement with the citation, and where the measure is explained.
 */
function CiteBar({ cite, year, method, more }: { cite: Cite; year: number; method: string; more?: React.ReactNode }) {
  return (
    <div className="mt-4 rounded-[16px] bg-fill/45 px-4 py-3.5 ring-1 ring-black/[0.04] sm:px-5 dark:ring-white/[0.07]" data-cite={cite.id ?? "report"}>
      <p className="text-[12.5px] leading-relaxed text-muted-foreground">
        <span className="font-semibold text-ink-2">How to cite: </span>
        <span className="select-all break-words" data-cite-line>
          {cite.line}
        </span>
      </p>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-2">
        <CopyCitation text={cite.copy} year={year} finding={cite.id ?? "summary"} className="h-8 px-3.5" />
        <a href={`/methodology#${method}`} className={cn(LINK, "inline-flex items-center gap-0.5 text-[13px]")}>
          How it&rsquo;s measured <ChevronRight aria-hidden className="size-3.5" />
        </a>
        {more}
      </div>
    </div>
  );
}

/**
 * One finding: an anchored heading (the heading is the anchor's own link,
 * so a reader can copy it), the statement set large, the evidence, the cite bar.
 */
function Finding({
  id,
  kicker,
  statement,
  cite,
  year,
  more,
  className,
  children,
}: {
  id: FindingId;
  kicker: React.ReactNode;
  statement: string;
  cite: Cite;
  year: number;
  more?: React.ReactNode;
  className?: string;
  children?: React.ReactNode;
}) {
  const f = finding(id);
  return (
    <section id={id} aria-labelledby={`${id}-title`} className={cn("scroll-mt-28", className)} data-finding={id}>
      <SectionTitle kicker={kicker}>
        <a id={`${id}-title`} href={`#${id}`} className="group/anchor rounded-sm decoration-border-strong underline-offset-[5px] hover:underline">
          {f.title}
          <span aria-hidden className="ml-2 text-ink-3 opacity-0 transition-opacity group-hover/anchor:opacity-100 group-focus-visible/anchor:opacity-100">
            #
          </span>
        </a>
      </SectionTitle>
      <p data-finding-statement className="max-w-[64ch] text-pretty text-[18px] font-medium leading-[1.45] tracking-[-0.012em] text-foreground sm:text-[20px]">
        {statement}
      </p>
      {children ? <div className="mt-5 space-y-4">{children}</div> : null}
      <CiteBar cite={cite} year={year} method={f.method} more={more} />
    </section>
  );
}

/** The year's months, Jan → the last month with a filing, quiet months included as zero. */
function yearMonths(monthly: LateMonthRow[], year: number, through: string | null): LateMonthRow[] {
  const last = through && through.startsWith(`${year}-`) ? Number(through.slice(5, 7)) : 12;
  const keys = Array.from({ length: last }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
  return dense(keys, monthly, (month) => ({ month, filings: 0, trades: 0, measured_trades: 0, late_trades: 0, late_filings: 0, members_late: 0 }));
}

function MonthTable({ months }: { months: LateMonthRow[] }) {
  const th = "py-2 pr-3 text-right font-medium";
  const td = "tabular py-1.5 pr-3 text-right";
  return (
    <ResponsiveTable>
      <table className="w-full text-[12.5px]" data-report-months>
        <thead>
          <tr className="text-left text-[12px] text-muted-foreground">
            <th scope="col" className="py-2 pr-3 font-medium">
              Month filed
            </th>
            <th scope="col" className={th}>
              Filings
            </th>
            <th scope="col" className={th}>
              Trades
            </th>
            <th scope="col" className={th} title="Trades with a measured delay: not transcribed from a scan, dates not contradictory">
              Measured
            </th>
            <th scope="col" className={th}>
              Late
            </th>
            <th scope="col" className={th}>
              Late share
            </th>
          </tr>
        </thead>
        <tbody>
          {months.map((m) => (
            <tr key={m.month}>
              <th scope="row" className="py-1.5 pr-3 text-left font-medium">
                {monthLabel(m.month, "short")}
              </th>
              <td className={cn(td, "text-muted-foreground")}>{m.filings.toLocaleString("en-US")}</td>
              <td className={td}>{m.trades.toLocaleString("en-US")}</td>
              <td className={cn(td, "text-muted-foreground")}>{m.measured_trades.toLocaleString("en-US")}</td>
              <td className={cn(td, m.late_trades ? "font-medium text-foreground" : "text-muted-foreground")}>{m.late_trades ? m.late_trades.toLocaleString("en-US") : "—"}</td>
              <td className={td}>{percent(m.late_trades, m.measured_trades)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ResponsiveTable>
  );
}

const INDEX_RULE = QUOTING_RULES.find((r) => r.id === "congress-index")!;

export function YearReport({ data, today, summary }: { data: YearReportData; today: string; summary: string }) {
  const { year, totals: t, late, members } = data;
  const state = yearState(year, today);
  const through = data.coverage.last ? (data.coverage.last < data.range.to ? data.coverage.last : data.range.to) : null;
  const asOf = t.last_added ? t.last_added.slice(0, 10) : null;
  const period = periodPhrase(year, state, through);
  const path = reportPath(year);
  const url = absoluteUrl(path);
  const cite = (id: FindingId | null, statement: string) => citation({ year, id, statement, asOf, siteName: SITE_NAME });

  const filings = filingsStatement(period, t);
  const mostTraded = mostTradedStatement(data.bought, data.sold, year);
  const lateLine = lateStatement(late, members.members_late, lateTopHeld(data.lateFilings));
  const months = yearMonths(data.monthly, year, through);
  const priced = t.trades - t.transcribed;

  const basket = data.basket.available ? data.basket : null;
  const days = basket ? yearDays(basket.days, data.range) : [];
  const index = basket ? indexReading(days, basket.model) : null;
  const { current: clusters, earlier: earlierClusters } = splitClusterAlerts(data.clusters);
  const insiderBasket = data.insiderBasket.available ? data.insiderBasket : null;
  const insiderIndex = insiderBasket ? indexReading(yearDays(insiderBasket.days, data.range), insiderBasket.model, "insiders") : null;
  const ins = data.insider && data.insider.filings > 0 ? data.insider : null;

  return (
    <div className={PAGE_STACK}>
      <JsonLd
        data={[
          breadcrumbLd([
            { name: SITE_NAME, path: "/" },
            { name: reportTitle(year), path },
          ]),
          reportLd({ year, summary, asOf }),
        ]}
      />
      <PageHeader
        share={<ShareControl url={url} text={summary} />}
        eyebrow={`Year in review · ${year}`}
        title={reportTitle(year)}
        subtitle={
          <>
            What members of Congress disclosed buying and selling in {year}, counted by the day each report was filed.
            Every finding below has its own link and a line to cite it by.
          </>
        }
      >
        <QuoteTile summary={summary}>
          <CopyCitation text={cite(null, summary).copy} year={year} finding="summary" />
          <YearStatus year={year} state={state} through={through} lastAdded={t.last_added} />
        </QuoteTile>
        <section aria-label={`${year} in figures`} className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-6">
          <StatTile label="Filings" value={t.filings.toLocaleString("en-US")} hint={`${t.house_filings} House · ${t.senate_filings} Senate`} />
          <StatTile label="Members" value={members.members.toLocaleString("en-US")} hint="who filed a trade" />
          <StatTile label="Trades" value={t.trades.toLocaleString("en-US")} hint={`${t.buys.toLocaleString("en-US")} bought · ${t.sells.toLocaleString("en-US")} sold`} />
          <StatTile
            label="Late share"
            value={percent(late.late_trades, late.measured_trades)}
            hint={`${late.late_trades.toLocaleString("en-US")} of ${late.measured_trades.toLocaleString("en-US")} measured trades`}
          />
          <StatTile
            className="col-span-2"
            label="Disclosed range"
            value={priced > 0 ? rangeText(t.volume_min, t.volume_max) : "—"}
            hint={t.volume_max == null ? "at least: open-ended brackets" : "bracket floors to ceilings"}
          />
        </section>
        <nav aria-label="Findings" className="tile px-5 py-4 sm:px-6">
          <div className="mb-2 text-[12px] font-semibold text-muted-foreground">On this page</div>
          <ol className="grid gap-x-8 gap-y-1.5 text-[14px] sm:grid-cols-2 lg:grid-cols-3">
            {FINDINGS.map((f, i) => (
              <li key={f.id} className="flex gap-2">
                <span className="tabular w-4 shrink-0 text-right text-ink-3">{i + 1}</span>
                <a href={`#${f.id}`} className={LINK}>
                  {f.title}
                </a>
              </li>
            ))}
          </ol>
        </nav>
      </PageHeader>

      <Finding id="filings" kicker="The paper trail" statement={filings} cite={cite("filings", filings)} year={year}>
        <p className="max-w-[68ch] text-[14px] leading-relaxed text-ink-2">{amountStatement(t)}</p>
        <Card>
          <div className="mb-3 text-[13px] font-medium text-muted-foreground">Trades disclosed, by month filed</div>
          <ColumnSeries
            data={months.map((m, i) => ({
              key: m.month,
              label: axisLabel(m.month, i === 0),
              value: m.trades,
              valueLabel: m.trades.toLocaleString("en-US"),
              detail: `${plural(m.trades, "trade")} in ${plural(m.filings, "filing")}`,
            }))}
          />
        </Card>
        <Disclosure
          size="sm"
          lead="By filing date: the day a report reached the House Clerk or the Senate, which is when its trades became public. A late catch-up filing counts in the month it was filed, so some of these trades were made in earlier years."
        >
          <p>
            Congressional amounts are the brackets members tick ($1,001–$15,000 and so on), so the total is a range; an
            open-ended top bracket makes it &ldquo;at least&rdquo; its floor. Trades read from scanned paper filings are
            counted as trades but kept out of every amount. No midpoint estimate is quoted on this page.
          </p>
        </Disclosure>
      </Finding>

      <Finding
        id="most-traded"
        kicker="The usual suspects · by distinct members"
        statement={mostTraded ?? `No stock was traded by more than one member in ${year} filings.`}
        cite={cite("most-traded", mostTraded ?? "")}
        year={year}
        more={
          <a href="/tickers" className={cn(LINK, "text-[13px]")}>
            Every stock →
          </a>
        }
      >
        <div className="grid gap-8 lg:grid-cols-2 lg:gap-5">
          <div className="flex min-w-0 flex-col [&>:last-child]:flex-1">
            <h3 className="mb-2.5 text-[15px] font-semibold text-foreground">Most widely bought</h3>
            <TickerList rows={data.bought} direction="buy" period="this year" />
          </div>
          <div className="flex min-w-0 flex-col [&>:last-child]:flex-1">
            <h3 className="mb-2.5 text-[15px] font-semibold text-foreground">Most widely sold</h3>
            <TickerList rows={data.sold} direction="sell" period="this year" />
          </div>
        </div>
        <Disclosure
          size="sm"
          lead="Ranked by how many different members traded the stock that way, then by trades. The most widely held companies collect traders all year, whatever the news: a crowd here is the usual state of a big stock, not a signal."
        />
      </Finding>

      <Finding
        id="late-filings"
        kicker="The 45-day clock"
        statement={lateLine}
        cite={cite("late-filings", lateLine)}
        year={year}
        more={
          <a href={LATE_PATH} className={cn(LINK, "text-[13px]")}>
            Late filings, member by member →
          </a>
        }
      >
        {lateLeftOut(late) ? <p className="max-w-[72ch] text-[13.5px] leading-relaxed text-ink-2">{lateLeftOut(late)}</p> : null}
        <Card>
          <div className="mb-3 text-[13px] font-medium text-muted-foreground">Late share of measured trades, by month filed</div>
          <ColumnSeries
            data={months.map((m, i) => ({
              key: m.month,
              label: axisLabel(m.month, i === 0),
              value: m.measured_trades ? m.late_trades / m.measured_trades : 0,
              valueLabel: percent(m.late_trades, m.measured_trades),
              detail: `${m.late_trades.toLocaleString("en-US")} of ${m.measured_trades.toLocaleString("en-US")} measured trades`,
            }))}
          />
        </Card>
        <MonthTable months={months} />
        <Disclosure
          size="sm"
          lead="Delay runs from the trade date to the day the report was filed, never the form's “Notification Date”. A late filing is a paperwork fact, not evidence of wrongdoing. A catch-up report can carry hundreds of late trades at once, which is why a month can spike."
        />
      </Finding>

      <Finding
        id="congress-vs-sp500"
        kicker="Stocks, not portfolios · by trade date"
        statement={index?.statement ?? "The Congress vs S&P 500 index is being computed."}
        cite={cite("congress-vs-sp500", index?.statement ?? "")}
        year={year}
        more={
          <a href={INDEX_PATH} className={cn(LINK, "text-[13px]")}>
            The index, both clocks →
          </a>
        }
      >
        {basket && index ? (
          <>
            {index.provisional ? (
              <StatusNote tone="attention" as="p" className="max-w-[72ch] text-[13.5px] leading-relaxed text-ink-2">
                {index.provisional}
              </StatusNote>
            ) : null}
            <Card>
              <IndexChart days={days} model={basket.model} />
              <p className="mt-4 max-w-[72ch] text-[13px] leading-relaxed text-muted-foreground">{INDEX_RULE.short}</p>
            </Card>
            <Disclosure
              size="sm"
              lead={`Every counted decision (one member, one stock, one direction, one filing) puts its stock in a basket for ${basket.model.hold_sessions} trading days; each basket moves by the plain average of its stocks. No bracket or dollar amount enters it, and a line above SPY is not evidence that anyone knew anything.`}
            >
              <p>
                Everything starts at 100 on {longDay(basket.model.start_date)}, the first day each basket held at least{" "}
                {basket.model.min_constituents} stocks. The trade-date lines are revised as filings arrive, so sessions
                after {longDay(basket.model.provisional_after)} are shaded as provisional; the statement above stops
                before them. The lines from the disclosure date, which are never revised, are on{" "}
                <a href={INDEX_PATH} className={FOOT}>
                  the index page
                </a>
                .
              </p>
            </Disclosure>
          </>
        ) : (
          <Quiet>The index appears once the price history behind the counted trades has been read.</Quiet>
        )}
      </Finding>

      <Finding
        id="clusters"
        kicker="When members converge"
        statement={clusterStatement(clusters, year)}
        cite={cite("clusters", clusterStatement(clusters, year))}
        year={year}
        more={
          <a href="/alerts?kind=cluster" className={cn(LINK, "text-[13px]")}>
            The alert log →
          </a>
        }
      >
        {clusters.length ? <ClusterList rows={clusters} insider={false} /> : null}
        <Disclosure
          size="sm"
          lead={`A cluster alert goes out when the rule holds: ${clusterRuleText(CONGRESS_RULE)}. Several members trading the same stock is a pattern in the filings, not evidence of coordination or of anything they knew.`}
        >
          {earlierClustersNote(earlierClusters) ? <p>{earlierClustersNote(earlierClusters)}</p> : null}
          <p>
            Only stocks and stock-like assets count (no Treasury bills or funds without a ticker), and the window is
            measured on trade date, so it absorbs the 45-day disclosure deadline.
          </p>
        </Disclosure>
      </Finding>

      <Finding
        id="insiders"
        className="border-t border-border pt-10 sm:pt-12"
        kicker="Meanwhile, in the C-suite · SEC Form 4 · kept apart"
        statement={ins ? insiderStatement(ins, data.coverage.insiderFirst, year, state) : "No Form 4 data yet."}
        cite={cite("insiders", ins ? insiderStatement(ins, data.coverage.insiderFirst, year, state) : "")}
        year={year}
        more={
          <a href="/insiders" className={cn(LINK, "text-[13px]")}>
            Insiders →
          </a>
        }
      >
        {ins ? (
          <>
            <Disclosure
              size="sm"
              lead="Officers, directors and 10% owners buying and selling their own companies' stock in the open market. A different dataset from Congress, with a two-business-day deadline: nothing here is added to, ranked with or compared against a congressional figure."
            >
              <p>
                Only filings whose open-market purchases or sales reach $50,000 in one direction are kept. Distinct
                insiders are primary reporting owners: a joint filing is one decision.
              </p>
              <p>
                This report counts; it quotes no Form 4 dollar value. A value is shares × the price as filed, and a
                single filing with a decimal slip in its price can outweigh months of real trades. The{" "}
                <a href="/insiders" className={FOOT}>
                  insider pages
                </a>{" "}
                show values, as shares × the reported price.
              </p>
            </Disclosure>
            <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
              <StatTile label="Form 4 filings" value={ins.filings.toLocaleString("en-US")} hint={plural(ins.issuers, "company", "companies")} />
              <StatTile label="Insiders" value={ins.insiders.toLocaleString("en-US")} hint="primary reporting owners" />
              <StatTile label="Purchases" value={ins.buys.toLocaleString("en-US")} hint="open-market, code P" />
              <StatTile label="Sales" value={ins.sells.toLocaleString("en-US")} hint="open-market, code S" />
            </div>
            <p className="max-w-[72ch] text-[13.5px] leading-relaxed text-ink-2">
              {plural(data.insiderClusters.length, "insider cluster alert")} went out
              {data.insiderClusters.length
                ? ` about ${plural(new Set(data.insiderClusters.map((a) => `${a.ticker}|${a.direction}`)).size, "stock")} and direction`
                : ""}{" "}
              (three or more insiders trading their company&rsquo;s stock the same way within 30 days).{" "}
              <a href="/alerts?kind=insider_cluster" className={FOOT}>
                The alert log
              </a>
              .
            </p>
            {insiderIndex ? (
              <div className="space-y-2">
                <h3 className="text-[15px] font-semibold text-foreground">Insiders vs S&amp;P 500</h3>
                <p className="max-w-[72ch] text-[13.5px] leading-relaxed text-ink-2">
                  {insiderIndex.statement} {insiderIndex.provisional ?? ""} A separate index from Congress&rsquo;s, by
                  the same rule: the stocks&rsquo; move, never an insider&rsquo;s portfolio.{" "}
                  <a href={INSIDER_INDEX_PATH} className={FOOT}>
                    The insider index
                  </a>
                  .
                </p>
              </div>
            ) : null}
          </>
        ) : (
          <Quiet>The Form 4 record has no filings dated in {year}.</Quiet>
        )}
      </Finding>

      <section aria-labelledby="about-title" className="space-y-4">
        <SectionTitle>
          <span id="about-title">About this report</span>
        </SectionTitle>
        <Disclosure
          lead={`Everything here is reproduced from the filings as filed: House and Senate periodic transaction reports dated ${year}, and SEC Form 4s. A disclosed trade is not evidence of wrongdoing, and nothing here is investment advice.`}
        >
          <p>
            The figures are live: while the year is open they grow as filings arrive, which is why every citation
            carries the date of the data. Each finding&rsquo;s anchor is permanent. Coverage is filings filed in {year};
            trade dates can be older, because some members file late catch-up reports. Filings the pipeline could not
            read are listed on the{" "}
            <a href="/pipeline" className={FOOT}>
              pipeline page
            </a>
            , and the scanned paper filings page by page on{" "}
            <a href="/scans" className={FOOT}>
              the scans page
            </a>
            .
          </p>
          <p>
            Every amount is a disclosed range, the open-ended top bracket is &ldquo;at least&rdquo; its floor, rows
            transcribed from scans are in no total and no delay, and Congress and corporate insiders are never added
            together.{" "}
            <a href="/methodology" className={FOOT}>
              How to read and quote the data
            </a>
            , and{" "}
            <a href="/methodology#machines" className={FOOT}>
              the same figures as JSON and CSV
            </a>
            .
          </p>
        </Disclosure>
        <p className="pl-1 text-[13px] text-muted-foreground">
          Week by week, the same figures are in{" "}
          <a href="/weekly" className={FOOT}>
            the weekly recap
          </a>
          .
        </p>
      </section>
    </div>
  );
}
