import { ChevronRight } from "lucide-react";
import { BASKET_BASE, levelExtent, longDay, moveText, provisionalStart, sparkPath } from "@/lib/basket";
import { getBasket } from "@/lib/basket-queries";
import { cn } from "@/lib/utils";
import { HOOK_EVENT } from "./home-track";
import { INDEX_PATH } from "./rankings/index-view";
import { TrackedLink } from "./tracked-link";

/*
 * The landing page's door to Congress vs S&P 500 (`/rankings?view=index`):
 * the three lines in small, the three moves in words, one link. Read from
 * the stored levels (lib/basket-queries.ts) and never recomputed. Shown only
 * once the line exists: the index page says "being computed", the home page
 * says nothing rather than show an empty tile.
 *
 * Bought is blue and sold orange, as everywhere; each figure carries its
 * name, so the hue is never the only label. The trade clock only: the page
 * has the switch.
 */

const W = 560;
const H = 200;
const PAD = { t: 10, r: 6, b: 10, l: 6 };

const LINES = [
  { key: "bought_trade", label: "Stocks bought", short: "Bought", stroke: "var(--viz-buy)", ink: "text-[color:var(--viz-buy-text)]", width: 2.5 },
  { key: "sold_trade", label: "Stocks sold", short: "Sold", stroke: "var(--viz-sell)", ink: "text-[color:var(--viz-sell-text)]", width: 2.25 },
  { key: "spy", label: "S&P 500", short: "S&P 500", stroke: "var(--viz-bench)", ink: "text-foreground", width: 1.75 },
] as const;

export async function IndexGlimpse() {
  const basket = await getBasket().catch(() => null);
  if (!basket?.available) return null;
  const { days, model } = basket;
  const last = days[days.length - 1];
  const [lo, hi] = levelExtent(days, ["spy", "bought_trade", "sold_trade"]);
  const pad = (hi - lo) * 0.06 || 1;
  const box = { x: PAD.l, y: PAD.t, w: W - PAD.l - PAD.r, h: H - PAD.t - PAD.b };
  const yLo = lo - pad;
  const yHi = hi + pad;
  const cut = provisionalStart(days, model.provisional_after);
  const xAt = (i: number) => box.x + (i / (days.length - 1)) * box.w;
  const base = box.y + (1 - (BASKET_BASE - yLo) / (yHi - yLo)) * box.h;

  return (
    <TrackedLink
      href={INDEX_PATH}
      event={HOOK_EVENT}
      props={{ target: "index", from: "home" }}
      className="tile lift group grid items-center gap-6 px-6 py-6 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground sm:px-7 sm:py-7 md:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] md:gap-8"
      data-index-glimpse
    >
      <span className="flex flex-col">
        <span className="kicker">Congress vs S&amp;P 500</span>
        <span className="display mt-2 text-[28px] leading-[1.1] tracking-[-0.025em] text-foreground sm:text-[32px]">
          What they bought and sold, against the market
        </span>
        <span className="mt-2 text-[15px] leading-snug text-ink-2">
          An index of the stocks members of Congress bought, and of the ones they sold, each held 90 trading days,
          since {longDay(model.start_date)}.
        </span>
        <span className="mt-4 grid grid-cols-3 gap-3">
          {LINES.map((l) => (
            <span key={l.key} className="flex flex-col">
              <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                <svg width="16" height="8" aria-hidden className="shrink-0">
                  <line
                    x1="1"
                    x2="15"
                    y1="4"
                    y2="4"
                    stroke={l.stroke}
                    strokeWidth={l.key === "spy" ? 2 : 3}
                    strokeLinecap="round"
                    strokeDasharray={l.key === "spy" ? "4 3" : undefined}
                  />
                </svg>
                <span className="sm:hidden">{l.short}</span>
                <span className="hidden sm:inline">{l.label}</span>
              </span>
              <span className={cn("tabular text-[22px] font-semibold leading-tight", l.ink)}>{moveText(last[l.key])}</span>
            </span>
          ))}
        </span>
        <span className="mt-3 text-[13px] text-muted-foreground">The stocks&rsquo; move, not anyone&rsquo;s portfolio.</span>
      </span>
      <span className="flex flex-col">
        <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" aria-hidden>
          {cut > 0 ? <rect x={xAt(cut)} y={box.y} width={xAt(days.length - 1) - xAt(cut)} height={box.h} fill="var(--viz-track)" opacity={0.6} /> : null}
          <line x1={box.x} x2={box.x + box.w} y1={base} y2={base} stroke="var(--viz-axis)" strokeWidth={1} opacity={0.6} />
          {[...LINES].reverse().map((l) => {
            const values = days.map((d) => d[l.key]);
            const tail = l.key !== "spy" && cut > 0;
            return (
              <g key={l.key} fill="none" stroke={l.stroke} strokeWidth={l.width} strokeLinejoin="round" strokeLinecap="round">
                <path d={sparkPath(values, box, yLo, yHi, 0, tail ? cut : values.length - 1)} strokeDasharray={l.key === "spy" ? "5 4" : undefined} />
                {tail ? <path d={sparkPath(values, box, yLo, yHi, cut, values.length - 1)} opacity={0.45} /> : null}
              </g>
            );
          })}
        </svg>
        <span className="mt-1 flex justify-between gap-3 whitespace-nowrap text-[12px] text-muted-foreground">
          <span>{longDay(model.start_date)} = 100</span>
          {cut > 0 ? (
            <span>
              Shaded: <span className="hidden sm:inline">recent weeks, </span>still being filed
            </span>
          ) : (
            <span>{longDay(model.through)}</span>
          )}
        </span>
      </span>
      {/* Last in the DOM and across both columns: on a phone it follows the chart. */}
      <span className="inline-flex items-center gap-1 text-[14px] font-medium text-foreground md:col-span-2 md:-mt-2">
        See the index
        <ChevronRight aria-hidden className="size-4 transition-transform group-hover:translate-x-0.5" strokeWidth={2.25} />
      </span>
    </TrackedLink>
  );
}
