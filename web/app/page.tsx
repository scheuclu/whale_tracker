import type { Metadata } from "next";
import { Bell, Mail, Star, Users } from "lucide-react";
import { getFilingSpan } from "@/lib/entities";
import { getInsiderTotals, getInsiderTrades, type InsiderTradeRow } from "@/lib/insider-queries";
import { getConsensusTickers, getPipeline, getTransactions, type TransactionRow } from "@/lib/queries";
import { assetLabel } from "@/lib/asset-label";
import { insiderIssuerHref, memberHref, memberLabel, relativeTime, shortDate, tickerHref, usd } from "@/lib/format";
import { pageMetadata } from "@/lib/seo";
import { datasetLd, organizationLd, websiteLd } from "@/lib/structured-data";
import { plural } from "@/lib/site";
import { JsonLd } from "./json-ld";
import { Card, DivergingSplit, SectionTitle } from "./charts";
import { ActionBadge, Amount, BUTTON, MoneyText, PartyBadge, TickerChip } from "./ui";
import { MemberAvatar } from "./avatar";
import { GroupedList, LIST_FOOT_LINK, ROW_LINK } from "./grouped-list";
import { LiveRelativeTime } from "./live-relative-time";
import { RankingCompanions, TrackGlimpse } from "./home-track";
import { IndexGlimpse } from "./home-index";
import { AlertsThisWeek } from "./home-alerts";
import { HeroSignup } from "./hero-signup";
import { TelegramChannelLink } from "./telegram-channel-link";
import { TrackedLink } from "./tracked-link";
import { HOOK_HEADLINE, HOOK_SUBLINE, X_ACCOUNT, X_ACCOUNT_URL } from "@/lib/home-hook";
import { BothSidesSection } from "./signals";
import { AlertsCta } from "./account-client";
import { Quiet } from "./page-header";
import { ChevronRight } from "lucide-react";
import { HeroArt } from "./hero-art";

/**
 * The landing page. First impression: this site tells you when Congress
 * (and company insiders) trade, and you can have that as an email, free, in
 * seconds. So the hero is the alert sign-up (an address and nothing else,
 * `HeroSignup`), with the Telegram channel and the X feed as quieter
 * alternatives; under it, the proof that alerts happen (the latest from the
 * alert log); then the track record, reframed as the reason to care whom
 * you follow, each row with its own "Email me"; then late filers, the
 * insiders' ranking, the weekly recap; then the data as filed. The live feed
 * itself is `/feed`.
 */

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  // Counts only: a share preview has no room for a range's caveat.
  let filed = "Every disclosed trade";
  try {
    const p = await getPipeline();
    filed = `${p.totals.transactions.toLocaleString("en-US")} disclosed trades by ${p.totals.members.toLocaleString("en-US")} members`;
  } catch {
    /* generic copy */
  }
  return pageMetadata({
    title: "FatCat Watch: free alerts when Congress trades stocks",
    absoluteTitle: true,
    description: `Free email alerts when members of Congress disclose stock trades: one email the morning after, plus a heads-up when several members or company insiders trade the same stock. ${filed} under the STOCK Act, SEC Form 4 insider trades, late filers and a track record, all as filed.`,
    path: "/",
  });
}

/** Organization, WebSite (with the search action) and the Dataset node. */
async function SiteStructuredData() {
  let dataset = null;
  try {
    const [p, span, insider] = await Promise.all([
      getPipeline(),
      getFilingSpan(),
      getInsiderTotals().catch(() => ({ trades: 0 })),
    ]);
    dataset = datasetLd({
      firstFilingDate: span.first,
      lastFilingDate: span.last,
      transactions: p.totals.transactions,
      members: p.totals.members,
      insiderTrades: insider.trades,
    });
  } catch {
    /* no database: the site nodes still stand on their own */
  }
  return <JsonLd data={dataset ? [organizationLd(), websiteLd(), dataset] : [organizationLd(), websiteLd()]} />;
}

export default async function HomePage() {
  const [pipeline, insiderTotals] = await Promise.all([
    getPipeline().catch(() => null),
    getInsiderTotals().catch(() => null),
  ]);

  return (
    <div className="space-y-16 sm:space-y-20">
      <SiteStructuredData />
      <Hero updatedAt={pipeline?.lastUpdated ?? null} />
      <AlertsThisWeek />
      <div className="space-y-5 sm:space-y-6">
        <TrackGlimpse />
        <IndexGlimpse />
        <RankingCompanions />
      </div>
      <AsFiled
        trades={pipeline?.totals.transactions ?? null}
        members={pipeline?.totals.members ?? null}
        insiderTrades={insiderTotals?.trades ?? null}
        issuers={insiderTotals?.issuers ?? null}
      />
      <BothSidesSection />
      <Consensus />
      <HowAlertsWork />
    </div>
  );
}

/* ------------------------------------------------------------------ hero */

/**
 * The hook: you will know when they trade, and the box that makes it so,
 * beside the art that catches the eye.
 *
 * From `lg` the words and the art share one row (words left, art right).
 * Below `lg` they stack, the art first: on a phone it is what catches the
 * eye, and the headline, the box and the alternatives follow above the
 * fold. The DOM keeps the words first, so the h1 still leads for a screen
 * reader. The art sits outside every reveal wrapper: first-load content is
 * never held at opacity 0 (CLAUDE.md, the page-in fade).
 */
function Hero({ updatedAt }: { updatedAt: string | null }) {
  return (
    <section className="pt-1 sm:pt-2">
      <div className="grid items-center gap-5 sm:gap-7 lg:grid-cols-[minmax(0,1fr)_27rem] lg:gap-10">
        <div className="apple-headline-reveal text-center lg:text-left">
          <p className="inline-flex items-center gap-2 rounded-full bg-fill/85 px-3 py-1 text-[12px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
            <span className="size-1.5 rounded-full bg-ok motion-safe:animate-pulse" aria-hidden />
            Updated <LiveRelativeTime iso={updatedAt} initial={relativeTime(updatedAt)} />
          </p>
          <h1 className="mx-auto mt-4 max-w-[20ch] text-balance text-[40px] font-bold leading-[1.04] tracking-[-0.035em] text-foreground sm:mt-5 sm:text-[58px] lg:mx-0 lg:max-w-none lg:text-[46px] xl:text-[50px]">
            <span className="block">{HOOK_HEADLINE[0]}</span>{" "}
            <span className="block text-muted-foreground">{HOOK_HEADLINE[1]}</span>
          </h1>
          <p className="mx-auto mt-4 max-w-[34rem] text-pretty text-[17px] leading-relaxed text-ink-2 sm:mt-5 sm:text-[19px] lg:mx-0">
            {HOOK_SUBLINE}
          </p>
          <HeroSignup className="mx-auto mt-6 sm:mt-7 lg:mx-0" />
          <FollowAlong />
        </div>
        {/* The slot widths here are HeroArt's `sizes`: keep them in step. */}
        <figure className="order-first mx-auto w-full max-w-[18rem] sm:max-w-[26rem] lg:order-none lg:max-w-none">
          <HeroArt className="h-auto w-full" />
        </figure>
      </div>
    </section>
  );
}

/**
 * The quieter ways to the same alerts, no address needed: the public
 * Telegram channel (only where one is configured) and the X account that
 * posts the alert log.
 */
function FollowAlong() {
  return (
    <p className="mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-[13px] text-muted-foreground lg:justify-start">
      <span>Or follow along:</span>
      <TelegramChannelLink from="home_hero" variant="inline">
        Telegram channel
      </TelegramChannelLink>
      <TrackedLink
        href={X_ACCOUNT_URL}
        target="_blank"
        rel="noopener noreferrer"
        event="x_follow_click"
        props={{ from: "home_hero" }}
        data-x-follow
        className="inline-flex items-center gap-1 font-medium text-ink-2 hover:text-foreground"
      >
        {X_ACCOUNT} on X
      </TrackedLink>
    </p>
  );
}

/* --------------------------------------------------------------- as filed */

/**
 * The rest of the site, introduced once: what the data holds (counts only)
 * and the newest filings from both sources.
 */
function AsFiled({
  trades,
  members,
  insiderTrades,
  issuers,
}: {
  trades: number | null;
  members: number | null;
  insiderTrades: number | null;
  issuers: number | null;
}) {
  const figures = [
    trades != null ? { value: trades.toLocaleString("en-US"), label: "congressional trades" } : null,
    members != null ? { value: members.toLocaleString("en-US"), label: "members of Congress" } : null,
    insiderTrades != null ? { value: insiderTrades.toLocaleString("en-US"), label: "corporate insider trades" } : null,
    issuers != null ? { value: issuers.toLocaleString("en-US"), label: "companies" } : null,
  ].filter((f): f is { value: string; label: string } => f != null);

  return (
    <div className="space-y-10 sm:space-y-12">
      <section className="apple-headline-reveal text-center">
        <h2 className="text-balance text-[30px] font-bold leading-[1.08] tracking-[-0.03em] text-foreground sm:text-[40px]">
          Every trade, as filed.
        </h2>
        <p className="mx-auto mt-3 max-w-[40rem] text-pretty text-[16px] leading-relaxed text-ink-2 sm:text-[17px]">
          Every stock trade members of Congress disclose under the STOCK Act, and every large open-market trade company
          insiders file with the SEC. Amounts stay the ranges filed; searchable, and in your inbox when it matters.
        </p>
        {figures.length ? (
          <dl className="mx-auto mt-7 grid max-w-[52rem] grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-4">
            {figures.map((f) => (
              <div key={f.label}>
                <dt className="sr-only">{f.label}</dt>
                <dd>
                  <span className="tabular block text-[26px] font-semibold tracking-[-0.02em] text-foreground sm:text-[30px]">
                    {f.value}
                  </span>
                  <span className="text-[13px] text-muted-foreground">{f.label}</span>
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        <div className="mt-7 flex justify-center">
          <a href="/feed" className={`${BUTTON} h-10 px-5 text-[14px]`}>
            Browse the live feed
          </a>
        </div>
      </section>
      <TwoSources />
    </div>
  );
}

/* ----------------------------------------------------------- two sources */

const LATEST = 4;
/** Rows read to find LATEST filings: one filing can hold dozens of trades. */
const ROWS_READ = 300;

/** Rows grouped into filings, in the order the rows arrive (newest filing first). */
function byFiling<T>(rows: T[], key: (r: T) => string, limit: number): T[][] {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const g = groups.get(k);
    if (g) g.push(r);
    else if (groups.size < limit) groups.set(k, [r]);
  }
  return [...groups.values()];
}

async function TwoSources() {
  const [congress, insiders] = await Promise.all([
    // Newest disclosure first, dated by filing: a trade date as filed can be
    // mistyped into the future, and would otherwise sit at the top for months.
    getTransactions({ order: "filed", limit: ROWS_READ }).catch(() => [] as TransactionRow[]),
    getInsiderTrades({ order: "filed", limit: ROWS_READ }).catch(() => [] as InsiderTradeRow[]),
  ]);
  const congressFilings = byFiling(congress, (r) => r.doc_id, LATEST);
  const insiderFilings = byFiling(insiders, (r) => r.accession, LATEST);
  return (
    <section className="grid gap-8 lg:grid-cols-2 lg:gap-5">
      <div className="flex min-w-0 flex-col [&>:last-child]:flex-1">
        <SectionTitle kicker="STOCK Act · House & Senate" right={<span className="text-muted-foreground">newest filings</span>}>
          Congress
        </SectionTitle>
        <GroupedList
          footer={
            <a href="/feed" className={LIST_FOOT_LINK}>
              The live feed
              <ChevronRight aria-hidden className="size-3.5" strokeWidth={2.25} />
            </a>
          }
        >
          {congressFilings.length ? (
            congressFilings.map((rows) => <CongressFiling key={rows[0].doc_id} rows={rows} />)
          ) : (
            <li className="px-5 py-4">
              <Quiet>No trades yet.</Quiet>
            </li>
          )}
        </GroupedList>
      </div>
      <div className="flex min-w-0 flex-col [&>:last-child]:flex-1">
        <SectionTitle kicker="SEC Form 4 · officers & directors" right={<span className="text-muted-foreground">newest filings</span>}>
          Corporate insiders
        </SectionTitle>
        <GroupedList
          footer={
            <a href="/insiders" className={LIST_FOOT_LINK}>
              Insider activity
              <ChevronRight aria-hidden className="size-3.5" strokeWidth={2.25} />
            </a>
          }
        >
          {insiderFilings.length ? (
            insiderFilings.map((rows) => <InsiderFiling key={rows[0].accession} rows={rows} />)
          ) : (
            <li className="px-5 py-4">
              <Quiet>No insider trades yet.</Quiet>
            </li>
          )}
        </GroupedList>
      </div>
    </section>
  );
}

const ROW = "px-4 py-3 transition-colors duration-(--dur-fast) hover:bg-[var(--feed-hover)] sm:px-5";
const CHIPS_SHOWN = 4;

/**
 * One congressional filing: each direction once with what was traded that
 * way, and the amount only when it is a single trade (brackets are not
 * added up here).
 */
function CongressFiling({ rows }: { rows: TransactionRow[] }) {
  const r = rows[0];
  // Each direction once, then what was traded that way.
  const sides = new Map<string, { key: string; ticker: string | null; label: string }[]>();
  for (const x of rows) {
    const list = sides.get(x.action) ?? [];
    const key = x.ticker ?? x.asset_name;
    if (!list.some((i) => i.key === key)) list.push({ key, ticker: x.ticker, label: assetLabel(x.asset_name, { ticker: null }) });
    sides.set(x.action, list);
  }
  return (
    <li className={ROW}>
      <div className="flex items-center gap-2.5">
        <MemberAvatar name={r.member_name} bioguideId={r.bioguide_id} size="sm" />
        <a href={memberHref(r.member_name, r.bioguide_id)} className={`${ROW_LINK} min-w-0 truncate`}>
          {memberLabel(r.member_name, null, r.state, r.district, r.chamber)}
        </a>
        <PartyBadge party={r.party} />
        <span className="flex-1" />
        <span className="tabular shrink-0 text-[12px] text-muted-foreground">filed {shortDate(r.filing_date)}</span>
      </div>
      <div className="mt-1.5 space-y-1.5 pl-[34px]">
        {[...sides.entries()].map(([action, items]) => (
          <div key={action} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1.5">
            <ActionBadge action={action} />
            {items.slice(0, CHIPS_SHOWN).map((i) =>
              i.ticker ? (
                <TickerChip key={i.key} ticker={i.ticker} href={tickerHref(i.ticker)} />
              ) : (
                <span key={i.key} className="max-w-[16rem] truncate text-[13px] text-ink-2">
                  {i.label}
                </span>
              )
            )}
            {items.length > CHIPS_SHOWN ? (
              <span className="text-[12.5px] text-muted-foreground">+{items.length - CHIPS_SHOWN} more</span>
            ) : null}
          </div>
        ))}
        <p className="text-[12.5px] text-muted-foreground">
          {rows.length === 1 ? (
            <span className="font-medium text-ink-2">
              <Amount min={r.amount_min_cents} max={r.amount_max_cents} exact={r.amount_exact_cents} />
            </span>
          ) : (
            plural(rows.length, "trade")
          )}
        </p>
      </div>
    </li>
  );
}

/**
 * One Form 4. Per direction: the trades and their value (shares × reported
 * price, summed within this one filing). A direction with an unpriced or
 * implausible row says its sum is partial; one with no priced row has none.
 */
function InsiderFiling({ rows }: { rows: InsiderTradeRow[] }) {
  const r = rows[0];
  const sides = (["purchase", "sale"] as const)
    .map((action) => {
      const these = rows.filter((x) => x.action === action);
      const priced = these.filter((x) => x.implausible !== 1 && x.amount_exact_cents != null);
      return {
        action,
        n: these.length,
        cents: priced.length ? priced.reduce((sum, x) => sum + (x.amount_exact_cents ?? 0), 0) : null,
        partial: priced.length > 0 && priced.length < these.length,
      };
    })
    .filter((side) => side.n > 0);
  return (
    <li className={ROW}>
      <div className="flex items-center gap-2.5">
        <span className="min-w-0 truncate text-[14px] font-semibold text-foreground">{r.insider_name ?? "Unknown filer"}</span>
        <span className="min-w-0 truncate text-[13px] text-muted-foreground">{r.issuer_name}</span>
        <span className="flex-1" />
        <span className="tabular shrink-0 text-[12px] text-muted-foreground">filed {shortDate(r.filing_date)}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
        {r.ticker ? <TickerChip ticker={r.ticker} href={insiderIssuerHref(r.ticker)} /> : null}
        {sides.map((side) => (
          <span key={side.action} className="inline-flex items-center gap-1.5">
            <ActionBadge action={side.action} />
            <span className="tabular text-[13px] text-ink-2" title="shares × reported price, summed within this filing">
              {side.cents != null ? (
                <span className="font-medium">
                  {side.partial ? "≥" : ""}
                  <MoneyText value={usd(side.cents)} />
                </span>
              ) : (
                "no value"
              )}
              {side.n > 1 ? <span className="text-muted-foreground"> · {plural(side.n, "trade")}</span> : null}
            </span>
          </span>
        ))}
      </div>
    </li>
  );
}

/* -------------------------------------------------------------- consensus */

async function Consensus() {
  const consensus = await getConsensusTickers(90, 6).catch(() => []);
  if (!consensus.length) return null;
  return (
    <section>
      <SectionTitle kicker="Bipartisan activity" right={<span className="text-muted-foreground">Last 90 days</span>}>
        Where members agree
      </SectionTitle>
      <Card>
        <DivergingSplit
          unit="members trading, by direction"
          data={consensus.map((c) => ({
            key: c.ticker,
            label: c.ticker,
            sublabel: assetLabel(c.asset_name, { ticker: c.ticker }) || undefined,
            buy: c.buy_politicians,
            sell: c.sell_politicians,
            href: tickerHref(c.ticker),
          }))}
        />
      </Card>
    </section>
  );
}

/* ------------------------------------------------------- how alerts work */

const STEPS = [
  {
    icon: Star,
    title: "Follow members and stocks",
    body: "One tap on any member or ticker page. Your follows live on your account, on every device.",
  },
  {
    icon: Mail,
    title: "Get one email a day",
    body: "When anything you follow files a new trade, a single morning digest. Nothing on quiet days.",
  },
  {
    icon: Users,
    title: "Catch the clusters",
    body: "Optional alerts when several members, or several insiders, trade the same stock the same way.",
  },
];

function HowAlertsWork() {
  return (
    <section className="tile apple-card-reveal px-6 py-10 text-center sm:px-12 sm:py-14">
      <Bell className="mx-auto size-7 text-foreground" strokeWidth={1.8} aria-hidden />
      <h2 className="mx-auto mt-4 max-w-[20ch] text-balance text-[30px] font-bold leading-tight tracking-[-0.03em] sm:text-[40px]">
        Alerts that come to you.
      </h2>
      <p className="mx-auto mt-3 max-w-[36rem] text-[16px] leading-relaxed text-ink-2 sm:text-[17px]">
        Free. No password: sign in with Google or a link by email.
      </p>
      <div className="mx-auto mt-10 grid max-w-[56rem] gap-8 text-left sm:grid-cols-3">
        {STEPS.map(({ icon: Icon, title, body }) => (
          <div key={title}>
            <span className="flex size-10 items-center justify-center rounded-full bg-fill">
              <Icon className="size-[18px] text-foreground" strokeWidth={2} aria-hidden />
            </span>
            <p className="mt-3 text-[16px] font-semibold text-foreground">{title}</p>
            <p className="mt-1 text-[14px] leading-relaxed text-muted-foreground">{body}</p>
          </div>
        ))}
      </div>
      <div className="mt-10">
        <AlertsCta from="home_alerts" />
      </div>
    </section>
  );
}
