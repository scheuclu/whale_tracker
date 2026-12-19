import { percent, reportTitle, yearState } from "@/lib/report";
import { CARD_SIZE, count, noun, renderPageCard, renderPlainCard } from "../../share-card";
import { loadYearReport } from "../load";

const YEAR = 2026;

export const alt = `FatCat Watch: ${reportTitle(YEAR)} — members, trades, the late-filing share and filings, as counts`;
export const size = CARD_SIZE;
export const contentType = "image/png";
export const revalidate = 3600;

/**
 * The year report's card. Counts and a share of counts only, as every card
 * (app/share-card.tsx): the disclosed range needs its "brackets, not
 * figures" caveat, which the page carries and a card has no room for.
 */
export default async function Image() {
  let load;
  try {
    load = await loadYearReport(YEAR);
  } catch {
    /* the plain card */
  }
  if (!load) return renderPlainCard(reportTitle(YEAR), "The year in figures, made to be cited");
  const { totals: t, late, members } = load.data;
  const open = yearState(YEAR, load.today) === "open";
  return renderPageCard({
    eyebrow: `Year in review · House and Senate · STOCK Act${open ? " · in progress" : ""}`,
    title: reportTitle(YEAR),
    subtitle: "What members of Congress disclosed buying and selling, counted by the day each report was filed. Every finding citable.",
    stats: [
      { value: count(members.members), label: noun(members.members, "member") },
      { value: count(t.trades), label: `${noun(t.trades, "trade")} disclosed` },
      { value: count(t.filings), label: noun(t.filings, "filing") },
      { value: percent(late.late_trades, late.measured_trades), label: "filed late" },
    ],
    footnote: "Late share is over trades with a measured delay · amounts are filed as ranges · not evidence of wrongdoing",
  });
}
