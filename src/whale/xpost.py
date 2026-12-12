"""Public X posts (@fatcatwatching): the alert log, edited for a public feed.

Every message the pipeline delivers is a row in `alerts` (db.record_alert).
This step posts the ones a public account should carry as short posts that
link to the dashboard, and records each attempt in `x_posts`, so an alert is
posted once and a failed post is tried again by the next run. Telegram is
untouched: nothing here can hold a message back, and the step never raises
into the pipeline.

The posts follow the rules every other surface follows (CLAUDE.md):
amounts are the disclosed ranges, an open-ended top bracket is `≥floor`,
transcribed rows never enter a total, an insider value is "shares × reported
price", direction is a word, and the tone is playful, never accusatory. They
are written from the stored rows, not from the Telegram text: that text is
HTML, runs to thousands of characters, and links to the PDF rather than the
dashboard. Each post says who traded what, in which direction, the range,
and when it was traded against when it was filed.

What the feed carries, and why it is not every alert:

- A congressional filing only when it holds a stock, fund or option with a
  ticker (`alerts.cluster_asset_types`). A Treasury bill roll, a municipal
  bond or a private fund is housekeeping on a public feed, for the reason
  the cluster finder ignores them; the dashboard still lists them.
- A watched member's filing (`watchlist`, every trade its own message) and an
  option trade (`options`) are posted as their filing, once: the first such
  alert of a filing carries the filing's post and the rest are set aside, as
  are replays. An option alert whose filing also had its own `filing` message
  is left to that one.
- Insider filings for one issuer and direction that one run logged (a burst:
  Amphenol's three executives, the Batista brothers) are one post, carried
  by the first alert of the burst; the others are set aside.
- At most `x.max_insider_filings_per_day` single-insider posts a rolling day.
  They are ~80% of the alert log. Each run posts in priority order —
  congressional clusters, congressional filings, insider clusters, insider
  buys, insider sales, largest first — so a busy Form 4 night never crowds
  out a member's filing. An insider filing over the cap waits, and is old
  news after `x.max_age_hours`.
- Not posted: the `late_filing` marker (the filing's own post says it was
  late) and a filing alert with no rows (a scan nobody could read). Alerts
  older than `x.max_age_hours` are old news and are left alone, which is also
  what keeps the first run after `x.enabled` is turned on from replaying the
  history.

One cashtag per post: X refuses a second one (403), so the first, the post's
subject, keeps its `$`. No hashtags and no @-mentions: X's automation rules
forbid unsolicited automated mentions, and a feed that tags a member on each
trade reads as an accusation.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import re
import secrets
import sqlite3
import time
import urllib.parse
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone

import httpx

from . import db, stats, telegram
from .amounts import _usd
from .config import Config

log = logging.getLogger(__name__)

POST_URL = "https://api.x.com/2/tweets"
MAX_WEIGHT = 280
# X counts every link as this many characters, whatever its length (t.co).
URL_WEIGHT = 23
# twitter-text v3: code points in these ranges weigh 1, everything else 2
# (CJK, emoji). Counting an emoji's variation selector as 2 more overcounts,
# which only ever makes a post shorter than it could be.
_LIGHT_RANGES = ((0, 4351), (8192, 8205), (8208, 8223), (8242, 8247))
_URL_RE = re.compile(r"https?://\S+")
_CASHTAG_RE = re.compile(r"[A-Z]{1,6}")
# A cashtag as twitter-text finds one (`$MSFT`, `$BRK.B`, any case); amounts
# ("$15k") start with a digit.
_CASHTAG_IN_TEXT = re.compile(r"(?<![\w$])\$([A-Za-z]{1,6}(?:[._][A-Za-z]{1,2})?)(?![A-Za-z0-9_])")
_CIK_RE = re.compile(r"\d{10}")

POSTED_KINDS = (stats.FILING_KIND, stats.CLUSTER_KIND, stats.INSIDER_FILING_KIND,
                stats.INSIDER_CLUSTER_KIND, stats.WATCHLIST_KIND, stats.OPTIONS_KIND)
# Kinds that are one message per transaction of a filing.
_PER_TRADE_KINDS = (stats.WATCHLIST_KIND, stats.OPTIONS_KIND)
UTM = "utm_source=x"

VERB = {"purchase": "↗ Bought", "sale": "↘ Sold", "sale_partial": "↘ Sold part of",
        "exchange": "⇄ Exchanged"}
# The same verbs inside a sentence ("Rep. X sold $KO").
VERB_IN_TEXT = {"purchase": "bought", "sale": "sold", "sale_partial": "sold part of",
                "exchange": "exchanged"}
SIDE = {"buy": "bought", "sell": "sold"}
INSIDER_ACTION = {"buy": "purchase", "sell": "sale"}
# A pipeline run logs its insider alerts within seconds and runs are 90
# minutes apart, so alerts of one issuer and direction closer than this are
# one run's burst.
BURST_GAP = timedelta(minutes=10)


# --- length -------------------------------------------------------------------


def weighted_length(text: str) -> int:
    """The length X measures a post by: links count 23, wide characters 2."""
    urls = _URL_RE.findall(text)
    rest = _URL_RE.sub("", text)
    weight = sum(1 if any(lo <= ord(c) <= hi for lo, hi in _LIGHT_RANGES) else 2 for c in rest)
    return weight + URL_WEIGHT * len(urls)


def _fit(head: list[str], items: list[str], tail: list[str], url: str) -> str:
    """`head`, as many `items` as fit, a count of the rest, `tail`, then the link."""

    def build(shown: list[str], dropped: int) -> str:
        more = [f"+ {dropped} more on the page"] if dropped else []
        return "\n".join(head + shown + more + tail + [url])

    for keep in range(len(items), -1, -1):
        text = build(items[:keep], len(items) - keep)
        if weighted_length(text) <= MAX_WEIGHT:
            return text
    # Even the head does not fit (an absurdly long name): cut the first line.
    text = build([], len(items))
    first, _, others = text.partition("\n")
    room = MAX_WEIGHT - weighted_length(others) - 2
    return first[: max(room, 20)].rstrip() + "…\n" + others


# --- wording ------------------------------------------------------------------


def cashtag(symbol: str | None) -> str | None:
    """`$MSFT` for a plain symbol X links as a cashtag; the symbol as is otherwise."""
    if not symbol:
        return None
    return f"${symbol}" if _CASHTAG_RE.fullmatch(symbol) else symbol


def volume_text(min_cents: int | None, max_cents: int | None, open_ended: bool = False) -> str | None:
    """A disclosed range as filed: `$1,001–$15k`, `≥$5M` for the open-ended top
    bracket (no invented upper bound), None when nothing was disclosed."""
    if min_cents is None:
        return None
    if open_ended or max_cents is None:
        return f"≥{_usd(min_cents)}"
    if min_cents == max_cents:
        return _usd(min_cents)
    return f"{_usd(min_cents)}–{_usd(max_cents)}"


def _date(iso: str | None) -> date | None:
    if not iso:
        return None
    try:
        return date.fromisoformat(iso[:10])
    except ValueError:
        return None


def _day(iso: str | None, year: int | None = None) -> str | None:
    """`Nov 3`, or `Nov 3, 2025` when it is not in `year` (the filing's)."""
    d = _date(iso)
    if d is None:
        return None
    out = f"{d:%b} {d.day}"
    return out if year is None or d.year == year else f"{out}, {d.year}"


def _span(first: date, last: date, year: int) -> str:
    """`Oct 6`, `Oct 6–14`, `Oct 6–Nov 14`; a year only when it is not `year`."""
    a = _day(first.isoformat(), year)
    if first == last:
        return a
    if (first.year, first.month) == (last.year, last.month) and first.year == year:
        return f"{a}–{last.day}"
    return f"{a}–{_day(last.isoformat(), year)}"


def _days_later(delays: list[int]) -> str:
    lo, hi = min(delays), max(delays)
    if lo != hi:
        return f"{lo}–{hi} days later"
    return "same day" if lo == 0 else f"{_plural(lo, 'day')} later"


def _when(tx_dates: list[str | None], filing_date: str | None,
          transcribed: bool = False) -> str | None:
    """`Traded Nov 3 · filed Dec 2 (29 days later)`: the trade dates as filed
    against the filing date, the STOCK Act's clock (trade → filing, never the
    notification column). When any date is missing or contradicts the filing
    date (a mistyped year), only the filing date is given: a negative delay is
    not a fact about anyone, and the dashboard flags the row. A transcribed
    filing gets the filing date alone too: its trade dates are a model's
    reading (`stats.disclosure_delay_days`)."""
    filed = _date(filing_date)
    if filed is None:
        return None
    delays = [stats.disclosure_delay_days(d, filing_date[:10], transcribed=transcribed)
              for d in tx_dates]
    if not tx_dates or any(d is None for d in delays):
        return f"Filed {_day(filing_date)}"
    dates = sorted(_date(d) for d in tx_dates)
    return (f"Traded {_span(dates[0], dates[-1], filed.year)} · filed {_day(filing_date)} "
            f"({_days_later(delays)})")


def _link(base_url: str, path: str, fragment: str = "") -> str:
    return f"{base_url.rstrip('/')}{path}?{UTM}{fragment}"


def _filing_fragment(filing_id: str | None) -> str:
    """`#filing-<id>`: the rows of one filing on a member's, a stock's or an
    insider's page (a House or Senate document id, a Form 4 accession
    number), so the post lands on the trades it describes and not at the top
    of the page. Mirrors `filingAnchor` in web/lib/format.ts; the page marks
    the rows in web/app/filing-focus.tsx."""
    return f"#filing-{urllib.parse.quote(filing_id, safe='')}" if filing_id else ""


def _ticker_path(symbol: str) -> str:
    """Mirrors `tickerHref` in web/lib/format.ts."""
    return f"/tickers/{urllib.parse.quote(symbol.upper(), safe='')}"


def _plural(n: int, one: str, many: str | None = None) -> str:
    return f"{n} {one if n == 1 else (many or one + 's')}"


# --- names --------------------------------------------------------------------

# Words that make a reporting owner a company, fund or trust rather than a
# person. A false match only leaves a person's name as filed.
_ENTITY_RE = re.compile(
    r"\b(?:LLC|L\.?L\.?C|LLP|L\.?P|INC|CORP|CORPORATION|CO|COMPANY|LTD|LIMITED|PLC|N\.?V|S\.?A|AG|SE|"
    r"GMBH|SARL|FUNDS?|TRUST|HOLDINGS?|CAPITAL|PARTNERS|PARTNERSHIP|MANAGEMENT|ADVISORS|ADVISERS|"
    r"ASSOCIATES|VENTURES|INVESTMENTS?|GROUP|FOUNDATION|BANK|INSURANCE|ENTERPRISES|EQUITY|ESTATE)\b",
    re.I)
_SUFFIX_RE = re.compile(r"(?:JR|SR|II|III|IV)\.?", re.I)
_INITIAL_RE = re.compile(r"[A-Za-z]\.?")
_SMALL_WORDS = {"AND": "and", "OF": "of", "THE": "the", "FOR": "for"}
_TITLE_SHORT = (("chief executive officer", "CEO"), ("chief financial officer", "CFO"),
                ("chief operating officer", "COO"), ("chief technology officer", "CTO"))


def _cap_word(word: str) -> str:
    """`ZAPICO` → `Zapico`, `O'BRIEN` → `O'Brien`, `SMITH-JONES` → `Smith-Jones`."""
    return re.sub(r"[A-Za-z]+", lambda m: m.group(0).capitalize(), word)


def _person_case(name: str) -> str:
    """An all-caps name in name case; a name filed in mixed case stays as filed."""
    if name != name.upper():
        return name
    return " ".join(w if w.rstrip(".").upper() in ("II", "III", "IV") or _INITIAL_RE.fullmatch(w)
                    else _cap_word(w) for w in name.split())


def _first_last(name: str) -> str | None:
    """`Zapico David A` → `David A Zapico`, or None when the order is not
    certain. EDGAR files people surname first, and only the unambiguous shapes
    are turned: surname + given name, or + one initial, with an optional
    Jr./Sr./II–IV. `Sagati Aghili Naseem` (two surnames) cannot be told from
    `Fogarty Kevin Michael` (two given names), so both stay as filed."""
    if "," in name:
        return None
    tokens = name.split()
    suffix = [tokens.pop()] if len(tokens) >= 3 and _SUFFIX_RE.fullmatch(tokens[-1]) else []
    if len(tokens) == 2 or (len(tokens) == 3 and _INITIAL_RE.fullmatch(tokens[2])):
        return " ".join(tokens[1:] + tokens[:1] + suffix)
    return None


def person_names(names: list[str], people: list[bool]) -> list[str]:
    """Reporting owners' names the way a reader expects them. People's names
    are turned to first-last only when every person's name in the list can be
    (one list never mixes the two orders); a company, fund or trust, or an
    owner not known to be a person, is printed as filed, less EDGAR's tags."""
    tidy = [re.sub(r"\s+", " ", n or "").strip() for n in names]
    person = [bool(p) and not _ENTITY_RE.search(n) for n, p in zip(tidy, people)]
    turned = [_first_last(n) if p else None for n, p in zip(tidy, person)]
    flip = all(t is not None for t, p in zip(turned, person) if p)
    return [_person_case(t if flip else n) if p else (issuer_label(n) or n)
            for n, p, t in zip(tidy, person, turned)]


def officer_title(title: str) -> str:
    """`CHIEF EXECUTIVE OFFICER` → `CEO`, `PRESIDENT AND CEO` → `President and
    CEO`; a title filed in mixed case keeps its case."""
    t = re.sub(r"\s+", " ", title).strip()
    for long, short in _TITLE_SHORT:
        t = re.sub(long, short, t, flags=re.I)
    if t != t.upper():
        return t
    return " ".join(_SMALL_WORDS.get(w, w if len(re.sub(r"[^A-Za-z]", "", w)) <= 3 else _cap_word(w))
                    for w in t.split())


def issuer_label(name: str | None) -> str | None:
    """The issuer without EDGAR's conformed-name tags: `AMPHENOL CORP /DE/` →
    `AMPHENOL CORP`, `AMETEK INC/` → `AMETEK INC`. Case stays as filed: brands
    style themselves (AMETEK, NVIDIA)."""
    if not name:
        return None
    out = re.sub(r"\s+", " ", name).strip()
    for _ in range(2):
        out = re.sub(r"\s*/(?:[A-Za-z]{2,3}/?)?$", "", out).strip()
    return out or None


def _is_person(owner) -> bool:
    return bool(owner["officer_title"] or owner["is_officer"] or owner["is_director"])


def _roles(owner) -> str:
    roles = [
        officer_title(owner["officer_title"]) if owner["officer_title"]
        else ("Officer" if owner["is_officer"] else None),
        "Director" if owner["is_director"] else None,
        "10% owner" if owner["is_ten_percent_owner"] else None,
    ]
    return ", ".join(r for r in roles if r)


def _owner_labels(owner_lists: list) -> list[str]:
    """`John Yetimoglu (Director)`, `+8 joint filers`: one label per filing,
    from its primary reporting owner, names made consistent across them."""
    primaries = [owners[0] if owners else None for owners in owner_lists]
    names = person_names([(p["name"] or p["insider_cik"]) if p else "An insider" for p in primaries],
                         [_is_person(p) if p else False for p in primaries])
    out = []
    for name, primary, owners in zip(names, primaries, owner_lists):
        role = _roles(primary) if primary else ""
        label = name + (f" ({role})" if role else "")
        if len(owners) > 1:
            label += f" and {_plural(len(owners) - 1, 'joint filer')}"
        out.append(label)
    return out


# --- composing ----------------------------------------------------------------


def compose(conn: sqlite3.Connection, alert, config: Config) -> str | None:
    """The post for one alert row, or None when the alert is not one the public
    account carries (see the module docstring)."""
    text = _compose(conn, alert, config)
    return one_cashtag(text) if text is not None else None


def one_cashtag(text: str) -> str:
    """Keep the first cashtag and print later ones as plain symbols. The API
    refuses a post with more than one ("Posts are limited to a maximum of one
    cashtag", 403, 2026-11-03), and the first is the post's subject: the
    headline's ticker, or a filing's largest stock line."""
    seen = False

    def keep_first(m: re.Match) -> str:
        nonlocal seen
        if seen:
            return m.group(1)
        seen = True
        return m.group(0)

    return _CASHTAG_IN_TEXT.sub(keep_first, text)


def _compose(conn: sqlite3.Connection, alert, config: Config) -> str | None:
    base = config.dashboard_url
    if not base:
        return None
    kind = alert["kind"]
    if kind == stats.FILING_KIND:
        return _filing_post(conn, alert, config)
    if kind in _PER_TRADE_KINDS:
        return _filing_post(conn, alert, config) if _carries_filing(conn, alert) else None
    if kind == stats.CLUSTER_KIND:
        return _cluster_post(alert, base)
    if kind == stats.INSIDER_FILING_KIND:
        return _insider_filing_post(conn, alert, base)
    if kind == stats.INSIDER_CLUSTER_KIND:
        return _insider_cluster_post(conn, alert, base)
    return None


def _is_equity(row: dict, equity_types: set[str]) -> bool:
    """A stock, fund or option with a ticker: what `alerts.cluster_asset_types`
    counts, and what a reader on X can look up."""
    return bool(row.get("ticker")) and (row.get("asset_type") or "").upper() in equity_types


def _filing_post(conn, alert, config: Config) -> str | None:
    if alert["filing_id"] is None:
        return None
    filing = conn.execute(
        """SELECT f.*, p.full_name AS member_name, p.party, p.bioguide_id, p.chamber AS member_chamber
           FROM filings f LEFT JOIN politicians p ON p.id = f.politician_id WHERE f.id = ?""",
        (alert["filing_id"],)).fetchone()
    if filing is None:
        return None
    rows = [dict(r) for r in db.transactions_for_filing(conn, filing["id"])]
    if not rows:
        return None  # an unread scan: the filing alert said so, the public feed need not
    equity_types = {t.upper() for t in config.alerts.cluster_asset_types}
    if not any(_is_equity(r, equity_types) for r in rows):
        return None  # Treasuries, bonds, private funds: housekeeping, on the dashboard
    name = filing["member_name"] or filing["filer_name"]
    state, district = _state_district(filing["state_district"])
    member = telegram.member_label(name, filing["party"], state, district,
                                   filing["member_chamber"] or filing["chamber"])
    transcribed = any(r.get("transcribed") for r in rows)
    lines = _filing_lines(rows, transcribed, equity_types)
    if len(lines) == 1:
        head = [f"🏛 {member} {lines[0]['sentence']}"]
        items = []
    else:
        head = [f"🏛 {member} disclosed {_plural(len(rows), 'trade')}:"]
        items = [line["line"] for line in lines]
    deadline = config.alerts.late_filing_days
    late_by = stats.filing_late_by_days(
        [stats.disclosure_delay_days(r["tx_date"], filing["filing_date"],
                                     transcribed=bool(r.get("transcribed"))) for r in rows],
        deadline)
    if late_by is not None:
        head.insert(0, f"⏰ Filed {_plural(late_by, 'day')} past the {deadline}-day deadline")
    when = _when([r["tx_date"] for r in rows], filing["filing_date"], transcribed)
    tail = [when] if when else []
    if transcribed:
        tail.append("Read from a paper scan; amounts are on the page.")
    url = _link(config.dashboard_url, telegram.member_page_url(name, None, filing["bioguide_id"]),
                _filing_fragment(filing["doc_id"]))
    return _fit(head, items, tail, url)


def _carries_filing(conn, alert) -> bool:
    """Whether this per-trade alert is the one that posts its filing: the
    filing had no `filing` message of its own, and this is the first per-trade
    alert logged for it (a replayed watchlist filing logs its repeats)."""
    if alert["filing_id"] is None:
        return False
    marks = ", ".join("?" for _ in _PER_TRADE_KINDS)
    row = conn.execute(
        f"""SELECT SUM(kind = ?) AS filing_alerts,
                   MIN(CASE WHEN kind IN ({marks}) THEN id END) AS first_per_trade
            FROM alerts WHERE filing_id = ?""",
        (stats.FILING_KIND, *_PER_TRADE_KINDS, alert["filing_id"])).fetchone()
    return not row["filing_alerts"] and row["first_per_trade"] == alert["id"]


def _state_district(raw: str | None) -> tuple[str | None, str | None]:
    from . import roster

    if not raw:
        return None, None
    state, district = roster.parse_state_district(raw)
    return state, (str(district) if district is not None else None)


def _filing_lines(rows: list[dict], transcribed: bool, equity_types: set[str]) -> list[dict]:
    """One entry per (action, asset), stocks first, then the largest floor:
    `line` for a list (`↗ Bought $MU ×3 · $3,003–$45k`) and `sentence` for a
    filing that is one such entry (`bought $3,003–$45k of $MU in 3 trades`).
    A transcribed row never enters a sum (#1), so a scan's lines carry no
    amount."""
    groups: dict[tuple[str, str], list[dict]] = {}
    for r in rows:
        what = cashtag(r.get("ticker")) or _asset(r.get("asset_name"))
        groups.setdefault((r["action"], what), []).append(r)
    out = []
    for (action, what), group in groups.items():
        amount = None
        floor = 0
        if not transcribed:
            volume = stats.Volume()
            for r in group:
                volume.add(r.get("amount_min_cents"), r.get("amount_max_cents"),
                           r.get("amount_exact_cents"))
            amount = volume_text(volume.min_cents, volume.max_cents, volume.open_ended)
            floor = volume.min_cents or 0
        n = len(group)
        line = f"{VERB.get(action, action)} {what}" + (f" ×{n}" if n > 1 else "") + (f" · {amount}" if amount else "")
        if amount:
            verb = "sold" if action == "sale_partial" else VERB_IN_TEXT.get(action, action)
            sentence = f"{verb} {amount} of {what}"
        else:
            sentence = f"{VERB_IN_TEXT.get(action, action)} {what}"
        sentence += f" in {n} trades" if n > 1 else ""
        sentence += " (partial sale)" if amount and action == "sale_partial" else ""
        equity = any(_is_equity(r, equity_types) for r in group)
        out.append({"line": line, "sentence": sentence, "key": (not equity, -floor)})
    return sorted(out, key=lambda e: e["key"])


def _asset(name: str | None) -> str:
    name = re.sub(r"\s+", " ", (name or "an asset")).strip()
    name = re.sub(r"\s*-\s*Common Stock$", "", name, flags=re.I)
    return name if len(name) <= 32 else name[:31].rstrip() + "…"


def _cluster_post(alert, base: str) -> str | None:
    symbol, side = alert["ticker"], SIDE.get(alert["direction"] or "")
    if not symbol or not side:
        return None
    n = alert["politician_count"]
    head = [f"🔥 {n} members of Congress {side} {cashtag(symbol)} within {alert['window_days']} days"]
    names = [p.strip() for p in (alert["participants"] or "").split(",") if p.strip()]
    items = []
    if len(names) == n:
        # Only when the message named exactly the members it counted: a member
        # below the floor is named in the Telegram alert but never counted.
        items.append(", ".join(names))
    amount = volume_text(alert["volume_min_cents"], alert["volume_max_cents"])
    tail = [f"Disclosed: {amount} combined."] if amount else []
    return _fit(head, items, tail, _link(base, _ticker_path(symbol)))


def _parse_utc(iso: str) -> datetime:
    return datetime.fromisoformat(iso.replace("Z", "+00:00"))


def _iso(t: datetime) -> str:
    return t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _insider_burst(conn, alert) -> list | None:
    """The insider filing alerts one run logged for `alert`'s issuer and
    direction, oldest first, when `alert` is the first of them; None when an
    earlier alert of the burst carries the post. Alerts less than BURST_GAP
    apart are one burst (chained, so a slow run is not split)."""
    issuer = conn.execute("SELECT issuer_cik FROM insider_filings WHERE id = ?",
                          (alert["insider_filing_id"],)).fetchone()
    if issuer is None or issuer["issuer_cik"] is None:
        return [alert]
    t = _parse_utc(alert["fired_at"])
    rows = conn.execute(
        """SELECT a.* FROM alerts a JOIN insider_filings f ON f.id = a.insider_filing_id
           WHERE a.kind = ? AND a.direction = ? AND f.issuer_cik = ? AND a.fired_at BETWEEN ? AND ?
           ORDER BY a.fired_at, a.id""",
        (stats.INSIDER_FILING_KIND, alert["direction"], issuer["issuer_cik"],
         _iso(t - timedelta(days=1)), _iso(t + timedelta(days=1)))).fetchall()
    burst: list = []
    last = None
    for r in rows:
        at = _parse_utc(r["fired_at"])
        if burst and at - last > BURST_GAP:
            if any(b["id"] == alert["id"] for b in burst):
                break
            burst = []
        burst.append(r)
        last = at
    if not any(b["id"] == alert["id"] for b in burst):
        return [alert]
    return burst if burst[0]["id"] == alert["id"] else None


def _insider_parts(conn, alert) -> dict | None:
    filing = conn.execute("SELECT * FROM insider_filings WHERE id = ?",
                          (alert["insider_filing_id"],)).fetchone()
    if filing is None:
        return None
    owners = conn.execute(
        """SELECT o.*, i.name FROM insider_filing_owners o
           LEFT JOIN insiders i ON i.cik = o.insider_cik
           WHERE o.filing_id = ? ORDER BY o.owner_index""", (filing["id"],)).fetchall()
    rows = conn.execute(
        "SELECT tx_date, late, price_per_share FROM insider_transactions WHERE filing_id = ? AND action = ?",
        (filing["id"], INSIDER_ACTION.get(alert["direction"], ""))).fetchall()
    return {"alert": alert, "filing": filing, "owners": owners, "rows": rows}


def _insider_when(parts: list[dict]) -> str | None:
    """`Traded Dec 4 · filed Dec 7 on SEC Form 4.`, with the 2-business-day
    deadline (`late`, derived once at ingest) and a 10b5-1 plan for one
    filing."""
    filed = sorted(d for d in (_date(p["filing"]["filing_date"]) for p in parts) if d)
    if not filed:
        return None
    year = filed[-1].year
    traded = [(r["tx_date"], p["filing"]["filing_date"]) for p in parts for r in p["rows"]]
    known = traded and all(stats.disclosure_delay_days(t, f[:10]) is not None for t, f in traded)
    plan = len(parts) == 1 and parts[0]["filing"]["aff_10b5_one"] == 1
    out = ""
    if known:
        dates = sorted(_date(t) for t, _ in traded)
        out = f"Traded {_span(dates[0], dates[-1], year)}" + (" under a 10b5-1 plan" if plan else "") + " · filed "
    else:
        out = "Filed "
    out += f"{_span(filed[0], filed[-1], year)} on SEC Form 4"
    if len(parts) == 1 and any(r["late"] == 1 for r in parts[0]["rows"]):
        out += ", after its 2-business-day deadline"
    return out + "."


def _insider_filing_post(conn, alert, base: str) -> str | None:
    side = SIDE.get(alert["direction"] or "")
    if alert["insider_filing_id"] is None or not side:
        return None
    burst = _insider_burst(conn, alert)
    if burst is None:
        return None  # the burst's first alert carries this one
    parts = [p for p in (_insider_parts(conn, a) for a in burst) if p is not None]
    # A filing whose own rows disagree on the price by 20× is a typo the
    # stored flag missed (LOOP's $3.2B), not news: it stays on the dashboard.
    parts = [p for p in parts if not stats.form4_prices_disagree(r["price_per_share"] for r in p["rows"])]
    if not parts:
        return None
    lead = parts[0]["filing"]
    symbol = lead["ticker"]
    issuer = issuer_label(lead["issuer_name"]) or symbol or "a company"
    if symbol and issuer != symbol:
        where = f"{issuer} ({cashtag(symbol)})"
    else:
        where = cashtag(symbol) or issuer
    noun = "buy" if side == "bought" else "sale"
    if len(parts) == 1:
        value = _insider_value(parts[0]["alert"])
        what = f"{value} (shares × reported price)" if value else "shares; no price was reported"
        head = [f"💼 Insider {noun} at {where}"]
        items = [f"{_owner_labels([parts[0]['owners']])[0]} {side} {what}."]
        tail = []
    else:
        parts.sort(key=lambda p: -(p["alert"]["volume_min_cents"] or 0))
        head = [f"💼 {len(parts)} insider {noun}s at {where}"]
        labels = _owner_labels([p["owners"] for p in parts])
        items = [f"{label} · {_insider_value(p['alert']) or 'no price reported'}"
                 for label, p in zip(labels, parts)]
        values = [p["alert"]["volume_min_cents"] for p in parts]
        tail = []
        if all(v is not None and p["alert"]["volume_max_cents"] is not None for v, p in zip(values, parts)):
            tail.append(f"{volume_text(sum(values), sum(values))} in all (shares × reported price).")
    when = _insider_when(parts)
    if when:
        tail.append(when)
    # One Form 4 is addressed by its accession number; a burst is several
    # filings, so it keeps the stock page's whole insider section.
    one = _filing_fragment(parts[0]["filing"]["accession"]) if len(parts) == 1 else ""
    if symbol and not _CIK_RE.fullmatch(symbol):
        url = _link(base, _ticker_path(symbol), one or "#insiders")
    elif parts[0]["owners"]:
        owner = parts[0]["owners"][0]
        url = _link(base, f"/insiders/{telegram._slugify(owner['name'] or '') or 'insider'}-{owner['insider_cik']}",
                    one)
    else:
        url = _link(base, "/insiders")
    return _fit(head, items, tail, url)


def _insider_value(alert) -> str | None:
    """Form 4 values are exact but computed (shares × price as filed), stored
    min = max; None when nothing was priced — an unknown value is not 0."""
    lo, hi = alert["volume_min_cents"], alert["volume_max_cents"]
    if lo is None or hi is None:
        return None
    return volume_text(lo, hi)


def _known_people(conn, names: list[str]) -> list[bool]:
    """Whether each named insider has ever filed as an officer or director:
    only a person's name is turned to first-last."""
    if not names:
        return []
    marks = ", ".join("?" for _ in names)
    rows = conn.execute(
        f"""SELECT i.name, MAX(o.officer_title IS NOT NULL OR o.is_officer = 1 OR o.is_director = 1) AS person
            FROM insiders i JOIN insider_filing_owners o ON o.insider_cik = i.cik
            WHERE i.name IN ({marks}) GROUP BY i.name""", names).fetchall()
    found = {r["name"]: bool(r["person"]) for r in rows}
    return [found.get(n, False) for n in names]


def _insider_cluster_post(conn, alert, base: str) -> str | None:
    symbol, side = alert["ticker"], SIDE.get(alert["direction"] or "")
    if not symbol or not side:
        return None
    issuer = conn.execute(
        "SELECT issuer_name FROM insider_filings WHERE ticker = ? OR issuer_cik = ? "
        "ORDER BY filing_date DESC LIMIT 1", (symbol, symbol)).fetchone()
    name = issuer_label(issuer["issuer_name"]) if issuer else None
    plain = _CIK_RE.fullmatch(symbol) is not None
    where = name or symbol
    if not plain:
        where = f"{name} ({cashtag(symbol)})" if name else cashtag(symbol)
    n = alert["politician_count"]
    head = [f"🔥 {n} insiders at {where} {side} within {alert['window_days']} days"]
    names = [p.strip() for p in (alert["participants"] or "").split(",") if p.strip()]
    # Only when the split gives the count: a fund's name can hold a comma.
    items = [", ".join(person_names(names, _known_people(conn, names)))] if len(names) == n else []
    value = _insider_value(alert)
    tail = [f"{value} in all (shares × reported price)."] if value else []
    url = _link(base, "/insiders") if plain else _link(base, _ticker_path(symbol), "#insiders")
    return _fit(head, items, tail, url)


# --- posting ------------------------------------------------------------------


class XError(Exception):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status

    @property
    def stops_run(self) -> bool:
        """A rejected key, no API credits (402 "credits depleted": X bills the
        API per use) or a rate limit fails every post alike."""
        return self.status in (401, 402, 429)

    @property
    def rejected(self) -> bool:
        """X refused this post's content (400, or 403 as for a second cashtag or
        a duplicate): sending it again would be refused again, and billed."""
        return self.status in (400, 403)


@dataclass
class Credentials:
    api_key: str
    api_secret: str
    access_token: str
    access_token_secret: str

    @classmethod
    def from_config(cls, config: Config) -> "Credentials | None":
        values = (config.x_api_key, config.x_api_secret, config.x_access_token,
                  config.x_access_token_secret)
        return cls(*values) if all(values) else None


def _quote(s: str) -> str:
    return urllib.parse.quote(s, safe="~")


def oauth_header(method: str, url: str, creds: Credentials, nonce: str | None = None,
                 timestamp: str | None = None) -> str:
    """OAuth 1.0a (HMAC-SHA1) for a request whose body is JSON: the body is
    not signed, only the oauth parameters and the query string are."""
    oauth = {
        "oauth_consumer_key": creds.api_key,
        "oauth_nonce": nonce or secrets.token_hex(16),
        "oauth_signature_method": "HMAC-SHA1",
        "oauth_timestamp": timestamp or str(int(time.time())),
        "oauth_token": creds.access_token,
        "oauth_version": "1.0",
    }
    base_url, _, query = url.partition("?")
    params = dict(urllib.parse.parse_qsl(query)) | oauth
    normalized = "&".join(f"{_quote(k)}={_quote(v)}" for k, v in sorted(params.items()))
    base = "&".join([method.upper(), _quote(base_url), _quote(normalized)])
    key = f"{_quote(creds.api_secret)}&{_quote(creds.access_token_secret)}".encode()
    oauth["oauth_signature"] = base64.b64encode(hmac.new(key, base.encode(), hashlib.sha1).digest()).decode()
    return "OAuth " + ", ".join(f'{_quote(k)}="{_quote(v)}"' for k, v in sorted(oauth.items()))


def send_post(creds: Credentials, text: str, client: httpx.Client | None = None) -> str:
    """Post `text`; returns X's id for it, or raises XError."""
    http = client if client is not None else httpx.Client(timeout=30)
    try:
        res = http.post(POST_URL, json={"text": text},
                        headers={"Authorization": oauth_header("POST", POST_URL, creds)})
    except httpx.HTTPError as exc:
        raise XError(f"request failed: {exc}") from exc
    finally:
        if client is None:
            http.close()
    if res.status_code not in (200, 201):
        raise XError(f"HTTP {res.status_code}: {res.text[:300]}", res.status_code)
    try:
        return str(res.json()["data"]["id"])
    except (ValueError, KeyError, TypeError) as exc:
        raise XError(f"unexpected reply: {res.text[:300]}", res.status_code) from exc


# --- the step -----------------------------------------------------------------


@dataclass
class Result:
    posted: int = 0
    failed: int = 0
    rejected: int = 0
    skipped: int = 0
    held: int = 0
    left: int = 0
    stopped: str | None = None
    previews: list[str] = field(default_factory=list)

    def summary(self) -> str:
        out = (f"{self.posted} posted, {self.failed} failed, {self.rejected} rejected by X, "
               f"{self.skipped} not for X, {self.held} insider filings over the day's cap, "
               f"{self.left} left for the next run")
        return out + (f"; stopped: {self.stopped}" if self.stopped else "")


def pending(conn: sqlite3.Connection, max_age_hours: float, now: datetime | None = None) -> list:
    """Alerts of a posted kind, young enough, not yet posted or set aside."""
    now = now or datetime.now(timezone.utc)
    since = (now - timedelta(hours=max_age_hours)).strftime("%Y-%m-%dT%H:%M:%SZ")
    marks = ", ".join("?" for _ in POSTED_KINDS)
    return conn.execute(
        f"""SELECT a.* FROM alerts a LEFT JOIN x_posts x ON x.alert_id = a.id
            WHERE a.kind IN ({marks}) AND a.fired_at >= ?
              AND (x.alert_id IS NULL OR x.status = 'failed')
            ORDER BY a.fired_at, a.id""", (*POSTED_KINDS, since)).fetchall()


def _record(conn, alert_id: int, status: str, text: str | None, post_id: str | None = None,
            error: str | None = None) -> None:
    conn.execute(
        """INSERT INTO x_posts (alert_id, status, post_id, text, attempts, error, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(alert_id) DO UPDATE SET status = excluded.status, post_id = excluded.post_id,
             text = excluded.text, attempts = x_posts.attempts + excluded.attempts,
             error = excluded.error, updated_at = excluded.updated_at""",
        (alert_id, status, post_id, text, 0 if status == "skipped" else 1, error, db.now_iso()))
    conn.commit()


def _priority(alert) -> tuple:
    """The order a run posts in: Congress before Form 4, a convergence before
    a single filing, an insider purchase (the scarcer signal) before a sale,
    the largest insider filing first, otherwise the oldest first."""
    kind = alert["kind"]
    if kind == stats.CLUSTER_KIND:
        tier = 0
    elif kind == stats.FILING_KIND or kind in _PER_TRADE_KINDS:
        tier = 1
    elif kind == stats.INSIDER_CLUSTER_KIND:
        tier = 2
    else:
        tier = 3 if alert["direction"] == "buy" else 4
    size = -(alert["volume_min_cents"] or 0) if kind == stats.INSIDER_FILING_KIND else 0
    return (tier, size, alert["fired_at"], alert["id"])


def _insider_filings_posted(conn: sqlite3.Connection, now: datetime) -> int:
    """Insider filing posts made in the 24 hours before `now`."""
    return conn.execute(
        """SELECT COUNT(*) FROM x_posts x JOIN alerts a ON a.id = x.alert_id
           WHERE a.kind = ? AND x.status = 'posted' AND x.updated_at >= ?""",
        (stats.INSIDER_FILING_KIND, _iso(now - timedelta(hours=24)))).fetchone()[0]


def sync(conn: sqlite3.Connection, config: Config, dry_run: bool = False,
         send=send_post, now: datetime | None = None) -> Result:
    """Post what is pending in priority order (`_priority`), at most
    `x.max_per_run`, and at most `x.max_insider_filings_per_day` insider
    filings in any 24 hours: one over the cap waits for a later run and is
    left alone once it is `x.max_age_hours` old. A dry run composes the same
    posts and records nothing."""
    result = Result()
    settings = config.x
    now = now or datetime.now(timezone.utc)
    creds = Credentials.from_config(config)
    if creds is None and not dry_run:
        result.stopped = "X credentials not set (X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET)"
        return result
    queue = sorted(pending(conn, settings.max_age_hours, now), key=_priority)
    insider_room = settings.max_insider_filings_per_day - _insider_filings_posted(conn, now)
    for i, alert in enumerate(queue):
        if result.posted + result.failed + result.rejected >= settings.max_per_run:
            result.left = len(queue) - i
            break
        text = compose(conn, alert, config)
        if text is None:
            result.skipped += 1
            if not dry_run:
                _record(conn, alert["id"], "skipped", None)
            continue
        insider = alert["kind"] == stats.INSIDER_FILING_KIND
        if insider and insider_room <= 0:
            result.held += 1
            continue
        if insider:
            insider_room -= 1
        if dry_run:
            result.previews.append(text)
            result.posted += 1
            continue
        try:
            post_id = send(creds, text)
        except XError as exc:
            if exc.rejected:
                result.rejected += 1
            else:
                result.failed += 1
            _record(conn, alert["id"], "rejected" if exc.rejected else "failed", text, error=str(exc)[:300])
            log.warning("x: alert %s not posted: %s", alert["id"], exc)
            if exc.stops_run:
                result.stopped = str(exc)[:160]
                result.left = len(queue) - i - 1
                break
            continue
        _record(conn, alert["id"], "posted", text, post_id=post_id)
        result.posted += 1
        log.info("x: posted alert %s as %s", alert["id"], post_id)
    return result


# --- the weekly index post ----------------------------------------------------

# sync_state key: the Monday (ISO) of the last week whose Congress vs S&P 500
# post went out (or that X refused: sending it again would be refused again,
# and billed). The post is not an alert, so it is not in `alerts`/`x_posts`.
INDEX_STATE = "x_index_week"
# The post as last sent or attempted, JSON: {week, status, post_id, text, at}.
INDEX_LAST = "x_index_last"
# A week whose Sunday is further back than this is old news.
INDEX_MAX_AGE_DAYS = 8


def _pct(fraction: float) -> str:
    """0.0213 -> `+2.1%`, a minus sign, never `-0.0%`."""
    v = round(fraction * 100, 1)
    if v == 0:
        return "0.0%"
    return f"{'+' if v > 0 else '−'}{abs(v):.1f}%"


def latest_index_week(conn: sqlite3.Connection) -> date | None:
    """The Monday of the latest week the Congress line covers through its Friday."""
    row = conn.execute("SELECT through FROM basket_model WHERE id = 1").fetchone()
    if row is None:
        return None
    through = date.fromisoformat(row["through"])
    monday = through - timedelta(days=through.weekday())
    if through < monday + timedelta(days=4):
        monday -= timedelta(days=7)  # this week is not over on the line yet
    return monday


def index_week_due(conn: sqlite3.Connection, now: datetime) -> date | None:
    """The latest covered week, if it has not been posted and is not old news."""
    monday = latest_index_week(conn)
    if monday is None:
        return None
    if monday + timedelta(days=6) < now.date() - timedelta(days=INDEX_MAX_AGE_DAYS):
        return None
    if db.get_state(conn, INDEX_STATE) == monday.isoformat():
        return None
    return monday


def compose_index(conn: sqlite3.Connection, config: Config, monday: date) -> str | None:
    """The week's post: how the indexes of the stocks members bought and sold,
    and SPY, moved over the week's sessions (trade clock), with the line's
    caveat in words and a link to the page. None without a complete week."""
    from . import basket

    w = basket.week_moves(conn, monday)
    base = config.dashboard_url
    if w is None or not w.complete or not base:
        return None
    first, last = date.fromisoformat(w.first), date.fromisoformat(w.last)
    caveat = ("Equal-weight indexes, by trade date"
              + ("; recent weeks still being filed" if w.provisional else "")
              + ". Not a portfolio.")
    url = f"{base.rstrip('/')}/rankings?view=index&{UTM}"
    lines = [f"📊 Congress vs S&P 500, {_span(first, last, last.year)}",
             f"Stocks members bought: {_pct(w.bought)}",
             f"Stocks they sold: {_pct(w.sold)}",
             f"S&P 500: {_pct(w.spy)}"]
    since = (f"Since {_day(w.start_date)}: bought {_pct(w.bought_since)}, sold {_pct(w.sold_since)}, "
             f"S&P 500 {_pct(w.spy_since)}.")
    for extra in ([since, caveat], [caveat]):
        text = "\n".join(lines + extra + [url])
        if weighted_length(text) <= MAX_WEIGHT:
            return text
    return None


def sync_index(conn: sqlite3.Connection, config: Config, dry_run: bool = False,
               send=send_post, now: datetime | None = None) -> str:
    """Post the week's Congress vs S&P 500 once (`x.weekly_index`). Returns
    what happened, for the log. A dry run composes and records nothing; a
    failed send is tried again next run; a refused one is not."""
    now = now or datetime.now(timezone.utc)
    monday = index_week_due(conn, now)
    if monday is None:
        return "nothing due"
    text = compose_index(conn, config, monday)
    if text is None:
        return f"week of {monday} not ready"
    if dry_run:
        print("\n" + "─" * 60 + "\n[X weekly index] " + text)
        return f"previewed week of {monday}"
    creds = Credentials.from_config(config)
    if creds is None:
        return "X credentials not set"
    record = {"week": monday.isoformat(), "text": text, "at": now.strftime("%Y-%m-%dT%H:%M:%SZ")}
    try:
        post_id = send(creds, text)
    except XError as exc:
        record.update(status="rejected" if exc.rejected else "failed", error=str(exc)[:300])
        db.set_state(conn, INDEX_LAST, json.dumps(record))
        if exc.rejected:
            db.set_state(conn, INDEX_STATE, monday.isoformat())
        conn.commit()
        log.warning("x: weekly index for %s not posted: %s", monday, exc)
        return f"week of {monday} {record['status']}: {exc}"
    record.update(status="posted", post_id=post_id)
    db.set_state(conn, INDEX_STATE, monday.isoformat())
    db.set_state(conn, INDEX_LAST, json.dumps(record))
    conn.commit()
    log.info("x: posted the weekly index for %s as %s", monday, post_id)
    return f"posted week of {monday}"


def preview(conn: sqlite3.Connection, config: Config, limit: int) -> list[tuple[int, str, str]]:
    """The posts the latest `limit` postable alerts would make, whatever their
    age or state: (alert id, kind, text). For reviewing the wording."""
    marks = ", ".join("?" for _ in POSTED_KINDS)
    rows = conn.execute(f"SELECT * FROM alerts WHERE kind IN ({marks}) ORDER BY fired_at DESC, id DESC",
                        POSTED_KINDS).fetchall()
    out = []
    for alert in rows:
        text = compose(conn, alert, config)
        if text is not None:
            out.append((alert["id"], alert["kind"], text))
        if len(out) >= limit:
            break
    return out
