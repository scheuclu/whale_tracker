import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { embedTheme, MEMBER_EMBED_ROWS, memberEmbed } from "@/lib/embed";
import { PARTY_LABEL, seatLabel } from "@/lib/members";
import { getTransactions, type TransactionRow } from "@/lib/queries";
import { pageMetadata } from "@/lib/seo";
import { absoluteUrl, plural } from "@/lib/site";
import { MemberAvatar } from "../../../avatar";
import { decodeSlug, loadMember } from "../../../members/[slug]/member-load";
import { EmbedFrame, EmbedMessage } from "../../embed-frame";
import { EmbedTradeRow } from "../../embed-trade-row";

/*
 * `/embed/members/<slug>`: one member's newest disclosed trades, for other
 * sites' iframes (lib/embed.ts). The member page's own slug resolution
 * (member-load.ts), query (`getTransactions`, newest trade first) and row
 * cells (embed-trade-row.tsx): each bracket as disclosed, `≥floor` for the
 * open-ended one, no amount on a row transcribed from a scan, direction in
 * words. No total:
 * the rows say what was disclosed, and the full page carries the record.
 */

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ theme?: string }>;
};

/** A stale or name-only slug moves to the canonical embed, theme kept; an unknown one is a 404. */
async function resolve(props: Props) {
  const { slug } = await props.params;
  const data = await loadMember(slug);
  if (!data) notFound();
  if (data.ref.slug !== decodeSlug(slug)) {
    const theme = embedTheme((await props.searchParams).theme);
    permanentRedirect(`/embed/members/${data.ref.slug}${theme ? `?theme=${theme}` : ""}`);
  }
  return data;
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { ref } = await resolve(props);
  const spec = memberEmbed(ref.name, ref.bioguideId);
  return pageMetadata({
    title: `${spec.title} (embed)`,
    description: `${ref.name}'s newest disclosed stock trades from STOCK Act filings, as filed: each amount is the bracket the filing gives.`,
    path: spec.page,
    noindex: true,
  });
}

export default async function MemberEmbed(props: Props) {
  const { ref, detail } = await resolve(props);
  const spec = memberEmbed(ref.name, ref.bioguideId);
  let rows: TransactionRow[] | null = null;
  if (detail) {
    try {
      rows = await getTransactions({ member: detail.member_name, limit: MEMBER_EMBED_ROWS });
    } catch {
      rows = null;
    }
  }
  const seat = detail ? seatLabel(detail.chamber, detail.state, detail.district) : null;
  const party = detail?.party ? PARTY_LABEL[detail.party] ?? detail.party : null;
  const counts = detail
    ? `${plural(detail.trades, "disclosed trade")} in ${plural(detail.filings, "filing")} · ${detail.buys.toLocaleString("en-US")} buys, ${detail.sells.toLocaleString("en-US")} sells`
    : null;

  return (
    <EmbedFrame
      kind={spec.kind}
      title={ref.name}
      subtitle={[seat, party].filter(Boolean).join(" · ") || "Stock trades disclosed under the STOCK Act"}
      lead={<MemberAvatar name={ref.name} bioguideId={ref.bioguideId} size="lg" />}
      page={spec.page}
      note="Amounts are the ranges filed. A disclosed trade is not evidence of wrongdoing."
    >
      {rows?.length && detail ? (
        <>
          <p className="mb-1.5 text-[13px] text-muted-foreground">
            {counts}. Newest {rows.length < detail.trades ? `${rows.length} of ${detail.trades.toLocaleString("en-US")}` : "first"}:
          </p>
          <ul className="inset-rows -mx-2 [--sep-inset:0.5rem]">
            {rows.map((r) => (
              <EmbedTradeRow key={r.id} r={r} />
            ))}
          </ul>
          {rows.length < detail.trades ? (
            <p className="mt-2 text-[13px]">
              <a
                href={absoluteUrl(spec.page)}
                target="_blank"
                rel="noopener"
                data-embed-source=""
                className="font-medium underline decoration-border-strong underline-offset-[3px] hover:decoration-current"
              >
                All {detail.trades.toLocaleString("en-US")} trades
              </a>
            </p>
          ) : null}
        </>
      ) : detail && rows ? (
        <EmbedMessage>No counted trades for {ref.name} yet.</EmbedMessage>
      ) : detail ? (
        <EmbedMessage>The trades could not be loaded just now. The full page has them.</EmbedMessage>
      ) : (
        <EmbedMessage>{ref.name} has filings on record, but none with a trade counted yet.</EmbedMessage>
      )}
    </EmbedFrame>
  );
}
