import { getBasket } from "@/lib/basket-queries";
import { gapText, longDay, moveText, type BasketDay, type BasketModel, type BasketPopulation } from "@/lib/basket";
import { QUOTING_RULES } from "@/lib/methodology";
import { absoluteEmbed, CONGRESS_INDEX_EMBED } from "@/lib/embed";
import { absoluteUrl } from "@/lib/site";
import { Card, SectionTitle, StatTile } from "../charts";
import { Disclosure } from "../disclosure";
import { EmbedButton } from "../embed-button";
import { DataError, PAGE_STACK, PageHeader, Quiet } from "../page-header";
import { ShareControl } from "../share-control";
import { ResponsiveTable, Segmented } from "../ui";
import { IndexChart } from "./index-chart";
import { TRACK_PATH } from "./track-view";

/*
 * `/rankings?view=index` — Congress vs S&P 500 — and
 * `/rankings?view=insider-index` — Insiders vs S&P 500 (CLAUDE.md, "Congress
 * vs S&P 500"). Equal-weight indexes of the stocks in the track-record
 * decisions against SPY, one population per page and never one line. Every
 * level is read from tables the pipeline derives once in Python
 * (src/whale/basket.py); this page computes none. The framing is fixed: an
 * index of stocks, built by a rule — never a portfolio, a return or a
 * profit — and the wording comes from the `congress-index` quoting rule.
 */
export const INDEX_PATH = CONGRESS_INDEX_EMBED.page;
export const INSIDER_INDEX_PATH = "/rankings?view=insider-index";
const INSIDER_TRACK_PATH = "/rankings?view=insiders";

const RULE = QUOTING_RULES.find((r) => r.id === "congress-index")!;

/** What differs between the two populations' pages: words, never the rule. */
const COPY: Record<
  BasketPopulation,
  {
    path: string;
    eyebrow: string;
    title: string;
    who: string;
    subtitle: React.ReactNode;
    share: string;
    computing: string;
    caption: string;
  }
> = {
  congress: {
    path: INDEX_PATH,
    eyebrow: "Congress · index",
    title: "Congress vs S&P 500",
    who: "members of Congress",
    subtitle: <>How the stocks members of Congress bought, and the ones they sold, moved against the S&amp;P 500.</>,
    share: "An index of the stocks members of Congress bought and sold, against the S&P 500",
    computing:
      "The index is being computed: it appears once the price history behind the counted trades has been read, usually within a run or two.",
    caption: RULE.short,
  },
  insiders: {
    path: INSIDER_INDEX_PATH,
    eyebrow: "SEC Form 4 · index",
    title: "Insiders vs S&P 500",
    who: "corporate insiders",
    subtitle: (
      <>
        How the stocks corporate insiders bought in their own companies, and the ones they sold, moved against the
        S&amp;P 500.
      </>
    ),
    share: "An index of the stocks corporate insiders bought and sold in their own companies, against the S&P 500",
    computing:
      "The insider index is being computed: it appears once the price history behind the counted Form 4 trades has been read.",
    caption:
      "The Insiders vs S&P 500 lines are equal-weight indexes of the stocks corporate insiders bought and of the stocks they sold, each held 90 trading days, beside SPY: the stocks' move, never an insider's portfolio, return or profit. Never combined with Congress.",
  },
};

function PopulationSwitch({ population }: { population: BasketPopulation }) {
  return (
    <Segmented
      label="Whose trades"
      items={[
        { key: "congress", label: "Members of Congress", href: INDEX_PATH, active: population === "congress" },
        { key: "insiders", label: "Corporate insiders", href: INSIDER_INDEX_PATH, active: population === "insiders" },
      ]}
    />
  );
}

function Caveats({ model, population }: { model: BasketModel; population: BasketPopulation }) {
  const link = "underline underline-offset-2 hover:text-foreground";
  const congress = population === "congress";
  return (
    <Disclosure lead="An index of the stocks, built by a rule. It is not anyone's portfolio, and not advice.">
      <p>
        <strong className="font-semibold text-ink-2">How a stock gets in.</strong>{" "}
        {congress
          ? "Every counted decision (one member, one stock, one direction, one filing)"
          : "Every counted decision (one Form 4's buys or sells of one stock, by its primary reporting owner)"}{" "}
        puts its stock in a basket at one day&rsquo;s close and takes it out {model.hold_sessions} trading days later.
        Each basket moves by the plain average of its stocks&rsquo; daily moves. Stocks bought are one basket; stocks
        sold are another.
      </p>
      <p>
        <strong className="font-semibold text-ink-2">Why it is not a portfolio.</strong>{" "}
        {congress ? (
          <>
            A filing gives a bracket, not a position, and says nothing about what a member already owned or when they
            got out. So no dollar amount enters this: a $1,001 purchase and a $1,000,000 one count the same.
          </>
        ) : (
          <>
            A Form 4 says what was traded, not what else the insider holds or when they will sell. Every decision counts
            the same, whatever its size: a $50,000 purchase and a $50 million one weigh one each.
          </>
        )}{" "}
        The sold line is the stocks themselves, not a bet against them: when it runs under the S&amp;P 500, those stocks
        fell behind after they were sold.
      </p>
      <p>
        <strong className="font-semibold text-ink-2">Two starting points.</strong> &ldquo;From the trade date&rdquo; is
        the filer&rsquo;s own timing,{" "}
        {congress ? "which nobody else could see for up to 45 days" : "public about two business days later"}.
        &ldquo;From the disclosure&rdquo; starts each stock the day after its report was filed: the earliest anyone
        could have followed.
      </p>
      <p>
        <strong className="font-semibold text-ink-2">Recent weeks can move.</strong> A trade made recently may not be
        filed yet ({congress ? "members have 45 days" : "a Form 4 is due in two business days, and some are late"}).
        When it is, it joins the trade-date line on its trade date, so the shaded part gets revised. The disclosure
        line never is.
      </p>
      <p>
        <strong className="font-semibold text-ink-2">What is left out.</strong>{" "}
        {congress ? (
          <>
            Options, bonds, funds without a ticker, rows read from scanned paper filings, rows with contradictory dates,
            and stocks with no price series (delisted or acquired companies), as in the{" "}
            <a href={TRACK_PATH} className={link}>
              track record
            </a>
            .
          </>
        ) : (
          <>
            Trades without a ticker, rows whose filed dates contradict each other, and stocks with no price series, as
            in the{" "}
            <a href={INSIDER_TRACK_PATH} className={link}>
              insider track record
            </a>
            . The stored Form 4 history starts in September 2026.
          </>
        )}{" "}
        A stock also has to close at ${model.min_entry_close.toFixed(0)} or more on the day it enters (
        {model.decisions_under_floor.toLocaleString()} decisions did not): in a plain average a sub-dollar quote would
        count as much as any large company, and a single bad price would bend the line. A one-day move of more than
        fivefold either way is treated as a fault in the price data and skipped. Dividends are ignored on every line.
        Everything starts at 100 on {longDay(model.start_date)}, the first day each basket held at least{" "}
        {model.min_constituents} stocks. A line above the S&amp;P 500 is not evidence that anyone knew anything.
      </p>
      {congress ? null : (
        <p>
          <strong className="font-semibold text-ink-2">Never mixed with Congress.</strong> This is a separate index, on
          a separate page, from{" "}
          <a href={INDEX_PATH} className={link}>
            Congress vs S&amp;P 500
          </a>
          . Insiders trade their own company&rsquo;s stock, under plans and trading windows it sets.
        </p>
      )}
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

export async function IndexView({
  nav,
  population = "congress",
}: {
  nav?: React.ReactNode;
  population?: BasketPopulation;
} = {}) {
  let basket;
  try {
    basket = await getBasket(population);
  } catch (err) {
    return <DataError error={err} />;
  }
  const copy = COPY[population];
  const header = (children?: React.ReactNode) => (
    <PageHeader
      lead={nav}
      share={<ShareControl url={absoluteUrl(copy.path)} text={copy.share} />}
      eyebrow={copy.eyebrow}
      title={copy.title}
      subtitle={copy.subtitle}
      aside={<PopulationSwitch population={population} />}
    >
      {children}
    </PageHeader>
  );

  if (!basket.available) {
    return (
      <div className={PAGE_STACK}>
        {header()}
        <Quiet>{copy.computing}</Quiet>
      </div>
    );
  }

  const { days, model } = basket;
  const last = days[days.length - 1];
  const decided = population === "congress" ? "buy and" : "insider buy and";
  return (
    <div className={PAGE_STACK} data-index-population={population}>
      {header(
        <>
          <Caveats model={model} population={population} />
          <Tiles last={last} model={model} />
        </>
      )}
      <section>
        <SectionTitle kicker={`${longDay(model.start_date)} = 100`}>The stocks they bought and sold</SectionTitle>
        <Card>
          <IndexChart days={days} model={model} who={copy.who} />
          <div className="mt-4 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
            <p className="max-w-[72ch] text-[13px] leading-relaxed text-muted-foreground">{copy.caption}</p>
            {/* Congress only: the insider index has no embed yet (lib/embed.ts). */}
            {population === "congress" ? <EmbedButton embed={absoluteEmbed(CONGRESS_INDEX_EMBED)} /> : null}
          </div>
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
          points. {model.decisions_bought.toLocaleString()} {decided} {model.decisions_sold.toLocaleString()} sell
          decisions have been in a basket.
        </p>
      </section>
    </div>
  );
}
