import { monthDay, todayIso } from "@/lib/feed";
import type { TransactionRow } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { BracketAmount } from "../bracket-glyph";
import { AssetName, FilingLink, TickerCell, TradeDelay } from "../trade-row";
import { ActionBadge, OptionBadge, OwnerTag, ScanTag, UNVERIFIED_DATE_TITLE } from "../ui";

/**
 * One trade in an embed (app/embed/members): the member page's row
 * (app/trade-row.tsx) in two lines at every width, since an iframe in an
 * article column is 300–760 px wide and the page's six-column row needs
 * its 1080. Built from the page row's own cells, so the rules come with
 * them: the bracket as disclosed (`≥floor` when open-ended, none on a row
 * transcribed from a scan), the direction in words, the delay or "date
 * unverified" / "as filed", the option contract and whose account. The
 * sector label is left out for room; it is a label, never a figure.
 *
 *   date · ↗ Buy · TICKER ..................... ▮▮▮ $1,001–$15,000
 *   asset name, option, owner ................. 24d · filing ↗
 *
 * Links do not prefetch: they open a new tab (embed-links.tsx).
 */
export function EmbedTradeRow({ r }: { r: TransactionRow }) {
  return (
    <li
      data-filing={r.doc_id}
      className="grid grid-cols-[3.4rem_auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1 px-2 py-2.5 [grid-template-areas:'date_act_subj_amt'_'detail_detail_detail_meta']"
    >
      <span
        className={cn(
          "tabular text-[13px] text-muted-foreground [grid-area:date]",
          r.transcribed && "underline decoration-border-strong decoration-dashed underline-offset-[3px]"
        )}
        title={r.transcribed ? `${r.tx_date ?? "no date"} — ${UNVERIFIED_DATE_TITLE}` : r.tx_date ?? undefined}
      >
        {monthDay(r.tx_date, todayIso())}
      </span>
      <span className="[grid-area:act]">
        <ActionBadge action={r.action} />
      </span>
      <span className="flex min-w-0 [grid-area:subj]">
        <TickerCell ticker={r.ticker} type={r.asset_type} prefetch={false} />
      </span>
      <BracketAmount
        className="justify-self-end [grid-area:amt]"
        min={r.amount_min_cents}
        max={r.amount_max_cents}
        exact={r.amount_exact_cents}
        transcribed={r.transcribed}
      />
      <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[13px] [grid-area:detail]">
        <AssetName name={r.asset_name} ticker={r.ticker} className="max-w-full" />
        <OptionBadge kind={r.option_kind} strikeCents={r.strike_cents} expiry={r.expiry} />
        <OwnerTag owner={r.owner} />
        <ScanTag transcribed={r.transcribed} docId={r.doc_id} prefetch={false} />
      </span>
      <span className="flex items-center justify-end gap-2 self-start whitespace-nowrap [grid-area:meta]">
        <TradeDelay r={r} />
        <FilingLink href={r.pdf_url} />
      </span>
    </li>
  );
}
