import {
  KIND_LABEL,
  getAlerts,
  isInsiderKind,
  type AlertKind,
  type AlertRow,
} from "./alert-queries";
import { monthDay, todayIso } from "./feed";
import { ACTION_LABEL, filingAnchor, insiderIssuerHref, memberHref, price, range, shares, tickerHref, usd } from "./format";
import { filedAfter, isClusterAlert, isListedInsiderTrade } from "./disclosure-window";
import { getDb } from "./db";
import { getInsiderTrades, type InsiderTradeRow } from "./insider-queries";
import { FOLLOW_LINK_TTL_SECONDS, followWhen, type FollowTarget } from "./notify";
import { getTransactions, type TransactionRow } from "./queries";
import { absoluteUrl, SITE_NAME } from "./site";
import type { StoredSubscription } from "./subscription-store";
import {
  signSubscriptionToken,
  VERIFY_TTL_SECONDS,
} from "./subscription-token";

type Env = Record<string, string | undefined>;

export function resendConfigured(env: Env = process.env): boolean {
  return Boolean(env.RESEND_API_KEY?.trim());
}

export function resendFromAddress(env: Env = process.env): string {
  return env.RESEND_FROM?.trim() || `${SITE_NAME} <alerts@fatcatwatch.com>`;
}

export interface DigestMatches {
  sinceDate: string;
  /** Every congressional filing (the Congress feed), or only the rows of followed members and stocks. */
  congressScope: "all" | "followed";
  congressTrades: TransactionRow[];
  insiderTrades: InsiderTradeRow[];
  clusterAlerts: AlertRow[];
}

export function hasDigestMatches(m: DigestMatches): boolean {
  return m.congressTrades.length > 0 || m.insiderTrades.length > 0 || m.clusterAlerts.length > 0;
}

/** SQLite's "no limit": the digest's window bounds the read, never a row count. */
const ALL_ROWS = -1;

/** How far back a filing's own date may lie and still be news to the digest's ingest clock. */
export const DIGEST_FILING_AGE_DAYS = 14;

/**
 * The newest pipeline stamp in the database the dispatcher reads: what a
 * digest matched now has covered, stored as the record's `lastSentThrough`.
 * Taken from the data rather than the clock because the dashboard reads the
 * committed database, which a pipeline run reaches up to twenty minutes
 * after it stamped what it found; a clock reading would skip those rows.
 */
export async function digestWatermark(): Promise<string | null> {
  const db = await getDb();
  const row = db
    .prepare(
      `SELECT MAX(x) AS x FROM (
         SELECT MAX(first_seen_at) AS x FROM filings
         UNION ALL SELECT MAX(first_seen_at) FROM insider_filings
         UNION ALL SELECT MAX(fired_at) FROM alerts)`
    )
    .get() as { x: string | null } | undefined;
  return row?.x ?? null;
}

/** An ISO stamp at second precision, the way the pipeline writes `first_seen_at` / `fired_at`. */
function isoSeconds(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 19)}Z`;
}

/**
 * What became known after the last digest was sent (`sinceAt`), by the
 * pipeline's own clock: congressional filings it first saw since then
 * (`first_seen_at`) that were announced rather than backfilled, and Form 4
 * filings it first saw since then whose own date is recent (a history
 * backfill re-reads old Form 4s and must not mail them as news).
 */
async function seenSince(sinceAt: string): Promise<{ congress: Set<string>; insider: Set<string> }> {
  const db = await getDb();
  const at = isoSeconds(sinceAt);
  const oldest = new Date(Date.parse(sinceAt) - DIGEST_FILING_AGE_DAYS * 86_400_000).toISOString().slice(0, 10);
  const congress = db
    .prepare(`SELECT doc_id FROM filings WHERE first_seen_at > ? AND status IN ('parsed', 'notified')`)
    .all(at) as { doc_id: string }[];
  const insider = db
    .prepare(`SELECT accession FROM insider_filings WHERE first_seen_at > ? AND filing_date >= ?`)
    .all(at, oldest) as { accession: string }[];
  return { congress: new Set(congress.map((r) => r.doc_id)), insider: new Set(insider.map((r) => r.accession)) };
}

/**
 * Finds new congressional filings, Form 4 insider filings, and cluster alerts
 * for a subscriber since their last digest.
 *
 * With `sinceAt` (the moment the last digest went out, `lastSentAt`), "new"
 * is by the pipeline's clock: what it first saw, or sent as an alert, after
 * that moment. Filings reach the index one to three days after the date on
 * them (and the digest goes out at 13:00 UTC), so comparing the filing's own
 * date with the last digest's day missed every filing indexed after that
 * day's digest yet dated on or before it: for a daily reader, most of them.
 * Without `sinceAt` (a record that has never been sent one since this was
 * kept), the filing's own date must be after `sinceDate`, as before.
 *
 * Congressional trades and Form 4 insider trades are kept in separate lists
 * and never summed together (CLAUDE.md).
 */
export async function matchSubscriberDigest(
  sub: Pick<StoredSubscription, "members" | "tickers" | "clusters"> & { insiders?: string[]; congressFeed?: boolean },
  sinceDate: string,
  sinceAt: string | null = null
): Promise<DigestMatches> {
  const insiderCiks = sub.insiders ?? [];
  const hasWatch = sub.members.length > 0 || sub.tickers.length > 0;
  const seen = sinceAt && !Number.isNaN(Date.parse(sinceAt)) ? await seenSince(sinceAt).catch(() => null) : null;
  // Without the ingest clock, what counts as "since" is lib/disclosure-window.ts, shared with /weekly.
  const newer = (filed: string | null) => filedAfter(filed, sinceDate);
  const newCongress = (r: TransactionRow) => (seen ? seen.congress.has(r.doc_id) : newer(r.filing_date));
  const newInsider = (r: InsiderTradeRow) => (seen ? seen.insider.has(r.accession) : newer(r.filing_date));
  const newAlert = (a: AlertRow) =>
    seen && sinceAt ? Date.parse(a.fired_at) > Date.parse(sinceAt) : filedAfter(a.fired_at, sinceDate);

  // Newest filings first, per followed item: the digest is about what was
  // disclosed since the last one, and a late filing carries an old trade date.
  // The query reads the digest's own window and every row in it (the email
  // lists them by filing: `digestFilings`). It used to read the newest 1,000
  // rows (60 for a watchlist) and cut the window out of those: McBath's
  // 3,013-row filing of 2026-12-22 filled both, and every other member's
  // filing of those days went missing from the digest without a word.
  const congressWindow = {
    order: "filed" as const,
    limit: ALL_ROWS,
    ...(seen ? { docIds: [...seen.congress] } : { filedFrom: sinceDate }),
  };
  const [rawCongress, insiderLists, rawAlerts] = await Promise.all([
    sub.congressFeed
      ? getTransactions(congressWindow).catch(() => [] as TransactionRow[])
      : hasWatch
      ? getTransactions({
          watch: { members: sub.members, tickers: sub.tickers },
          ...congressWindow,
        }).catch(() => [] as TransactionRow[])
      : Promise.resolve([] as TransactionRow[]),
    Promise.all([
      ...sub.tickers.map((ticker) => getInsiderTrades({ ticker, order: "filed", limit: 40 })),
      ...insiderCiks.map((cik) => getInsiderTrades({ cik, order: "filed", limit: 40 })),
    ]).catch(() => [] as InsiderTradeRow[][]),
    sub.clusters
      ? getAlerts({ limit: 40 }).catch(() => [] as AlertRow[])
      : Promise.resolve([] as AlertRow[]),
  ]);

  const congressTrades = rawCongress.filter(newCongress);
  const ids = new Set<number>();
  const insiderTrades = insiderLists
    .flat()
    .filter((r) => newInsider(r) && isListedInsiderTrade(r) && !ids.has(r.id) && (ids.add(r.id), true))
    .sort((a, b) => b.filing_date.localeCompare(a.filing_date) || b.id - a.id);
  const clusterAlerts = rawAlerts.filter((a) => isClusterAlert(a) && newAlert(a));

  return {
    sinceDate,
    congressScope: sub.congressFeed ? "all" : "followed",
    congressTrades,
    insiderTrades,
    clusterAlerts,
  };
}

/** Filings the email lists before it counts the rest. */
const FILINGS_LISTED = 20;
/** Trades named on a filing's line. */
const TRADES_NAMED = 3;

export type DigestFiling = {
  docId: string;
  /** The filing's trades in this digest, largest disclosed bracket first. */
  trades: TransactionRow[];
};

/** Largest first by the bracket's floor, an open-ended one first among equal floors: `TRANSACTION_ORDER.amount`. */
function byDisclosedSize(a: TransactionRow, b: TransactionRow): number {
  const floor = (r: TransactionRow) => r.amount_exact_cents ?? r.amount_min_cents ?? -1;
  const ceiling = (r: TransactionRow) =>
    r.amount_exact_cents ?? r.amount_max_cents ?? (r.amount_min_cents == null ? -1 : Infinity);
  if (floor(a) !== floor(b)) return floor(b) - floor(a);
  return ceiling(a) === ceiling(b) ? 0 : ceiling(b) - ceiling(a);
}

/**
 * The digest's congressional rows as filings, in the order the rows came
 * (newest filing first). One line a filing, because a line a trade let one
 * 3,013-trade filing (McBath, 2026-12-22) fill the whole email.
 */
export function digestFilings(rows: TransactionRow[]): DigestFiling[] {
  const byDoc = new Map<string, TransactionRow[]>();
  for (const r of rows) {
    const trades = byDoc.get(r.doc_id);
    if (trades) trades.push(r);
    else byDoc.set(r.doc_id, [r]);
  }
  return [...byDoc].map(([docId, trades]) => ({ docId, trades: trades.sort(byDisclosedSize) }));
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function subscriptionActionUrls(email: string, secret: string, nowSeconds = Math.floor(Date.now() / 1000)) {
  const verifyToken = signSubscriptionToken(
    { purpose: "verify", email, exp: nowSeconds + VERIFY_TTL_SECONDS },
    secret
  );
  const unsubscribeToken = signSubscriptionToken({ purpose: "unsubscribe", email }, secret);

  return {
    verifyUrl: absoluteUrl(`/api/alerts/verify?token=${encodeURIComponent(verifyToken)}`),
    // Managing needs a sign-in now; the link is the dashboard itself.
    manageUrl: absoluteUrl("/account"),
    unsubscribeUrl: absoluteUrl(`/api/alerts/unsubscribe?token=${encodeURIComponent(unsubscribeToken)}`),
  };
}

/**
 * The emailed sign-in link (`lib/auth.ts`). Transactional, so it carries no
 * unsubscribe link: it is sent once, only because someone asked for it.
 */
export function renderSignInEmail(signInUrl: string): { subject: string; html: string; text: string } {
  const subject = `Your ${SITE_NAME} sign-in link`;
  const text = [
    `Sign in to ${SITE_NAME}`,
    "",
    "Open this link to sign in. It expires in 15 minutes:",
    signInUrl,
    "",
    "If you did not ask to sign in, ignore this email: nothing happens unless the link is opened.",
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1d1d1f;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:20px;padding:28px;border:1px solid rgba(0,0,0,0.08);">
      <p style="margin:0;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6e6e73;">${escapeHtml(SITE_NAME)}</p>
      <h1 style="margin:8px 0 12px;font-size:22px;line-height:1.25;letter-spacing:-0.02em;">Sign in to ${escapeHtml(SITE_NAME)}</h1>
      <p style="margin:0 0 18px;font-size:15px;line-height:1.5;color:#424245;">
        Click below to sign in. The link expires in 15 minutes.
      </p>
      <p style="margin:24px 0;">
        <a href="${escapeHtml(signInUrl)}" style="display:inline-block;background:#1d1d1f;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:10px 20px;border-radius:999px;">
          Sign in
        </a>
      </p>
      <p style="margin:20px 0 0;padding-top:16px;border-top:1px solid #e5e5ea;font-size:12px;line-height:1.5;color:#6e6e73;">
        If you did not ask to sign in, ignore this email: nothing happens unless the link is opened.
      </p>
    </div>
  </body>
</html>`;

  return { subject, html, text };
}

/**
 * The "Email me" confirmation (`lib/notify.ts`): the double opt-in. Nothing
 * is sent about the follow, and nothing is stored, until this link is opened.
 * `label` comes from the database (a member's or insider's name, a symbol),
 * never from the request, so the form cannot put words in our emails.
 */
export function renderFollowConfirmEmail(
  confirmUrl: string,
  follow: FollowTarget,
  label: string
): { subject: string; html: string; text: string } {
  const when = followWhen(follow.kind, label);
  // The feed's "when" is a whole sentence; the subject line keeps it short.
  const subject = follow.kind === "feed" ? "Confirm: email me when Congress trades stocks" : `Confirm: email me ${when}`;
  const minutes = Math.round(FOLLOW_LINK_TTL_SECONDS / 60);
  const what = `You asked ${SITE_NAME} to email you ${when}. Confirm to start: this follows ${label} and signs you in, no password needed.`;
  const terms = "At most one email a day, only on days with new filings, and every one has a one-click unsubscribe.";
  const ignore = "If you did not ask for this, ignore this email: nothing is sent and nothing is stored unless the link is opened.";
  const text = [
    subject,
    "",
    what,
    terms,
    "",
    `Open this link to confirm. It expires in ${minutes} minutes:`,
    confirmUrl,
    "",
    ignore,
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1d1d1f;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:20px;padding:28px;border:1px solid rgba(0,0,0,0.08);">
      <p style="margin:0;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6e6e73;">${escapeHtml(SITE_NAME)}</p>
      <h1 style="margin:8px 0 12px;font-size:22px;line-height:1.25;letter-spacing:-0.02em;">Follow ${escapeHtml(label)}?</h1>
      <p style="margin:0 0 10px;font-size:15px;line-height:1.5;color:#424245;">${escapeHtml(what)}</p>
      <p style="margin:0 0 18px;font-size:15px;line-height:1.5;color:#424245;">${escapeHtml(terms)}</p>
      <p style="margin:24px 0;">
        <a href="${escapeHtml(confirmUrl)}" style="display:inline-block;background:#1d1d1f;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:10px 20px;border-radius:999px;">
          Confirm and follow
        </a>
      </p>
      <p style="margin:0;font-size:12px;line-height:1.5;color:#6e6e73;">The link expires in ${minutes} minutes.</p>
      <p style="margin:20px 0 0;padding-top:16px;border-top:1px solid #e5e5ea;font-size:12px;line-height:1.5;color:#6e6e73;">
        ${escapeHtml(ignore)}
      </p>
    </div>
  </body>
</html>`;

  return { subject, html, text };
}

/** An asset's name where there is no ticker: a bond's can run to a paragraph. */
function clip(name: string): string {
  const s = name.replace(/\s+/g, " ").trim();
  return s.length > 48 ? `${s.slice(0, 47).trimEnd()}…` : s;
}

export function renderDigestEmail(
  matches: DigestMatches,
  urls: { manageUrl: string; unsubscribeUrl: string }
): { subject: string; html: string; text: string } {
  const totalCount =
    matches.congressTrades.length + matches.insiderTrades.length + matches.clusterAlerts.length;
  const subject = `${SITE_NAME} daily digest: ${totalCount} new ${totalCount === 1 ? "disclosure" : "disclosures"}`;

  const textLines: string[] = [
    `${SITE_NAME} — Daily Alert Digest (since ${matches.sinceDate})`,
    "Congressional amounts are disclosed bracket ranges (never exact midpoints). Form 4 insider values are shares × reported price and kept separate.",
    "",
  ];

  const htmlSections: string[] = [];

  if (matches.congressTrades.length > 0) {
    const filings = digestFilings(matches.congressTrades);
    const today = todayIso();
    const count = (n: number, noun: string) => `${n.toLocaleString("en-US")} ${n === 1 ? noun : `${noun}s`}`;
    const followed = matches.congressScope === "followed";
    const scope = followed ? "Counts only the trades by members and in stocks you follow." : null;
    textLines.push(
      `CONGRESSIONAL TRADES (${count(matches.congressTrades.length, "trade")} in ${count(filings.length, "filing")} under the STOCK Act):`
    );
    if (scope) textLines.push(scope);

    const itemsHtml = filings.slice(0, FILINGS_LISTED).map(({ docId, trades }) => {
      const r0 = trades[0];
      const named = trades.slice(0, TRADES_NAMED).map((r) => {
        const act = ACTION_LABEL[r.action] ?? r.action;
        const name = r.ticker ?? clip(r.asset_name);
        const amount = r.amount_exact_cents == null && r.amount_min_cents == null
          ? "no amount read"
          : range(r.amount_min_cents, r.amount_max_cents, r.amount_exact_cents);
        // A scan's date is a model's unchecked reading: it stays on the site, where it is marked.
        const traded = r.tx_date && !r.transcribed ? ` (traded ${monthDay(r.tx_date, today)})` : "";
        const label = escapeHtml(name);
        return {
          text: `${act} ${name} ${amount}${traded}`,
          html: `${escapeHtml(act)} ${
            r.ticker
              ? `<strong><a href="${escapeHtml(absoluteUrl(tickerHref(r.ticker)))}" style="color:#1d1d1f;">${label}</a></strong>`
              : label
          } ${escapeHtml(amount)}<span style="color:#6e6e73;">${escapeHtml(traded)}</span>`,
        };
      });
      const facts = [
        count(trades.length, "trade"),
        ...(r0.filing_date ? [`filed ${monthDay(r0.filing_date, today)}`] : []),
        ...(r0.transcribed ? ["transcribed from scan"] : []),
      ].join(" · ");
      // Brackets are wide, so many trades share the top one: then those named are some of the largest, not the largest.
      const tied = trades.length > TRADES_NAMED && byDisclosedSize(trades[TRADES_NAMED - 1], trades[TRADES_NAMED]) === 0;
      const lead = trades.length <= TRADES_NAMED ? "" : tied ? "Among the largest: " : "Largest: ";
      const href = `${absoluteUrl(memberHref(r0.member_name, r0.bioguide_id))}#${filingAnchor(docId)}`;
      textLines.push(`- ${r0.member_name}: ${facts} · ${lead}${named.map((t) => t.text).join("; ")}`);
      return `<li style="padding:8px 0;border-bottom:1px solid #f0f0f2;font-size:14px;line-height:1.45;">
        <strong><a href="${escapeHtml(href)}" style="color:#1d1d1f;text-decoration:none;">${escapeHtml(r0.member_name)}</a></strong>
        <span style="color:#6e6e73;"> · ${escapeHtml(facts)}</span><br>
        ${lead}${named.map((t) => t.html).join("; ")}
      </li>`;
    });

    const rest = filings.slice(FILINGS_LISTED);
    if (rest.length > 0) {
      const more = `+ ${count(rest.length, "more filing")} (${count(rest.reduce((n, f) => n + f.trades.length, 0), "trade")})`;
      const href = absoluteUrl(followed ? "/account" : "/feed");
      textLines.push(`${more}: ${href}`);
      itemsHtml.push(
        `<li style="padding:8px 0;font-size:14px;line-height:1.45;"><a href="${escapeHtml(href)}" style="color:#1d1d1f;">${escapeHtml(more)}</a></li>`
      );
    }
    textLines.push("");
    htmlSections.push(`
      <h2 style="margin:20px 0 8px;font-size:14px;text-transform:uppercase;letter-spacing:0.05em;color:#6e6e73;">
        Congressional STOCK Act Disclosures (Bracket Ranges)
      </h2>
      <p style="margin:0 0 4px;font-size:13px;color:#6e6e73;">${escapeHtml(
        `${count(matches.congressTrades.length, "trade")} in ${count(filings.length, "filing")}, amounts as disclosed.${scope ? ` ${scope}` : ""}`
      )}</p>
      <ul style="list-style:none;margin:0;padding:0;">${itemsHtml.join("")}</ul>
    `);
  }

  if (matches.insiderTrades.length > 0) {
    textLines.push(`CORPORATE INSIDER TRADES (${matches.insiderTrades.length} on SEC Form 4, shares × reported price):`);
    const itemsHtml = matches.insiderTrades.slice(0, 20).map((r) => {
      const act = ACTION_LABEL[r.action] ?? r.action;
      const val = r.amount_exact_cents != null ? usd(r.amount_exact_cents) : "unpriced";
      const sym = r.ticker ?? "—";
      textLines.push(
        `- ${sym} (${r.insider_name ?? "insider"}): ${act} ${val} (${shares(r.shares)} sh @ ${price(r.price_per_share)}) · traded ${r.tx_date ?? "—"}`
      );
      return `<li style="padding:8px 0;border-bottom:1px solid #f0f0f2;font-size:14px;line-height:1.45;">
        <strong><a href="${escapeHtml(absoluteUrl(insiderIssuerHref(sym)))}" style="color:#1d1d1f;">${escapeHtml(sym)}</a></strong>
        · ${escapeHtml(r.insider_name ?? "insider")}
        · ${escapeHtml(act)} <strong>${escapeHtml(val)}</strong>
        <span style="color:#6e6e73;">(${escapeHtml(shares(r.shares))} sh @ ${escapeHtml(price(r.price_per_share))}) · traded ${escapeHtml(r.tx_date ?? "—")}</span>
      </li>`;
    });
    textLines.push("");
    htmlSections.push(`
      <h2 style="margin:20px 0 8px;font-size:14px;text-transform:uppercase;letter-spacing:0.05em;color:#6e6e73;">
        SEC Form 4 Corporate Insiders (Shares × Reported Price)
      </h2>
      <ul style="list-style:none;margin:0;padding:0;">${itemsHtml.join("")}</ul>
    `);
  }

  if (matches.clusterAlerts.length > 0) {
    textLines.push(`HIGH-SIGNAL CLUSTER ALERTS (${matches.clusterAlerts.length}):`);
    const itemsHtml = matches.clusterAlerts.slice(0, 10).map((a) => {
      const insider = isInsiderKind(a.kind);
      const label = KIND_LABEL[a.kind as AlertKind] ?? a.kind;
      const vol =
        a.volume_min_cents != null
          ? insider
            ? `${range(a.volume_min_cents, a.volume_max_cents)} (shares × reported price)`
            : `disclosed ${range(a.volume_min_cents, a.volume_max_cents)} · est. ${usd(a.volume_mid_cents)}`
          : a.volume_mid_cents != null
            ? insider
              ? `${usd(a.volume_mid_cents)} (shares × reported price)`
              : `est. ${usd(a.volume_mid_cents)}`
            : "no amount";
      textLines.push(`- [${label}] ${a.ticker ?? "—"} (${a.direction ?? "mixed"}): ${vol}`);
      return `<li style="padding:8px 0;border-bottom:1px solid #f0f0f2;font-size:14px;line-height:1.45;">
        <strong>${escapeHtml(label)}</strong> · <strong>${escapeHtml(a.ticker ?? "—")}</strong>
        · ${escapeHtml(vol)}
        ${a.participants ? `<span style="color:#6e6e73;"> · ${escapeHtml(a.participants)}</span>` : ""}
      </li>`;
    });
    textLines.push("");
    htmlSections.push(`
      <h2 style="margin:20px 0 8px;font-size:14px;text-transform:uppercase;letter-spacing:0.05em;color:#6e6e73;">
        High-Signal Cluster Alerts
      </h2>
      <ul style="list-style:none;margin:0;padding:0;">${itemsHtml.join("")}</ul>
    `);
  }

  textLines.push(`Manage preferences: ${urls.manageUrl}`);
  textLines.push(`Unsubscribe: ${urls.unsubscribeUrl}`);

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1d1d1f;">
    <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:20px;padding:28px;border:1px solid rgba(0,0,0,0.08);">
      <p style="margin:0;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#6e6e73;">${escapeHtml(SITE_NAME)} · Daily Digest</p>
      <h1 style="margin:8px 0 8px;font-size:22px;line-height:1.25;letter-spacing:-0.02em;">New disclosures on your watchlist</h1>
      <p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#6e6e73;">
        Congressional amounts are disclosed bracket ranges (midpoints are estimates). Corporate insider values are shares × reported price and are never summed with congressional trades.
      </p>
      ${htmlSections.join("")}
      <p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e5e5ea;font-size:12px;line-height:1.5;color:#6e6e73;">
        <a href="${escapeHtml(urls.manageUrl)}" style="color:#424245;text-decoration:underline;">Manage preferences</a>
        &nbsp;·&nbsp;
        <a href="${escapeHtml(urls.unsubscribeUrl)}" style="color:#424245;text-decoration:underline;">One-click unsubscribe</a>
      </p>
    </div>
  </body>
</html>`;

  return { subject, html, text: textLines.join("\n") };
}

export async function sendResendEmail(opts: {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Omitted for a transactional email (the sign-in link): no List-Unsubscribe. */
  unsubscribeUrl?: string;
  env?: Env;
}): Promise<{ ok: boolean; error?: string }> {
  const env = opts.env ?? process.env;
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    return { ok: false, error: "RESEND_API_KEY not configured" };
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: resendFromAddress(env),
      to: [opts.to],
      subject: opts.subject,
      html: opts.html,
      text: opts.text,
      ...(opts.unsubscribeUrl
        ? {
            headers: {
              "List-Unsubscribe": `<${opts.unsubscribeUrl}>`,
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
          }
        : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { ok: false, error: `Resend HTTP ${res.status}: ${body.slice(0, 200)}` };
  }
  return { ok: true };
}
