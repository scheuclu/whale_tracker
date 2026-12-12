"use client";

import { useMemo, useRef, useState } from "react";
import { trackEvent } from "@/lib/analytics";
import {
  BASKET_BASE,
  longDay,
  monthTicks,
  moveText,
  spreadLabels,
  type BasketClock,
  type BasketDay,
  type BasketModel,
} from "@/lib/basket";
import { niceTicks } from "@/lib/price-overlay";
import { cn } from "@/lib/utils";

/**
 * Congress vs S&P 500 (CLAUDE.md, "Congress vs S&P 500"): three lines on one
 * axis, each rebased to 100 on the first session — the stocks members bought
 * (blue), the stocks they sold (orange) and SPY (mid grey, dashed). SVG, no
 * chart library; the levels are stored, this draws them.
 *
 * - Direction is in the words as well as the hue: the legend above the plot
 *   names each line and prints its value, and from `sm` each line ends in its
 *   own label. The legend doubles as the readout: it shows the session under
 *   the pointer (or the arrow keys), and the latest one otherwise.
 * - The clock switch swaps the two baskets between "from the trade date" and
 *   "from the disclosure"; the axis is fitted to both, so nothing jumps.
 * - On the trade clock the last 45 days are provisional (trades made then
 *   may not be filed yet): the lines fade there and the band says so.
 */

type Layout = { key: string; w: number; h: number; l: number; r: number; t: number; b: number; className: string; ends: boolean; every: number };

const LAYOUTS: Layout[] = [
  { key: "wide", w: 1040, h: 400, l: 46, r: 112, t: 18, b: 30, className: "hidden sm:block", ends: true, every: 1 },
  { key: "phone", w: 352, h: 280, l: 34, r: 10, t: 12, b: 26, className: "sm:hidden", ends: false, every: 2 },
];

const CLOCKS: { key: BasketClock; label: string; note: string }[] = [
  { key: "trade", label: "From the trade date", note: "each stock enters on the day it was traded" },
  { key: "disclosure", label: "From the disclosure", note: "each stock enters the day after the trade was made public" },
];

type Line = { key: "bought" | "sold" | "spy"; label: string; short: string; values: number[]; counts: number[] | null };

function path(values: number[], from: number, to: number, x: (i: number) => number, y: (v: number) => number): string {
  let d = "";
  for (let i = from; i <= to; i++) d += `${d ? "L" : "M"}${x(i).toFixed(1)} ${y(values[i]).toFixed(1)}`;
  return d;
}

const STROKE: Record<Line["key"], string> = { bought: "var(--viz-buy)", sold: "var(--viz-sell)", spy: "var(--viz-bench)" };
const INK: Record<Line["key"], string> = {
  bought: "text-[color:var(--viz-buy-text)]",
  sold: "text-[color:var(--viz-sell-text)]",
  spy: "text-ink-2",
};

export function IndexChart({
  days,
  model,
  who = "members of Congress",
}: {
  days: BasketDay[];
  model: BasketModel;
  /** Whose stocks, for the accessible description ("members of Congress", "corporate insiders"). */
  who?: string;
}) {
  const [clock, setClock] = useState<BasketClock>("trade");
  const [active, setActive] = useState<number | null>(null);
  const svgs = useRef<Record<string, SVGSVGElement | null>>({});
  const last = days.length - 1;
  const at = active ?? last;

  const lines: Line[] = useMemo(
    () => [
      { key: "bought", label: "Stocks bought", short: "Bought", values: days.map((d) => d[`bought_${clock}`]), counts: days.map((d) => d[`n_bought_${clock}`]) },
      { key: "sold", label: "Stocks sold", short: "Sold", values: days.map((d) => d[`sold_${clock}`]), counts: days.map((d) => d[`n_sold_${clock}`]) },
      { key: "spy", label: "S&P 500 (SPY)", short: "S&P 500", values: days.map((d) => d.spy), counts: null },
    ],
    [days, clock]
  );

  // One axis for both clocks, so switching moves the lines and not the scale.
  const [lo, hi, ticks] = useMemo(() => {
    let min = BASKET_BASE;
    let max = BASKET_BASE;
    for (const d of days)
      for (const v of [d.spy, d.bought_trade, d.sold_trade, d.bought_disclosure, d.sold_disclosure]) {
        if (v < min) min = v;
        if (v > max) max = v;
      }
    const pad = (max - min) * 0.06 || 1;
    const t = niceTicks(min - pad, max + pad, 5);
    return [Math.min(min - pad, t[0] ?? min), Math.max(max + pad, t[t.length - 1] ?? max), t] as const;
  }, [days]);

  // First session past the provisional date: only the trade clock has one.
  const provisional = clock === "trade" ? days.findIndex((d) => d.date > model.provisional_after) : -1;
  const dates = useMemo(() => days.map((d) => d.date), [days]);

  const pick = (key: string, clientX: number) => {
    const svg = svgs.current[key];
    const layout = LAYOUTS.find((l) => l.key === key)!;
    if (!svg) return;
    const box = svg.getBoundingClientRect();
    const vx = ((clientX - box.left) / box.width) * layout.w;
    const i = Math.round(((vx - layout.l) / (layout.w - layout.l - layout.r)) * last);
    setActive(Math.max(0, Math.min(last, i)));
  };

  const onKey = (e: React.KeyboardEvent) => {
    const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (e.key === "Escape") return setActive(null);
    if (!step) return;
    e.preventDefault();
    setActive(Math.max(0, Math.min(last, at + step * (e.shiftKey ? 5 : 1))));
  };

  const isProvisional = provisional >= 0 && at >= provisional;

  return (
    <div data-index-chart data-clock={clock}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div role="group" aria-label="When a stock enters the index" className="inline-flex rounded-control p-0.5 ring-1 ring-inset ring-border">
          {CLOCKS.map((c) => (
            <button
              key={c.key}
              type="button"
              aria-pressed={clock === c.key}
              onClick={() => {
                setClock(c.key);
                trackEvent("index_clock", { clock: c.key, who: who === "members of Congress" ? "congress" : "insiders" });
              }}
              className={cn(
                "rounded-chip px-2.5 py-1 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                clock === c.key ? "bg-foreground text-background" : "text-ink-2 hover:bg-secondary hover:text-foreground"
              )}
            >
              {c.label}
            </button>
          ))}
        </div>
        <span className="text-[13px] text-muted-foreground">{CLOCKS.find((c) => c.key === clock)!.note}</span>
      </div>

      {/* The legend is the readout: the session under the pointer, else the latest. */}
      <div className="mt-4 grid grid-cols-3 items-start gap-x-3 gap-y-3 sm:flex sm:flex-wrap sm:items-end sm:gap-x-7" aria-live="off">
        <div className="col-span-3 sm:min-w-[8.5rem]">
          <div className="text-[12px] text-muted-foreground">{active == null ? "Latest close" : isProvisional ? "Provisional" : "Close"}</div>
          <div className="tabular text-[15px] font-semibold" data-index-date>
            {longDay(days[at].date)}
          </div>
        </div>
        {lines.map((l) => (
          <div key={l.key} data-index-line={l.key}>
            <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
              <svg width="18" height="8" aria-hidden className="shrink-0">
                <line x1="1" x2="17" y1="4" y2="4" stroke={STROKE[l.key]} strokeWidth={l.key === "spy" ? 2 : 3} strokeLinecap="round" strokeDasharray={l.key === "spy" ? "4 3" : undefined} />
              </svg>
              <span className="sm:hidden">{l.short}</span>
              <span className="hidden sm:inline">{l.label}</span>
            </div>
            <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-2">
              <span className={cn("tabular text-[20px] font-semibold leading-tight", INK[l.key])}>{moveText(l.values[at])}</span>
              {l.counts ? (
                <span className="tabular text-[12px] text-muted-foreground" title="Decisions held in the basket on this session">
                  {l.counts[at].toLocaleString()} held
                </span>
              ) : null}
            </div>
          </div>
        ))}
      </div>

      {LAYOUTS.map((L) => {
        const plotW = L.w - L.l - L.r;
        const plotH = L.h - L.t - L.b;
        const x = (i: number) => L.l + (last ? (i / last) * plotW : 0);
        const y = (v: number) => L.t + (1 - (v - lo) / (hi - lo)) * plotH;
        const ends = L.ends ? spreadLabels(lines.map((l) => y(l.values[last])), 30, L.t + 12, L.t + plotH - 4) : [];
        return (
          <svg
            key={L.key}
            ref={(el) => {
              svgs.current[L.key] = el;
            }}
            viewBox={`0 0 ${L.w} ${L.h}`}
            className={cn("mt-3 w-full touch-pan-y select-none rounded-[10px] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring", L.className)}
            role="img"
            tabIndex={0}
            aria-label={`Index of the stocks ${who} bought and sold against the S&P 500, ${longDay(days[0].date)} to ${longDay(days[last].date)}, all starting at 100. Stocks bought: ${moveText(lines[0].values[last])}. Stocks sold: ${moveText(lines[1].values[last])}. S&P 500: ${moveText(lines[2].values[last])}. Arrow keys step through the sessions.`}
            onPointerMove={(e) => pick(L.key, e.clientX)}
            onPointerDown={(e) => pick(L.key, e.clientX)}
            onPointerLeave={(e) => {
              if (e.pointerType === "mouse") setActive(null);
            }}
            onKeyDown={onKey}
            onBlur={() => setActive(null)}
          >
            {provisional >= 0 ? (
              <g>
                <rect x={x(provisional)} y={L.t} width={x(last) - x(provisional)} height={plotH} fill="var(--viz-track)" opacity={0.6} />
                <line x1={x(provisional)} x2={x(provisional)} y1={L.t} y2={L.t + plotH} stroke="var(--viz-axis)" strokeWidth={1} strokeDasharray="2 3" />
                <text x={x(provisional) - 6} y={L.t + 11} textAnchor="end" fontSize={L.ends ? 12 : 10.5} fill="var(--viz-axis)">
                  {L.ends ? "Provisional: trades from these weeks are still being filed →" : "Provisional →"}
                </text>
              </g>
            ) : null}
            {ticks.map((t) => (
              <g key={t}>
                <line
                  x1={L.l}
                  x2={L.l + plotW}
                  y1={y(t)}
                  y2={y(t)}
                  stroke={t === BASKET_BASE ? "var(--viz-axis)" : "var(--viz-grid)"}
                  strokeWidth={1}
                />
                <text x={L.l - 8} y={y(t) + 4} textAnchor="end" fontSize={L.ends ? 12 : 11} fill="var(--viz-axis)" className="tabular">
                  {t}
                </text>
              </g>
            ))}
            {monthTicks(dates, L.every).map((m) => (
              <text key={m.index} x={x(m.index)} y={L.h - 8} fontSize={L.ends ? 12 : 11} fill="var(--viz-axis)" textAnchor="middle">
                {m.label}
              </text>
            ))}
            {[...lines].reverse().map((l) => {
              const width = l.key === "spy" ? 1.75 : l.key === "bought" ? 2.5 : 2.25;
              const dash = l.key === "spy" ? "5 4" : undefined;
              const cut = l.key !== "spy" && provisional > 0 ? provisional : -1;
              return (
                <g key={l.key} fill="none" stroke={STROKE[l.key]} strokeWidth={width} strokeLinejoin="round" strokeLinecap="round">
                  <path d={path(l.values, 0, cut > 0 ? cut : last, x, y)} strokeDasharray={dash} />
                  {cut > 0 ? <path d={path(l.values, cut, last, x, y)} opacity={0.45} /> : null}
                </g>
              );
            })}
            {L.ends
              ? lines.map((l, k) => (
                  <g key={l.key}>
                    <line x1={x(last) + 4} x2={x(last) + 12} y1={y(l.values[last])} y2={ends[k] - 4} stroke="var(--viz-grid)" strokeWidth={1} />
                    <text x={x(last) + 16} y={ends[k]} fontSize={13} fontWeight={600} fill="currentColor" className={INK[l.key]}>
                      {l.short}
                    </text>
                    <text x={x(last) + 16} y={ends[k] + 14} fontSize={12} fill="var(--viz-axis)" className="tabular">
                      {l.values[last].toFixed(1)}
                    </text>
                  </g>
                ))
              : null}
            {active != null ? (
              <g>
                <line x1={x(at)} x2={x(at)} y1={L.t} y2={L.t + plotH} stroke="var(--viz-axis)" strokeWidth={1} />
                {lines.map((l) => (
                  <circle key={l.key} cx={x(at)} cy={y(l.values[at])} r={4} fill={STROKE[l.key]} stroke="var(--card)" strokeWidth={2} />
                ))}
              </g>
            ) : null}
          </svg>
        );
      })}
    </div>
  );
}
