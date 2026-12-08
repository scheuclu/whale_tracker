import { ChevronRight } from "lucide-react";
import { getInsiderTrackLeaderboard } from "@/lib/insider-track-queries";
import { STOCK_ACT_DEADLINE_DAYS, getLateTotals, getPoliticianTotals } from "@/lib/queries";
import { TRACK_BENCHMARK, getTrackLeaderboard, points, type TrackLeaderboard, type TrackScoreRow } from "@/lib/track-queries";
import { memberHref } from "@/lib/format";
import { plural } from "@/lib/site";
import { cn } from "@/lib/utils";
import { MemberAvatar } from "./avatar";
import { LIST_FOOT_LINK, ROW_LINK } from "./grouped-list";
import { Quiet } from "./page-header";
import { intervalText } from "./track-ui";
import { RankFollow } from "./home-track-actions";
import { TrackedLink } from "./tracked-link";
import { PartyBadge } from "./ui";

/*
 * The landing page's hook: a live glimpse of the track record (`/rankings`),
 * read from the tables the pipeline derives (lib/track-queries.ts) and never
 * recomputed here. Each member is one row on one axis, zero = the S&P 500,
 * with both clocks drawn as two marks: a filled dot from the trade, a hollow
 * ring from the disclosure. The band is the trade clock's 90% interval.
 *
 * A score is not a direction, so nothing here has a hue (blue and orange
 * mean bought and sold): ink marks, the neutral `--viz-seq` band, a hairline
 * axis — the roles `IntervalBar` (track-ui.tsx) uses. The clocks differ by
 * shape and are named in words beside every figure.
 */

/** Rows shown in the glimpse: the top of the table, never a re-ranking. */
const GLIMPSE = 5;
/** The horizon the glimpse shows: the ranking's default. */
const HORIZON = 90;
/** The analytics event every hook link records (`target`, `from`, `rank`). */
export const HOOK_EVENT = "home_hook_click";

/** Half the axis, in points: a round step past the largest mark or interval end. */
function axisHalf(values: (number | null | undefined)[]): number {
  const max = Math.max(0.01, ...values.map((v) => Math.abs(v ?? 0)));
  return Math.ceil((max * 100) / 5) * 5;
}

/** The two clocks' marks: the legend and every figure carry the same shape as the plot. */
export function ClockMark({ clock, className }: { clock: "trade" | "disclosure"; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        clock === "trade" ? "bg-foreground" : "border-[1.5px] border-foreground bg-transparent",
        className
      )}
    />
  );
}

/**
 * One row's plot: the trade clock's 90% interval as a band, the trade-clock
 * score as a filled dot and the disclosure-clock score as a ring, on a
 * symmetric axis whose centre is the S&P 500. `half` is in points.
 */
function TwoClockPlot({
  trade,
  disclosure,
  lo,
  hi,
  half,
  label,
  index,
}: {
  trade: number;
  disclosure: number | null;
  lo: number | null;
  hi: number | null;
  half: number;
  label: string;
  index: number;
}) {
  const at = (v: number) => Math.max(0, Math.min(100, 50 + ((v * 100) / half) * 50));
  const style = { "--viz-i": index } as React.CSSProperties;
  return (
    <div role="img" aria-label={label} title={label} className="relative h-5 w-full min-w-24" style={style}>
      <div className="apple-inset-well absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 rounded-full" />
      <div className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2" style={{ background: "var(--viz-axis)", opacity: 0.8 }} />
      {lo != null && hi != null ? (
        <div
          className="viz-grow-x absolute top-1/2 h-2 -translate-y-1/2 rounded-full"
          style={{
            left: `${at(lo)}%`,
            width: `${Math.max(at(hi) - at(lo), 1.5)}%`,
            background: "color-mix(in oklab, var(--viz-seq) 50%, transparent)",
          }}
        />
      ) : null}
      {disclosure != null ? (
        <div
          className="viz-fade absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
          style={{
            left: `${at(disclosure)}%`,
            border: "2px solid var(--foreground)",
            background: "var(--card-solid)",
          }}
        />
      ) : null}
      <div
        className="viz-fade absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
        style={{
          left: `${at(trade)}%`,
          background: "var(--foreground)",
          boxShadow: "0 0 0 2px var(--card-solid), 0 1px 3px rgba(0,0,0,0.22)",
        }}
      />
    </div>
  );
}

/** "+7.0" with its clock's mark and a small "pts". */
function Figure({ clock, value, strong }: { clock: "trade" | "disclosure"; value: number | null; strong?: boolean }) {
  return (
    <span
      className={cn(
        "tabular inline-flex items-center justify-end gap-1.5 whitespace-nowrap",
        strong ? "text-[15px] font-semibold text-foreground" : "text-[14px] text-ink-2"
      )}
    >
      <ClockMark clock={clock} />
      {/* One run of text, so the unit sits on the figure's baseline. */}
      <span>
        {points(value)}
        <span className="ml-1 text-[0.75em] font-normal text-muted-foreground">pts</span>
      </span>
    </span>
  );
}

/*
 * Columns. On a phone and a narrow tablet: the member and the row's alert
 * action on the first line, the plot under the name with the two figures
 * stacked beside it (after the trade, then after disclosure). From `md`,
 * one line: rank · member · plot · after the trade · after disclosure ·
 * action.
 */
const GRID =
  "grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-x-3 md:grid-cols-[1.25rem_minmax(0,13rem)_minmax(0,1fr)_6rem_6.5rem_6.75rem] md:gap-x-4";
const MEMBER_CELL = "col-start-2 row-start-1";
const ACTION_CELL = "col-start-3 row-start-1 justify-self-end md:col-start-6";
const PLOT_CELL = "col-start-2 row-start-2 row-span-2 mt-2 md:col-start-3 md:row-start-1 md:row-span-1 md:mt-0";
const TRADE_CELL = "col-start-3 row-start-2 mt-2 text-right md:col-start-4 md:row-start-1 md:mt-0";
const DISCLOSURE_CELL = "col-start-3 row-start-3 text-right md:col-start-5 md:row-start-1";

function rowLabel(r: TrackScoreRow): string {
  return (
    `${r.member_name}: the stocks traded moved ${points(r.trade.score)} points against the ${TRACK_BENCHMARK} over ` +
    `${HORIZON} trading days after the trade (90% interval ${intervalText(r.trade.lo, r.trade.hi)}), ` +
    `${points(r.disclosure.score)} after disclosure; ${plural(r.n, "decision")} over ${plural(r.filings, "filing")}. ` +
    "Shrunk toward zero for small samples."
  );
}

/**
 * The glimpse itself: the top of the ranking at the default horizon, both
 * clocks, the base rate for context, and the caveats in one short caption.
 * On the front page it answers "whom should I follow?": every ranked row
 * carries its own way to an alert (`RankFollow`), so the ranking leads to
 * one. It is the reason to care whom you follow, never advice.
 */
export async function TrackGlimpse() {
  let board: TrackLeaderboard | null = null;
  try {
    board = await getTrackLeaderboard(HORIZON);
  } catch {
    board = null;
  }
  const model = board?.model.trade ?? null;
  const disclosureModel = board?.model.disclosure ?? null;
  const rows = board?.available && model ? board.ranked.slice(0, GLIMPSE) : [];

  if (!board || !rows.length || !model) {
    return (
      <div className="tile px-6 py-8 text-center">
        <Quiet>
          The track record is being computed: the pipeline measures every member&rsquo;s trades against the S&amp;P 500
          after each run.
        </Quiet>
      </div>
    );
  }

  const half = axisHalf([
    ...rows.flatMap((r) => [r.trade.lo, r.trade.hi, r.trade.score, r.disclosure.score]),
    model.mean,
    disclosureModel?.mean,
  ]);

  return (
    <section aria-labelledby="track-glimpse-title" className="text-left" data-track-glimpse>
      <div className="mb-3.5 sm:mb-4">
        <p className="apple-section-kicker mb-1.5">Track record</p>
        <h2 id="track-glimpse-title" className="font-display text-[24px] font-bold leading-[1.12] tracking-[-0.025em] text-foreground sm:text-[28px]">
          Pick who to follow
        </h2>
        <p className="mt-2 max-w-[62ch] text-[14px] leading-relaxed text-muted-foreground">
          Members whose stock trades were followed by the biggest moves against the S&amp;P 500, measured from the
          trade and again from the day it was disclosed. Follow any of them and you get an email when they file.
        </p>
      </div>
    <div className="tile">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2 px-4 pt-4 sm:px-6 sm:pt-5">
        <p className="text-[13px] font-medium text-ink-2">
          Top {rows.length} of {plural(model.ranked, "member")} ranked · {HORIZON} trading days · against the S&amp;P 500
        </p>
        {/* The legend in words, on a phone; from `md` the column heads carry it. */}
        <p className="flex items-center gap-4 text-[12px] text-ink-2 md:hidden">
          <span className="inline-flex items-center gap-1.5">
            <ClockMark clock="trade" /> After the trade
          </span>
          <span className="inline-flex items-center gap-1.5">
            <ClockMark clock="disclosure" /> After disclosure
          </span>
        </p>
      </div>

      <div className={`${GRID} mt-4 hidden border-b border-border px-6 pb-2 text-[12px] font-medium text-muted-foreground md:grid`} aria-hidden>
        <span />
        <span>Member</span>
        <span className="relative flex justify-between text-[11px] font-normal">
          <span className="tabular">−{half}</span>
          <span className="absolute left-1/2 -translate-x-1/2">S&amp;P 500</span>
          <span className="tabular">+{half} pts</span>
        </span>
        <span className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap text-right" title="From the first close on or after the trade date">
          <ClockMark clock="trade" /> After the trade
        </span>
        <span className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap text-right" title="From the first close after the filing date: the earliest anyone else could have copied the trade">
          <ClockMark clock="disclosure" /> After disclosure
        </span>
        <span className="text-right">Alerts</span>
      </div>

      <ol className="mt-3 md:mt-0">
        {rows.map((r, i) => (
          <li key={r.member_name} className={`${GRID} border-b border-border px-4 py-3 last:border-b-0 sm:px-6`} data-track-glimpse-row={r.rank ?? undefined}>
            <span className="tabular col-start-1 row-start-1 text-[13px] font-medium text-muted-foreground">{r.rank}</span>
            <span className={`${MEMBER_CELL} flex min-w-0 items-center gap-2.5`}>
              <MemberAvatar name={r.member_name} bioguideId={r.bioguide_id} size="sm" />
              <TrackedLink
                href={memberHref(r.member_name, r.bioguide_id)}
                event={HOOK_EVENT}
                props={{ target: "member", from: "glimpse", rank: r.rank ?? 0 }}
                className={`${ROW_LINK} min-w-0 truncate text-[14px]`}
                title={r.member_name}
              >
                {r.member_name}
              </TrackedLink>
              <PartyBadge party={r.party} />
            </span>
            {r.bioguide_id ? (
              <span className={ACTION_CELL}>
                <RankFollow bioguideId={r.bioguide_id} name={r.member_name} rank={r.rank ?? i + 1} />
              </span>
            ) : null}
            <div className={PLOT_CELL}>
              <TwoClockPlot
                trade={r.trade.score}
                disclosure={r.disclosure.score}
                lo={r.trade.lo}
                hi={r.trade.hi}
                half={half}
                label={rowLabel(r)}
                index={i}
              />
            </div>
            <span className={TRADE_CELL}>
              <Figure clock="trade" value={r.trade.score} strong />
            </span>
            <span className={DISCLOSURE_CELL}>
              <Figure clock="disclosure" value={r.disclosure.score} />
            </span>
          </li>
        ))}
      </ol>

      {/* The base rate: every measured decision, unshrunk, on the same axis. */}
      <div className={`${GRID} bg-fill/40 px-4 py-3 sm:px-6`}>
        <span className="col-start-1 row-start-1" />
        <span className={`${MEMBER_CELL} min-w-0 text-[13px] leading-snug text-ink-2`}>
          All members
          <span className="block text-[12px] text-muted-foreground">
            average of {model.decisions.toLocaleString("en-US")} decisions
          </span>
        </span>
        <div className={PLOT_CELL}>
          <TwoClockPlot
            trade={model.mean ?? 0}
            disclosure={disclosureModel?.mean ?? null}
            lo={null}
            hi={null}
            half={half}
            label={`Every measured decision of every member, averaged without shrinkage: ${points(model.mean)} points after the trade, ${points(disclosureModel?.mean ?? null)} after disclosure.`}
            index={rows.length}
          />
        </div>
        <span className={TRADE_CELL}>
          <Figure clock="trade" value={model.mean} />
        </span>
        <span className={DISCLOSURE_CELL}>
          <Figure clock="disclosure" value={disclosureModel?.mean ?? null} />
        </span>
      </div>

      <div className="border-t border-border px-4 py-4 sm:px-6">
        <p className="max-w-[72ch] text-[12.5px] leading-relaxed text-muted-foreground">
          How far each stock moved beyond the S&amp;P 500 over the {HORIZON} trading days after the trade, and after the
          day it was disclosed, read the way the trade pointed: a sale followed by a fall counts. Small samples are
          pulled toward zero, and where the grey band (a 90% interval) crosses the line, the record can&rsquo;t be told
          from no edge at all. A stock&rsquo;s move, not anyone&rsquo;s profit; not advice, and not evidence of
          wrongdoing.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <TrackedLink href="/rankings" event={HOOK_EVENT} props={{ target: "rankings", from: "glimpse" }} className={LIST_FOOT_LINK}>
            All {plural(model.ranked, "ranked member")}
            <ChevronRight aria-hidden className="size-3.5" strokeWidth={2.25} />
          </TrackedLink>
          <TrackedLink
            href="/methodology#track-record"
            event={HOOK_EVENT}
            props={{ target: "methodology", from: "glimpse" }}
            className={LIST_FOOT_LINK}
          >
            How it&rsquo;s measured
            <ChevronRight aria-hidden className="size-3.5" strokeWidth={2.25} />
          </TrackedLink>
        </div>
      </div>
    </div>
    </section>
  );
}

/** "27%": the late view's own rounding (app/rankings/late-view.tsx), one decimal under 10%. */
function share(n: number, of: number): string {
  if (!of) return "—";
  const pct = (n / of) * 100;
  return `${pct > 0 && pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

const COMPANION =
  "tile lift group flex flex-col px-6 py-6 text-left transition-colors sm:px-7 sm:py-7 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground";

/**
 * The track record's companions, each a door of its own: the late filers
 * (counts only: a reporting fact, not an allegation, and no names on the
 * landing page; the same measured denominators as /rankings?view=late, so
 * transcribed dates stay out), the insiders' track record, which is ranked
 * on its own and never mixed with the members', and the weekly recap.
 */
export async function RankingCompanions() {
  const [late, totals, insider] = await Promise.all([
    getLateTotals().catch(() => null),
    getPoliticianTotals().catch(() => null),
    // The longest horizon with anyone ranked: the insiders' Form 4 history is young.
    (async () => {
      for (const h of [90, 30] as const) {
        const board = await getInsiderTrackLeaderboard(h).catch(() => null);
        if (board?.available && board.model.trade?.ranked) return { horizon: h, ranked: board.model.trade.ranked };
      }
      return null;
    })(),
  ]);
  const tiles = [];
  if (late && late.late_trades > 0 && totals) {
    tiles.push(
      <TrackedLink
        key="late"
        href="/rankings?view=late"
        event={HOOK_EVENT}
        props={{ target: "late", from: "companion" }}
        className={COMPANION}
      >
        <span className="kicker">Late filers</span>
        <span className="display tabular mt-2 text-[40px] leading-none tracking-[-0.03em] text-foreground sm:text-[48px]">
          {late.late_trades.toLocaleString("en-US")}
        </span>
        <span className="mt-2 text-[15px] leading-snug text-ink-2">
          trades disclosed after the {STOCK_ACT_DEADLINE_DAYS}-day deadline: {share(late.late_trades, late.measured_trades)}{" "}
          of the {late.measured_trades.toLocaleString("en-US")} with a measured delay, from {totals.members_late} of{" "}
          {late.members_measured} members.
        </span>
        <span className="mt-1 text-[13px] text-muted-foreground">A reporting fact, not an allegation.</span>
        <span className="mt-auto inline-flex items-center gap-1 pt-4 text-[14px] font-medium text-foreground">
          Who files late
          <ChevronRight aria-hidden className="size-4 transition-transform group-hover:translate-x-0.5" strokeWidth={2.25} />
        </span>
      </TrackedLink>
    );
  }
  if (insider) {
    tiles.push(
      <TrackedLink
        key="insiders"
        href={insider.horizon === 90 ? "/rankings?view=insiders" : `/rankings?view=insiders&h=${insider.horizon}`}
        event={HOOK_EVENT}
        props={{ target: "insiders", from: "companion" }}
        className={COMPANION}
      >
        <span className="kicker">Corporate insiders</span>
        <span className="display tabular mt-2 text-[40px] leading-none tracking-[-0.03em] text-foreground sm:text-[48px]">
          {insider.ranked.toLocaleString("en-US")}
        </span>
        <span className="mt-2 text-[15px] leading-snug text-ink-2">
          {insider.ranked === 1 ? "insider" : "insiders"} ranked the same way on SEC Form 4 trades in their own
          company&rsquo;s stock, over {insider.horizon} trading days so far.
        </span>
        <span className="mt-1 text-[13px] text-muted-foreground">A ranking of its own, never mixed with Congress.</span>
        <span className="mt-auto inline-flex items-center gap-1 pt-4 text-[14px] font-medium text-foreground">
          Insider track record
          <ChevronRight aria-hidden className="size-4 transition-transform group-hover:translate-x-0.5" strokeWidth={2.25} />
        </span>
      </TrackedLink>
    );
  }
  tiles.push(
    <TrackedLink
      key="weekly"
      href="/weekly"
      event={HOOK_EVENT}
      props={{ target: "weekly", from: "companion" }}
      className={COMPANION}
    >
      <span className="kicker">Weekly recap</span>
      <span className="display mt-2 text-[28px] leading-[1.1] tracking-[-0.025em] text-foreground sm:text-[32px]">
        The week, on one page
      </span>
      <span className="mt-2 text-[15px] leading-snug text-ink-2">
        Who in Congress filed, what they bought and sold, and how long the paperwork took: one permanent page a week.
      </span>
      <span className="mt-auto inline-flex items-center gap-1 pt-4 text-[14px] font-medium text-foreground">
        This week&rsquo;s recap
        <ChevronRight aria-hidden className="size-4 transition-transform group-hover:translate-x-0.5" strokeWidth={2.25} />
      </span>
    </TrackedLink>
  );
  return (
    <section
      aria-label="More rankings"
      className={cn("grid gap-4", tiles.length === 2 && "sm:grid-cols-2", tiles.length >= 3 && "md:grid-cols-3")}
    >
      {tiles}
    </section>
  );
}
