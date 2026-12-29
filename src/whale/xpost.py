"""Public X posts (@fatcatwatching): the alert log, edited for a public feed.

Every message the pipeline delivers is a row in `alerts` (db.record_alert).
This step turns one US-Eastern day of them into **one thread**: an overview
post that says what the day held (members who filed, convergences, insider
buying and selling, the largest) with the thread's one link, to the alert
log, then one reply per alert the public account carries, each a short post
with no link: X bills a post with a link about 13× a plain one, and with a
link on every reply the prepaid credits ran out within a week (2026-12-15).
The thread goes out on
the first run after the day ends, so the overview counts the whole day: an X
post cannot be edited through the API, and runs come only three or four times
a day. Asked for on 2026-12-15, when the account posted 4-10 separate posts a
day ("one post for all filings of that day, the rest comments on it"). Each
reply is recorded in `x_posts` (so an alert is posted once and a failed reply
is tried again by the next run, at the end of the thread); the overview is
not an alert, and lives in `sync_state` (`THREAD_STATE`). Telegram and the
public channel stay real-time and untouched: nothing here can hold a message
back, and the step never raises into the pipeline.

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
- The thread runs in priority order — congressional clusters, congressional
  filings, insider clusters, insider buys, insider sales, largest first — so
  a busy Form 4 day never pushes a member's filing down the thread. At most
  `x.max_insider_filings_per_day` single-insider replies (they are ~80% of
  the alert log) and `x.max_replies` replies in all; the overview counts the
  whole day and says how many are in the thread.
- Not posted: the `late_filing` marker (the filing's own post says it was
  late) and a filing alert with no rows (a scan nobody could read). A day
  further back than `THREAD_MAX_AGE_DAYS` is old news and is left alone, and
  the first run of this step starts with the day it runs on, so nothing from
  before is replayed.

With `x.voice` on, `xvoice` adds rotating openers and one dry aside per
post, picked by its facts; the facts are written the same either way.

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

from . import big_names, db, stats, telegram, xvoice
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
# A filing's line (one asset, one direction, its trades summed) whose range
# tops out at or under this is a small trade: never listed with its amount
# (asked for on 2026-12-19: "don't explicitly list small amounts under
# 50K"). A big name is still named; the rest is counted. The open-ended top
# bracket is never small, and a scan's lines carry no amount, so no size.
SMALL_TRADE_MAX_CENTS = 5_000_000
SMALL = "up to $50k"
# Big names a line of small trades names before "and N more".
SMALL_NAMES_SHOWN = 5


# --- length -------------------------------------------------------------------


def weighted_length(text: str) -> int:
    """The length X measures a post by: links count 23, wide characters 2."""
    urls = _URL_RE.findall(text)
    rest = _URL_RE.sub("", text)
    weight = sum(1 if any(lo <= ord(c) <= hi for lo, hi in _LIGHT_RANGES) else 2 for c in rest)
    return weight + URL_WEIGHT * len(urls)


def _fit(head: list[str], items: list[str], tail: list[str], url: str | None) -> str:
    """`head`, as many `items` as fit, a count of the rest, `tail`, then the
    link; no link line when `url` is None (a reply in the day's thread)."""

    def build(shown: list[str], dropped: int) -> str:
        more = [f"+ {dropped} more on the page" if url else f"+ {dropped} more"] if dropped else []
        return "\n".join(head + shown + more + tail + ([url] if url else []))

    for keep in range(len(items), -1, -1):
        text = build(items[:keep], len(items) - keep)
        if weighted_length(text) <= MAX_WEIGHT:
            return text
    # Even the head does not fit (an absurdly long name): cut the first line.
    text = build([], len(items))
    first, _, others = text.partition("\n")
    room = MAX_WEIGHT - weighted_length(others) - 2
    return first[: max(room, 20)].rstrip() + "…\n" + others


# A voiced post keeps at least this many list lines before its aside may
# take the place of the rest (counted, `+ N more`).
VOICED_MIN_ITEMS = 2


def _fit_voiced(head: list[str], items: list[str], tail: list[str], url: str | None,
                quip: str | None) -> str:
    """`_fit` with the voice's aside as the last line before the link. The
    aside may take the place of list lines past the first
    `VOICED_MIN_ITEMS` (they are counted), never of the head or the tail
    (dates, a late or scanned filing's note); when even that does not fit,
    the aside goes."""
    if quip:
        text = _fit(head, items, tail + [quip], url)
        shown = sum(1 for line in text.split("\n") if line in items)
        if weighted_length(text) <= MAX_WEIGHT and quip in text.split("\n") \
                and shown >= min(len(items), VOICED_MIN_ITEMS):
            return text
    return _fit(head, items, tail, url)


def _opener(voice: "xvoice.Voice | None", bank: tuple[str, ...], key: str, **facts) -> str:
    """The first of `bank` without a voice (the plain wording), a rotation with one."""
    return voice.pick(bank, key, **facts) if voice else bank[0].format(**facts)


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


def compose(conn: sqlite3.Connection, alert, config: Config, link: bool = True,
            voice: xvoice.Voice | None = None) -> str | None:
    """The post for one alert row, or None when the alert is not one the public
    account carries (see the module docstring). `link=False` leaves the link
    out, as a reply in the day's thread does: X bills a post with a link
    about 13× a plain one, and the thread's overview carries the link.
    With `x.voice` on, the post gets its opener and aside from `voice` (one
    per thread, so the thread does not repeat a joke) or a fresh one."""
    if not config.x.voice:
        voice = None
    elif voice is None:
        voice = xvoice.Voice()
    text = _compose(conn, alert, config, link, voice)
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


def _compose(conn: sqlite3.Connection, alert, config: Config, link: bool = True,
             voice: xvoice.Voice | None = None) -> str | None:
    base = config.dashboard_url
    if not base:
        return None
    kind = alert["kind"]
    if kind == stats.FILING_KIND:
        return _filing_post(conn, alert, config, link, voice)
    if kind in _PER_TRADE_KINDS:
        return _filing_post(conn, alert, config, link, voice) if _carries_filing(conn, alert) else None
    if kind == stats.CLUSTER_KIND:
        return _cluster_post(alert, base, link, voice)
    if kind == stats.INSIDER_FILING_KIND:
        return _insider_filing_post(conn, alert, base, link, voice)
    if kind == stats.INSIDER_CLUSTER_KIND:
        return _insider_cluster_post(conn, alert, base, link, voice)
    return None


def _is_equity(row: dict, equity_types: set[str]) -> bool:
    """A stock, fund or option with a ticker: what `alerts.cluster_asset_types`
    counts, and what a reader on X can look up."""
    return bool(row.get("ticker")) and (row.get("asset_type") or "").upper() in equity_types


def _filing_view(conn, filing_id: int | None, config: Config) -> dict | None:
    """A congressional filing as the feed sees it: the filing, its rows and
    `_filing_lines`; None when the feed does not carry it (an unread scan, no
    stock, fund or option among its rows)."""
    if filing_id is None:
        return None
    filing = conn.execute(
        """SELECT f.*, p.full_name AS member_name, p.party, p.bioguide_id, p.chamber AS member_chamber
           FROM filings f LEFT JOIN politicians p ON p.id = f.politician_id WHERE f.id = ?""",
        (filing_id,)).fetchone()
    if filing is None:
        return None
    rows = [dict(r) for r in db.transactions_for_filing(conn, filing["id"])]
    if not rows:
        return None  # an unread scan: the filing alert said so, the public feed need not
    equity_types = {t.upper() for t in config.alerts.cluster_asset_types}
    if not any(_is_equity(r, equity_types) for r in rows):
        return None  # Treasuries, bonds, private funds: housekeeping, on the dashboard
    transcribed = any(r.get("transcribed") for r in rows)
    return {"filing": filing, "rows": rows, "transcribed": transcribed,
            "lines": _filing_lines(rows, transcribed, equity_types)}


def _small_lines(lines: list[dict]) -> list[str]:
    """Small trades in big names, by name and direction, without amounts:
    `↗ Bought, up to $50k each: $AAPL, MSFT`."""
    by_verb: dict[str, list[str]] = {}
    for line in lines:
        verb = VERB["sale" if line["action"] == "sale_partial" else line["action"]] \
            if line["action"] in VERB else line["action"]
        by_verb.setdefault(verb, []).append(line["what"])
    out = []
    for verb, whats in by_verb.items():
        shown, rest = whats[:SMALL_NAMES_SHOWN], len(whats) - SMALL_NAMES_SHOWN
        names = ", ".join(shown) + (f" and {rest} more" if rest > 0 else "")
        out.append(f"{verb}, {SMALL}{' each' if len(whats) > 1 else ''}: {names}")
    return out


def _filing_post(conn, alert, config: Config, link: bool = True,
                 voice: xvoice.Voice | None = None) -> str | None:
    view = _filing_view(conn, alert["filing_id"], config)
    if view is None:
        return None
    filing, rows, transcribed, lines = view["filing"], view["rows"], view["transcribed"], view["lines"]
    name = filing["member_name"] or filing["filer_name"]
    state, district = _state_district(filing["state_district"])
    member = telegram.member_label(name, filing["party"], state, district,
                                   filing["member_chamber"] or filing["chamber"])
    # Big names first, a small trade in one by name only; other small
    # trades only counted (SMALL_TRADE_MAX_CENTS).
    large_big = [line for line in lines if not line["small"] and line["big"]]
    small_big = [line for line in lines if line["small"] and line["big"]]
    large_rest = [line for line in lines if not line["small"] and not line["big"]]
    smaller = sum(line["n"] for line in lines if line["small"] and not line["big"])
    tail = []
    if len(lines) == 1:
        line = lines[0]
        head = [f"🏛 {member} {line['small_sentence'] if line['small'] else line['sentence']}"]
        items = []
    elif not (large_big or small_big or large_rest):
        head = [f"🏛 {member} disclosed {_plural(len(rows), 'trade')}, each {SMALL}"]
        items = []
    else:
        head = [_opener(voice, xvoice.FILING_HEAD, f"head:{alert['id']}",
                        member=member, trades=_plural(len(rows), 'trade'))]
        items = ([line["line"] for line in large_big] + _small_lines(small_big)
                 + [line["line"] for line in large_rest])
        if smaller:
            tail.append(f"+ {_plural(smaller, 'smaller trade')}, {SMALL} each")
    deadline = config.alerts.late_filing_days
    delays = [stats.disclosure_delay_days(r["tx_date"], filing["filing_date"],
                                          transcribed=bool(r.get("transcribed"))) for r in rows]
    late_by = stats.filing_late_by_days(delays, deadline)
    if late_by is not None:
        head.insert(0, f"⏰ Filed {_plural(late_by, 'day')} past the {deadline}-day deadline")
    when = _when([r["tx_date"] for r in rows], filing["filing_date"], transcribed)
    tail += [when] if when else []
    if transcribed:
        tail.append("Read from a paper scan; amounts are on the "
                    + ("page." if link else "dashboard."))
    url = _link(config.dashboard_url, telegram.member_page_url(name, None, filing["bioguide_id"]),
                _filing_fragment(filing["doc_id"]))
    quip = None
    if voice:
        filed = _date(filing["filing_date"])
        banks, facts = xvoice.filing_banks(late_by=late_by, transcribed=transcribed, delays=delays,
                                           deadline=deadline, rows=rows, lines=lines)
        quip = voice.pick(banks, f"{alert['kind']}:{alert['id']}",
                          year=filed.year if filed else "", **facts)
    return _fit_voiced(head, items, tail, url if link else None, quip)


def filing_is_minor(conn, alert, config: Config) -> bool:
    """A congressional filing of small trades only (`SMALL_TRADE_MAX_CENTS`
    each, summed per asset) and no big name: counted in the day's overview,
    not a reply of its own."""
    if alert["kind"] != stats.FILING_KIND and alert["kind"] not in _PER_TRADE_KINDS:
        return False
    view = _filing_view(conn, alert["filing_id"], config)
    return view is not None and all(line["small"] and not line["big"] for line in view["lines"])


def big_symbols(conn, alert, config: Config) -> list[tuple[str, bool]]:
    """The big names (`big_names`) an alert is about, as the overview prints
    them, each with whether it is more than small trades: a filing's in its
    lines' order, a convergence's ticker, an insider filing's issuer."""
    kind = alert["kind"]
    if kind == stats.FILING_KIND or kind in _PER_TRADE_KINDS:
        view = _filing_view(conn, alert["filing_id"], config)
        out: list[tuple[str, bool]] = []
        for line in (view["lines"] if view else []):
            if line["big"] and line["symbol"] not in [s for s, _ in out]:
                out.append((line["symbol"], not line["small"]))
        return out
    symbol = alert["ticker"]
    if kind == stats.CLUSTER_KIND:
        return [(symbol, True)] if big_names.is_big_name(symbol) else []
    if kind == stats.INSIDER_CLUSTER_KIND and symbol:
        if _CIK_RE.fullmatch(symbol):
            if not big_names.is_big_name(cik=symbol):
                return []
            row = conn.execute("SELECT ticker, issuer_name FROM insider_filings WHERE issuer_cik = ? "
                               "ORDER BY filing_date DESC LIMIT 1", (symbol,)).fetchone()
            return [((row["ticker"] or issuer_label(row["issuer_name"]) or symbol) if row else symbol, True)]
        return [(symbol, True)] if big_names.is_big_name(symbol) else []
    if kind == stats.INSIDER_FILING_KIND and alert["insider_filing_id"] is not None:
        row = conn.execute("SELECT ticker, issuer_cik, issuer_name FROM insider_filings WHERE id = ?",
                           (alert["insider_filing_id"],)).fetchone()
        if row is not None and big_names.is_big_name(row["ticker"], row["issuer_cik"]):
            return [(row["ticker"] or issuer_label(row["issuer_name"]) or row["issuer_cik"], True)]
    return []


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
    """One entry per (action, asset), big names first, then stocks, then the
    largest floor: `line` for a list (`↗ Bought $MU ×3 · $3,003–$45k`) and
    `sentence` for a filing that is one such entry (`bought $3,003–$45k of
    $MU in 3 trades`), `small_sentence` for one that is small (`sold $KO,
    up to $50k`). A transcribed row never enters a sum (#1), so a scan's
    lines carry no amount and no size."""
    groups: dict[tuple[str, str], list[dict]] = {}
    for r in rows:
        what = cashtag(r.get("ticker")) or _asset(r.get("asset_name"))
        groups.setdefault((r["action"], what), []).append(r)
    out = []
    for (action, what), group in groups.items():
        amount = None
        floor = 0
        small = False
        if not transcribed:
            volume = stats.Volume()
            for r in group:
                volume.add(r.get("amount_min_cents"), r.get("amount_max_cents"),
                           r.get("amount_exact_cents"))
            amount = volume_text(volume.min_cents, volume.max_cents, volume.open_ended)
            floor = volume.min_cents or 0
            small = (amount is not None and not volume.open_ended and volume.max_cents is not None
                     and volume.max_cents <= SMALL_TRADE_MAX_CENTS)
        n = len(group)
        line = f"{VERB.get(action, action)} {what}" + (f" ×{n}" if n > 1 else "") + (f" · {amount}" if amount else "")
        if amount:
            verb = "sold" if action == "sale_partial" else VERB_IN_TEXT.get(action, action)
            sentence = f"{verb} {amount} of {what}"
        else:
            sentence = f"{VERB_IN_TEXT.get(action, action)} {what}"
        sentence += f" in {n} trades" if n > 1 else ""
        sentence += " (partial sale)" if amount and action == "sale_partial" else ""
        small_sentence = (f"{VERB_IN_TEXT.get(action, action)} {what}"
                          + (f" in {n} trades, {SMALL} in all" if n > 1 else f", {SMALL}"))
        equity = any(_is_equity(r, equity_types) for r in group)
        symbol = group[0].get("ticker")
        big = equity and big_names.is_big_name(symbol)
        out.append({"line": line, "sentence": sentence, "small_sentence": small_sentence,
                    "small": small, "big": big, "action": action, "what": what, "n": n,
                    "symbol": symbol, "key": (not big, not equity, -floor)})
    return sorted(out, key=lambda e: e["key"])


def _asset(name: str | None) -> str:
    name = re.sub(r"\s+", " ", (name or "an asset")).strip()
    name = re.sub(r"\s*-\s*Common Stock$", "", name, flags=re.I)
    return name if len(name) <= 32 else name[:31].rstrip() + "…"


def _cluster_post(alert, base: str, link: bool = True, voice: xvoice.Voice | None = None) -> str | None:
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
    quip = voice.pick(xvoice.CLUSTER_BUY if side == "bought" else xvoice.CLUSTER_SELL,
                      f"{alert['kind']}:{alert['id']}") if voice else None
    return _fit_voiced(head, items, tail, _link(base, _ticker_path(symbol)) if link else None, quip)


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
        "SELECT tx_date, late, price_per_share, implausible FROM insider_transactions"
        " WHERE filing_id = ? AND action = ?",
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


def _insider_filing_post(conn, alert, base: str, link: bool = True,
                         voice: xvoice.Voice | None = None) -> str | None:
    side = SIDE.get(alert["direction"] or "")
    if alert["insider_filing_id"] is None or not side:
        return None
    burst = _insider_burst(conn, alert)
    if burst is None:
        return None  # the burst's first alert carries this one
    parts = [p for p in (_insider_parts(conn, a) for a in burst) if p is not None]
    # A filing with a row whose price as filed looks mistyped (the stored
    # `implausible` flag, which now includes LOOP's $203.00 beside $0.2030),
    # or whose rows disagree on the price by 20× at all, is not news: the
    # Telegram message and the dashboard note the row, a post has no room
    # to. The alert's value already leaves a flagged row out.
    parts = [p for p in parts
             if not stats.form4_prices_disagree(r["price_per_share"] for r in p["rows"])
             and not any(r["implausible"] == 1 for r in p["rows"])]
    if not parts:
        return None
    lead = parts[0]["filing"]
    symbol = lead["ticker"]
    issuer = issuer_label(lead["issuer_name"]) or symbol or "a company"
    if symbol and issuer != symbol:
        where = f"{issuer} ({cashtag(symbol)})"
    else:
        where = cashtag(symbol) or issuer
    if len(parts) == 1:
        value = _insider_value(parts[0]["alert"])
        what = f"{value} (shares × reported price)" if value else "shares; no price was reported"
        head = [_opener(voice, xvoice.INSIDER_BUY_HEAD if side == "bought" else xvoice.INSIDER_SELL_HEAD,
                        f"head:{alert['id']}", where=where)]
        items = [f"{_owner_labels([parts[0]['owners']])[0]} {side} {what}."]
        tail = []
    else:
        parts.sort(key=lambda p: -(p["alert"]["volume_min_cents"] or 0))
        head = [_opener(voice, xvoice.BURST_BUY_HEAD if side == "bought" else xvoice.BURST_SELL_HEAD,
                        f"head:{alert['id']}", n=len(parts), where=where)]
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
    quip = None
    if voice:
        if len(parts) > 1:
            banks = [xvoice.BURST_BUY if side == "bought" else xvoice.BURST_SELL]
        else:
            one_part = parts[0]
            banks = xvoice.insider_banks(
                side=side, owner=one_part["owners"][0] if one_part["owners"] else None,
                value_cents=one_part["alert"]["volume_min_cents"],
                plan=one_part["filing"]["aff_10b5_one"] == 1,
                late=any(r["late"] == 1 for r in one_part["rows"]))
        quip = voice.pick(banks, f"{alert['kind']}:{alert['id']}")
    return _fit_voiced(head, items, tail, url if link else None, quip)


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


def _insider_cluster_post(conn, alert, base: str, link: bool = True,
                          voice: xvoice.Voice | None = None) -> str | None:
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
    banks = ([xvoice.INSIDER_CLUSTER_BUY, xvoice.BURST_BUY] if side == "bought"
             else [xvoice.INSIDER_CLUSTER_SELL, xvoice.BURST_SELL])
    quip = voice.pick(banks, f"{alert['kind']}:{alert['id']}", n=n) if voice else None
    return _fit_voiced(head, items, tail, url if link else None, quip)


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


def send_post(creds: Credentials, text: str, client: httpx.Client | None = None,
              reply_to: str | None = None) -> str:
    """Post `text`, as a reply to our own post `reply_to` when given; returns
    X's id for it, or raises XError. Since 2026-02 the API refuses a
    programmatic reply to another account's post unless it mentioned or
    quoted us; a reply in our own thread is ours to make."""
    body: dict = {"text": text}
    if reply_to:
        body["reply"] = {"in_reply_to_tweet_id": reply_to}
    http = client if client is not None else httpx.Client(timeout=30)
    try:
        res = http.post(POST_URL, json=body,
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


# --- the daily thread -----------------------------------------------------------

# sync_state key: the day whose thread the step last worked on, JSON {day,
# status, post_id (the overview), last_id (the thread's last post), text, at,
# error}. status: `start` (the day before the step first ran: nothing to
# post), `empty` (nothing the feed carries), `posted`, `failed` (the overview
# is tried again next run), `rejected` (X refused it: not sent again).
THREAD_STATE = "x_thread"
# A day further back than this many days before yesterday is old news: its
# overview is not posted, and its failed replies are not tried again.
THREAD_MAX_AGE_DAYS = 1


@dataclass
class Result:
    posted: int = 0
    failed: int = 0
    rejected: int = 0
    skipped: int = 0
    held: int = 0
    left: int = 0
    stopped: str | None = None
    threads: list[str] = field(default_factory=list)
    previews: list[str] = field(default_factory=list)

    def summary(self) -> str:
        out = (f"{'; '.join(self.threads) or 'no thread due'}; {self.posted} posted, "
               f"{self.failed} failed, {self.rejected} rejected by X, {self.skipped} not for X, "
               f"{self.held} over the day's caps")
        return out + (f"; stopped: {self.stopped}" if self.stopped else "")


@dataclass
class Thread:
    """One US-Eastern day on X: the overview and its replies."""
    day: date
    items: list[tuple]                       # (alert, text): everything the feed carries, priority order
    replies: list[tuple]                     # (alert, text): the ones in the thread
    unposted: list = field(default_factory=list)   # alerts the feed does not carry
    head: str | None = None
    big: list[str] = field(default_factory=list)   # the day's big names, thread order
    voice: xvoice.Voice | None = None         # with `x.voice`: the thread's picks so far


def eastern_day(t: datetime) -> date:
    return t.astimezone(stats.EASTERN).date()


def _day_bounds(day: date) -> tuple[str, str]:
    """The UTC instants a US-Eastern day starts and ends, as `fired_at` is stored."""
    start = datetime(day.year, day.month, day.day, tzinfo=stats.EASTERN)
    end = start + timedelta(days=1)
    end = datetime(end.year, end.month, end.day, tzinfo=stats.EASTERN)  # a DST day is 23 or 25 hours
    return _iso(start), _iso(end)


def _day_alerts(conn: sqlite3.Connection, day: date) -> list:
    since, until = _day_bounds(day)
    marks = ", ".join("?" for _ in POSTED_KINDS)
    return conn.execute(
        f"""SELECT * FROM alerts WHERE kind IN ({marks}) AND fired_at >= ? AND fired_at < ?
            ORDER BY fired_at, id""", (*POSTED_KINDS, since, until)).fetchall()


def _priority(alert, big: bool = False) -> tuple:
    """The order of a thread: Congress before Form 4, a convergence before
    a single filing, within each a big name first; among insider filings
    then a purchase (the scarcer signal) before a sale and the largest
    first; otherwise the oldest first."""
    kind = alert["kind"]
    if kind == stats.CLUSTER_KIND:
        tier = 0
    elif kind == stats.FILING_KIND or kind in _PER_TRADE_KINDS:
        tier = 1
    elif kind == stats.INSIDER_CLUSTER_KIND:
        tier = 2
    else:
        tier = 3
    # Among insider filings a big name first, then purchases before sales.
    sale = kind == stats.INSIDER_FILING_KIND and alert["direction"] != "buy"
    size = -(alert["volume_min_cents"] or 0) if kind == stats.INSIDER_FILING_KIND else 0
    return (tier, not big, sale, size, alert["fired_at"], alert["id"])


def build_thread(conn: sqlite3.Connection, config: Config, day: date) -> Thread:
    """The day's thread: what the feed carries, in priority order (big names
    first within each kind), cut to the caps (`x.max_insider_filings_per_day`,
    `x.max_replies`) less the minor filings (`filing_is_minor`), and the
    overview of all of it. Deterministic for a day that is over, so a later run that
    retries a failed reply picks the same thread."""
    items, unposted = [], []
    alerts = _day_alerts(conn, day)
    bigs = {a["id"]: big_symbols(conn, a, config) for a in alerts}
    voice = xvoice.Voice() if config.x.voice else None
    for alert in sorted(alerts, key=lambda a: _priority(a, bool(bigs[a["id"]]))):
        text = compose(conn, alert, config, link=False, voice=voice)
        if text is None:
            unposted.append(alert)
        else:
            items.append((alert, text))
    replies, insiders = [], 0
    for alert, text in items:
        if filing_is_minor(conn, alert, config):
            continue  # small trades in small names: in the overview's count only
        if alert["kind"] == stats.INSIDER_FILING_KIND:
            if insiders >= config.x.max_insider_filings_per_day:
                continue
            insiders += 1
        if len(replies) >= config.x.max_replies:
            continue
        replies.append((alert, text))
    thread = Thread(day, items, replies, unposted, voice=voice)
    # The day's big names: the ones in convergences, insider filings and
    # trades over $50k first, those only in small trades after them.
    for want_large in (True, False):
        for alert, _ in items:
            thread.big += [s for s, large in bigs[alert["id"]] if large == want_large and s not in thread.big]
    thread.head = compose_overview(conn, config, thread) if items else None
    return thread


# --- the overview -------------------------------------------------------------


def _member_short(conn, filing_id: int) -> tuple[str, str] | None:
    """(`Rep. Taylor`, a key for counting members) for a congressional filing."""
    row = conn.execute(
        """SELECT f.filer_name, f.chamber, f.politician_id, p.last, p.chamber AS member_chamber
           FROM filings f LEFT JOIN politicians p ON p.id = f.politician_id WHERE f.id = ?""",
        (filing_id,)).fetchone()
    if row is None:
        return None
    title = "Sen." if (row["member_chamber"] or row["chamber"]) == "senate" else "Rep."
    last = row["last"] or (row["filer_name"] or "").split()[-1:] or ["?"]
    last = last if isinstance(last, str) else last[0]
    return f"{title} {last}", str(row["politician_id"] or row["filer_name"])


def _names(labels: list[str], room: int) -> str:
    """`Rep. Taylor, Sen. Moran and 2 more`: as many as fit in `room`
    characters, the rest counted."""
    for keep in range(len(labels), 0, -1):
        shown, rest = labels[:keep], len(labels) - keep
        if rest:
            text = f"{', '.join(shown)} and {rest} more"
        elif len(shown) > 1:
            text = f"{', '.join(shown[:-1])} and {shown[-1]}"
        else:
            text = shown[0]
        if len(text) <= room:
            return text
    return f"{labels[0]} and {len(labels) - 1} more"


def _congress_line(conn, items: list[tuple]) -> str | None:
    filings = [a for a, _ in items if a["kind"] == stats.FILING_KIND or a["kind"] in _PER_TRADE_KINDS]
    if not filings:
        return None
    members: dict[str, str] = {}
    trades = 0
    for a in filings:
        who = _member_short(conn, a["filing_id"])
        if who:
            members.setdefault(who[1], who[0])
        trades += conn.execute("SELECT COUNT(*) FROM transactions WHERE filing_id = ?",
                               (a["filing_id"],)).fetchone()[0]
    labels = list(members.values())
    what = _plural(trades, "trade")
    if len(labels) == 1:
        return f"🏛 {labels[0]} disclosed {what}"
    return f"🏛 {len(labels)} members of Congress disclosed {what}: {_names(labels, 70)}"


def _cluster_lines(conn, items: list[tuple]) -> list[str]:
    """A line per congressional convergence (`🔥 4 members of Congress
    bought $NVDA`: rare, and the account's subject), and the insider ones
    together, by direction (`🔥 Insiders bought together at $BG, UEC and
    BHRB`): there can be five a day."""
    lines, insider = [], {"bought": [], "sold": []}
    for alert, _ in items:
        side = SIDE.get(alert["direction"] or "")
        symbol = alert["ticker"]
        if not side or not symbol:
            continue
        if alert["kind"] == stats.CLUSTER_KIND:
            lines.append(f"🔥 {alert['politician_count']} members of Congress {side} {cashtag(symbol)}")
        elif alert["kind"] == stats.INSIDER_CLUSTER_KIND:
            if _CIK_RE.fullmatch(symbol):
                issuer = conn.execute("SELECT issuer_name FROM insider_filings WHERE issuer_cik = ? "
                                      "ORDER BY filing_date DESC LIMIT 1", (symbol,)).fetchone()
                symbol = (issuer_label(issuer["issuer_name"]) if issuer else None) or symbol
            else:
                symbol = cashtag(symbol)
            insider[side].append(symbol)
    for side, symbols in insider.items():
        if symbols:
            lines.append(f"🔥 Insiders {side} together at {_names(symbols, 60)}")
    return lines


def _insider_lines(conn, items: list[tuple], replies: list[tuple]) -> list[str]:
    """`💼 Insider buys at 6 companies, sales at 2` over the day, and the
    largest in the thread, as shares × reported price. Counted by post (one
    issuer and direction a burst), so a board buying together is one
    company, not five."""
    posts = [a for a, _ in items if a["kind"] == stats.INSIDER_FILING_KIND]
    if not posts:
        return []
    buys = sum(1 for a in posts if a["direction"] == "buy")
    sells = len(posts) - buys
    parts = []
    if buys:
        parts.append(f"buys at {_plural(buys, 'company', 'companies')}")
    if sells:
        parts.append(f"sales at {sells if buys else _plural(sells, 'company', 'companies')}")
    lines = [f"💼 Insider {', '.join(parts)}"]
    best, best_value = None, 0
    for a in (a for a, _ in replies if a["kind"] == stats.INSIDER_FILING_KIND):
        burst = _insider_burst(conn, a) or [a]
        values = [b["volume_min_cents"] for b in burst]
        if any(v is None for v in values):
            continue
        if sum(values) > best_value:
            best, best_value = a, sum(values)
    if best is not None:
        filing = conn.execute("SELECT issuer_name, ticker FROM insider_filings WHERE id = ?",
                              (best["insider_filing_id"],)).fetchone()
        if filing is not None:
            symbol = filing["ticker"]
            issuer = issuer_label(filing["issuer_name"]) or symbol
            where = f"{issuer} ({cashtag(symbol)})" if symbol and issuer != symbol and not _CIK_RE.fullmatch(symbol) else issuer
            verb = "buy" if best["direction"] == "buy" else "sale"
            lines.append(f"Largest {verb}: {volume_text(best_value, best_value)} at {where}, "
                         f"shares × reported price")
    return lines


def compose_overview(conn: sqlite3.Connection, config: Config, thread: Thread) -> str | None:
    """The day's first post: what the day held, the day's big names
    (S&P 500 companies) right under its title, then a pointer to the thread
    and a link to the alert log. Counts and names only, plus the largest
    insider value as computed: a sum of congressional brackets belongs to
    the replies, which say what it is made of. When it does not fit X's 280,
    the largest insider value goes first, then the members' names, then
    convergence lines from the last."""
    base = config.dashboard_url
    if not base or not thread.items:
        return None
    d = thread.day
    clusters = _cluster_lines(conn, thread.items)
    congress = _congress_line(conn, thread.items)
    insiders = _insider_lines(conn, thread.items, thread.replies)
    pointer = ("In the thread 🧵" if len(thread.replies) == len(thread.items)
               else "Highlights in the thread 🧵")
    url = _link(base, "/alerts")

    big = (f"⭐ Big names: {_names([cashtag(s) or s for s in thread.big], 60)}"
           if thread.big else None)
    voice = thread.voice
    key = f"day:{d.isoformat()}"
    title = _opener(voice, xvoice.OVERVIEW_TITLE, key, day=f"{d:%a} {d:%b} {d.day}")
    quip = None
    if voice:
        members = {_member_short(conn, a["filing_id"])[1] for a, _ in thread.items
                   if (a["kind"] == stats.FILING_KIND or a["kind"] in _PER_TRADE_KINDS)
                   and _member_short(conn, a["filing_id"])}
        quip = voice.pick(xvoice.day_bank(
            congress_members=len(members),
            insiders=any(a["kind"] in (stats.INSIDER_FILING_KIND, stats.INSIDER_CLUSTER_KIND)
                         for a, _ in thread.items),
            convergence=any(a["kind"] == stats.CLUSTER_KIND for a, _ in thread.items)), key)

    def build(largest: bool, names: bool, n_clusters: int, aside: bool = False) -> str:
        lines = [title]
        if big:
            lines.append(big)
        if congress:
            lines.append(congress if names else congress.split(":")[0])
        lines.extend(clusters[:n_clusters])
        if insiders:
            lines.extend(insiders if largest else insiders[:1])
        if aside and quip:
            lines.append(quip)
        lines += [pointer, url]
        return one_cashtag("\n".join(lines))

    shown = len(clusters)
    attempts = [(True, True, shown), (False, True, shown), (False, False, shown)]
    attempts += [(False, False, n) for n in range(shown - 1, -1, -1)]
    # At each step the aside goes first: it is the one line with no fact.
    asides = (True, False) if quip else (False,)
    text = ""
    for largest, names, n in attempts:
        for aside in asides:
            text = build(largest, names, n, aside)
            if weighted_length(text) <= MAX_WEIGHT:
                return text
    return text


# --- the step -----------------------------------------------------------------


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


def thread_state(conn: sqlite3.Connection) -> dict | None:
    raw = db.get_state(conn, THREAD_STATE)
    try:
        return json.loads(raw) if raw else None
    except ValueError:
        return None


def _save_state(conn: sqlite3.Connection, state: dict) -> None:
    db.set_state(conn, THREAD_STATE, json.dumps(state))
    conn.commit()


def due_days(state: dict | None, now: datetime) -> list[date]:
    """The days to work on this run, oldest first: every finished day after
    the last one worked on, back to THREAD_MAX_AGE_DAYS before yesterday, and
    that last one again while its thread is open (its overview failed, or a
    reply may wait to be retried)."""
    yesterday = eastern_day(now) - timedelta(days=1)
    oldest = yesterday - timedelta(days=THREAD_MAX_AGE_DAYS)
    if state is None:
        return []
    last = date.fromisoformat(state["day"])
    days = []
    if last >= oldest and state.get("status") in ("posted", "failed"):
        days.append(last)
    day = max(last + timedelta(days=1), oldest)
    while day <= yesterday:
        days.append(day)
        day += timedelta(days=1)
    return days


def sync(conn: sqlite3.Connection, config: Config, dry_run: bool = False,
         send=send_post, now: datetime | None = None) -> Result:
    """Post each finished day's thread once: the overview, then a reply per
    alert in `build_thread`'s order, each to the thread's last post. A reply
    that failed is tried again next run while the day is young enough; one X
    refused is not. A dry run previews the threads that are due (yesterday's
    on a first run) and records nothing; a real first run records only where
    to start, today."""
    result = Result()
    now = now or datetime.now(timezone.utc)
    creds = Credentials.from_config(config)
    if creds is None and not dry_run:
        result.stopped = "X credentials not set (X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET)"
        return result
    state = thread_state(conn)
    if state is None:
        yesterday = eastern_day(now) - timedelta(days=1)
        if dry_run:
            state = {"day": (yesterday - timedelta(days=1)).isoformat(), "status": "start"}
        else:
            _save_state(conn, {"day": yesterday.isoformat(), "status": "start", "at": _iso(now)})
            result.threads.append(f"first run: threads start with {eastern_day(now)}")
            return result
    for day in due_days(state, now):
        state = _sync_day(conn, config, day, state, result, dry_run, send, creds, now)
        if result.stopped:
            break
    return result


def _sync_day(conn, config: Config, day: date, state: dict, result: Result, dry_run: bool,
              send, creds, now: datetime) -> dict:
    thread = build_thread(conn, config, day)
    label = f"{day:%b} {day.day}"
    same = state.get("day") == day.isoformat()
    if not dry_run:
        for alert in thread.unposted:
            if not _x_status(conn, alert["id"]):
                _record(conn, alert["id"], "skipped", None)
                result.skipped += 1
    in_thread = {a["id"] for a, _ in thread.replies}
    result.held += sum(1 for a, _ in thread.items if a["id"] not in in_thread)
    if thread.head is None:
        result.threads.append(f"{label}: nothing for X")
        state = {"day": day.isoformat(), "status": "empty", "at": _iso(now)}
        if not dry_run:
            _save_state(conn, state)
        return state

    if dry_run:
        posted = same and state.get("status") == "posted"
        texts = [] if posted else [thread.head]
        texts += [text for alert, text in thread.replies if _x_status(conn, alert["id"]) in (None, "failed")]
        result.previews.extend(texts)
        result.posted += len(texts)
        result.threads.append(f"{label}: {'' if posted else 'overview and '}"
                              f"{len(texts) - (0 if posted else 1)} replies (dry run)")
        return state

    waiting = [a for a, _ in thread.replies if _x_status(conn, a["id"]) in (None, "failed")]
    if thread.replies and not waiting and not (same and state.get("status") == "posted"):
        # Every reply went out before this thread existed (the day the
        # step switched from one post per alert): an overview now would
        # point at a thread that is not there.
        result.threads.append(f"{label}: already posted alert by alert")
        state = {"day": day.isoformat(), "status": "empty", "at": _iso(now)}
        _save_state(conn, state)
        return state

    if not (same and state.get("status") == "posted"):
        # A new day, or this day's overview failed last run (due_days).
        state = {"day": day.isoformat(), "text": thread.head, "at": _iso(now)}
        try:
            post_id = send(creds, thread.head)
        except XError as exc:
            state.update(status="rejected" if exc.rejected else "failed", error=str(exc)[:300])
            _save_state(conn, state)
            if exc.rejected:
                result.rejected += 1
            else:
                result.failed += 1
            result.threads.append(f"{label}: overview {state['status']}")
            log.warning("x: overview for %s not posted: %s", day, exc)
            if exc.stops_run:
                result.stopped = str(exc)[:160]
            return state
        state.update(status="posted", post_id=post_id, last_id=post_id)
        _save_state(conn, state)
        result.posted += 1
        log.info("x: posted the overview for %s as %s", day, post_id)

    replied = sum(1 for a, _ in thread.replies if _x_status(conn, a["id"]) == "posted")
    sent = 0
    for alert, text in thread.replies:
        if _x_status(conn, alert["id"]) not in (None, "failed"):
            continue
        try:
            post_id = send(creds, text, reply_to=state["last_id"])
        except XError as exc:
            _record(conn, alert["id"], "rejected" if exc.rejected else "failed", text, error=str(exc)[:300])
            if exc.rejected:
                result.rejected += 1
            else:
                result.failed += 1
            log.warning("x: reply for alert %s not posted: %s", alert["id"], exc)
            if exc.stops_run or (exc.rejected and not replied):
                # A refused first reply may be X refusing replies at all: one
                # refusal a run, not one per alert, until someone looks.
                result.stopped = str(exc)[:160]
                break
            continue
        _record(conn, alert["id"], "posted", text, post_id=post_id)
        state["last_id"] = post_id
        _save_state(conn, state)
        replied += 1
        sent += 1
        result.posted += 1
    result.threads.append(f"{label}: thread of {replied} of {len(thread.replies)} replies"
                          + (f" ({sent} this run)" if sent else ""))
    return state


def _x_status(conn, alert_id: int) -> str | None:
    row = conn.execute("SELECT status FROM x_posts WHERE alert_id = ?", (alert_id,)).fetchone()
    return row["status"] if row else None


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


def index_week_due(conn: sqlite3.Connection, now: datetime,
                   keys: tuple[str, ...] = (INDEX_STATE,)) -> date | None:
    """The latest covered week, if it is not recorded under any of `keys`
    (posted, or sent as a draft) and is not old news."""
    monday = latest_index_week(conn)
    if monday is None:
        return None
    if monday + timedelta(days=6) < now.date() - timedelta(days=INDEX_MAX_AGE_DAYS):
        return None
    if any(db.get_state(conn, key) == monday.isoformat() for key in keys):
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
    extras = [[since, caveat], [caveat]]
    if config.x.voice:
        quip = xvoice.Voice().pick(xvoice.week_banks(w.bought, w.sold, w.spy), f"week:{monday.isoformat()}")
        extras = [[since, quip, caveat], [quip, caveat]] + extras
    for extra in extras:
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


# --- the same posts, by hand ----------------------------------------------------

# The operator posts by hand (`x.drafts_to_telegram`, decided 2026-12-17: X
# bills every API post, a person's post from the app costs nothing). Each
# finished day's thread goes to the operator's Telegram chat once, with the
# text `sync` would have posted. sync_state keys, kept apart from the
# account's own (THREAD_STATE, INDEX_STATE): the last day sent, JSON
# {day, status, at}; the Monday of the last weekly index post sent.
DRAFTS_STATE = "x_thread_drafts"
INDEX_DRAFTS_STATE = "x_index_drafts_week"
# Telegram's message limit is 4,096 characters; a little room under it.
DRAFT_MESSAGE_LIMIT = 4000


def intent_url(text: str) -> str:
    """X's compose page with `text` filled in."""
    return "https://x.com/intent/post?text=" + urllib.parse.quote(text, safe="")


def _pack(blocks: list[str]) -> list[str]:
    """Telegram messages holding `blocks` in order, split only between blocks."""
    messages, current = [], ""
    for block in blocks:
        if current and len(current) + 2 + len(block) > DRAFT_MESSAGE_LIMIT:
            messages.append(current)
            current = ""
        current = f"{current}\n\n{block}" if current else block
    if current:
        messages.append(current)
    return messages


def draft_messages(thread: Thread) -> list[str]:
    """The day's thread as Telegram HTML, ready to post by hand: the overview
    with a link that opens X's composer on it, then each reply in thread
    order, each post in a block of its own to copy."""
    if thread.head is None:
        return []
    day = thread.day
    n = len(thread.replies)
    blocks = [f"🧵 <b>X thread for {day:%a %b} {day.day}</b>: post the overview, then reply to "
              f"your own last post with each reply in turn ({n} {'reply' if n == 1 else 'replies'})."
              if n else f"🧵 <b>X post for {day:%a %b} {day.day}</b>",
              f'<b>Overview</b> · <a href="{intent_url(thread.head)}">open in X</a>\n'
              f"<pre>{telegram.esc(thread.head)}</pre>"]
    for i, (_, text) in enumerate(thread.replies, 1):
        blocks.append(f"<b>Reply {i} of {n}</b>\n<pre>{telegram.esc(text)}</pre>")
    return _pack(blocks)


def index_draft_message(monday: date, text: str) -> str:
    return (f'📊 <b>Weekly X post, week of {monday:%b} {monday.day}</b> · '
            f'<a href="{intent_url(text)}">open in X</a>\n<pre>{telegram.esc(text)}</pre>')


@dataclass
class DraftResult:
    days: list[str] = field(default_factory=list)
    index: str | None = None
    stopped: str | None = None
    previews: list[str] = field(default_factory=list)

    def summary(self) -> str:
        out = "; ".join(self.days) or "no thread due"
        if self.index:
            out += f"; weekly index: {self.index}"
        return out + (f"; stopped: {self.stopped}" if self.stopped else "")


def sync_drafts(conn: sqlite3.Connection, config: Config, dry_run: bool = False,
                send=None, now: datetime | None = None) -> DraftResult:
    """Send each finished day's thread to the operator's Telegram chat once,
    to post by hand, and the weekly index post when it is due
    (`x.weekly_index`). A day goes out on the first run after it ends; the
    first run of the step sends yesterday's. A failed send is tried again
    next run, all of the day's messages again, while the day is within
    THREAD_MAX_AGE_DAYS of yesterday. A day the account itself posted is not
    sent. A dry run prints the messages and records nothing."""
    result = DraftResult()
    now = now or datetime.now(timezone.utc)
    if send is None:
        token, chat = config.telegram_bot_token, config.telegram_chat_id
        if not (token and chat):
            result.stopped = "Telegram not configured (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID)"
            return result

        def send(text: str) -> None:
            telegram.send_message(token, chat, text)

    yesterday = eastern_day(now) - timedelta(days=1)
    oldest = yesterday - timedelta(days=THREAD_MAX_AGE_DAYS)
    raw = db.get_state(conn, DRAFTS_STATE)
    try:
        last = date.fromisoformat(json.loads(raw)["day"]) if raw else None
    except (ValueError, KeyError, TypeError):
        last = None
    if last is None:
        # The first run starts with yesterday, and remembers that before it
        # sends, so a send that fails is retried rather than skipped.
        last = yesterday - timedelta(days=1)
        if not dry_run:
            db.set_state(conn, DRAFTS_STATE, json.dumps({"day": last.isoformat(), "status": "start",
                                                         "at": _iso(now)}))
            conn.commit()
    posted = thread_state(conn) or {}
    day = max(last + timedelta(days=1), oldest)
    while day <= yesterday:
        label = f"{day:%b} {day.day}"
        thread = build_thread(conn, config, day)
        if posted.get("day") == day.isoformat() and posted.get("status") == "posted":
            status = "posted_by_account"
            result.days.append(f"{label}: posted by the account")
        elif thread.head is None:
            status = "empty"
            result.days.append(f"{label}: nothing for X")
        else:
            messages = draft_messages(thread)
            if dry_run:
                result.previews.extend(messages)
            else:
                try:
                    for message in messages:
                        send(message)
                except Exception as exc:
                    log.warning("x drafts: %s not sent: %s", day, exc)
                    result.stopped = str(exc)[:160]
                    return result
            status = "sent"
            result.days.append(f"{label}: overview and {len(thread.replies)} replies"
                               + (" (dry run)" if dry_run else ""))
        if not dry_run:
            db.set_state(conn, DRAFTS_STATE, json.dumps({"day": day.isoformat(), "status": status,
                                                         "at": _iso(now)}))
            conn.commit()
        day += timedelta(days=1)

    if config.x.weekly_index:
        result.index = _send_index_draft(conn, config, dry_run, send, now, result)
    return result


def _send_index_draft(conn, config: Config, dry_run: bool, send, now: datetime,
                      result: DraftResult) -> str:
    monday = index_week_due(conn, now, keys=(INDEX_STATE, INDEX_DRAFTS_STATE))
    if monday is None:
        return "nothing due"
    text = compose_index(conn, config, monday)
    if text is None:
        return f"week of {monday} not ready"
    message = index_draft_message(monday, text)
    if dry_run:
        result.previews.append(message)
        return f"previewed week of {monday}"
    try:
        send(message)
    except Exception as exc:
        log.warning("x drafts: weekly index for %s not sent: %s", monday, exc)
        return f"week of {monday} not sent: {str(exc)[:160]}"
    db.set_state(conn, INDEX_DRAFTS_STATE, monday.isoformat())
    conn.commit()
    return f"sent week of {monday}"


def preview(conn: sqlite3.Connection, config: Config, limit: int,
            day: date | None = None) -> list[tuple[str, str]]:
    """The thread of `day` (default: the latest US-Eastern day with an alert
    the feed carries, today included, whatever was posted): (label, text) for
    the overview and up to `limit` replies. For reviewing the wording."""
    if day is None:
        marks = ", ".join("?" for _ in POSTED_KINDS)
        rows = conn.execute(f"SELECT * FROM alerts WHERE kind IN ({marks}) ORDER BY fired_at DESC, id DESC",
                            POSTED_KINDS).fetchall()
        for alert in rows:
            if compose(conn, alert, config) is not None:
                day = eastern_day(_parse_utc(alert["fired_at"]))
                break
    if day is None:
        return []
    thread = build_thread(conn, config, day)
    if thread.head is None:
        return []
    out = [(f"overview, {day:%a} {day:%b} {day.day}", thread.head)]
    for i, (alert, text) in enumerate(thread.replies[:limit], 1):
        out.append((f"reply {i}/{len(thread.replies)}: alert {alert['id']} ({alert['kind']})", text))
    return out
