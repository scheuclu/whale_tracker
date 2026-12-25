/**
 * Trade rows outside the home feed: the "Every disclosed trade" lists on a
 * member page (one member, many assets) and a ticker page (one asset, many
 * members). One card, hairline rows, the same columns as the feed so a trade
 * reads the same wherever it appears. An iOS grouped list: one tile, rows
 * separated by hairlines inset from the tile's edge.
 *
 *
 *   ≥1024px  date | action | ticker or member | bracket + range | asset, tags | delay · filing
 *   <1024px  action | ticker or member | bracket + range
 *            asset, tags                          date · delay · filing
 *
 * One line only from 1024px: its fixed columns, gaps and meta take ~600px,
 * so below that the asset cell collapsed and its tags ran under the delay
 * and filing link (at 640px it had no width at all).
 *
 * Also the cells the feed shares (`TickerCell`, `TradeDelay`, `AssetName`).
 */

import { filedBeforeTrade, monthDay, todayIso } from "@/lib/feed";
import { assetLabel } from "@/lib/asset-label";
import { ASSET_TYPE_LABEL, filingAnchor, memberHref, memberLabel } from "@/lib/format";
import type { TransactionRow } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { MemberAvatar } from "./avatar";
import { BracketAmount } from "./bracket-glyph";
import { Card } from "./charts";
import {
  ActionBadge,
  AsFiled,
  DelayTag,
  OptionBadge,
  OwnerTag,
  PartyBadge,
  ScanTag,
  SectorTag,
  TickerChip,
  UNVERIFIED_DATE_TITLE,
  UnverifiedDate,
} from "./ui";
import { OutboundLink } from "./outbound-link";

/* ---------------------------------------------------------------- cells */

/**
 * An asset name as a list shows it: the filer's boilerplate trimmed by
 * `assetLabel` (display only), the name exactly as filed in the title.
 */
export function AssetName({
  name,
  ticker,
  className,
}: {
  name: string | null | undefined;
  /** The ticker the row already shows, so a repeated "(SYM)" can go. */
  ticker?: string | null;
  className?: string;
}) {
  if (!name) return null;
  return (
    <span className={cn("min-w-0 truncate text-muted-foreground", className)} title={name}>
      {assetLabel(name, { ticker }) || name}
    </span>
  );
}

/**
 * Short names for the asset-type label shown where a row has no ticker, so
 * "Government / agency debt" fits the ticker column; the full label stays
 * in the title. Unknown codes fall back to the full label.
 */
const SHORT_TYPE: Record<string, string> = {
  GS: "Gov. debt",
  CS: "Corp. bond",
  MF: "Mutual fund",
  HN: "Fund",
  PS: "Private",
  OL: "Business",
  AB: "ABS",
  VA: "Annuity",
  BA: "Bank acct.",
  SA: "SAR",
};

/** The ticker chip, or for a row with no ticker its asset type in short. */
export function TickerCell({ ticker, type, prefetch }: { ticker: string | null; type: string | null; prefetch?: boolean }) {
  if (ticker) return <TickerChip ticker={ticker} type={type} prefetch={prefetch} />;
  const full = type ? ASSET_TYPE_LABEL[type] ?? type : "no ticker";
  return (
    <span className="text-[12px] text-muted-foreground" title={full}>
      {type ? SHORT_TYPE[type] ?? full : full}
    </span>
  );
}

/**
 * The disclosure delay, or "date as filed" when the filing is dated before
 * the trade it reports (the delay is NULL then; a negative one is never shown),
 * or "date unverified" on a row transcribed from a scan, whose trade date is a
 * model's reading and has no delay at all.
 */
export function TradeDelay({
  r,
}: {
  r: Pick<TransactionRow, "tx_date" | "filing_date" | "delay_days" | "dates_inconsistent" | "transcribed">;
}) {
  if (r.transcribed) return <UnverifiedDate />;
  if (!r.dates_inconsistent && filedBeforeTrade(r.tx_date, r.filing_date)) {
    return <AsFiled title="The filing is dated before the trade it reports — reproduced as filed" />;
  }
  return <DelayTag days={r.delay_days} inconsistent={r.dates_inconsistent} />;
}

/** The row's link to the filing as published (also the embed's compact row, app/embed/). */
export function FilingLink({ href }: { href: string }) {
  return (
    <OutboundLink
      href={href}
      kind="filing"
      className="rounded-sm text-[12px] text-muted-foreground underline decoration-border-strong underline-offset-[3px] transition-colors duration-(--dur-fast) hover:text-foreground hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      filing<span aria-hidden>&nbsp;↗</span>
      <span className="sr-only"> (opens the original filing)</span>
    </OutboundLink>
  );
}

/* ----------------------------------------------------------------- list */

/** The rows in one tile, hairlines inset 16px from its edge (iOS inset-grouped). */
export function TradeList({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <Card className={cn("p-0 sm:p-0", className)}>
      <ul className="inset-rows px-2 py-1.5 [--sep-inset:0.5rem] sm:px-3 sm:[--sep-inset:0.5rem]">{children}</ul>
    </Card>
  );
}

/**
 * One disclosed trade. `subject` picks what the second column names: the
 * asset (a member page — every row is the same member) or the member (a
 * ticker page — every row is the same asset).
 *
 * Every row names its filing in `data-filing`; `anchor` also gives the row
 * the filing's element id, for the first row of each filing in a list
 * (app/filing-focus.tsx).
 */
export function TradeRow({
  r,
  subject,
  anchor,
}: {
  r: TransactionRow;
  subject: "asset" | "member";
  anchor?: boolean;
}) {
  const today = todayIso();
  const traded = monthDay(r.tx_date, today);
  return (
    <li
      id={anchor ? filingAnchor(r.doc_id) : undefined}
      data-filing={r.doc_id}
      className={cn(
        "grid items-center gap-x-3 gap-y-1 rounded-[10px] px-2 py-2.5 transition-colors duration-(--dur-fast) hover:bg-foreground/[0.04] focus-within:bg-foreground/[0.04] lg:min-h-11 lg:py-2",
        "grid-cols-[auto_minmax(0,1fr)_auto] [grid-template-areas:'act_subj_amt'_'detail_detail_meta']",
        subject === "asset"
          ? "lg:grid-cols-[5.75rem_6.5rem_5.5rem_11rem_minmax(0,1fr)_auto]"
          : "lg:grid-cols-[5.75rem_6.5rem_minmax(0,17rem)_11rem_minmax(0,1fr)_auto]",
        "lg:[grid-template-areas:'date_act_subj_amt_detail_meta']"
      )}
    >
      <span
        className={cn(
          "tabular hidden text-[13px] text-muted-foreground [grid-area:date] lg:block",
          r.transcribed && "underline decoration-border-strong decoration-dashed underline-offset-[3px]"
        )}
        title={r.transcribed ? `${r.tx_date ?? "no date"} — ${UNVERIFIED_DATE_TITLE}` : r.tx_date ?? undefined}
      >
        {traded}
      </span>
      <span className="[grid-area:act]">
        <ActionBadge action={r.action} />
      </span>
      <span className="flex min-w-0 items-center gap-2 [grid-area:subj]">
        {subject === "asset" ? (
          <TickerCell ticker={r.ticker} type={r.asset_type} />
        ) : (
          <>
            <MemberAvatar name={r.member_name} bioguideId={r.bioguide_id} size="sm" />
            <a
              href={memberHref(r.member_name, r.bioguide_id)}
              className="min-w-0 truncate rounded-sm text-[14px] font-semibold decoration-border-strong underline-offset-[3px] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              title={memberLabel(r.member_name, r.party, r.state, r.district, r.chamber)}
            >
              {memberLabel(r.member_name, null, r.state, r.district, r.chamber)}
            </a>
            <span className="flex shrink-0">
              <PartyBadge party={r.party} />
            </span>
          </>
        )}
      </span>
      <BracketAmount
        className="justify-self-end [grid-area:amt] lg:justify-self-start"
        min={r.amount_min_cents}
        max={r.amount_max_cents}
        exact={r.amount_exact_cents}
        transcribed={r.transcribed}
      />
      <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[14px] [grid-area:detail] lg:flex-nowrap">
        {subject === "asset" ? <AssetName name={r.asset_name} ticker={r.ticker} /> : null}
        {/* The chips wrap inside their cell rather than run under the delay
            and filing link: an option row carries three of them. Beside an
            asset name they take at most 85% so the name keeps a word or two. */}
        <span
          className={cn(
            "flex min-w-0 flex-wrap items-center gap-1.5 empty:hidden",
            subject === "asset" && "lg:max-w-[85%] lg:shrink-0"
          )}
        >
          <OptionBadge kind={r.option_kind} strikeCents={r.strike_cents} expiry={r.expiry} />
          <SectorTag group={r.industry_group} sic={r.sic} description={r.sic_description} />
          <OwnerTag owner={r.owner} />
          <ScanTag transcribed={r.transcribed} docId={r.doc_id} />
        </span>
      </span>
      {/* The date never truncates: beside "Sell (partial)", a ticker and the
          amount there was no room for it on a phone's first line. It sits above
          the delay there, so the asset name and the tags keep their width. */}
      <span className="flex flex-col items-end justify-end gap-x-2 whitespace-nowrap [grid-area:meta] sm:flex-row sm:items-center">
        <span className="tabular text-[12px] text-muted-foreground lg:hidden">{traded}</span>
        <span className="flex items-center gap-2">
          <span className="min-w-8 text-right">
            <TradeDelay r={r} />
          </span>
          <FilingLink href={r.pdf_url} />
        </span>
      </span>
    </li>
  );
}
