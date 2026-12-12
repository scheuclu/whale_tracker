import { BASKET_BASE, levelExtent, longDay, moveText, provisionalStart, sparkPath } from "@/lib/basket";
import { getBasket } from "@/lib/basket-queries";
import { BUY, CARD_SIZE, DISPLAY, INK, KICKER, SELL, renderCard, renderPageCard } from "../../share-card";

/**
 * The card for `/rankings?view=index` (Congress vs S&P 500; a query-string
 * view, so its card lives under app/cards/). The three lines drawn small and
 * the three moves since the start, each named beside its colour. Moves of
 * an index of stocks, never a portfolio's return; no amount is on the card.
 */

export const alt =
  "Congress vs S&P 500 on FatCat Watch: an index of the stocks members of Congress bought and of the ones they sold, against the S&P 500";
export const size = CARD_SIZE;
export const contentType = "image/png";
export const revalidate = 3600;

const BENCH = "#7c7c80";
const AXIS = "#8e8e93";
const W = 1056;
const H = 140;

export default async function Image() {
  let basket;
  try {
    basket = await getBasket();
  } catch {
    basket = null;
  }
  if (!basket?.available) {
    return renderPageCard({
      eyebrow: "House and Senate · each stock held 90 trading days",
      title: "Congress vs S&P 500",
      subtitle: "An index of the stocks members of Congress bought, and of the ones they sold, against the S&P 500.",
      stats: [],
      footnote: "The stocks' move, not anyone's portfolio; not advice",
    });
  }
  const { days, model } = basket;
  const last = days[days.length - 1];
  const [lo, hi] = levelExtent(days, ["spy", "bought_trade", "sold_trade"]);
  const pad = (hi - lo) * 0.06 || 1;
  const yLo = lo - pad;
  const yHi = hi + pad;
  const box = { w: W, h: H };
  const cut = provisionalStart(days, model.provisional_after);
  const xAt = (i: number) => (i / (days.length - 1)) * W;
  const base = (1 - (BASKET_BASE - yLo) / (yHi - yLo)) * H;
  const line = (key: "spy" | "bought_trade" | "sold_trade", stroke: string, width: number) => {
    const values = days.map((d) => d[key]);
    const tail = key !== "spy" && cut > 0;
    return (
      <g fill="none" stroke={stroke} strokeWidth={width} strokeLinejoin="round" strokeLinecap="round">
        <path d={sparkPath(values, box, yLo, yHi, 0, tail ? cut : values.length - 1)} strokeDasharray={key === "spy" ? "8 6" : undefined} />
        {tail ? <path d={sparkPath(values, box, yLo, yHi, cut, values.length - 1)} opacity={0.45} /> : null}
      </g>
    );
  };

  return renderCard({
    body: (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", fontSize: 21, fontWeight: 600, color: KICKER }}>
          {`House and Senate · since ${longDay(model.start_date)} · each stock held 90 trading days`}
        </div>
        <div style={{ display: "flex", fontFamily: DISPLAY, fontSize: 62, lineHeight: 1.04, letterSpacing: "-0.03em", color: INK[1] }}>
          Congress vs S&amp;P 500
        </div>
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ marginTop: 8 }}>
          {cut > 0 ? <rect x={xAt(cut)} y={0} width={W - xAt(cut)} height={H} fill="rgba(118,118,128,0.10)" /> : null}
          <line x1={0} x2={W} y1={base} y2={base} stroke={AXIS} strokeWidth={1.5} opacity={0.6} />
          {line("spy", BENCH, 3)}
          {line("sold_trade", SELL, 4)}
          {line("bought_trade", BUY, 4.5)}
        </svg>
      </div>
    ),
    stats: [
      { value: moveText(last.bought_trade), label: "Stocks bought", dot: BUY },
      { value: moveText(last.sold_trade), label: "Stocks sold", dot: SELL },
      { value: moveText(last.spy), label: "S&P 500", dot: BENCH },
    ],
    footnote: "Equal-weight index of the stocks, from the trade date. Not a portfolio; no amounts; not advice",
  });
}
