import type { Metadata } from "next";
import { cookies } from "next/headers";
import { MessageCircle, Search, Settings2 } from "lucide-react";
import { googleCredentials, readSession, SESSION_COOKIE } from "@/lib/auth";
import { resendConfigured } from "@/lib/email-digest";
import { pageMetadata } from "@/lib/seo";
import { subscriptionBackend, subscriptionsConfigured } from "@/lib/subscription-blob";
import { getSubscription, type StoredSubscription } from "@/lib/subscription-store";
import { alertsSecret } from "@/lib/subscription-token";
import {
  getFollowedClusterAlerts,
  getFollowedInsiderTrades,
  getFollowedMembers,
  getFollowedTickers,
  getFollowedTrades,
  getFollowSuggestions,
  SUGGESTION_DAYS,
  type FollowedMember,
  type FollowedTicker,
  type FollowSuggestions,
} from "@/lib/account-queries";
import { insiderHref, insiderIssuerHref, memberHref, memberLabel, range, shortDate, tickerHref } from "@/lib/format";
import { getInsiderPerson, type InsiderPerson } from "@/lib/insider-people";
import { lastTradedLabel } from "@/lib/members";
import { assetLabel } from "@/lib/asset-label";
import { getTransactions } from "@/lib/queries";
import { plural } from "@/lib/site";
import { cn } from "@/lib/utils";
import { Card, SectionTitle } from "../charts";
import { BUTTON, FIELD, PartyBadge } from "../ui";
import { MemberAvatar } from "../avatar";
import { SymbolMark } from "../symbol-mark";
import { TrackedLink } from "../tracked-link";
import { FollowButton } from "../watchlist-client";
import { EveryFilingButton, WelcomeFinish } from "./welcome";
import { FeedList } from "../feed-list";
import { AlertLog, AlertRowCard } from "../alerts/alert-row";
import { InsiderTradeList } from "../insider-trade-list";
import { DataError, PAGE_STACK, PageHeader, Quiet } from "../page-header";
import { AccountSettings, DashboardSync, SignInPanel, UnfollowButton } from "../account-client";

/**
 * The signed-in reader's dashboard: their follows, the recent filings behind
 * them, and the email settings, in that order. An account that follows
 * nothing yet gets `Welcome` instead: who to follow, one tap each.
 *
 * The one page rendered from the session cookie. That is safe only because
 * `/account` is left out of the CDN page cache (`PAGE_SOURCE` in
 * lib/cache-policy.ts) and Next sends it `private, no-store`; every other
 * page reads the account in the browser instead (lib/auth.ts).
 */

export const dynamic = "force-dynamic";

export const metadata: Metadata = pageMetadata({
  title: "Your dashboard",
  description: "The members and tickers you follow on FatCat Watch, their latest filings, and your email alerts.",
  path: "/account",
  noindex: true,
});

const STATUS_MESSAGES: Record<string, string> = {
  verified: "Your email address is confirmed. Sign in to manage your alerts.",
  unsubscribed: "You are unsubscribed: no more digest emails. Your follows are kept; sign in to see them or turn emails back on.",
  invalid_token: "That link is invalid or has expired.",
  not_found: "No subscription was found for that link.",
  unavailable: "Accounts are not configured on this deployment.",
};

async function signedInAccount(): Promise<StoredSubscription | null> {
  const secret = alertsSecret();
  const backend = subscriptionBackend();
  if (!secret || !backend) return null;
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, secret);
  if (!session) return null;
  return getSubscription(backend, secret, session.email).catch(() => null);
}

export default async function AccountPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const params = await searchParams;
  const notice = params.status ? STATUS_MESSAGES[params.status] ?? null : null;
  const account = await signedInAccount();

  if (!account) {
    const accounts = subscriptionsConfigured();
    return (
      <div className={PAGE_STACK}>
        <PageHeader
          eyebrow="Account"
          title="Your dashboard"
          subtitle="Sign in to follow members and tickers, see their latest filings in one place, and get them by email."
        />
        {notice ? <Notice>{notice}</Notice> : null}
        <div className="max-w-[440px]">
          <SignInPanel
            next="/account"
            error={null}
            googleEnabled={accounts && googleCredentials() !== null}
            emailEnabled={accounts && resendConfigured()}
          />
        </div>
      </div>
    );
  }

  const follows = { members: account.members, tickers: account.tickers };
  const total = follows.members.length + follows.tickers.length + account.insiders.length;
  const everyFiling = Boolean(account.congressFeed && account.emailAlerts);

  if (total === 0 && !everyFiling) return <Welcome notice={notice} emailAlerts={account.emailAlerts} account={account} />;

  return (
    <div className={PAGE_STACK}>
      <DashboardSync follows={[...follows.members, ...follows.tickers, ...account.insiders].join(",")} />
      <PageHeader
        eyebrow={account.email}
        title="Your dashboard"
        subtitle={<Summary account={account} />}
        aside={
          <a href="#settings" className={cn(BUTTON, "h-9")}>
            <Settings2 className="size-3.5" aria-hidden />
            Email settings
          </a>
        }
      />

      {notice ? <Notice>{notice}</Notice> : null}

      {total > 0 ? <Following follows={follows} ciks={account.insiders} /> : null}
      {total < SUGGEST_BELOW ? <Suggestions follows={follows} /> : null}

      {everyFiling && total === 0 ? <EveryFiling /> : null}
      {follows.members.length + follows.tickers.length > 0 ? <CongressActivity follows={follows} /> : null}
      <InsiderActivity tickers={follows.tickers} ciks={account.insiders} />
      <ClusterAlerts tickers={follows.tickers} clustersOn={account.clusters} />

      <AskCard ticker={follows.tickers[0] ?? null} />
      <SettingsSection account={account} />
    </div>
  );
}

/** Below this many follows the dashboard keeps suggesting more. */
const SUGGEST_BELOW = 4;
/** Follow cards shown before "Show all": three rows on a wide screen. */
const CARDS_SHOWN = 9;

/** What the account does for the reader, in a sentence: what is followed and when an email comes. */
function Summary({ account }: { account: StoredSubscription }) {
  const parts = [
    account.members.length ? plural(account.members.length, "member") : null,
    account.tickers.length ? plural(account.tickers.length, "stock") : null,
    account.insiders.length ? plural(account.insiders.length, "insider") : null,
  ].filter((p): p is string => p !== null);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
  return (
    <>
      {list ? `You follow ${list}. ` : ""}
      {!account.emailAlerts
        ? "Daily emails are off."
        : account.congressFeed
          ? "Every new congressional filing lands in your daily email."
          : "New trades land in your daily email."}
      {account.emailAlerts && account.lastSentDate ? ` Last one: ${shortDate(account.lastSentDate)}.` : ""}
    </>
  );
}

/**
 * A new account's first screen: nothing is followed yet, so there is nothing
 * to report. It asks for a few follows, with real members and stocks one tap
 * away, and says what each tap gets the reader.
 */
function Welcome({ notice, emailAlerts, account }: { notice: string | null; emailAlerts: boolean; account: StoredSubscription }) {
  return (
    <div className={PAGE_STACK} data-welcome>
      <PageHeader
        eyebrow="You’re in"
        title="Who should we watch for you?"
        subtitle={
          emailAlerts
            ? "Follow a few members or stocks. When one files a new trade, it’s in your inbox: one email a day at most, none when nothing happens."
            : "Follow a few members or stocks and their new trades show up here. Daily emails are off; you can turn them on below."
        }
      >
        <FindForm />
      </PageHeader>
      {notice ? <Notice>{notice}</Notice> : null}
      <Suggestions follows={{ members: [], tickers: [] }} welcome />
      <Card className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <p className="text-[17px] font-semibold tracking-[-0.015em] text-foreground">Can’t choose?</p>
          <p className="mt-0.5 text-[14px] text-muted-foreground">
            Get every new stock trade Congress discloses, in the same daily email.
          </p>
        </div>
        <EveryFilingButton />
      </Card>
      <WelcomeFinish />
      <SettingsSection account={account} />
    </div>
  );
}

/** Finds anyone by name: the site's own search, whose results lead to pages with a Follow button. */
function FindForm() {
  return (
    <form method="get" action="/search" role="search" aria-label="Find someone to follow" className="flex max-w-xl items-center gap-2.5">
      <label className="relative min-w-0 flex-1">
        <span className="sr-only">Find a member, stock or company to follow</span>
        <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <input
          type="search"
          name="q"
          required
          maxLength={80}
          placeholder="Pelosi, NVDA, Microsoft…"
          className={cn(FIELD, "h-11 rounded-full pl-10 pr-4 text-[15px]")}
        />
      </label>
      <button type="submit" className={cn(BUTTON, "h-11 px-5 text-[15px]")}>
        Find
      </button>
    </form>
  );
}

/** Members and stocks to follow next, each with the count that put it there. */
async function Suggestions({ follows, welcome = false }: { follows: { members: string[]; tickers: string[] }; welcome?: boolean }) {
  let picks: FollowSuggestions;
  try {
    picks = await getFollowSuggestions(follows, welcome ? 6 : 3);
  } catch (e) {
    return welcome ? <DataError error={e} context="Suggestions" /> : null;
  }
  const from = welcome ? "welcome" : "dashboard_suggestion";
  return (
    <section>
      {welcome ? null : <SectionTitle kicker="Worth a look">Follow a few more</SectionTitle>}
      <div className="grid gap-3 lg:grid-cols-2 lg:gap-5">
        <PickList title="Busiest in Congress" note={`Most trades, last ${SUGGESTION_DAYS} days`}>
          {picks.members.map((m) => (
            <PickRow
              key={m.bioguide_id}
              mark={<MemberAvatar name={m.member_name} bioguideId={m.bioguide_id} size="lg" />}
              href={memberHref(m.member_name, m.bioguide_id)}
              name={memberLabel(m.member_name, null, m.state, m.district, m.chamber)}
              meta={plural(m.trades, "trade")}
              follow={<FollowButton kind="member" id={m.bioguide_id} label={m.member_name} from={from} />}
            />
          ))}
        </PickList>
        <PickList title="Stocks Congress trades" note={`Most members, last ${SUGGESTION_DAYS} days`}>
          {picks.tickers.map((t) => (
            <PickRow
              key={t.ticker}
              mark={<SymbolMark symbol={t.ticker} size="lg" />}
              href={tickerHref(t.ticker)}
              name={assetLabel(t.asset_name, { ticker: t.ticker }) || t.ticker}
              meta={`${t.ticker} · ${plural(t.politicians, "member")} traded it`}
              follow={<FollowButton kind="ticker" id={t.ticker} label={t.ticker} from={from} />}
            />
          ))}
        </PickList>
      </div>
    </section>
  );
}

function PickList({ title, note, children }: { title: string; note: string; children: React.ReactNode }) {
  return (
    <Card className="p-0 sm:p-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 px-4 pb-1 pt-4 sm:px-5">
        <h3 className="text-[17px] font-semibold tracking-[-0.015em] text-foreground">{title}</h3>
        <p className="text-[12.5px] text-muted-foreground">{note}</p>
      </div>
      <ul className="inset-rows px-2 pb-2 [--sep-inset:3.75rem] sm:px-3">{children}</ul>
    </Card>
  );
}

function PickRow({
  mark,
  href,
  name,
  meta,
  follow,
}: {
  mark: React.ReactNode;
  href: string;
  name: string;
  meta: string;
  follow: React.ReactNode;
}) {
  return (
    <li className="flex items-center gap-3 px-2 py-2.5">
      {mark}
      <div className="min-w-0 flex-1">
        <a href={href} className="block truncate text-[15px] font-semibold text-foreground hover:underline" title={name}>
          {name}
        </a>
        <p className="tabular truncate text-[13px] text-muted-foreground">{meta}</p>
      </div>
      <span data-welcome-pick className="shrink-0">
        {follow}
      </span>
    </li>
  );
}

/** Everything followed, one card each, with a search for the next one. */
async function Following({ follows, ciks }: { follows: { members: string[]; tickers: string[] }; ciks: string[] }) {
  let members: FollowedMember[];
  let tickers: FollowedTicker[];
  let people: (InsiderPerson | null)[];
  try {
    [members, tickers, people] = await Promise.all([
      getFollowedMembers(follows.members),
      getFollowedTickers(follows.tickers),
      Promise.all(ciks.map((c) => getInsiderPerson(c).catch(() => null))),
    ]);
  } catch (e) {
    return <DataError error={e} context="What you follow" />;
  }
  const cards = [
    ...members.map((m) => <MemberCard key={m.bioguide_id} m={m} />),
    ...tickers.map((t) => <TickerCard key={t.ticker} t={t} />),
    ...ciks.map((cik, i) => <InsiderCard key={cik} cik={cik} p={people[i]} />),
  ];
  const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-3";
  return (
    <section>
      <SectionTitle>Following</SectionTitle>
      <ul className={grid}>{cards.slice(0, CARDS_SHOWN)}</ul>
      {cards.length > CARDS_SHOWN ? (
        <details className="group mt-3">
          <summary className={cn(BUTTON, "cursor-pointer list-none group-open:hidden [&::-webkit-details-marker]:hidden")}>
            Show all {cards.length}
          </summary>
          <ul className={grid}>{cards.slice(CARDS_SHOWN)}</ul>
        </details>
      ) : null}
      <div className="mt-4">
        <FindForm />
      </div>
    </section>
  );
}

const FOLLOW_CARD =
  "flex min-w-0 items-start gap-3 rounded-tile border border-black/[0.05] bg-card p-4 shadow-card dark:border-white/[0.09]";

function MemberCard({ m }: { m: FollowedMember }) {
  const name = m.name ?? m.bioguide_id;
  const r = m.record;
  return (
    <li data-followed-member={m.bioguide_id} className={FOLLOW_CARD}>
      <MemberAvatar name={name} bioguideId={m.bioguide_id} size="lg" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <a href={memberHref(name, m.bioguide_id)} className="truncate text-[15px] font-semibold hover:underline">
            {memberLabel(name, null, m.state, m.district, m.chamber)}
          </a>
          <PartyBadge party={m.party} />
        </div>
        {r ? (
          <CardFacts>
            <span>
              {plural(r.trades, "trade")}, {lastTradedLabel(r.last_tx_date, r.transcribed)}
            </span>
            <span>Disclosed {range(r.volume_min, r.volume_max)}</span>
          </CardFacts>
        ) : (
          <CardFacts>
            <span>No disclosed trades yet</span>
          </CardFacts>
        )}
      </div>
      <UnfollowButton kind="member" id={m.bioguide_id} label={name} />
    </li>
  );
}

function CardFacts({ children }: { children: React.ReactNode }) {
  return <p className="tabular mt-0.5 flex flex-col text-[13px] leading-[1.45] text-muted-foreground">{children}</p>;
}

/** Congress and Form 4 stay on lines of their own: the two are never added together. */
function TickerCard({ t }: { t: FollowedTicker }) {
  const c = t.congress;
  const i = t.insiders;
  const name = assetLabel(c?.asset_name ?? i?.issuer_name, { ticker: t.ticker });
  return (
    <li data-followed-ticker={t.ticker} className={FOLLOW_CARD}>
      <SymbolMark symbol={t.ticker} size="lg" />
      <div className="min-w-0 flex-1">
        <a href={tickerHref(t.ticker)} className="block truncate text-[15px] font-semibold hover:underline" title={name || undefined}>
          {t.ticker}
          {name ? <span className="font-normal text-muted-foreground"> {name}</span> : null}
        </a>
        <CardFacts>
          <span>
            Congress: {c ? `${plural(c.trades, "trade")} by ${plural(c.politicians, "member")}` : "no trades"}
          </span>
          <span>
            Insiders:{" "}
            {i ? (
              <a href={insiderIssuerHref(t.ticker)} className="hover:underline">
                {plural(i.trades, "trade")} by {plural(i.insiders, "insider")}
              </a>
            ) : (
              "no open-market trades on file"
            )}
          </span>
        </CardFacts>
      </div>
      <UnfollowButton kind="ticker" id={t.ticker} label={t.ticker} />
    </li>
  );
}

function InsiderCard({ cik, p }: { cik: string; p: InsiderPerson | null }) {
  const name = p?.name ?? `CIK ${cik}`;
  return (
    <li data-followed-insider={cik} className={FOLLOW_CARD}>
      <MemberAvatar name={name} size="lg" />
      <div className="min-w-0 flex-1">
        <a href={insiderHref(p?.name, cik)} className="block truncate text-[15px] font-semibold hover:underline">
          {name}
        </a>
        <CardFacts>
          {p ? (
            <>
              <span>Corporate insider{p.latest_ticker ? `, ${p.latest_ticker}` : ""}</span>
              <span>
                {plural(p.trades, "trade")}, last {shortDate(p.last_tx_date)}
              </span>
            </>
          ) : (
            <span>No stored Form 4 as primary reporting owner</span>
          )}
        </CardFacts>
      </div>
      <UnfollowButton kind="insider" id={cik} label={name} />
    </li>
  );
}

/** For a reader who takes every filing and follows no one: the newest trades from all of Congress. */
async function EveryFiling() {
  try {
    const rows = await getTransactions({ limit: 20 });
    return (
      <section>
        <SectionTitle kicker="In your daily email" right={<a href="/feed" className="ink-link text-[13px]">Full feed →</a>}>
          Latest from Congress
        </SectionTitle>
        <FeedList rows={rows} empty="No disclosed congressional trades yet." />
      </section>
    );
  } catch (e) {
    return <DataError error={e} context="Congressional trades" />;
  }
}

/** The chat needs an account, so this is the first page where it can be offered as usable. */
function AskCard({ ticker }: { ticker: string | null }) {
  const question = ticker ? `Who in Congress traded ${ticker} recently?` : "Which stocks did the most members of Congress trade recently?";
  return (
    <Card className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
      <div>
        <p className="text-[17px] font-semibold tracking-[-0.015em] text-foreground">Got a question? Ask FatCat.</p>
        <p className="mt-0.5 text-[14px] text-muted-foreground">Try “{question}” Answers link to the filings.</p>
      </div>
      <TrackedLink href={`/chat?q=${encodeURIComponent(question)}`} event="dashboard_ask_click" className={cn(BUTTON, "h-10 self-start px-5 text-[14px] sm:self-auto")}>
        <MessageCircle className="size-4" aria-hidden />
        Ask it
      </TrackedLink>
    </Card>
  );
}

function SettingsSection({ account }: { account: StoredSubscription }) {
  return (
    <section id="settings" className="scroll-mt-24">
      <SectionTitle>Settings</SectionTitle>
      <AccountSettings
        initial={{
          email: account.email,
          members: account.members,
          tickers: account.tickers,
          insiders: account.insiders,
          clusters: account.clusters,
          weeklyDigest: account.weeklyDigest,
          congressFeed: Boolean(account.congressFeed),
          emailAlerts: account.emailAlerts,
        }}
      />
    </section>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <p role="status" className="rounded-[18px] bg-card px-4 py-3 text-[14px] font-medium text-foreground ring-1 ring-black/[0.08] dark:ring-white/[0.12]">
      {children}
    </p>
  );
}

async function CongressActivity({ follows }: { follows: { members: string[]; tickers: string[] } }) {
  try {
    const rows = await getFollowedTrades(follows, 20);
    return (
      <section>
        <SectionTitle kicker="Latest filings" right={<a href={`/feed?watch=${encodeURIComponent([...follows.members, ...follows.tickers].join(","))}#trades`} className="ink-link text-[13px]">Full Following feed →</a>}>
          Congressional trades
        </SectionTitle>
        <FeedList rows={rows} empty="Nothing you follow has a disclosed congressional trade yet." />
      </section>
    );
  } catch (e) {
    return <DataError error={e} context="Congressional trades" />;
  }
}

async function InsiderActivity({ tickers, ciks }: { tickers: string[]; ciks: string[] }) {
  if (tickers.length === 0 && ciks.length === 0) return null;
  try {
    const rows = await getFollowedInsiderTrades(tickers, 15, ciks);
    return (
      <section>
        <SectionTitle kicker="Latest filings">Corporate insider trades</SectionTitle>
        <p className="mb-3 max-w-[68ch] text-[13px] text-muted-foreground">
          SEC Form 4 open-market trades by the insiders you follow and in the tickers you follow. Values are shares ×
          reported price, kept apart from congressional amounts.
        </p>
        {rows.length ? (
          <InsiderTradeList trades={rows} showIssuer />
        ) : (
          <Quiet>No open-market Form 4 trades by the insiders or in the tickers you follow.</Quiet>
        )}
      </section>
    );
  } catch (e) {
    return <DataError error={e} context="Insider trades" />;
  }
}

async function ClusterAlerts({ tickers, clustersOn }: { tickers: string[]; clustersOn: boolean }) {
  if (tickers.length === 0) return null;
  try {
    const alerts = await getFollowedClusterAlerts(tickers, 5);
    return (
      <section>
        <SectionTitle kicker="Alerts" right={<a href="/alerts" className="ink-link text-[13px]">Alert log →</a>}>
          Clusters in your tickers
        </SectionTitle>
        <p className="mb-3 max-w-[68ch] text-[13px] text-muted-foreground">
          Times several members of Congress, or several insiders, traded one of your tickers the same way.{" "}
          {clustersOn
            ? "Your digest includes every cluster alert."
            : "Turn on cluster alerts in Settings to get them by email."}{" "}
          A cluster is not evidence of wrongdoing.
        </p>
        {alerts.length ? (
          <AlertLog>
            {alerts.map((a) => (
              <AlertRowCard key={a.id} alert={a} />
            ))}
          </AlertLog>
        ) : (
          <Quiet>No cluster alert has named a ticker you follow yet.</Quiet>
        )}
      </section>
    );
  } catch (e) {
    return <DataError error={e} context="Cluster alerts" />;
  }
}
