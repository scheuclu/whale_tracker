import { ChevronLeft, ChevronRight } from "lucide-react";
import type { AlertRow } from "@/lib/alert-queries";
import { assetLabel } from "@/lib/asset-label";
import { formatWeek, settlesOn, shiftWeek, shortDay, weekLabel, weekRange, type IsoWeek, type WeekState } from "@/lib/iso-week";
import type { IssuerRow } from "@/lib/insider-queries";
import { insiderIssuerHref, memberHref, memberLabel, range, shortDate, tickerHref, usd } from "@/lib/format";
import type { TransactionRow } from "@/lib/queries";
import { plural } from "@/lib/site";
import { cn } from "@/lib/utils";
import type { WeekFiling, WeekTicker } from "@/lib/weekly-queries";
import { delaySpan, weekPath } from "@/lib/weekly";
import { MemberAvatar } from "../avatar";
import { BracketAmount } from "../bracket-glyph";
import { GroupedList, ROW_LINK } from "../grouped-list";
import { MoneyText } from "../money";
import { OutboundLink } from "../outbound-link";
import { Quiet } from "../page-header";
import { AssetName, TickerCell } from "../trade-row";
import { ActionBadge, BUTTON, OwnerTag, PartyBadge, StatusNote, TickerChip } from "../ui";
import { WeekLink } from "./weekly-client";

/*
 * The weekly recap's sections (`/weekly/<week>`), server-rendered. Every
 * figure arrives computed by lib/weekly-queries.ts; nothing here adds a
 * bracket or a value. Congressional amounts print as the disclosed range
 * (`range`, "≥" for an open-ended top bracket); Form 4 values print with
 * "shares × reported price" beside them.
 */

const ROW = "px-4 py-3 transition-colors duration-(--dur-fast) hover:bg-fill/40 sm:px-5";

/* ------------------------------------------------------------- the quote */

/**
 * The quotable summary, set large in a tile, with where the week stands
 * under it. The sentence is a `blockquote` so a reader (and a scraper)
 * can tell it is the text meant to be quoted.
 */
export function QuoteTile({ summary, children }: { summary: string; children?: React.ReactNode }) {
  return (
    <figure className="tile apple-card-reveal px-5 py-5 sm:px-7 sm:py-6">
      <blockquote className="text-pretty text-[18px] font-medium leading-[1.45] tracking-[-0.012em] text-foreground sm:text-[21px]">
        {summary}
      </blockquote>
      {children ? <figcaption className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-3">{children}</figcaption> : null}
    </figure>
  );
}

/** Where the week stands: in progress, settling or settled, and when its last filing was added. */
export function WeekStatus({ week, state, lastAdded }: { week: IsoWeek; state: WeekState; lastAdded: string | null }) {
  const end = weekRange(week).end;
  const added = lastAdded ? `last filing added ${shortDay(lastAdded.slice(0, 10), true)}` : null;
  if (state === "open" || state === "future") {
    return (
      <StatusNote tone="attention" className="text-[13px] text-ink-2">
        In progress: grows as filings arrive{added ? ` · ${added}` : ""}
      </StatusNote>
    );
  }
  if (state === "settling") {
    return (
      <StatusNote tone="attention" className="text-[13px] text-ink-2">
        Closed {shortDay(end)} · a late-posted filing may still join it until {shortDay(settlesOn(week))}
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

/* --------------------------------------------------------- week navigation */

const NAV = cn(BUTTON, "h-9 px-3.5");

/** Previous and next week, as capsules; a side with no week is left out. */
export function WeekNav({
  week,
  hasPrevious,
  hasNext,
  className,
}: {
  week: IsoWeek;
  hasPrevious: boolean;
  hasNext: boolean;
  className?: string;
}) {
  const key = formatWeek(week);
  const prev = shiftWeek(week, -1);
  const next = shiftWeek(week, 1);
  return (
    <nav aria-label="Other weeks" className={cn("flex flex-wrap items-center justify-between gap-3", className)}>
      {hasPrevious ? (
        <WeekLink href={weekPath(formatWeek(prev))} from={key} to={formatWeek(prev)} via="previous" className={NAV} rel="prev">
          <ChevronLeft className="size-4" strokeWidth={2.2} aria-hidden />
          <span>
            <span className="sr-only">Previous week: </span>
            {weekLabel(prev)}
          </span>
        </WeekLink>
      ) : (
        <span />
      )}
      {hasNext ? (
        <WeekLink href={weekPath(formatWeek(next))} from={key} to={formatWeek(next)} via="next" className={NAV} rel="next">
          <span>
            <span className="sr-only">Next week: </span>
            {weekLabel(next)}
          </span>
          <ChevronRight className="size-4" strokeWidth={2.2} aria-hidden />
        </WeekLink>
      ) : null}
    </nav>
  );
}

/* ---------------------------------------------------------------- tickers */

/**
 * The week's most bought or most sold tickers: members, trades, the
 * disclosed range. `period` names the span in the empty state ("this
 * week"; the year report passes "this year").
 */
export function TickerList({ rows, direction, period = "this week" }: { rows: WeekTicker[]; direction: "buy" | "sell"; period?: string }) {
  if (!rows.length) {
    return (
      <GroupedList>
        <li className={ROW}>
          <Quiet>{direction === "buy" ? `Nothing with a ticker was bought ${period}.` : `Nothing with a ticker was sold ${period}.`}</Quiet>
        </li>
      </GroupedList>
    );
  }
  return (
    <GroupedList>
      {rows.map((r) => {
        const priced = r.trades > r.transcribed;
        return (
          <li key={r.ticker} className={cn(ROW, "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4")}>
            <span className="flex min-w-0 items-center gap-2.5">
              <TickerChip ticker={r.ticker} href={tickerHref(r.ticker)} />
              <span className="min-w-0 truncate text-[13.5px] text-muted-foreground" title={r.asset_name ?? undefined}>
                {assetLabel(r.asset_name, { ticker: r.ticker })}
              </span>
            </span>
            <span className="text-right">
              <span className="tabular block whitespace-nowrap text-[14px] font-semibold text-foreground">
                {plural(r.members, "member")}
              </span>
              <span className="tabular block whitespace-nowrap text-[12.5px] text-muted-foreground">
                {plural(r.trades, "trade")}
                {priced ? (
                  <>
                    {" · "}
                    <MoneyText value={range(r.volume_min, r.volume_max)} />
                    {r.transcribed ? ` · ${r.transcribed} from scans, not summed` : null}
                  </>
                ) : (
                  " · from scans, no amount"
                )}
              </span>
            </span>
          </li>
        );
      })}
    </GroupedList>
  );
}

/* --------------------------------------------------------- largest trades */

/** The week's largest disclosed brackets, each a single trade as filed. */
export function LargestTrades({ rows }: { rows: TransactionRow[] }) {
  if (!rows.length) {
    return (
      <GroupedList>
        <li className={ROW}>
          <Quiet>No trade this week had an amount to rank.</Quiet>
        </li>
      </GroupedList>
    );
  }
  return (
    <GroupedList inset="3.25rem">
      {rows.map((r) => (
        <li key={r.id} className={ROW}>
          <div className="flex min-w-0 items-center gap-2.5">
            <MemberAvatar name={r.member_name} bioguideId={r.bioguide_id} size="sm" />
            <a href={memberHref(r.member_name, r.bioguide_id)} className={cn(ROW_LINK, "min-w-0 truncate text-[14px]")}>
              {memberLabel(r.member_name, null, r.state, r.district, r.chamber)}
            </a>
            <PartyBadge party={r.party} />
            <span className="flex-1" />
            {/* Beside the name from 640px; on a phone it leads the second line, so the name keeps its width. */}
            <BracketAmount min={r.amount_min_cents} max={r.amount_max_cents} exact={r.amount_exact_cents} className="hidden shrink-0 sm:inline-flex" />
          </div>
          <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 pl-[34px] text-[13px]">
            <BracketAmount min={r.amount_min_cents} max={r.amount_max_cents} exact={r.amount_exact_cents} className="basis-full sm:hidden" />
            <ActionBadge action={r.action} />
            <TickerCell ticker={r.ticker} type={r.asset_type} />
            <AssetName name={r.asset_name} ticker={r.ticker} className="max-w-full sm:max-w-[22rem]" />
            <OwnerTag owner={r.owner} />
            <span className="tabular text-[12px] text-muted-foreground">traded {shortDate(r.tx_date)}</span>
          </div>
        </li>
      ))}
    </GroupedList>
  );
}

/* ----------------------------------------------------------------- filings */

const CHAMBER: Record<string, string> = { house: "House", senate: "Senate" };

/**
 * Every filing of the week, the longest wait from trade to filing first.
 * The delay is a reporting fact: "late" is ink with the word, never a colour.
 */
export function FilingList({ rows }: { rows: WeekFiling[] }) {
  if (!rows.length) {
    return (
      <GroupedList>
        <li className={ROW}>
          <Quiet>No filing this week.</Quiet>
        </li>
      </GroupedList>
    );
  }
  return (
    <GroupedList inset="3.25rem">
      {rows.map((f) => {
        const delay = delaySpan(f.min_delay, f.max_delay);
        const priced = f.trades > f.transcribed;
        const amount = priced ? <MoneyText value={range(f.volume_min, f.volume_max)} /> : <span className="text-muted-foreground">no amount (scan)</span>;
        return (
          <li key={f.filing_id} className={ROW}>
            <div className="flex min-w-0 items-center gap-2.5">
              <MemberAvatar name={f.member_name} bioguideId={f.bioguide_id} size="sm" />
              <a href={memberHref(f.member_name, f.bioguide_id)} className={cn(ROW_LINK, "min-w-0 truncate text-[14px]")}>
                {memberLabel(f.member_name, null, f.state, f.district, f.chamber)}
              </a>
              <PartyBadge party={f.party} />
              <span className="flex-1" />
              <span className="tabular hidden shrink-0 text-right text-[13px] font-medium text-foreground sm:inline">{amount}</span>
            </div>
            {/* Facts as separate items with a gap, not dot-joined: on a phone they wrap without a stray "·" at a line start. */}
            <div className="tabular mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 pl-[34px] text-[12.5px] text-muted-foreground">
              <span className="basis-full text-[13px] font-medium text-foreground sm:hidden">{amount}</span>
              <span>
                {f.chamber ? `${CHAMBER[f.chamber] ?? f.chamber}, ` : ""}filed {shortDay(f.filing_date)}
              </span>
              <span>
                {plural(f.trades, "trade")}
                {f.buys || f.sells ? ` (${f.buys} bought, ${f.sells} sold)` : ""}
              </span>
              {delay ? <span>traded {delay} before filing</span> : null}
              {f.late_trades > 0 ? (
                <span className="font-medium text-foreground">
                  {f.late_trades === f.trades ? (f.trades === 1 ? "past 45 days" : "all past 45 days") : `${f.late_trades} past 45 days`}
                </span>
              ) : null}
              <OutboundLink
                href={f.pdf_url}
                kind="filing"
                className="rounded-sm underline decoration-border-strong underline-offset-[3px] transition-colors duration-(--dur-fast) hover:text-foreground hover:decoration-current"
              >
                filing<span aria-hidden>&nbsp;↗</span>
                <span className="sr-only"> (opens the original filing)</span>
              </OutboundLink>
            </div>
          </li>
        );
      })}
    </GroupedList>
  );
}

/* ---------------------------------------------------------------- clusters */

/**
 * Cluster alerts sent during the week, as the log recorded them: ticker,
 * direction, how many members (or insiders) the rule counted, when.
 */
export function ClusterList({ rows, insider }: { rows: AlertRow[]; insider: boolean }) {
  return (
    <GroupedList>
      {rows.map((a) => (
        <li key={a.id} className={cn(ROW, "flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5")}>
          {a.ticker ? (
            <TickerChip ticker={a.ticker} href={insider ? insiderIssuerHref(a.ticker) : tickerHref(a.ticker)} />
          ) : (
            <span className="text-[13px] text-muted-foreground">no ticker</span>
          )}
          {a.direction ? <ActionBadge action={a.direction === "buy" ? "purchase" : "sale"} /> : null}
          <span className="tabular text-[13.5px] text-ink-2">
            {plural(a.politician_count, insider ? "insider" : "member")}
            {a.window_days ? ` within ${a.window_days} days` : ""}
          </span>
          <span className="flex-1" />
          <span className="tabular text-[12.5px] text-muted-foreground">sent {shortDay(a.fired_at.slice(0, 10))}</span>
        </li>
      ))}
    </GroupedList>
  );
}

/* ------------------------------------------------------------------ Form 4 */

/**
 * The week's issuers by value bought or sold — shares × reported price,
 * summed within the week. A direction with unpriced or implausible rows
 * says its figure is partial (≥).
 */
export function IssuerList({ rows, direction }: { rows: IssuerRow[]; direction: "buy" | "sell" }) {
  if (!rows.length) {
    return (
      <GroupedList>
        <li className={ROW}>
          <Quiet>{direction === "buy" ? "No insider purchase filed this week." : "No insider sale filed this week."}</Quiet>
        </li>
      </GroupedList>
    );
  }
  return (
    <GroupedList>
      {rows.map((r) => {
        const value = direction === "buy" ? r.buy_value : r.sell_value;
        const partial = (direction === "buy" ? r.unpriced_buys : r.unpriced_sells) > 0;
        const n = direction === "buy" ? r.buy_insiders : r.sell_insiders;
        return (
          <li key={r.issuer_cik} className={cn(ROW, "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4")}>
            <span className="flex min-w-0 items-center gap-2.5">
              {r.ticker ? <TickerChip ticker={r.ticker} href={insiderIssuerHref(r.ticker)} /> : null}
              <span className="min-w-0 truncate text-[13.5px] text-muted-foreground" title={r.issuer_name ?? undefined}>
                {r.issuer_name ?? "Unnamed issuer"}
              </span>
            </span>
            <span className="text-right">
              <span
                className="tabular block whitespace-nowrap text-[14px] font-semibold text-foreground"
                title="shares × reported price, summed over the week's filings"
              >
                {partial ? "≥" : ""}
                <MoneyText value={usd(value)} />
              </span>
              <span className="tabular block whitespace-nowrap text-[12.5px] text-muted-foreground">
                {plural(n, "insider")}
              </span>
            </span>
          </li>
        );
      })}
    </GroupedList>
  );
}
