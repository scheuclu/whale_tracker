import { ChevronRight } from "lucide-react";
import { COUNT_NOUN, getAlerts, isInsiderKind, type AlertKind, type AlertRow } from "@/lib/alert-queries";
import { insiderIssuerHref, memberHref, range, relativeTime, tickerHref } from "@/lib/format";
import { plural } from "@/lib/site";
import { LIST_FOOT_LINK } from "./grouped-list";
import { LiveRelativeTime } from "./live-relative-time";
import { MoneyText } from "./money";
import { TrackedLink } from "./tracked-link";
import { ActionBadge, PartyBadge } from "./ui";

/*
 * "What you'd have been told this week": the latest alerts from the alert
 * log (`getAlerts`, one row per message sent), the proof that alerts happen
 * and what they look like, right under the sign-up. Only the kinds the
 * front page's email carries: congressional filings (and the per-trade
 * messages for watched members and options) and the two cluster kinds; the
 * insider rule alerts go to Telegram and X only.
 *
 * Amounts as the alert log holds them: a congressional figure is the
 * disclosed range (an open top bracket as ≥floor), never its midpoint; an
 * insider figure is shares × the reported price and says so. Times are
 * recomputed in the browser (`LiveRelativeTime`): the page is CDN-cached.
 */

const EMAIL_KINDS = new Set(["filing", "watchlist", "options", "cluster", "insider_cluster"]);
const SHOWN = 5;
const WEEK_DAYS = 7;
export const ALERT_CLICK_EVENT = "home_alert_click";

const KIND_TEXT: Record<string, string> = {
  filing: "Congress · new filing",
  watchlist: "Congress · watched member",
  options: "Congress · option trade",
  cluster: "Congress · cluster",
  insider_cluster: "Insiders · cluster",
};

function hrefOf(a: AlertRow): string {
  const symbol = a.ticker && !/^\d{10}$/.test(a.ticker) ? a.ticker : null;
  if ((a.kind === "filing" || a.kind === "watchlist" || a.kind === "options") && a.member_name) {
    return memberHref(a.member_name, a.bioguide_id);
  }
  if (symbol) return isInsiderKind(a.kind) ? insiderIssuerHref(symbol) : tickerHref(symbol);
  return "/alerts";
}

/** The disclosed range, or shares × reported price; nothing when the log kept no figure. */
function Amount({ a }: { a: AlertRow }) {
  if (a.volume_min_cents == null) return null;
  const insider = isInsiderKind(a.kind);
  return (
    <span
      className="tabular whitespace-nowrap text-[13px] text-ink-2"
      title={insider ? "shares × reported price" : "the disclosed bracket range, as filed"}
    >
      <MoneyText value={range(a.volume_min_cents, a.volume_max_cents)} />
      {insider ? <span className="text-muted-foreground"> · shares × price</span> : null}
    </span>
  );
}

function Subject({ a }: { a: AlertRow }) {
  const action = a.direction === "buy" ? "purchase" : a.direction === "sell" ? "sale" : null;
  const symbol = a.ticker && !/^\d{10}$/.test(a.ticker) ? a.ticker : null;
  const member = a.kind === "filing" || a.kind === "watchlist" || a.kind === "options";
  const ticker = symbol ? <span className="text-[14px] font-semibold tracking-[-0.01em] text-foreground">{symbol}</span> : null;
  // A filing leads with who filed; a cluster with the stock.
  if (member && a.member_name) {
    return (
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 truncate text-[14px] font-semibold text-foreground">{a.member_name}</span>
        <PartyBadge party={a.party} />
        {action ? <ActionBadge action={action} /> : null}
        {ticker}
        {!symbol && a.filing_tickers ? (
          <span className="text-[13px] text-muted-foreground">{plural(a.filing_tickers, "ticker")}</span>
        ) : null}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {action ? <ActionBadge action={action} /> : null}
      {ticker}
      <span className="text-[13px] text-muted-foreground">
        {a.politician_count} {COUNT_NOUN[a.kind as AlertKind] ?? "filers"}
        {a.window_days > 0 ? ` in ${a.window_days} days` : ""}
      </span>
    </span>
  );
}

export async function AlertsThisWeek() {
  let rows: AlertRow[] = [];
  try {
    rows = (await getAlerts({ limit: 200 })).filter((a) => EMAIL_KINDS.has(a.kind));
  } catch {
    return null;
  }
  if (!rows.length) return null;
  const weekAgo = Date.now() - WEEK_DAYS * 86_400_000;
  const thisWeek = rows.filter((a) => Date.parse(a.fired_at) >= weekAgo);
  const congress = thisWeek.filter((a) => !isInsiderKind(a.kind)).length;
  const insider = thisWeek.length - congress;
  const shown = rows.slice(0, SHOWN);

  return (
    <section aria-labelledby="alerts-this-week" data-home-alerts>
      <div className="mb-3.5 flex flex-wrap items-end justify-between gap-x-4 gap-y-1 sm:mb-4">
        <div>
          <p className="apple-section-kicker mb-1.5">The alert log</p>
          <h2 id="alerts-this-week" className="font-display text-[24px] font-bold leading-[1.12] tracking-[-0.025em] text-foreground sm:text-[28px]">
            {thisWeek.length ? "What you’d have been told this week" : "What you’d have been told lately"}
          </h2>
        </div>
        {thisWeek.length ? (
          <p className="text-[13px] text-muted-foreground">
            Last {WEEK_DAYS} days: {plural(congress, "congressional alert")}
            {insider ? `, ${plural(insider, "insider cluster")}` : ""}
          </p>
        ) : null}
      </div>
      <div className="tile overflow-hidden">
        <ol>
          {shown.map((a, i) => (
            <li key={a.id} className="border-b border-border last:border-b-0">
              <TrackedLink
                href={hrefOf(a)}
                event={ALERT_CLICK_EVENT}
                props={{ kind: a.kind, position: i + 1 }}
                className="group flex items-center gap-3 px-4 py-3 transition-colors duration-(--dur-fast) hover:bg-[var(--feed-hover)] sm:gap-4 sm:px-5"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-[11.5px] font-medium text-muted-foreground">{KIND_TEXT[a.kind] ?? a.kind}</span>
                  <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <Subject a={a} />
                    <Amount a={a} />
                  </span>
                </span>
                <time dateTime={a.fired_at} className="tabular shrink-0 text-[12px] text-muted-foreground">
                  <LiveRelativeTime iso={a.fired_at} initial={relativeTime(a.fired_at)} />
                </time>
                <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
              </TrackedLink>
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3 sm:px-5">
          <p className="text-[12.5px] text-muted-foreground">
            Congressional amounts are the ranges filed; insider values are shares × the reported price.
          </p>
          <a href="/alerts" className={LIST_FOOT_LINK}>
            Every alert sent
            <ChevronRight aria-hidden className="size-3.5" strokeWidth={2.25} />
          </a>
        </div>
      </div>
    </section>
  );
}
