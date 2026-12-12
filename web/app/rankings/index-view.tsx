import { getBasket } from "@/lib/basket-queries";
import { gapText, longDay, moveText, type BasketDay, type BasketModel } from "@/lib/basket";
import { QUOTING_RULES } from "@/lib/methodology";
import { absoluteUrl } from "@/lib/site";
import { Card, SectionTitle, StatTile } from "../charts";
import { Disclosure } from "../disclosure";
import { DataError, PAGE_STACK, PageHeader, Quiet } from "../page-header";
import { ShareControl } from "../share-control";
import { ResponsiveTable } from "../ui";
import { IndexChart } from "./index-chart";
import { TRACK_PATH } from "./track-view";

/*
 * `/rankings?view=index` — Congress vs S&P 500 (CLAUDE.md, "Congress vs
 * S&P 500"). An equal-weight index of the stocks in members' track-record
 * decisions against SPY. Every level is read from tables the pipeline derives
 * once in Python (src/whale/basket.py); this page computes none. The framing
 * is fixed: an index of stocks, built by a rule — never a portfolio, a return
 * or a profit — and the wording comes from the `congress-index` quoting rule.
 */
export const INDEX_PATH = "/rankings?view=index";

const RULE = QUOTING_RULES.find((r) => r.id === "congress-index")!;

function Caveats({ model }: { model: BasketModel }) {
  return (
    <Disclosure lead="An index of the stocks, built by a rule. It is not anyone's portfolio, and not advice.">
      <p>
        <strong className="font-semibold text-ink-2">How a stock gets in.</strong> Every counted decision (one member,
        one stock, one direction, one filing) puts its stock in a basket at one day&rsquo;s close and takes it out{" "}
        {model.hold_sessions} trading days later. Each basket moves by the plain average of its stocks&rsquo; daily
        moves. Stocks members bought are one basket; stocks they sold are another.
      </p>
      <p>
        <strong className="font-semibold text-ink-2">Why it is not a portfolio.</strong> A filing gives a bracket, not
        a position, and says nothing about what a member already owned or when they got out. So no dollar amount enters
        this: a $1,001 purchase and a $1,000,000 one count the same. The sold line is the stocks themselves, not a bet
        against them: when it runs under the S&amp;P 500, those stocks fell behind after members sold.
      </p>
      <p>
        <strong className="font-semibold text-ink-2">Two starting points.</strong> &ldquo;From the trade date&rdquo; is
        the member&rsquo;s own timing, which nobody else could see for up to 45 days. &ldquo;From the disclosure&rdquo;
        starts each stock the day after its report was filed: the earliest anyone could have followed. The gap between
        the two is the move that happened before the trade was public.
      </p>
      <p>
        <strong className="font-semibold text-ink-2">The last 45 days move.</strong> A trade made last month may not be
        filed yet. When it is, it joins the trade-date line on its trade date, so the shaded weeks get revised. The
        disclosure line never is.
      </p>
      <p>
        <strong className="font-semibold text-ink-2">What is left out.</strong> Options, bonds, funds without a ticker,
        rows read from scanned paper filings, rows with contradictory dates, and stocks with no price series (delisted
        or acquired companies), as in the <a href={TRACK_PATH} className="underline underline-offset-2 hover:text-foreground">track record</a>.
        A stock also has to close at ${model.min_entry_close.toFixed(0)} or more on the day it enters (
        {model.decisions_under_floor.toLocaleString()} decisions did not): in a plain average a sub-dollar quote
        would count as much as any large company, and a single bad price would bend the line. A one-day move of more
        than fivefold either way is treated as a fault in the price data and skipped. Dividends are ignored on every
        line. Everything starts at 100 on {longDay(model.start_date)}, the first day
        each basket held at least {model.min_constituents} stocks. A line above the S&amp;P 500 is not evidence that
        anyone knew anything.
      </p>
    </Disclosure>
  );
}

function Tiles({ last, model }: { last: BasketDay; model: BasketModel }) {
  const since = `since ${longDay(model.start_date)}`;
  return (
    <section aria-label="Index levels" className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
      <StatTile label="Stocks bought" value={moveText(last.bought_trade)} hint={`from the trade date · ${since}`} />
      <StatTile label="Stocks sold" value={moveText(last.sold_trade)} hint="from the trade date · the stocks, not a short" />
      <StatTile label="S&P 500" value={moveText(last.spy)} hint={`SPY over the same days`} />
      <StatTile
        label="Bought, from disclosure"
        value={moveText(last.bought_disclosure)}
        hint="entering the day after each filing"
      />
    </section>
  );
}

function Comparison({ last }: { last: BasketDay }) {
  const rows: { line: string; clock: string; level: number; ink: string }[] = [
    { line: "Stocks bought", clock: "from the trade date", level: last.bought_trade, ink: "text-[color:var(--viz-buy-text)]" },
    { line: "Stocks bought", clock: "from the disclosure", level: last.bought_disclosure, ink: "text-[color:var(--viz-buy-text)]" },
    { line: "Stocks sold", clock: "from the trade date", level: last.sold_trade, ink: "text-[color:var(--viz-sell-text)]" },
    { line: "Stocks sold", clock: "from the disclosure", level: last.sold_disclosure, ink: "text-[color:var(--viz-sell-text)]" },
  ];
  const cell = "px-4 py-2.5 text-right tabular whitespace-nowrap";
  return (
    <table className="w-full text-[13px]" data-index-table>
      <thead>
        <tr className="text-left text-[12px] font-medium text-muted-foreground">
          <th scope="col" className="px-4 py-2.5 font-medium">
            Index
          </th>
          <th scope="col" className="px-4 py-2.5 text-right font-medium">
            Move
          </th>
          <th scope="col" className="px-4 py-2.5 text-right font-medium">
            vs S&amp;P 500
          </th>
        </tr>
      </thead>
      <tbody className="divide-y divide-border">
        {rows.map((r) => (
          <tr key={r.line + r.clock}>
            <th scope="row" className="px-4 py-2.5 text-left font-medium">
              {r.line}
              <span className="font-normal text-muted-foreground">, {r.clock}</span>
            </th>
            <td className={`${cell} font-semibold ${r.ink}`}>{moveText(r.level)}</td>
            <td className={`${cell} text-ink-2`}>{gapText(r.level, last.spy)}</td>
          </tr>
        ))}
        <tr>
          <th scope="row" className="px-4 py-2.5 text-left font-medium">
            S&amp;P 500 <span className="font-normal text-muted-foreground">(SPY)</span>
          </th>
          <td className={`${cell} font-semibold`}>{moveText(last.spy)}</td>
          <td className={`${cell} text-muted-foreground`}>—</td>
        </tr>
      </tbody>
    </table>
  );
}

export async function IndexView({ nav }: { nav?: React.ReactNode } = {}) {
  let basket;
  try {
    basket = await getBasket();
  } catch (err) {
    return <DataError error={err} />;
  }
  const header = (children?: React.ReactNode) => (
    <PageHeader
      lead={nav}
      share={<ShareControl url={absoluteUrl(INDEX_PATH)} text="An index of the stocks members of Congress bought and sold, against the S&P 500" />}
      eyebrow="Congress · index"
      title="Congress vs S&P 500"
      subtitle={<>How the stocks members of Congress bought, and the ones they sold, moved against the S&amp;P 500.</>}
    >
      {children}
    </PageHeader>
  );

  if (!basket.available) {
    return (
      <div className={PAGE_STACK}>
        {header()}
        <Quiet>
          The index is being computed: it appears once the price history behind every counted trade has been read,
          usually within a day of the first run.
        </Quiet>
      </div>
    );
  }

  const { days, model } = basket;
  const last = days[days.length - 1];
  return (
    <div className={PAGE_STACK}>
      {header(
        <>
          <Caveats model={model} />
          <Tiles last={last} model={model} />
        </>
      )}
      <section>
        <SectionTitle kicker={`${longDay(model.start_date)} = 100`}>The stocks they bought and sold</SectionTitle>
        <Card>
          <IndexChart days={days} model={model} />
          <p className="mt-4 max-w-[72ch] text-[13px] leading-relaxed text-muted-foreground">{RULE.short}</p>
        </Card>
      </section>
      <section>
        <SectionTitle kicker={`Through ${longDay(model.through)}`}>Where each line stands</SectionTitle>
        <Card className="p-0 sm:p-0">
          <ResponsiveTable>
            <Comparison last={last} />
          </ResponsiveTable>
        </Card>
        <p className="mt-3 pl-1 text-[13px] text-muted-foreground">
          Moves since {longDay(model.start_date)}; &ldquo;vs S&amp;P 500&rdquo; is the gap between the lines in index
          points. {model.decisions_bought.toLocaleString()} buy and {model.decisions_sold.toLocaleString()} sell decisions
          have been in a basket.
        </p>
      </section>
    </div>
  );
}
