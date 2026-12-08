import { ImageResponse } from "next/og";
import { getLateTotals, getPipeline } from "@/lib/queries";
import { getTrackLeaderboard } from "@/lib/track-queries";
import { HOOK_HEADLINE } from "@/lib/home-hook";
import { CARD_HEADERS, CardMasthead, DISPLAY, INK, KICKER, PAPER, Stat, TILE, cardFontsOrDefault, count, noun, type CardStat } from "./share-card";

export const alt =
  "FatCat Watch — members of Congress ranked by how the stocks they traded moved against the S&P 500 afterwards, from the trade date and from the disclosure";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
// Live counts, re-rendered at most hourly: link previews are cached by the
// sites that fetch them anyway, and the pipeline itself runs every few hours.
export const revalidate = 3600;

/**
 * Counts only — never an amount, and no member named: a congressional total
 * is a range and a score needs its interval, and a card has room for
 * neither caveat; a count needs none. The hook is the landing page's own
 * headline (lib/home-hook.ts); the counts are the ranking's size and the
 * late-filer count, the two things the site measures that others do not.
 */
async function headlines(): Promise<{ stats: CardStat[]; synced: string | null }> {
  const stats: CardStat[] = [];
  let synced: string | null = null;
  try {
    const board = await getTrackLeaderboard(90);
    const t = board.model.trade;
    if (board.available && t?.ranked) {
      stats.push(
        { value: count(t.ranked), label: `${noun(t.ranked, "member")} ranked` },
        { value: count(t.decisions), label: `${noun(t.decisions, "decision")} measured` }
      );
    }
  } catch {
    /* a database from before the track record */
  }
  try {
    const late = await getLateTotals();
    if (late.late_trades) stats.push({ value: count(late.late_trades), label: `${noun(late.late_trades, "trade")} filed late` });
  } catch {
    /* no database at render time */
  }
  try {
    const p = await getPipeline();
    // Without a track record yet, the card falls back to what the data holds.
    if (!stats.length) {
      stats.push(
        { value: count(p.totals.transactions), label: "congressional trades" },
        { value: count(p.totals.members), label: "members trading" }
      );
    }
    const t = p.lastUpdated ? Date.parse(p.lastUpdated.replace(" ", "T")) : NaN;
    if (!Number.isNaN(t)) {
      synced = new Date(t).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      });
    }
  } catch {
    /* no database at render time: the card keeps its headline */
  }
  return { stats, synced };
}

export async function renderShareCard() {
  const { stats, synced } = await headlines();
  // The site's v3 canvas (globals.css): the app icon, the landing page's
  // two-sentence headline (the second in the secondary grey), the counts in
  // a white tile. No glow, no chart.
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          padding: "48px 72px 52px",
          backgroundColor: PAPER,
          color: INK[1],
          fontFamily: "Inter",
          fontSize: 28,
        }}
      >
        <CardMasthead
          right={
            synced ? <div style={{ display: "flex", fontSize: 21, color: INK[3] }}>Updated {synced}</div> : null
          }
        />

        <div style={{ display: "flex", flexDirection: "column", marginTop: "auto", gap: 14 }}>
          <div style={{ display: "flex", fontSize: 21, fontWeight: 600, color: KICKER }}>
            Track record · House and Senate
          </div>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              fontFamily: DISPLAY,
              fontSize: 72,
              lineHeight: 1.04,
              letterSpacing: "-0.035em",
            }}
          >
            <div style={{ display: "flex" }}>{HOOK_HEADLINE[0]}</div>
            <div style={{ display: "flex", color: INK[3] }}>{HOOK_HEADLINE[1]}</div>
          </div>
          <div style={{ display: "flex", fontSize: 25, lineHeight: 1.4, color: INK[2], maxWidth: 1040 }}>
            Members ranked by how the stocks they traded moved against the S&amp;P 500, from the trade and from the
            disclosure. Not advice.
          </div>
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            marginTop: 30,
            padding: "24px 32px",
            borderRadius: 28,
            backgroundColor: TILE,
          }}
        >
          {stats.length ? (
            stats.map((s, i) => <Stat key={s.label} {...s} first={i === 0} />)
          ) : (
            <div style={{ display: "flex", fontSize: 24, color: INK[2] }}>US House · US Senate · SEC EDGAR</div>
          )}
        </div>
      </div>
    ),
    { ...size, headers: CARD_HEADERS, fonts: await cardFontsOrDefault() }
  );
}

export default function Image() {
  return renderShareCard();
}
