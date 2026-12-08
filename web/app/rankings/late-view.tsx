import {
  STOCK_ACT_DEADLINE_DAYS,
  type LateTotals,
  getLateFilings,
  getLateMembers,
  getLateMonthly,
  getLateTotals,
  getPoliticianTotals,
} from "@/lib/queries";
import { memberHref, shortDate } from "@/lib/format";
import { absoluteUrl } from "@/lib/site";
import { ShareControl } from "../share-control";
import { Card, ColumnSeries, Empty, SectionTitle, StatTile } from "../charts";
import { ActionBadge, Amount, DelayTag, OwnerTag, PartyBadge, ResponsiveTable, ScanTag, TickerChip } from "../ui";
import { AssetName } from "../trade-row";
import { MemberAvatar } from "../avatar";
import { Disclosure } from "../disclosure";
import { DataError, PAGE_STACK, PageHeader } from "../page-header";
import { MemberBars } from "../politicians/member-bars";

/** `/rankings?view=late` (was `/politicians?view=late`). */
export const LATE_PATH = "/rankings?view=late";

/* ---------------------------------------------------------- ?view=late */

/** Filings listed on the late view, newest first; the tiles cover all. */
const LATE_FILING_PAGE = 25;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function monthLabel(month: string, withYear: boolean): string {
  const [y, m] = month.split("-");
  const name = MONTHS[Number(m) - 1] ?? month;
  return withYear || m === "01" ? `${name} ${y.slice(2)}` : name;
}

/** "12%" — one decimal under 10% so a small share does not read as zero. */
function share(n: number, of: number): string {
  if (!of) return "—";
  const pct = (n / of) * 100;
  return `${pct > 0 && pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

/**
 * What the late figures leave out, said where they are read: the rows
 * transcribed from paper scans. Their trade dates are a vision model's
 * reading, which nothing checks (it read a typed 2026 as 2016 across a whole
 * filing), so no delay is computed from them. Without this line the figures
 * would shrink silently, and the members who file only on paper would look
 * punctual rather than unmeasured.
 */
function TranscribedLeftOut({ late }: { late: LateTotals }) {
  const only = late.transcribed_only_members;
  return (
    <p className="max-w-[76ch] text-[13px] leading-relaxed text-muted-foreground">
      Not measured: {late.transcribed_trades.toLocaleString()} trade{late.transcribed_trades === 1 ? "" : "s"} in{" "}
      {late.transcribed_filings} filing{late.transcribed_filings === 1 ? "" : "s"} transcribed from scanned paper
      forms{only ? ` (${only} member${only === 1 ? " files" : "s file"} only on paper)` : ""}. Their trade dates are a
      vision model&rsquo;s reading, which has misread years before, so no delay is computed from them and none of
      the figures here include them: unmeasured, not on time.{" "}
      <a href="/scans" className="underline decoration-border-strong underline-offset-[3px] hover:text-foreground">
        Read the dates on the scans yourself
      </a>
      .
    </p>
  );
}

/**
 * The ranked late-filing view. Every number here is the same measure the
 * politicians tiles report — trade date → filing date, more than 45 days —
 * and the tiles come from the same whole-dataset totals, so the two pages
 * cannot disagree.
 */
export async function LateView({ nav }: { nav?: React.ReactNode } = {}) {
  let totals, late, members, monthly, filings;
  try {
    [totals, late, members, monthly, filings] = await Promise.all([
      getPoliticianTotals(),
      getLateTotals(),
      getLateMembers(200),
      getLateMonthly(),
      getLateFilings(LATE_FILING_PAGE),
    ]);
  } catch (err) {
    return <DataError error={err} />;
  }
  if (!members.length) {
    return (
      <Empty>
        No trades disclosed past the {STOCK_ACT_DEADLINE_DAYS}-day deadline.{" "}
        <a href="/politicians" className="underline underline-offset-2 hover:text-primary">
          All members
        </a>
      </Empty>
    );
  }

  const byWorst = [...members].sort(
    (a, b) => b.worst_delay - a.worst_delay || b.late_count - a.late_count
  );

  return (
    <div className={PAGE_STACK}>
      <PageHeader
        lead={nav}
        share={<ShareControl url={absoluteUrl(LATE_PATH)} text="Late STOCK Act disclosures by members of Congress" />}
        eyebrow="Congress · the STOCK Act deadline"
        title="Late disclosures"
        subtitle={
          <>
            Trades disclosed more than {STOCK_ACT_DEADLINE_DAYS} days after they were made — the STOCK
            Act&rsquo;s deadline. A late count is a reporting fact, not an allegation of wrongdoing.
          </>
        }
      >
        <Disclosure
          size="sm"
          lead={
            <>
              Delay is measured from the trade to the date the report reached the Clerk, never the
              report&rsquo;s &ldquo;Notification Date&rdquo; column, which reads 0 for a member trading their
              own account.
            </>
          }
        />
      <section aria-label="Late totals" className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatTile
          label="Late trades"
          value={totals.late_trades.toLocaleString()}
          hint={`${share(totals.late_trades, late.measured_trades)} of ${late.measured_trades.toLocaleString()} measured trades`}
        />
        <StatTile
          label="Members late"
          value={String(totals.members_late)}
          hint={`of ${late.members_measured} with a measured trade`}
        />
        <StatTile
          label="Filings with late trades"
          value={String(late.late_filings)}
          hint={`${late.all_late_filings} entirely late · of ${late.filings} filings`}
        />
        <StatTile
          label="Worst delay"
          value={late.worst_delay == null ? "—" : `${late.worst_delay}d`}
          hint="trade to filing"
        />
      </section>
      {late.transcribed_trades > 0 ? <TranscribedLeftOut late={late} /> : null}
      </PageHeader>

      <section className="grid gap-6 lg:grid-cols-2">
        <div>
          <SectionTitle>By late trades</SectionTitle>
          <Card>
            <MemberBars
              data={members.slice(0, 12).map((r) => ({
                key: r.member_name,
                name: r.member_name,
                bioguideId: r.bioguide_id,
                sublabel: `${r.late_count} of ${r.measured_trades} trades · ${r.late_filings} filing${
                  r.late_filings === 1 ? "" : "s"
                }`,
                value: r.late_count,
                valueLabel: String(r.late_count),
                href: memberHref(r.member_name, r.bioguide_id),
              }))}
            />
          </Card>
        </div>
        <div>
          <SectionTitle>By worst delay</SectionTitle>
          <Card>
            <MemberBars
              data={byWorst.slice(0, 12).map((r) => ({
                key: r.member_name,
                name: r.member_name,
                bioguideId: r.bioguide_id,
                sublabel: `${r.late_count} late · mean ${Math.round(r.avg_late_delay)}d`,
                value: r.worst_delay,
                valueLabel: `${r.worst_delay}d`,
                href: memberHref(r.member_name, r.bioguide_id),
              }))}
            />
          </Card>
        </div>
      </section>

      <section>
        <SectionTitle
          right={
            <span className="text-[11px] text-muted-foreground">
              share of each month&rsquo;s measured trades that were late
            </span>
          }
        >
          Late share by month filed
        </SectionTitle>
        <Card>
          <ColumnSeries
            data={monthly.map((m, i) => ({
              key: m.month,
              label: monthLabel(m.month, i === 0),
              value: m.measured_trades ? m.late_trades / m.measured_trades : 0,
              valueLabel: share(m.late_trades, m.measured_trades),
              detail: `${m.late_trades} of ${m.measured_trades} measured trades in ${m.filings} filings`,
            }))}
          />
        </Card>
        <ResponsiveTable className="mt-4">
          <table className="w-full text-[12px]">
            <thead>
              <tr className="border-b border-border text-left text-[12px] font-medium text-muted-foreground">
                <th className="py-1.5 pr-3 font-medium">Month filed</th>
                <th className="py-1.5 pr-3 text-right font-medium">Filings</th>
                <th
                  className="py-1.5 pr-3 text-right font-medium"
                  title="Trades with a measured delay; rows transcribed from scans are not measured"
                >
                  Trades
                </th>
                <th className="py-1.5 pr-3 text-right font-medium">Late</th>
                <th className="py-1.5 pr-3 text-right font-medium">Share</th>
                <th className="py-1.5 text-right font-medium">Members late</th>
              </tr>
            </thead>
            <tbody>
              {monthly.map((m) => (
                <tr key={m.month} className="border-b border-border/50 last:border-0">
                  <td className="tabular py-1.5 pr-3">{m.month}</td>
                  <td className="tabular py-1.5 pr-3 text-right text-muted-foreground">{m.filings}</td>
                  <td className="tabular py-1.5 pr-3 text-right text-muted-foreground">{m.measured_trades}</td>
                  <td
                    className={`tabular py-1.5 pr-3 text-right ${
                      m.late_trades > 0 ? "font-medium text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {m.late_trades || "—"}
                  </td>
                  <td className="tabular py-1.5 pr-3 text-right">{share(m.late_trades, m.measured_trades)}</td>
                  <td className="tabular py-1.5 text-right text-muted-foreground">
                    {m.members_late || "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ResponsiveTable>
        <Disclosure
          size="sm"
          className="mt-3"
          lead="By month of filing, not of trade: a trade made last month cannot be late yet."
        >
          <p>
            The ones that will be are not in the database until they are filed. A month&rsquo;s filings
            are complete once the month is over.
          </p>
        </Disclosure>
      </section>

      <section>
        <SectionTitle
          right={
            <span className="text-[11px] text-muted-foreground">
              ranked by late trades, then worst delay
            </span>
          }
        >
          All members with late trades
        </SectionTitle>
        <ResponsiveTable>
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-border text-left text-[12px] font-medium text-muted-foreground">
                <th className="px-4 py-2.5 font-medium">Member</th>
                <th
                  className="px-4 py-2.5 text-right font-medium"
                  title="Trades with a measured delay; rows transcribed from scans are not measured"
                >
                  Trades
                </th>
                <th className="px-4 py-2.5 text-right font-medium">Late</th>
                <th className="px-4 py-2.5 text-right font-medium">Share</th>
                <th className="px-4 py-2.5 text-right font-medium">Worst delay</th>
                <th className="px-4 py-2.5 text-right font-medium">Mean late delay</th>
                <th className="px-4 py-2.5 text-right font-medium">Filings</th>
                <th className="px-4 py-2.5 text-right font-medium">Last late filing</th>
              </tr>
            </thead>
            <tbody>
              {members.map((r) => (
                <tr key={r.member_name} className="border-b border-border/60 transition-colors duration-(--dur-fast) last:border-0 hover:bg-raised">
                  <td className="px-4 py-2">
                    <div className="flex items-center gap-2">
                      <MemberAvatar name={r.member_name} bioguideId={r.bioguide_id} size="sm" />
                      <a href={memberHref(r.member_name, r.bioguide_id)} className="font-medium hover:text-primary">
                        {r.member_name}
                      </a>
                      <PartyBadge party={r.party} />
                      <span className="text-[11px] text-muted-foreground">
                        {r.state}
                        {r.district && r.district !== "0" ? r.district : ""}
                      </span>
                    </div>
                  </td>
                  <td className="tabular px-4 py-2 text-right text-muted-foreground">{r.measured_trades}</td>
                  <td className="tabular px-4 py-2 text-right font-medium text-foreground">
                    {r.late_count}
                  </td>
                  <td className="tabular px-4 py-2 text-right">{share(r.late_count, r.measured_trades)}</td>
                  <td className="tabular px-4 py-2 text-right">{r.worst_delay}d</td>
                  <td className="tabular px-4 py-2 text-right text-muted-foreground">
                    {Math.round(r.avg_late_delay)}d
                  </td>
                  <td className="tabular px-4 py-2 text-right text-muted-foreground">{r.late_filings}</td>
                  <td className="tabular px-4 py-2 text-right text-muted-foreground">
                    {shortDate(r.last_late_filing)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ResponsiveTable>
        <Disclosure
          size="sm"
          className="mt-3"
          lead={
            <>
              &ldquo;Worst delay&rdquo; is the longest gap from a trade to its filing; &ldquo;Mean late
              delay&rdquo; averages the late trades only. A trade whose dates contradict each other has no
              delay and is never counted as late, and neither is a trade transcribed from a scan.
            </>
          }
        />
      </section>

      <section>
        <SectionTitle
          right={
            <span className="text-[11px] text-muted-foreground">
              {filings.length < late.late_filings
                ? `newest ${filings.length} of ${late.late_filings} filings`
                : `${filings.length} filing${filings.length === 1 ? "" : "s"}`}
            </span>
          }
        >
          The filings behind the numbers
        </SectionTitle>
        <div className="divide-y divide-border border-y border-border">
          {filings.map((f) => (
            <Card key={f.filing_id} className="py-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                <PartyBadge party={f.party} />
                <a href={memberHref(f.member_name, f.bioguide_id)} className="font-medium hover:text-primary">
                  {f.member_name}
                </a>
                <span className="text-[11px] text-muted-foreground">
                  {f.state}
                  {f.district && f.district !== "0" ? f.district : ""}
                </span>
                <span className="text-xs text-muted-foreground">filed {shortDate(f.filing_date)}</span>
                <span
                  className="text-xs font-medium text-foreground"
                  title={
                    f.late.length === f.trades
                      ? "Every trade in this filing was past the deadline — its Telegram message led with how late"
                      : "Some trades in this filing were on time; the late ones are listed"
                  }
                >
                  {f.late.length === f.trades
                    ? `all ${f.trades} trade${f.trades === 1 ? "" : "s"} late`
                    : `${f.late.length} of ${f.trades} trades late`}
                </span>
                <a
                  href={f.pdf_url}
                  target="_blank"
                  rel="noreferrer"
                  className="ml-auto text-[11px] text-muted-foreground underline-offset-2 hover:text-primary hover:underline"
                >
                  filing
                </a>
              </div>
              <div className="mt-2 space-y-1">
                {f.late.map((r) => (
                  <div
                    key={r.id}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/50 pt-1 first:border-0 first:pt-0"
                  >
                    <ActionBadge action={r.action} />
                    <TickerChip ticker={r.ticker} type={r.asset_type} />
                    <Amount
                      min={r.amount_min_cents}
                      max={r.amount_max_cents}
                      exact={r.amount_exact_cents}
                    />
                    <OwnerTag owner={r.owner} />
                    <ScanTag transcribed={r.transcribed} docId={r.doc_id} />
                    <AssetName name={r.asset_name} ticker={r.ticker} className="flex-1 text-[13px]" />
                    <span className="tabular text-xs text-muted-foreground">
                      traded {shortDate(r.tx_date)}
                    </span>
                    <DelayTag days={r.delay_days} inconsistent={r.dates_inconsistent} />
                  </div>
                ))}
              </div>
            </Card>
          ))}
        </div>
      </section>
    </div>
  );
}
