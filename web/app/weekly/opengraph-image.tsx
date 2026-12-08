import { todayIso } from "@/lib/feed";
import { weekLabel, weekState } from "@/lib/iso-week";
import { getWeeklyArchive } from "@/lib/weekly-queries";
import { CARD_SIZE, count, noun, renderPageCard, type CardStat } from "../share-card";

export const alt = "The FatCat Watch weekly recap: one page per week of congressional stock-trade disclosures";
export const size = CARD_SIZE;
export const contentType = "image/png";
export const revalidate = 3600;

/** The archive's card: how many weeks, and the latest closed week's counts. */
export default async function Image() {
  const stats: CardStat[] = [];
  let subtitle = "Who filed, what they bought and sold, and how long the paperwork took. One permanent page per week.";
  try {
    const today = todayIso();
    const weeks = await getWeeklyArchive(today);
    const latest = weeks.find((w) => weekState(w.week, today) !== "open");
    stats.push({ value: count(weeks.length), label: noun(weeks.length, "weekly recap") });
    if (latest) {
      subtitle = `Latest: ${weekLabel(latest.week)}. Who filed, what they bought and sold, and how long the paperwork took.`;
      stats.push(
        { value: count(latest.members), label: `${noun(latest.members, "member")}, latest week` },
        { value: count(latest.trades), label: `${noun(latest.trades, "trade")}, latest week` }
      );
    }
  } catch {
    /* the card keeps its headline */
  }
  return renderPageCard({
    eyebrow: "Weekly recap",
    title: "This week in Congress trading",
    subtitle,
    stats,
    footnote: "By filing date · amounts are filed as ranges",
  });
}
