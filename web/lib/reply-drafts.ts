import { getMemberByBioguide } from "./api-queries";
import { assetLabel } from "./asset-label";
import { BIOGUIDE, SYMBOL } from "./api-format";
import { longDay, moveText } from "./basket";
import { getBasket } from "./basket-queries";
import { getDb } from "./db";
import { memberHref, memberLabel, range, tickerHref, usd } from "./format";
import { getInsiderIssuer } from "./insider-queries";
import { getPoliticianDetail, getTickerDetail, getTransactions, STOCK_ACT_DEADLINE_DAYS, type TransactionRow } from "./queries";
import { absoluteUrl } from "./site";
import { getMemberTrack, points } from "./track-queries";

/**
 * Reply drafts for the operator's X account (/admin). The operator pastes a
 * ticker, a member, or the text of a post they want to answer; this finds the
 * stocks and members it names and writes two or three short replies from the
 * site's own figures, each with one link back here. The operator posts by
 * hand: X allows programmatic replies only to posts that mention or quote the
 * account, and its rules forbid keyword-triggered automated replies
 * (CLAUDE.md, "Public X posts"), so nothing here posts, schedules or calls
 * X. A pasted post link only fills X's own compose link (`replyIntent`),
 * which the operator opens and sends themselves.
 *
 * Every figure comes from the query the linked page uses (the ticker page's
 * `getTickerDetail`, the member page's `getPoliticianDetail`, the track
 * record's `getMemberTrack`, the index's `getBasket`), so a reply never says
 * something its link contradicts. The rules every surface follows apply:
 * amounts are disclosed ranges (`≥floor` for the open-ended bracket, scanned
 * rows not summed), insider values are "shares × reported price" and never
 * added to Congress's, a stock's move is never a profit or a return, a late
 * filing is a paperwork fact. The pasted text is read for names and symbols
 * and then dropped: it is not stored or logged.
 */

/** Analytics tells these visits apart from the automated posts (`utm_source=x`). */
export const REPLY_UTM = "utm_source=x_reply";
/** X counts a post this long, links at 23, wide characters at 2. */
export const X_LIMIT = 280;
const URL_WEIGHT = 23;
// twitter-text's weight-1 ranges, as in src/whale/xpost.py `_LIGHT_RANGES`.
const LIGHT: [number, number][] = [
  [0, 4351],
  [8192, 8205],
  [8208, 8223],
  [8242, 8247],
];
const URL_RE = /https?:\/\/\S+/g;

/** The length X measures a post by (mirrors `xpost.weighted_length`). */
export function xLength(text: string): number {
  const urls = text.match(URL_RE) ?? [];
  let weight = 0;
  for (const ch of text.replace(URL_RE, "")) {
    const c = ch.codePointAt(0)!;
    weight += LIGHT.some(([lo, hi]) => c >= lo && c <= hi) ? 1 : 2;
  }
  return weight + URL_WEIGHT * urls.length;
}

export type ReplyDraft = {
  /** What the draft is about, for the list: "$NVDA", "Rep. Nancy Pelosi (D-CA11)". */
  subject: string;
  /** What kind of fact it quotes: "activity", "latest", "insiders", "timing", "track", "index". */
  kind: string;
  text: string;
  url: string;
  length: number;
};

export type ReplyTargets = {
  tickers: string[];
  bioguides: string[];
  lastNames: string[];
  /** The id of a pasted x.com / twitter.com post link, to reply to it. */
  postId: string | null;
};

/** A short, ordinary word in capitals is not a ticker here, whatever trades under it. */
const NOT_TICKERS = new Set([
  "A", "I", "AI", "CEO", "CFO", "USA", "US", "SEC", "ETF", "IPO", "GDP", "FBI", "CIA", "DOJ", "IRS", "FED", "EU",
  "UK", "NYSE", "STOCK", "ACT", "THE", "AND", "FOR", "NEW", "BUY", "SELL", "SOLD", "HOLD", "NOW", "ALL", "ONE",
  "TWO", "BIG", "LOL", "OMG", "WTF", "IMO", "ATH", "YTD", "EPS", "PE", "Q1", "Q2", "Q3", "Q4", "HOUSE", "RT", "DM",
]);
const CASHTAG_RE = /(?<![\w$])\$([A-Za-z]{1,6}(?:[._][A-Za-z]{1,2})?)(?![A-Za-z0-9_])/g;
const CAPS_RE = /(?<![\w$])([A-Z]{2,5})(?![A-Za-z0-9_])/g;
// A capitalised word, inner capitals included (McConnell, DelBene, LaHood:
// the plain `[A-Z][a-z]+` matched none of them, so no post about Sen.
// McConnell was ever grounded), and an O'/-joined part (O'Rourke,
// Ocasio-Cortez).
const NAME_RE = /(?<![\w])([A-Z][a-z]*(?:[A-Z][a-z]+)*(?:[-'][A-Z][a-z]+)?)(?![\w])/g;
const MAX_TICKERS = 2;
const MAX_MEMBERS = 2;

/**
 * What the pasted text names: cashtags first, then whole capitalised words
 * that are tickers members traded, bioguide ids, and capitalised words that
 * may be a member's surname (checked against the roster later). A single
 * word is tried as a ticker and as a name.
 */
export function extractTargets(input: string): ReplyTargets {
  const text = input.slice(0, 2000);
  const tickers: string[] = [];
  const add = (list: string[], v: string) => {
    if (!list.includes(v)) list.push(v);
  };
  for (const m of text.matchAll(CASHTAG_RE)) add(tickers, m[1].toUpperCase().replace("_", "."));
  // A pasted link's path ("/status/…", a handle) is not prose to read names from.
  const prose = text.replace(/https?:\/\/\S+/g, " ");
  if (!shouting(prose)) for (const m of prose.matchAll(CAPS_RE)) if (!NOT_TICKERS.has(m[1])) add(tickers, m[1]);
  const single = text.trim();
  if (!/\s/.test(single) && SYMBOL.test(single.toUpperCase()) && !NOT_TICKERS.has(single.toUpperCase())) {
    add(tickers, single.toUpperCase().replace(/^\$/, ""));
  }
  const bioguides: string[] = [];
  for (const m of text.matchAll(/\b([A-Za-z]\d{6})\b/g)) {
    const id = m[1].toUpperCase();
    if (BIOGUIDE.test(id)) add(bioguides, id);
  }
  const lastNames: string[] = [];
  let previous: RegExpMatchArray | null = null;
  for (const m of prose.matchAll(NAME_RE)) {
    if (m[1].length >= 3) add(lastNames, m[1]);
    // Two names a space apart may be one surname: Van Epps, Wasserman Schultz.
    if (previous && previous.index! + previous[1].length + 1 === m.index && prose[m.index - 1] === " ") {
      add(lastNames, `${previous[1]} ${m[1]}`);
    }
    previous = m;
  }
  if (/^[A-Za-z][A-Za-z'-]{2,}$/.test(single)) add(lastNames, single[0].toUpperCase() + single.slice(1).toLowerCase());
  const post = /(?:x|twitter)\.com\/[A-Za-z0-9_]{1,15}\/status\/(\d{5,25})/.exec(text);
  return { tickers, bioguides, lastNames, postId: post?.[1] ?? null };
}

/**
 * Text written in capitals (a wire headline: "US SENATE TO VOTE … ON VETO
 * OVERRIDE OF EPSTEIN FILES BILL-…"), where every word looks like a ticker:
 * only its cashtags name stocks. The scout matched ON and BILL in that
 * headline on 2026-12-17.
 */
export function shouting(text: string): boolean {
  const letters = text.replace(/[^A-Za-z]/g, "");
  if (letters.length < 20) return false;
  return letters.replace(/[^A-Z]/g, "").length / letters.length >= 0.7;
}

/**
 * X's own compose link with the draft filled in: a reply to `postId` when a
 * post link was pasted, else a new post. The operator opens it and sends.
 */
export function replyIntent(text: string, postId: string | null): string {
  const q = new URLSearchParams({ text });
  if (postId) q.set("in_reply_to", postId);
  return `https://x.com/intent/post?${q.toString()}`;
}

type Member = { name: string; bioguide: string | null };

/**
 * Surnames that are also first names, common names or words: "Scott
 * Bessent" is not Senator Scott, "Johnson & Johnson" no member, a
 * sentence's "Self-made" not Rep. Self. A member with one of these is
 * matched only by full name ("Rick Scott") or a title ("Sen. Scott"),
 * unless the surname is all that was typed. The scout's member searches
 * use the same list (lib/reply-scout-run.ts).
 */
export const AMBIGUOUS_SURNAMES = new Set(
  (
    "smith johnson williams brown jones garcia miller davis rodriguez martinez hernandez lopez gonzalez wilson anderson " +
    "thomas taylor moore jackson martin lee perez thompson white harris sanchez clark ramirez lewis robinson walker young " +
    "allen king wright scott torres nguyen hill flores green adams nelson baker hall rivera campbell mitchell carter " +
    "roberts rogers cook morgan bell murphy bailey cooper reed kelly howard ward cox collins stewart morris price long " +
    "hunt james gray fox wood rose case self mann banks bishop bush evans graves hudson justice kean lucas luna moran " +
    "nunn owens ross stevens steel turner wagner webster crane guest jacobs joyce knott lamb larsen levin mace mills " +
    "norman perry porter riley salazar strong vance weber wild golden frost cole kim chu craig dean grant austin russell " +
    "wesley warren sherman schiff fry burns doggett pappas pocan neal"
  ).split(/\s+/)
);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TITLE = "(?:Sen\\.?|Senator|Rep\\.?|Representative|Congressman|Congresswoman|Speaker|Leader)";

/**
 * Members with counted trades whose surname appears in the text, most active
 * first. An ambiguous surname needs the full name or a title; where the text
 * names one member in full, others of the same surname are left out.
 */
async function membersBySurname(names: string[], prose: string, single: boolean): Promise<Member[]> {
  if (!names.length) return [];
  const db = await getDb();
  const lower = names.slice(0, 40).map((n) => n.toLowerCase());
  const rows = db
    .prepare(
      `SELECT p.full_name AS name, p.bioguide_id AS bioguide, p.first AS first, p.last AS last, COUNT(t.id) AS n
       FROM politicians p JOIN transactions t ON t.politician_id = p.id
       WHERE lower(p.last) IN (${lower.map(() => "?").join(",")})
       GROUP BY p.id ORDER BY n DESC`
    )
    .all(...lower) as { name: string; bioguide: string | null; first: string | null; last: string }[];
  const named = (r: (typeof rows)[number]) => {
    const firsts = [r.first, r.name.split(/\s+/)[0]].filter((f): f is string => !!f).map(escapeRe);
    const last = escapeRe(r.last);
    return (
      new RegExp(`\\b(?:${firsts.join("|")})\\s+(?:[A-Z]\\.\\s+)?${last}\\b`).test(prose) ||
      new RegExp(`\\b${TITLE}\\s+${last}\\b`).test(prose)
    );
  };
  const kept = rows.filter((r) => {
    if (named(r)) return true;
    // Another member of this surname is named in full: that one is meant.
    if (rows.some((o) => o !== r && o.last.toLowerCase() === r.last.toLowerCase() && named(o))) return false;
    return single || !AMBIGUOUS_SURNAMES.has(r.last.toLowerCase());
  });
  return kept.slice(0, MAX_MEMBERS).map((r) => ({ name: r.name, bioguide: r.bioguide }));
}

/* --------------------------------------------------------------- the words */

const VERB: Record<string, string> = { purchase: "bought", sale: "sold", sale_partial: "sold part of", exchange: "exchanged" };

function day(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

function link(path: string): string {
  const [base, hash] = path.split("#");
  return absoluteUrl(`${base}${base.includes("?") ? "&" : "?"}${REPLY_UTM}`) + (hash ? `#${hash}` : "");
}

/** The first of `variants` (longest first) that fits with the link; null if none does. */
function fit(subject: string, kind: string, variants: string[], path: string): ReplyDraft | null {
  const url = link(path);
  for (const body of variants) {
    const text = `${body}\n${url}`;
    const length = xLength(text);
    if (length <= X_LIMIT) return { subject, kind, text, url, length };
  }
  return null;
}

function tradeAmount(r: Pick<TransactionRow, "amount_min_cents" | "amount_max_cents" | "amount_exact_cents">): string {
  return range(r.amount_min_cents, r.amount_max_cents, r.amount_exact_cents);
}

/* --------------------------------------------------------------- the drafts */

const WINDOW_DAYS = 90;
/**
 * Form 4 filings are kept only when their open-market rows reach this in one
 * direction (`insiders.min_trade_usd` in config.yaml; a test reads it), so an
 * insider count is of those filings: smaller trades are not recorded, and a
 * draft must not read as if none happened.
 */
export const INSIDER_MIN_FILING_USD = 50_000;

async function tickerDrafts(symbol: string): Promise<ReplyDraft[]> {
  const out: ReplyDraft[] = [];
  const tag = `$${symbol}`;
  const path = tickerHref(symbol);
  const [recent, ever, latest, insiders] = await Promise.all([
    getTickerDetail(symbol, WINDOW_DAYS),
    getTickerDetail(symbol),
    getTransactions({ ticker: symbol, transcribed: "exclude", limit: 1 }),
    getInsiderIssuer(symbol, WINDOW_DAYS).catch(() => null),
  ]);
  if (recent && recent.trades > 0) {
    const priced = recent.trades - recent.transcribed;
    const amount = priced > 0 ? `, ${range(recent.volume_min, recent.volume_max)} disclosed` : "";
    const who = recent.politicians === 1 ? "1 member of Congress" : `${recent.politicians} members of Congress`;
    out.push(
      fit(tag, "activity", [
        `${who} traded ${tag} in the last ${WINDOW_DAYS} days: ${plural(recent.buys, "buy")}, ${plural(recent.sells, "sell")}${amount}. Every trade, as filed:`,
        `${who} traded ${tag} in the last ${WINDOW_DAYS} days: ${plural(recent.buys, "buy")}, ${plural(recent.sells, "sell")}${amount}.`,
      ], path)!
    );
  } else if (ever && ever.trades > 0) {
    out.push(
      fit(tag, "activity", [
        `No member of Congress has disclosed a ${tag} trade in the last ${WINDOW_DAYS} days. Over the record: ${plural(ever.trades, "trade")} by ${plural(ever.politicians, "member")}, ${plural(ever.buys, "buy")} and ${plural(ever.sells, "sell")}.`,
        `No member of Congress has disclosed a ${tag} trade in the last ${WINDOW_DAYS} days; ${plural(ever.trades, "trade")} over the record.`,
      ], path)!
    );
  }
  const r = latest[0];
  if (r) {
    const who = memberLabel(r.member_name, r.party, r.state, r.district, r.chamber);
    const delay = r.delay_days != null && !r.dates_inconsistent ? ` (${plural(r.delay_days, "day")} later)` : "";
    out.push(
      fit(tag, "latest", [
        `Latest disclosed ${tag} trade in Congress: ${who} ${VERB[r.action] ?? r.action} ${tradeAmount(r)} on ${day(r.tx_date)}, filed ${day(r.filing_date)}${delay}.`,
        `Latest ${tag} trade in Congress: ${who} ${VERB[r.action] ?? r.action} ${tradeAmount(r)} on ${day(r.tx_date)}.`,
      ], path)!
    );
  }
  if (insiders && insiders.trades > 0) {
    const value = (v: number, unpriced: number, n: number) =>
      n === 0 ? null : unpriced >= n ? null : `${unpriced ? "≥" : ""}${usd(v)}`;
    const bought = value(insiders.buy_value, insiders.unpriced_buys, insiders.buys);
    const sold = value(insiders.sell_value, insiders.unpriced_sells, insiders.sells);
    const values = [bought ? `${bought} bought` : null, sold ? `${sold} sold` : null].filter(Boolean).join(", ");
    const floor = usd(INSIDER_MIN_FILING_USD * 100); // usd() takes cents
    const issuer = insiders.issuer_name?.replace(/\s*\/[A-Z]*\/?\s*$/i, "").trim() || symbol;
    const trades = [
      insiders.buys ? plural(insiders.buys, "open-market buy") : null,
      insiders.sells ? plural(insiders.sells, insiders.buys ? "sale" : "open-market sale") : null,
    ]
      .filter(Boolean)
      .join(" and ");
    out.push(
      fit(tag, "insiders", [
        `${issuer} insiders filed ${trades} on SEC Form 4 in the last ${WINDOW_DAYS} days${values ? ` (${values}; shares × reported price)` : ""}, counting filings of ${floor} or more. Company insiders, not Congress: counted apart.`,
        `${issuer} insiders filed ${trades} on SEC Form 4 in the last ${WINDOW_DAYS} days${values ? ` (${values}; shares × reported price)` : ""}, counting filings of ${floor} or more.`,
      ], `${path}#insiders`)!
    );
  }
  return out.filter(Boolean);
}

async function memberDrafts(m: Member): Promise<ReplyDraft[]> {
  const out: ReplyDraft[] = [];
  const [detail, latest, track] = await Promise.all([
    getPoliticianDetail(m.name),
    getTransactions({ member: m.name, transcribed: "exclude", limit: 1 }),
    getMemberTrack(m.name).catch(() => null),
  ]);
  if (!detail || detail.trades === 0) return out;
  const who = memberLabel(detail.member_name, detail.party, detail.state, detail.district, detail.chamber);
  const path = memberHref(detail.member_name, m.bioguide ?? detail.bioguide_id);
  const priced = detail.trades - detail.transcribed;
  const amount = priced > 0 ? `, ${range(detail.volume_min, detail.volume_max)} disclosed in all` : "";
  const since = detail.first_tx_date ? ` since ${day(detail.first_tx_date)}, ${detail.first_tx_date.slice(0, 4)}` : "";
  const inTickers = detail.tickers > 0 ? ` in ${plural(detail.tickers, "ticker")}` : "";
  // Rows read from scanned paper filings have no total, no ticker and no measured date: say so rather than "0 tickers".
  const scanned =
    priced === 0 ? `, all read from scanned paper filings (no amounts totalled)` : "";
  out.push(
    fit(who, "activity", [
      `${who} has disclosed ${plural(detail.trades, "trade")}${inTickers}${since}: ${plural(detail.buys, "buy")}, ${plural(detail.sells, "sell")}${amount}${scanned}. Every one, as filed:`,
      `${who}: ${plural(detail.trades, "disclosed trade")}${since}, ${plural(detail.buys, "buy")} and ${plural(detail.sells, "sell")}${amount}${scanned}.`,
    ], path)!
  );
  const r = latest[0];
  if (r) {
    const what = r.ticker ? `$${r.ticker}` : (assetLabel(r.asset_name) || "an asset").slice(0, 40);
    out.push(
      fit(who, "latest", [
        `Latest disclosed trade by ${who}: ${VERB[r.action] ?? r.action} ${what}, ${tradeAmount(r)}, on ${day(r.tx_date)}; filed ${day(r.filing_date)}.`,
        `Latest disclosed trade by ${who}: ${VERB[r.action] ?? r.action} ${what}, ${tradeAmount(r)}.`,
      ], path)!
    );
  }
  if (detail.late_count > 0) {
    const avg = detail.avg_delay != null ? `; on average ${plural(Math.round(detail.avg_delay), "day")} from trade to filing` : "";
    out.push(
      fit(who, "timing", [
        `${who} disclosed ${detail.late_count.toLocaleString("en-US")} of ${plural(detail.trades, "trade")} after the STOCK Act's ${STOCK_ACT_DEADLINE_DAYS}-day deadline${avg}. A paperwork fact, not an allegation.`,
        `${who} disclosed ${detail.late_count.toLocaleString("en-US")} of ${plural(detail.trades, "trade")} after the ${STOCK_ACT_DEADLINE_DAYS}-day deadline. A paperwork fact, not an allegation.`,
      ], path)!
    );
  }
  const score = track?.scores.find((s) => s.horizon === 90 && s.qualifies);
  if (score) {
    out.push(
      fit(who, "track", [
        `Over 90 trading days, the stocks ${who} traded moved ${points(score.trade.score)} pts vs the S&P 500 after the trade and ${points(score.disclosure.score)} after disclosure (${plural(score.n, "trade")}; shrunk for sample size). A stock's move, not a profit.`,
        `The stocks ${who} traded moved ${points(score.trade.score)} pts vs the S&P 500 over 90 trading days after the trade. A stock's move, not a profit.`,
      ], path)!
    );
  }
  return out.filter(Boolean);
}

/** With nothing named, the index: what the stocks members bought did, against the market. */
async function indexDraft(): Promise<ReplyDraft[]> {
  const basket = await getBasket().catch(() => null);
  if (!basket?.available) return [];
  const last = basket.days[basket.days.length - 1];
  const since = longDay(basket.model.start_date);
  const d = fit("Congress vs S&P 500", "index", [
    `An equal-weight index of the stocks members of Congress bought is ${moveText(last.bought_trade)} since ${since}; the S&P 500 is ${moveText(last.spy)}. The stocks they sold: ${moveText(last.sold_trade)}. The stocks' move, not anyone's portfolio:`,
    `Stocks members of Congress bought: ${moveText(last.bought_trade)} since ${since}. S&P 500: ${moveText(last.spy)}. Not a portfolio:`,
  ], "/rankings?view=index");
  return d ? [d] : [];
}

export type ReplyDraftResult = {
  found: string[];
  /** The pasted post's id, when there was a link: each draft's intent replies to it. */
  postId: string | null;
  drafts: (ReplyDraft & { intent: string })[];
};

/** Everything the box needs for one pasted text. */
export async function replyDrafts(input: string): Promise<ReplyDraftResult> {
  const targets = extractTargets(input);
  // A capitalised word is a ticker here only if members traded it.
  const tickers: string[] = [];
  for (const t of targets.tickers) {
    if (tickers.length >= MAX_TICKERS) break;
    if ((await getTickerDetail(t)) || (await getInsiderIssuer(t).catch(() => null))) tickers.push(t);
  }
  const members: Member[] = [];
  for (const id of targets.bioguides) {
    const m = await getMemberByBioguide(id);
    if (m && members.length < MAX_MEMBERS) members.push({ name: m.member_name, bioguide: m.bioguide_id });
  }
  const prose = input.slice(0, 2000).replace(/https?:\/\/\S+/g, " ");
  for (const m of await membersBySurname(targets.lastNames, prose, !/\s/.test(input.trim()))) {
    if (members.length < MAX_MEMBERS && !members.some((x) => x.name === m.name)) members.push(m);
  }
  const drafts = [
    ...(await Promise.all(tickers.map(tickerDrafts))).flat(),
    ...(await Promise.all(members.map(memberDrafts))).flat(),
  ];
  const found = [...tickers.map((t) => `$${t}`), ...members.map((m) => m.name)];
  const chosen = drafts.length ? drafts : await indexDraft();
  return {
    found,
    postId: targets.postId,
    drafts: chosen.map((d) => ({ ...d, intent: replyIntent(d.text, targets.postId) })),
  };
}
