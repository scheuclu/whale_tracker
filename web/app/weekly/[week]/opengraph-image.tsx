import { weekLabel, weekName } from "@/lib/iso-week";
import { BUY, CARD_SIZE, SELL, count, noun, renderPageCard, renderPlainCard } from "../../share-card";
import { loadWeek } from "../load";

export const alt = "A FatCat Watch weekly recap: congressional stock-trade disclosures filed in one week, with member, trade and buy/sell counts";
export const size = CARD_SIZE;
export const contentType = "image/png";
export const revalidate = 3600;

/**
 * One week's card. Counts only, as every card (app/share-card.tsx): the
 * week's disclosed range needs its "brackets, not figures" caveat, which
 * the page carries and a card has no room for.
 */
export default async function Image({ params }: { params: Promise<{ week: string }> }) {
  const { week } = await params;
  let load;
  try {
    load = await loadWeek(week);
  } catch {
    /* the plain card */
  }
  if (!load || load.kind !== "ok") return renderPlainCard("This week in Congress trading");
  const t = load.recap.totals;
  const open = load.state === "open";
  return renderPageCard({
    eyebrow: `Weekly recap · ${weekName(load.week)}${open ? " · in progress" : ""}`,
    title: `Congress trading, ${weekLabel(load.week)}`,
    subtitle: "What members of Congress disclosed buying and selling, by the day each report was filed.",
    stats: [
      { value: count(t.members), label: noun(t.members, "member") },
      { value: count(t.trades), label: `${noun(t.trades, "trade")} disclosed` },
      { value: count(t.buys), label: noun(t.buys, "buy"), dot: BUY },
      { value: count(t.sells), label: noun(t.sells, "sell"), dot: SELL },
    ],
    footnote: `${count(t.filings)} STOCK Act ${noun(t.filings, "filing")} · by filing date · amounts are filed as ranges`,
  });
}
