import { ChevronRight } from "lucide-react";
import { changeText, longDay, moveText, weekMoves } from "@/lib/basket";
import { getBasket } from "@/lib/basket-queries";
import { cn } from "@/lib/utils";
import { SectionTitle } from "../charts";
import { INDEX_PATH } from "../rankings/index-view";
import { TrackedLink } from "../tracked-link";

/*
 * The weekly recap's line on Congress vs S&P 500 (`/rankings?view=index`):
 * how the indexes of the stocks members bought and sold, and SPY, moved over
 * the week's sessions, by trade date — the same week the X post and the
 * Telegram digest quote (`weekMoves`, mirrored by `basket.week_moves`). The
 * recap counts filings by filing date; this is the market over the same
 * calendar week. Nothing when the line does not cover the week.
 */

const LINES = [
  { key: "bought", label: "Stocks members bought", short: "Bought", ink: "text-[color:var(--viz-buy-text)]" },
  { key: "sold", label: "Stocks they sold", short: "Sold", ink: "text-[color:var(--viz-sell-text)]" },
  { key: "spy", label: "S&P 500", short: "S&P 500", ink: "text-foreground" },
] as const;

export async function IndexWeek({ start }: { start: string }) {
  const basket = await getBasket().catch(() => null);
  if (!basket?.available) return null;
  const w = weekMoves(basket.days, basket.model, start);
  if (!w) return null;
  // "Since the start" runs to this week's end, not to today: a recap is of its week.
  const end = basket.days.find((d) => d.date === w.last)!;
  const notes = [
    w.complete ? null : `through ${longDay(w.last)} so far`,
    w.provisional ? "recent weeks are still being filed, so the trade-date lines can still move" : null,
  ].filter(Boolean);
  return (
    <section aria-labelledby="index-week-title">
      <SectionTitle
        kicker="The week's market sessions, by trade date"
        right={
          <TrackedLink href={INDEX_PATH} event="weekly_index_click" props={{ week: start }} className="ink-link inline-flex items-center gap-0.5 text-[13px]">
            The index <ChevronRight aria-hidden className="size-3.5" />
          </TrackedLink>
        }
      >
        <span id="index-week-title">Congress vs S&amp;P 500</span>
      </SectionTitle>
      <div className="tile grid grid-cols-3 gap-3 px-5 py-5 sm:px-6" data-index-week>
        {LINES.map((l) => (
          <div key={l.key} className="flex flex-col">
            <span className="text-[12px] text-muted-foreground sm:text-[13px]">
              <span className="sm:hidden">{l.short}</span>
              <span className="hidden sm:inline">{l.label}</span>
            </span>
            <span className={cn("tabular text-[24px] font-semibold leading-tight sm:text-[28px]", l.ink)}>{changeText(w[l.key])}</span>
          </div>
        ))}
      </div>
      <p className="mt-3 pl-1 text-[13px] leading-relaxed text-muted-foreground">
        Equal-weight indexes of the stocks in members&rsquo; counted trades, each held 90 trading days; the week&rsquo;s
        move is its last session against the one before it. From {longDay(basket.model.start_date)} to{" "}
        {longDay(w.last)}: bought {moveText(end.bought_trade)}, sold {moveText(end.sold_trade)}, S&amp;P 500{" "}
        {moveText(end.spy)}. The
        stocks&rsquo; move, not anyone&rsquo;s portfolio{notes.length ? `; ${notes.join("; ")}` : ""}.
      </p>
    </section>
  );
}
