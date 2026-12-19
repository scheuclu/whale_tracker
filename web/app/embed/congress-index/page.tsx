import type { Metadata } from "next";
import { getBasket, type Basket } from "@/lib/basket-queries";
import { longDay } from "@/lib/basket";
import { CONGRESS_INDEX_EMBED } from "@/lib/embed";
import { QUOTING_RULES } from "@/lib/methodology";
import { clip, pageMetadata } from "@/lib/seo";
import { IndexChart } from "../../rankings/index-chart";
import { EmbedFrame, EmbedMessage } from "../embed-frame";

/*
 * `/embed/congress-index`: Congress vs S&P 500 (`/rankings?view=index`) for
 * other sites' iframes (lib/embed.ts). The page's own chart and the same
 * stored levels (lib/basket-queries.ts); the caption is the `congress-index`
 * quoting rule, word for word, because an embed travels without the page's
 * caveats: an index of stocks, never a portfolio, a return or a profit.
 */

export const dynamic = "force-dynamic";

const RULE = QUOTING_RULES.find((r) => r.id === "congress-index")!;

export const metadata: Metadata = pageMetadata({
  title: `${CONGRESS_INDEX_EMBED.title} (embed)`,
  description: clip(RULE.short, 200),
  path: CONGRESS_INDEX_EMBED.page,
  noindex: true,
});

export default async function CongressIndexEmbed() {
  let basket: Basket | null;
  try {
    basket = await getBasket("congress");
  } catch {
    basket = null;
  }
  const ready = basket?.available ? basket : null;
  return (
    <EmbedFrame
      kind={CONGRESS_INDEX_EMBED.kind}
      title={CONGRESS_INDEX_EMBED.title}
      subtitle={
        <>
          How the stocks members of Congress bought, and the ones they sold, moved against the S&amp;P 500
          {ready ? ` · ${longDay(ready.model.start_date)} = 100` : null}
        </>
      }
      page={CONGRESS_INDEX_EMBED.page}
      note={ready ? `Through ${longDay(ready.model.through)} · not a portfolio, not advice` : "Not a portfolio, not advice"}
    >
      {ready ? (
        <>
          <IndexChart days={ready.days} model={ready.model} who="members of Congress" />
          <p className="mt-3 text-[12px] leading-relaxed text-muted-foreground">{RULE.short}</p>
        </>
      ) : basket ? (
        <EmbedMessage>
          The index is being computed: it appears once the price history behind the counted trades has been read.
        </EmbedMessage>
      ) : (
        <EmbedMessage>The chart could not be loaded just now. The full page has it.</EmbedMessage>
      )}
    </EmbedFrame>
  );
}
