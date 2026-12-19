"""Public X posts mirror the alert log (xpost.py), one thread a day.

The posts follow the range rules like every other surface: summed brackets,
`≥floor` for the open-ended top bracket, no amount on a transcribed row,
"shares × reported price" on an insider value. A finished US-Eastern day is
one thread: an overview post, then a reply per alert. An alert is posted
once, a failed reply is tried again by the next run, and a dry run records
nothing.
"""

import json
import re
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from whale import db, pipeline, stats, xpost, xvoice
from whale.config import Config, ConfigError, XSettings, _parse_x

BASE = "https://www.fatcatwatch.com"
CREDS = xpost.Credentials("ck", "cs", "at", "ats")


@pytest.fixture
def conn(tmp_path):
    c = db.connect(tmp_path / "t.sqlite3")
    yield c
    c.close()


def _config(**x):
    return Config(dashboard_url=BASE, x=XSettings(enabled=True, **x),
                  x_api_key="ck", x_api_secret="cs", x_access_token="at", x_access_token_secret="ats")


def _member_filing(conn, rows, parse_method="text", filing_date="2026-11-01", doc="20035484"):
    pid = db.upsert_politician(conn, bioguide_id="M001239", full_name="John J. McGuire III",
                               first="John", last="McGuire", chamber="house", party="R",
                               state="VA", district="5", active=1)
    fid = db.insert_filing(conn, chamber="house", doc_id=doc, politician_id=pid,
                           filer_name="John McGuire", state_district="VA05", filing_type="P",
                           filing_date=filing_date, year=2026, pdf_url=f"http://x/{doc}.pdf",
                           status="notified", parse_method=parse_method)
    full = []
    for r in rows:
        full.append({"tx_date": "2026-09-24", "notification_date": None, "owner": None,
                     "asset_name": r.get("asset_name", "Some Co - Common Stock"), "ticker": r.get("ticker"),
                     "asset_type": r.get("asset_type", "ST"), "action": r["action"], "amount_min_cents": r.get("lo"),
                     "amount_max_cents": r.get("hi"), "amount_exact_cents": r.get("exact"),
                     "amount_raw": "", "description": None, "cap_gains_over_200": None,
                     "raw_text": "", "option_kind": None} | ({"tx_date": r["tx_date"]} if "tx_date" in r else {}))
    db.replace_transactions(conn, fid, pid, full)
    conn.commit()
    return fid


def _alert(conn, kind, **kw):
    aid = db.record_alert(conn, kind, kw.pop("ticker", None), kw.pop("direction", None),
                          kw.pop("window_days", 0), kw.pop("count", 1), **kw)
    conn.commit()
    return conn.execute("SELECT * FROM alerts WHERE id = ?", (aid,)).fetchone()


B1 = dict(lo=100_100, hi=1_500_000)          # $1,001 - $15,000
B4 = dict(lo=10_000_100, hi=25_000_000)      # $100,001 - $250,000
TOP = dict(lo=5_000_000_100, hi=None)        # Over $50,000,000: open-ended


# --- length -------------------------------------------------------------------


def test_weighted_length_counts_links_as_23_and_wide_characters_as_2():
    assert xpost.weighted_length("abc") == 3
    assert xpost.weighted_length("see https://www.fatcatwatch.com/members/a-very-long-slug?utm_source=x") == 4 + 23
    assert xpost.weighted_length("🏛") == 2
    assert xpost.weighted_length("$1,001–$15k") == 11  # the en dash is a narrow character


# --- composing ----------------------------------------------------------------


def test_a_filing_post_sums_each_assets_ranges_and_links_the_filing_on_the_member_page(conn):
    fid = _member_filing(conn, [
        dict(action="purchase", ticker="MU", **B4), dict(action="purchase", ticker="MU", **B4),
        dict(action="purchase", ticker="MU", **B4), dict(action="sale_partial", ticker="AVGO", **B4),
    ])
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config())
    assert text == (
        "🏛 Rep. John J. McGuire III (R-VA5) disclosed 4 trades:\n"
        "↗ Bought $MU ×3 · $300k–$750k\n"
        "↘ Sold part of AVGO · $100k–$250k\n"
        "Traded Sep 24 · filed Nov 1 (38 days later)\n"
        f"{BASE}/members/john-j-mcguire-iii-m001239?utm_source=x#filing-20035484")


def test_small_trades_are_counted_not_listed_and_big_names_come_first(conn):
    """Asked for on 2026-12-19: no amount up to $50k listed, big names
    (S&P 500) more visible. A small trade in a big name is named without its
    amount; other small trades are only counted."""
    fid = _member_filing(conn, [
        dict(action="purchase", ticker="SMLX", **B4),              # large, unknown name
        dict(action="purchase", ticker="NVDA", **B4),              # large, big name
        dict(action="purchase", ticker="AAPL", **B1),              # small, big name
        dict(action="sale", ticker="MSFT", lo=1_500_100, hi=5_000_000),   # $15,001–$50,000: still small
        dict(action="sale", ticker="TINY", **B1), dict(action="sale", ticker="TINY", **B1),
        dict(action="purchase", ticker="WEE", **B1),
    ])
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config(), link=False)
    assert text == (
        "🏛 Rep. John J. McGuire III (R-VA5) disclosed 7 trades:\n"
        "↗ Bought $NVDA · $100k–$250k\n"
        "↘ Sold, up to $50k: MSFT\n"                    # the larger of the two small ones first
        "↗ Bought, up to $50k: AAPL\n"
        "↗ Bought SMLX · $100k–$250k\n"
        "+ 3 smaller trades, up to $50k each\n"
        "Traded Sep 24 · filed Nov 1 (38 days later)")
    assert "$1,001" not in text and "$15k" not in text


def test_a_line_of_small_trades_in_big_names_names_five_and_counts_the_rest(conn):
    big = ["AAPL", "MSFT", "AMZN", "GOOGL", "META", "TSLA", "JPM", "V"]
    fid = _member_filing(conn, [dict(action="sale", ticker=t, **B1) for t in big]
                         + [dict(action="purchase", ticker="NVDA", **B4)])
    lines = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config(), link=False).splitlines()
    assert lines[1:3] == ["↗ Bought $NVDA · $100k–$250k",
                          "↘ Sold, up to $50k each: AAPL, MSFT, AMZN, GOOGL, META and 3 more"]


def test_a_filing_of_small_trades_in_small_names_is_counted_in_the_overview_not_a_reply(conn):
    fid = _member_filing(conn, [dict(action="sale", ticker="TINY", **B1), dict(action="purchase", ticker="WEE", **B1),
                                dict(action="purchase", ticker="WEE", **B1)])
    alert = _alert(conn, stats.FILING_KIND, filing_id=fid)
    text = xpost.compose(conn, alert, _config(), link=False)
    assert text.splitlines()[0] == "🏛 Rep. John J. McGuire III (R-VA5) disclosed 3 trades, each up to $50k"
    assert xpost.filing_is_minor(conn, alert, _config())
    _three_clusters(conn)
    sent = _Sender()
    _run_day(conn, send=sent)
    head, *replies = [text for text, _ in sent.posts]
    assert "🏛 Rep. McGuire disclosed 3 trades" in head and "Highlights in the thread" in head
    assert len(replies) == 3 and not any(r.startswith("🏛") for r in replies)


def test_a_big_name_comes_first_in_the_thread_and_leads_the_overview(conn):
    _insider_buys(conn, [900_000_000])                                  # Co 0 (INA), $9M
    fid = _insider_filing(conn, ticker="JBL", accession="jbl", issuer=("0000898293", "JABIL INC"),
                          owners=[("77", "Dastoor Michael", 1, 1, 0, "CEO")])
    _alert(conn, stats.INSIDER_FILING_KIND, ticker="JBL", direction="sell", insider_filing_id=fid,
           volume_min_cents=630_000_000, volume_max_cents=630_000_000)
    small = _member_filing(conn, [dict(action="sale", ticker="TINY", **B4)], doc="1")
    _alert(conn, stats.FILING_KIND, filing_id=small)
    big = _member_filing(conn, [dict(action="purchase", ticker="KO", **B1)], doc="2")
    _alert(conn, stats.FILING_KIND, filing_id=big)                     # logged after, first among filings
    sent = _Sender()
    _run_day(conn, send=sent)
    head, *replies = [text for text, _ in sent.posts]
    assert head.splitlines()[1] == "⭐ Big names: $JBL and KO"          # large ones first
    assert replies[0] == ("🏛 Rep. John J. McGuire III (R-VA5) bought $KO, up to $50k\n"
                          "Traded Sep 24 · filed Nov 1 (38 days later)")
    assert replies[1].startswith("🏛 ") and "TINY" in replies[1]
    assert "JABIL" in replies[2] and "INA" in replies[3]               # a big-name sale before an unknown's buy


def test_a_one_asset_filing_is_one_sentence_with_the_range_and_the_delay(conn):
    fid = _member_filing(conn, [dict(action="sale", ticker="KO", tx_date="2026-10-28",
                                     lo=5_000_100, hi=10_000_000)], filing_date="2026-11-26")
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config())
    assert text == (
        "🏛 Rep. John J. McGuire III (R-VA5) sold $50k–$100k of $KO\n"
        "Traded Oct 28 · filed Nov 26 (29 days later)\n"
        f"{BASE}/members/john-j-mcguire-iii-m001239?utm_source=x#filing-20035484")
    fid = _member_filing(conn, [dict(action="sale_partial", ticker="NVDA", **B4),
                                dict(action="sale_partial", ticker="NVDA", **B4)], doc="2")
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config())
    assert text.startswith("🏛 Rep. John J. McGuire III (R-VA5) sold $200k–$500k of $NVDA in 2 trades "
                           "(partial sale)\n")
    # Up to $50k: no amount, only that bound.
    fid = _member_filing(conn, [dict(action="sale", ticker="KO", lo=1_500_100, hi=5_000_000)], doc="3")
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config())
    assert text.startswith("🏛 Rep. John J. McGuire III (R-VA5) sold $KO, up to $50k\n")
    fid = _member_filing(conn, [dict(action="sale_partial", ticker="NVDA", **B1),
                                dict(action="sale_partial", ticker="NVDA", **B1)], doc="4")
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config())
    assert text.startswith("🏛 Rep. John J. McGuire III (R-VA5) sold part of $NVDA in 2 trades, "
                           "up to $50k in all\n")


def test_a_filing_with_no_stock_fund_or_option_is_not_for_x(conn):
    # A Treasury roll, a municipal bond, a private fund: housekeeping on a
    # public feed, for the reason the cluster finder skips them.
    for doc, row in enumerate([dict(action="purchase", asset_name="US Treasury Bill", asset_type="GS", **B4),
                               dict(action="sale", asset_name="Private Fund II, LP", asset_type="HN", **B1),
                               dict(action="purchase", asset_name="GS Structured Note", asset_type="ST", **B4),
                               dict(action="purchase", ticker="VFIAX", asset_type="MF", **B1)]):
        fid = _member_filing(conn, [row], doc=f"9{doc}")
        assert xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config()) is None
    # One stock among them is enough, and leads the post even when smaller.
    fid = _member_filing(conn, [dict(action="purchase", asset_name="US Treasury Bill", asset_type="GS", **B4),
                                dict(action="purchase", ticker="SMLX", lo=5_000_100, hi=10_000_000)], doc="99")
    lines = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config()).splitlines()
    assert lines[1:3] == ["↗ Bought $SMLX · $50k–$100k", "↗ Bought US Treasury Bill · $100k–$250k"]


def test_the_date_line_never_prints_a_contradiction(conn):
    def when(rows, filed="2026-11-01"):
        fid = _member_filing(conn, rows, filing_date=filed, doc=f"d{len(conn.execute('SELECT id FROM filings').fetchall())}")
        return xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config()).splitlines()[-2]

    assert when([dict(action="sale", ticker="PG", tx_date="2026-09-02", **B1),
                 dict(action="sale", ticker="PG", tx_date="2026-09-24", **B1)]) == (
        "Traded Sep 2–24 · filed Nov 1 (38–60 days later)")
    assert when([dict(action="sale", ticker="PG", tx_date="2025-12-30", **B1),
                 dict(action="sale", ticker="KO", tx_date="2026-10-20", **B1)]) == (
        "Traded Dec 30, 2025–Oct 20 · filed Nov 1 (12–306 days later)")
    assert when([dict(action="sale", ticker="PG", tx_date="2026-11-01", **B1)]) == (
        "Traded Nov 1 · filed Nov 1 (same day)")
    # A mistyped year puts the trade after its filing: no negative delay, no
    # nonsensical "traded" date, only what is certain.
    assert when([dict(action="sale", ticker="PG", tx_date="2026-12-24", **B1)]) == "Filed Nov 1"


def test_a_post_carries_one_cashtag_and_no_amount_loses_its_dollar_sign():
    # X: "Posts are limited to a maximum of one cashtag" (403).
    text = xpost.one_cashtag("↘ Sold $AVGO · $100k–$250k\n↗ Bought $MU ×3 · ≥$50M\n$NVDA $BRK.B")
    assert text == "↘ Sold $AVGO · $100k–$250k\n↗ Bought MU ×3 · ≥$50M\nNVDA BRK.B"
    assert len(xpost._CASHTAG_IN_TEXT.findall(text)) == 1


def test_the_open_ended_top_bracket_is_a_floor_never_an_upper_bound(conn):
    fid = _member_filing(conn, [dict(action="purchase", ticker="NVDA", **TOP),
                                dict(action="purchase", ticker="NVDA", **B1)])
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config())
    assert "bought ≥$50M of $NVDA in 2 trades" in text
    fid = _member_filing(conn, [dict(action="purchase", ticker="NVDA", **TOP),
                                dict(action="sale", ticker="AAPL", **B1)], doc="2")
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config())
    assert "↗ Bought $NVDA · ≥$50M" in text


def test_a_long_filing_keeps_the_largest_lines_and_counts_the_rest(conn):
    rows = [dict(action="sale", asset_name=f"Asset {i}",
                 lo=100_100 * (i + 1), hi=1_500_000 * (i + 1)) for i in range(30)]
    for i, r in enumerate(rows):
        r["ticker"] = "".join(chr(65 + int(d)) for d in f"{i:03d}")  # AAA, AAB, …: distinct symbols
    fid = _member_filing(conn, rows)
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config())
    assert xpost.weighted_length(text) <= 280
    lines = text.splitlines()
    assert lines[1].startswith("↘ Sold $ACJ")  # row 29, the largest, first
    assert any(line.startswith("+ ") and line.endswith("more on the page") for line in lines)
    assert lines[-1].startswith(f"{BASE}/members/")


def test_a_transcribed_filing_carries_no_amount(conn):
    fid = _member_filing(conn, [dict(action="purchase", ticker="AAPL", **B4),
                                dict(action="purchase", asset_name="Austin TX BE/R/", asset_type="GS", **B4)],
                         parse_method="vision")
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config())
    assert "$100k" not in text and "↗ Bought $AAPL\n↗ Bought Austin TX BE/R/\n" in text
    assert "Read from a paper scan" in text
    fid = _member_filing(conn, [dict(action="purchase", ticker="AAPL", **B4)], parse_method="vision", doc="2")
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config())
    assert text.splitlines()[0] == "🏛 Rep. John J. McGuire III (R-VA5) bought $AAPL"


def test_a_late_filing_says_how_late_first(conn):
    fid = _member_filing(conn, [dict(action="sale", ticker="PG", tx_date="2026-08-01", **B1)],
                         filing_date="2026-10-15")
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), Config(dashboard_url=BASE))
    assert text.startswith("⏰ Filed 30 days past the 45-day deadline\n🏛 ")


def test_a_cluster_names_its_members_only_when_it_named_exactly_those_it_counted(conn):
    named = _alert(conn, stats.CLUSTER_KIND, ticker="PG", direction="sell", window_days=90, count=3,
                   participants="A Member, B Member, C Member",
                   volume_min_cents=4_500_300, volume_max_cents=15_000_000)
    text = xpost.compose(conn, named, _config())
    assert text == ("🔥 3 members of Congress sold $PG within 90 days\n"
                    "A Member, B Member, C Member\n"
                    "Disclosed: $45k–$150k combined.\n"
                    f"{BASE}/tickers/PG?utm_source=x")
    # A fourth name below the floor was in the message but not in the count.
    extra = _alert(conn, stats.CLUSTER_KIND, ticker="PG", direction="sell", window_days=90, count=3,
                   participants="A, B, C, D")
    assert "A, B, C, D" not in xpost.compose(conn, extra, _config())


def _insider_filing(conn, ticker="ASPE", owners=(("0001", "ARCH Venture Fund X, L.P.", 0, 0, 1, None),),
                    accession="acc-1", issuer=("0002124080", "Aspen Neuroscience, Inc."), rows=(),
                    filing_date="2026-11-02", plan=None):
    """`rows`: (action, tx_date, price, late) per transaction."""
    cur = conn.execute(
        "INSERT INTO insider_filings (accession, form_type, issuer_cik, issuer_name, ticker, filing_date, "
        "aff_10b5_one, source, source_url, status, first_seen_at, updated_at) VALUES (?, '4', ?, ?, ?, ?, ?, "
        "'feed', 'http://sec/x', 'notified', '2026-11-02', '2026-11-02')",
        (accession, issuer[0], issuer[1], ticker, filing_date, plan))
    fid = cur.lastrowid
    for action, tx_date, price, late in rows:
        conn.execute("INSERT INTO insider_transactions (filing_id, tx_date, transaction_code, action, shares, "
                     "price_per_share, late) VALUES (?, ?, ?, ?, 1000, ?, ?)",
                     (fid, tx_date, "P" if action == "purchase" else "S", action, price, late))
    for i, (cik, name, officer, director, ten, title) in enumerate(owners):
        conn.execute("INSERT OR IGNORE INTO insiders (cik, name, updated_at) VALUES (?, ?, '2026-11-02')", (cik, name))
        conn.execute("INSERT INTO insider_filing_owners (filing_id, insider_cik, owner_index, is_director, "
                     "is_officer, is_ten_percent_owner, is_other, officer_title) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
                     (fid, cik, i, director, officer, ten, title))
    conn.commit()
    return fid


def test_an_insider_filing_labels_its_value_as_computed(conn):
    owners = [("0001", "ARCH Venture Fund X, L.P.", 0, 0, 1, None)] + [
        (f"000{i}", f"Joint {i}", 0, 0, 1, None) for i in range(2, 10)]
    fid = _insider_filing(conn, owners=owners)
    alert = _alert(conn, stats.INSIDER_FILING_KIND, ticker="ASPE", direction="buy", insider_filing_id=fid,
                   volume_min_cents=2_000_000_000, volume_max_cents=2_000_000_000)
    assert xpost.compose(conn, alert, _config()) == (
        "💼 Insider buy at Aspen Neuroscience, Inc. ($ASPE)\n"
        "ARCH Venture Fund X, L.P. (10% owner) and 8 joint filers bought $20M (shares × reported price).\n"
        "Filed Nov 2 on SEC Form 4.\n"
        f"{BASE}/tickers/ASPE?utm_source=x#filing-acc-1")


def test_a_post_links_the_one_filing_it_describes(conn):
    """`#filing-<id>` is what web/app/filing-focus.tsx marks: the document id
    for a member's filing, the accession number for a Form 4, on whichever
    page the post links (an insider's own page when there is no symbol)."""
    senate = _member_filing(conn, [dict(action="purchase", ticker="MU", **B1)],
                            doc="014817f0-9809-457f-8ac5-048948608e02")
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=senate), _config())
    assert text.endswith("?utm_source=x#filing-014817f0-9809-457f-8ac5-048948608e02")
    fid = _insider_filing(conn, ticker=None, accession="0000001750-26-000104",
                          owners=[("0001999999", "Kuan Arthur", 1, 1, 0, "CEO")])
    alert = _alert(conn, stats.INSIDER_FILING_KIND, ticker="0002124080", direction="buy",
                   insider_filing_id=fid, volume_min_cents=5_000_000, volume_max_cents=5_000_000)
    assert xpost.compose(conn, alert, _config()).endswith(
        f"{BASE}/insiders/kuan-arthur-0001999999?utm_source=x#filing-0000001750-26-000104")


def test_an_insider_post_names_the_person_role_and_dates(conn):
    fid = _insider_filing(conn, ticker="AME", issuer=("0001037868", "AMETEK INC/"),
                          owners=[("0001", "ZAPICO DAVID A", 1, 1, 0, "CHIEF EXECUTIVE OFFICER")],
                          rows=[("sale", "2026-11-03", 25.0, 0), ("sale", "2026-11-04", 25.5, 0)],
                          filing_date="2026-11-05")
    alert = _alert(conn, stats.INSIDER_FILING_KIND, ticker="AME", direction="sell", insider_filing_id=fid,
                   volume_min_cents=1_480_000_000, volume_max_cents=1_480_000_000)
    assert xpost.compose(conn, alert, _config()) == (
        "💼 Insider sale at AMETEK INC ($AME)\n"
        "David A Zapico (CEO, Director) sold $14.8M (shares × reported price).\n"
        "Traded Nov 3–4 · filed Nov 5 on SEC Form 4.\n"
        f"{BASE}/tickers/AME?utm_source=x#filing-acc-1")


def test_an_insider_post_says_late_and_10b5_1_as_filed(conn):
    fid = _insider_filing(conn, owners=[("0001", "Kuan Arthur", 1, 1, 0, "CEO")], plan=1,
                          rows=[("purchase", "2026-10-27", 10.0, 1)], filing_date="2026-11-02")
    alert = _alert(conn, stats.INSIDER_FILING_KIND, ticker="ASPE", direction="buy", insider_filing_id=fid,
                   volume_min_cents=1_000_000, volume_max_cents=1_000_000)
    assert xpost.compose(conn, alert, _config()).splitlines()[2] == (
        "Traded Oct 27 under a 10b5-1 plan · filed Nov 2 on SEC Form 4, after its 2-business-day deadline.")


def test_an_unpriced_insider_trade_is_never_a_zero(conn):
    fid = _insider_filing(conn, owners=[("0001", "Doe Jane", 1, 1, 0, "CEO")])
    alert = _alert(conn, stats.INSIDER_FILING_KIND, ticker="ASPE", direction="sell", insider_filing_id=fid)
    text = xpost.compose(conn, alert, _config())
    assert "Jane Doe (CEO, Director) sold shares; no price was reported." in text
    assert "$0" not in text


def test_a_filing_whose_rows_disagree_on_the_price_is_not_posted(conn):
    # LOOP, 2026-11-30: 15,893,835 shares at $203.00 beside 596,165 at $0.2030.
    fid = _insider_filing(conn, owners=[("0001", "Geygan Jeffrey", 0, 1, 0, None)],
                          rows=[("purchase", "2026-10-30", 203.0, 0), ("purchase", "2026-10-30", 0.203, 0)])
    alert = _alert(conn, stats.INSIDER_FILING_KIND, ticker="ASPE", direction="buy", insider_filing_id=fid,
                   volume_min_cents=322_656_952_650, volume_max_cents=322_656_952_650)
    assert xpost.compose(conn, alert, _config()) is None
    assert stats.form4_prices_disagree([203.0, 0.203]) and not stats.form4_prices_disagree([10.0, 12.5, None])
    assert not stats.form4_prices_disagree([203.0])


def _burst(conn, gaps_minutes=(0, 0)):
    """Three insider sales of one issuer, logged `gaps_minutes` apart."""
    alerts, at = [], datetime(2026, 12, 5, 2, 8, 49, tzinfo=timezone.utc)
    people = [("0001", "Straub Peter", 1, 0, 0, "President, ISS Division"),
              ("0002", "Silverman David M", 1, 0, 0, "EVP, Human Resources"),
              ("0003", "Ivas Michael R.", 1, 0, 0, "VP & Corporate Controller")]
    values = [2_130_000_000, 2_000_000_000, 830_000_000]
    for i, (person, value) in enumerate(zip(people, values)):
        if i:
            at += timedelta(minutes=gaps_minutes[i - 1])
        fid = _insider_filing(conn, ticker="APH", issuer=("0000820313", "AMPHENOL CORP /DE/"), owners=[person],
                              accession=f"aph-{i}", rows=[("sale", "2026-12-02", 140.0, 0)],
                              filing_date="2026-12-03")
        aid = _alert(conn, stats.INSIDER_FILING_KIND, ticker="APH", direction="sell",
                     insider_filing_id=fid, volume_min_cents=value, volume_max_cents=value)["id"]
        conn.execute("UPDATE alerts SET fired_at = ? WHERE id = ?", (at.strftime("%Y-%m-%dT%H:%M:%SZ"), aid))
        conn.commit()
        alerts.append(conn.execute("SELECT * FROM alerts WHERE id = ?", (aid,)).fetchone())
    return alerts


def test_one_runs_insider_filings_for_one_issuer_are_one_post(conn):
    alerts = _burst(conn)
    assert xpost.compose(conn, alerts[0], _config()) == (
        "💼 3 insider sales at AMPHENOL CORP ($APH)\n"
        "Peter Straub (President, ISS Division) · $21.3M\n"
        "David M Silverman (EVP, Human Resources) · $20M\n"
        "+ 1 more on the page\n"  # the third line does not fit in 280; the total still counts it
        "$49.6M in all (shares × reported price).\n"
        "Traded Dec 2 · filed Dec 3 on SEC Form 4.\n"
        f"{BASE}/tickers/APH?utm_source=x#insiders")
    assert xpost.compose(conn, alerts[1], _config()) is None
    assert xpost.compose(conn, alerts[2], _config()) is None
    # Dec 5 02:08Z is the evening of Dec 4 in New York: that day's thread.
    _start(conn, "2026-12-03")
    sent = _Sender()
    result = xpost.sync(conn, _config(), send=sent, now=datetime(2026, 12, 5, 12, tzinfo=timezone.utc))
    assert (result.posted, result.skipped) == (2, 2)  # the overview and one reply
    assert len(sent.posts) == 2 and sent.posts[1][0].startswith("💼 3 insider sales")


def test_a_burst_ends_at_a_ten_minute_gap(conn):
    alerts = _burst(conn, gaps_minutes=(5, 90))  # a slow run, then the next run
    first = xpost.compose(conn, alerts[0], _config())
    assert first.startswith("💼 2 insider sales at AMPHENOL CORP ($APH)\n")
    assert xpost.compose(conn, alerts[1], _config()) is None
    assert xpost.compose(conn, alerts[2], _config()).startswith("💼 Insider sale at AMPHENOL CORP ($APH)\n")


def test_owner_names_are_turned_only_when_the_order_is_certain():
    names = ["ZAPICO DAVID A", "Lebsack Dale E Jr.", "BASOLIS ELBERT G JR", "Yetimoglu John", "O'BRIEN SEAN"]
    assert xpost.person_names(names, [True] * 5) == [
        "David A Zapico", "Dale E Lebsack Jr.", "Elbert G Basolis Jr", "John Yetimoglu", "Sean O'Brien"]
    # Two surnames or two given names cannot be told apart: as filed.
    assert xpost.person_names(["Sagati Aghili Naseem"], [True]) == ["Sagati Aghili Naseem"]
    assert xpost.person_names(["LOO SEE YUEN"], [True]) == ["Loo See Yuen"]
    # One list never mixes the two orders.
    assert xpost.person_names(["Althoff Donald L.", "Fogarty Kevin Michael"], [True, True]) == [
        "Althoff Donald L.", "Fogarty Kevin Michael"]
    # Companies, funds, and owners not known to be people stay as filed.
    assert xpost.person_names(["Docler Holding S.a r.l.", "BROOKFIELD Corp /ON/", "Berkshire Hathaway"],
                              [True, False, False]) == [
        "Docler Holding S.a r.l.", "BROOKFIELD Corp", "Berkshire Hathaway"]


def test_titles_and_issuers_lose_edgars_shouting_and_tags():
    assert xpost.officer_title("CHIEF EXECUTIVE OFFICER") == "CEO"
    assert xpost.officer_title("Co-Chief Executive Officer") == "Co-CEO"
    assert xpost.officer_title("PRESIDENT AND CEO") == "President and CEO"
    assert xpost.officer_title("FOUNDER & CEO") == "Founder & CEO"
    assert xpost.officer_title("EVP, Gen. Counsel & Sec.") == "EVP, Gen. Counsel & Sec."
    assert xpost.issuer_label("AMPHENOL CORP /DE/") == "AMPHENOL CORP"
    assert xpost.issuer_label("AMETEK INC/") == "AMETEK INC"
    assert xpost.issuer_label("Six Flags Entertainment Corporation/NEW") == "Six Flags Entertainment Corporation"
    assert xpost.issuer_label("JBS N.V.") == "JBS N.V."


def test_an_insider_cluster_keyed_on_a_cik_gets_no_cashtag(conn):
    _insider_filing(conn, ticker=None)
    alert = _alert(conn, stats.INSIDER_CLUSTER_KIND, ticker="0002124080", direction="buy", window_days=30,
                   count=3, volume_min_cents=28_400_000, volume_max_cents=28_400_000)
    text = xpost.compose(conn, alert, _config())
    assert text == ("🔥 3 insiders at Aspen Neuroscience, Inc. bought within 30 days\n"
                    "$284k in all (shares × reported price).\n"
                    f"{BASE}/insiders?utm_source=x")


def test_an_insider_cluster_names_its_insiders_when_the_names_add_up(conn):
    _insider_filing(conn, ticker="GPRE", owners=[("0001", "Anderson James D", 1, 0, 0, "CFO"),
                                                 ("0002", "GRASSI CARL J.", 0, 1, 0, None),
                                                 ("0003", "Havasi Imre", 0, 1, 0, None)])
    alert = _alert(conn, stats.INSIDER_CLUSTER_KIND, ticker="GPRE", direction="buy", window_days=30, count=3,
                   participants="Anderson James D, GRASSI CARL J., Havasi Imre",
                   volume_min_cents=28_171_042, volume_max_cents=28_171_042)
    assert xpost.compose(conn, alert, _config()).splitlines()[1] == "James D Anderson, Carl J. Grassi, Imre Havasi"
    # A fund's name holds a comma: the split no longer gives the count.
    alert = _alert(conn, stats.INSIDER_CLUSTER_KIND, ticker="GPRE", direction="buy", window_days=30, count=2,
                   participants="ARCH Venture Fund X, L.P., Havasi Imre")
    assert len(xpost.compose(conn, alert, _config()).splitlines()) == 2


def test_a_watched_filing_is_posted_once_as_the_filing(conn):
    # Pelosi is watched with every_trade: her filings are logged only as
    # per-trade watchlist messages, never as a filing alert.
    fid = _member_filing(conn, [dict(action="purchase", ticker="NVDA", **B4),
                                dict(action="purchase", ticker="AAPL", **B4)])
    first = _alert(conn, stats.WATCHLIST_KIND, ticker="NVDA", filing_id=fid)
    second = _alert(conn, stats.WATCHLIST_KIND, ticker="AAPL", filing_id=fid)
    replay = _alert(conn, stats.WATCHLIST_KIND, ticker="NVDA", filing_id=fid)
    text = xpost.compose(conn, first, _config())
    assert text.startswith("🏛 Rep. John J. McGuire III (R-VA5) disclosed 2 trades")
    assert xpost.compose(conn, second, _config()) is None
    assert xpost.compose(conn, replay, _config()) is None
    result = _run_day(conn)
    assert (result.posted, result.skipped) == (2, 2)  # the overview and the filing


def test_an_option_alert_leaves_its_filing_to_the_filings_own_post(conn):
    fid = _member_filing(conn, [dict(action="purchase", ticker="NVDA", **B4)])
    option = _alert(conn, stats.OPTIONS_KIND, ticker="NVDA", filing_id=fid)
    assert xpost.compose(conn, option, _config()) is not None  # the filing was all options
    _alert(conn, stats.FILING_KIND, filing_id=fid)
    assert xpost.compose(conn, option, _config()) is None


def test_kinds_the_public_feed_does_not_carry(conn):
    assert xpost.compose(conn, _alert(conn, stats.LATE_FILING_KIND, ticker="20035484"), _config()) is None
    # An unread scan's filing alert: no rows.
    pid = db.upsert_politician(conn, bioguide_id="X000001", full_name="X", first="X", last="X",
                               chamber="house", party="R", state="WI", district="8", active=1)
    fid = db.insert_filing(conn, chamber="house", doc_id="1", politician_id=pid, filer_name="X",
                           state_district="WI08", filing_type="P", filing_date="2026-11-01", year=2026,
                           pdf_url="http://x/1.pdf", status="failed", parse_method="scanned")
    assert xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _config()) is None
    # No dashboard URL: a post without a working link is not worth making.
    cluster = _alert(conn, stats.CLUSTER_KIND, ticker="PG", direction="sell", window_days=90, count=3)
    assert xpost.compose(conn, cluster, Config()) is None


# --- signing and sending --------------------------------------------------------


def test_oauth_signature_matches_xs_documented_example():
    # developer.x.com "Creating a signature": the body parameters of that example
    # are passed as query parameters here, which sign identically.
    creds = xpost.Credentials("xvz1evFS4wEEPTGEFPHBog", "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
                              "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb",
                              "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE")
    url = ("https://api.twitter.com/1.1/statuses/update.json?include_entities=true"
           "&status=Hello%20Ladies%20%2B%20Gentlemen%2C%20a%20signed%20OAuth%20request%21")
    header = xpost.oauth_header("POST", url, creds, nonce="kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg",
                                timestamp="1318622958")
    assert 'oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"' in header


def test_send_post_sends_json_and_returns_the_id():
    seen = {}

    def handler(request: httpx.Request):
        seen["auth"] = request.headers["Authorization"]
        seen["body"] = request.content
        return httpx.Response(201, json={"data": {"id": "1855", "text": "hi"}})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert xpost.send_post(CREDS, "hi", client) == "1855"
    assert seen["auth"].startswith("OAuth ") and seen["body"] == b'{"text":"hi"}'
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert xpost.send_post(CREDS, "hi", client, reply_to="1855") == "1855"
    assert json.loads(seen["body"]) == {"text": "hi", "reply": {"in_reply_to_tweet_id": "1855"}}

    with httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(429, text="Too Many"))) as client:
        with pytest.raises(xpost.XError) as limited:
            xpost.send_post(CREDS, "hi", client)
    assert limited.value.stops_run

    # 2026-11-03: the developer account answered every API call with this.
    broke = httpx.Response(402, json={"title": "Payment Required", "detail": "credits depleted"})
    with httpx.Client(transport=httpx.MockTransport(lambda r: broke)) as client:
        with pytest.raises(xpost.XError) as unpaid:
            xpost.send_post(CREDS, "hi", client)
    assert unpaid.value.stops_run and not unpaid.value.rejected


# --- the step -----------------------------------------------------------------


DAY = "2026-12-10"                                       # a Thursday
DAY_AT = "2026-12-10T15:00:00Z"                           # 10:00 in New York
MORNING = datetime(2026, 12, 11, 12, tzinfo=timezone.utc)  # 07:00 the next day


class _Sender:
    """A fake `send_post`: records (text, reply_to) and hands out ids, or
    raises what `fail` returns for a text."""

    def __init__(self, fail=None):
        self.posts, self.fail = [], fail

    def __call__(self, creds, text, reply_to=None):
        error = self.fail(text, reply_to) if self.fail else None
        if error:
            raise error
        self.posts.append((text, reply_to))
        return f"id{len(self.posts)}"


def _start(conn, last_day: str, status: str = "start", **extra):
    db.set_state(conn, xpost.THREAD_STATE, json.dumps({"day": last_day, "status": status, **extra}))
    conn.commit()


def _run_day(conn, config=None, send=None, now=MORNING, **kw):
    """The run the morning after DAY, threads having started the day before
    it, with every alert so far logged on DAY."""
    conn.execute("UPDATE alerts SET fired_at = ? WHERE fired_at > ?", (DAY_AT, "2026-12-12"))
    conn.commit()
    if xpost.thread_state(conn) is None:
        _start(conn, "2026-12-09")
    return xpost.sync(conn, config or _config(), send=send or _Sender(), now=now, **kw)


def _three_clusters(conn):
    return [_alert(conn, stats.CLUSTER_KIND, ticker=t, direction="buy", window_days=90, count=3)
            for t in ("AAA", "BBB", "CCC")]


def _x_rows(conn):
    return {r["alert_id"]: dict(r) for r in conn.execute("SELECT * FROM x_posts")}


def test_a_day_is_one_thread_the_overview_then_each_alert_replying_to_the_last(conn):
    alerts = _three_clusters(conn)
    sent = _Sender()
    result = _run_day(conn, send=sent)
    assert result.posted == 4
    head, *replies = sent.posts
    assert head[1] is None and head[0].startswith("🐱 Thu Dec 10 at a glance\n")
    assert [r[0].split()[6] for r in replies] == ["$AAA", "$BBB", "$CCC"]
    assert [r[1] for r in replies] == ["id1", "id2", "id3"]        # a thread, in order
    rows = _x_rows(conn)
    assert [rows[a["id"]]["post_id"] for a in alerts] == ["id2", "id3", "id4"]
    state = xpost.thread_state(conn)
    assert (state["day"], state["status"], state["post_id"], state["last_id"]) == (DAY, "posted", "id1", "id4")
    assert _run_day(conn, send=_Sender(lambda *a: pytest.fail("posted twice"))).posted == 0


def test_only_the_overview_carries_a_link(conn):
    """X bills a post with a link about 13× a plain one: the replies have
    none, and the room it took goes to the lines it would have dropped."""
    fid = _member_filing(conn, [dict(action="purchase", ticker=f"T{i}", **B4) for i in range(12)]
                         + [dict(action="sale", ticker="ZZ", asset_type="GS", **B1)])
    _alert(conn, stats.FILING_KIND, filing_id=fid)
    _three_clusters(conn)
    sent = _Sender()
    _run_day(conn, send=sent)
    head, *replies = [text for text, _ in sent.posts]
    assert head.count("https://") == 1 and head.endswith(f"{BASE}/alerts?utm_source=x")
    assert replies and not any("http" in r for r in replies)
    filing = replies[3]                                     # after the three clusters
    linked = xpost.compose(conn, conn.execute("SELECT * FROM alerts WHERE kind = 'filing'").fetchone(), _config())
    assert linked.endswith("#filing-20035484") and "more on the page" in linked
    assert filing.count("\n") > linked.count("\n") - 1    # more lines fit without the link
    assert "on the page" not in filing and xpost.weighted_length(filing) <= 280


def test_the_first_run_posts_nothing_and_threads_start_with_its_own_day(conn):
    _three_clusters(conn)
    conn.execute("UPDATE alerts SET fired_at = ?", (DAY_AT,))
    result = xpost.sync(conn, _config(), send=_Sender(lambda *a: pytest.fail("replayed")), now=MORNING)
    assert result.posted == 0 and "start with 2026-12-11" in result.summary()
    assert xpost.thread_state(conn)["day"] == DAY                 # yesterday: done
    _alert(conn, stats.CLUSTER_KIND, ticker="DDD", direction="buy", window_days=90, count=3)
    conn.execute("UPDATE alerts SET fired_at = '2026-12-11T15:00:00Z' WHERE ticker = 'DDD'")
    sent = _Sender()
    xpost.sync(conn, _config(), send=sent, now=datetime(2026, 12, 12, 12, tzinfo=timezone.utc))
    assert len(sent.posts) == 2 and "$DDD" in sent.posts[1][0]


def test_a_day_is_posted_only_once_it_is_over_in_new_york(conn):
    _three_clusters(conn)
    late_evening = datetime(2026, 12, 11, 4, 30, tzinfo=timezone.utc)   # 23:30 on Dec 10 in New York
    assert _run_day(conn, now=late_evening, send=_Sender(lambda *a: pytest.fail("too early"))).posted == 0
    assert _run_day(conn, now=datetime(2026, 12, 11, 5, 30, tzinfo=timezone.utc)).posted == 4


def test_day_bounds_follow_new_york_across_a_clock_change():
    assert xpost._day_bounds(datetime(2026, 12, 10).date()) == ("2026-12-10T05:00:00Z", "2026-12-11T05:00:00Z")
    assert xpost._day_bounds(datetime(2026, 11, 1).date()) == ("2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z")


def test_a_dry_run_previews_the_thread_and_records_nothing(conn):
    _three_clusters(conn)
    conn.execute("UPDATE alerts SET fired_at = ?", (DAY_AT,))
    result = xpost.sync(conn, Config(dashboard_url=BASE), dry_run=True, now=MORNING,
                        send=lambda *a, **k: pytest.fail("a dry run posted"))
    assert len(result.previews) == 4 and result.previews[0].startswith("🐱 ")
    assert _x_rows(conn) == {} and xpost.thread_state(conn) is None


def test_a_failed_reply_is_retried_at_the_end_of_the_thread_and_a_rate_limit_stops_the_run(conn):
    alerts = _three_clusters(conn)

    def flaky(text, reply_to):
        if "$AAA" in text and not text.startswith("🐱"):
            return xpost.XError("HTTP 503: busy", 503)
        if "$CCC" in text and not text.startswith("🐱"):
            return xpost.XError("HTTP 429: Too Many Requests", 429)

    sent = _Sender(flaky)
    result = _run_day(conn, send=sent)
    assert (result.posted, result.failed) == (2, 2) and result.stopped  # the overview and $BBB
    rows = _x_rows(conn)
    assert rows[alerts[0]["id"]]["status"] == rows[alerts[2]["id"]]["status"] == "failed"
    sent = _Sender()
    sent.posts = [None, None]                                  # ids continue from id3
    result = _run_day(conn, send=sent)
    assert result.posted == 2
    assert [p[1] for p in sent.posts[2:]] == ["id2", "id3"]    # after $BBB, then after $AAA
    assert _x_rows(conn)[alerts[0]["id"]]["attempts"] == 2


def test_a_failed_overview_holds_the_replies_until_it_is_posted(conn):
    _three_clusters(conn)
    down = _Sender(lambda text, reply_to: xpost.XError("HTTP 503: busy", 503))
    result = _run_day(conn, send=down)
    assert (result.posted, result.failed) == (0, 1) and _x_rows(conn) == {}
    assert xpost.thread_state(conn)["status"] == "failed"
    sent = _Sender()
    assert _run_day(conn, send=sent).posted == 4 and sent.posts[0][1] is None


def test_a_refused_overview_is_not_sent_again(conn):
    _three_clusters(conn)
    refuse = _Sender(lambda text, reply_to: xpost.XError("HTTP 403: duplicate content", 403))
    assert _run_day(conn, send=refuse).rejected == 1
    assert xpost.thread_state(conn)["status"] == "rejected"
    assert _run_day(conn, send=_Sender(lambda *a: pytest.fail("sent again"))).posted == 0


def test_a_refused_first_reply_stops_the_thread_but_a_later_one_does_not(conn):
    _three_clusters(conn)
    no_replies = _Sender(lambda text, reply_to: reply_to and xpost.XError("HTTP 403: reply not allowed", 403))
    result = _run_day(conn, send=no_replies)
    assert (result.posted, result.rejected) == (1, 1) and "reply not allowed" in result.stopped


def test_a_refused_later_reply_is_set_aside_and_the_thread_goes_on(conn):
    alerts = _three_clusters(conn)
    one = _Sender(lambda text, reply_to: "$BBB" in text and reply_to and xpost.XError("HTTP 403: no", 403))
    result = _run_day(conn, send=one)
    assert (result.posted, result.rejected, result.stopped) == (3, 1, None)
    assert _x_rows(conn)[alerts[1]["id"]]["status"] == "rejected"
    assert _run_day(conn, send=_Sender(lambda *a: pytest.fail("sent again"))).posted == 0


def _insider_buys(conn, values):
    """One insider buy alert per value, each a different issuer."""
    out = []
    for i, value in enumerate(values):
        fid = _insider_filing(conn, ticker=f"IN{chr(65 + i)}", accession=f"buy-{i}", issuer=(f"00000{i}", f"Co {i}"),
                              owners=[(f"9{i}", f"Person{i} Alex", 0, 1, 0, None)])
        out.append(_alert(conn, stats.INSIDER_FILING_KIND, ticker=f"IN{chr(65 + i)}", direction="buy",
                          insider_filing_id=fid, volume_min_cents=value, volume_max_cents=value))
    return out


def test_the_thread_runs_congress_first_then_the_largest_insider_buy(conn):
    _insider_buys(conn, [10_000_000, 900_000_000])
    fid = _member_filing(conn, [dict(action="sale", ticker="PG", **B1)])
    _alert(conn, stats.FILING_KIND, filing_id=fid)  # logged last, first in the thread
    sent = _Sender()
    _run_day(conn, send=sent)
    replies = [text for text, _ in sent.posts[1:]]
    assert replies[0].startswith("🏛 ") and "$INB" in replies[1] and "$INA" in replies[2]


def test_the_thread_is_capped_and_the_overview_still_counts_the_whole_day(conn):
    _insider_buys(conn, [100_000_000, 300_000_000, 200_000_000])
    _three_clusters(conn)
    sent = _Sender()
    result = _run_day(conn, _config(max_insider_filings_per_day=2, max_replies=4), send=sent)
    assert (result.posted, result.held) == (5, 2)
    head = sent.posts[0][0]
    assert "💼 Insider buys at 3 companies" in head and "Highlights in the thread" in head
    replies = [text for text, _ in sent.posts[1:]]
    assert sum("Insider buy" in r for r in replies) == 1 and "$INB" in replies[3]   # 3 clusters, then the largest
    # Held for good: the thread does not grow on later runs.
    assert _run_day(conn, _config(max_insider_filings_per_day=2, max_replies=4),
                    send=_Sender(lambda *a: pytest.fail("grew"))).posted == 0
    # 0 replies: the overview alone.
    conn.execute("DELETE FROM x_posts")
    _start(conn, "2026-12-09")
    sent = _Sender()
    _run_day(conn, _config(max_replies=0), send=sent)
    assert len(sent.posts) == 1


def test_a_day_whose_alerts_were_all_posted_one_by_one_gets_no_overview(conn):
    alerts = _three_clusters(conn)
    for a in alerts:                      # posted before the step made threads
        xpost._record(conn, a["id"], "posted", "old", post_id="1")
    assert _run_day(conn, send=_Sender(lambda *a: pytest.fail("an empty thread"))).posted == 0
    assert xpost.thread_state(conn)["status"] == "empty"


def test_a_day_long_gone_is_left_alone(conn):
    _three_clusters(conn)
    _start(conn, "2026-12-05", status="failed")
    conn.execute("UPDATE alerts SET fired_at = '2026-12-05T15:00:00Z'")
    conn.commit()
    result = xpost.sync(conn, _config(), send=_Sender(lambda *a: pytest.fail("old news")), now=MORNING)
    assert result.posted == 0 and xpost.thread_state(conn)["day"] == DAY   # Dec 9 and 10: nothing for X


def test_without_credentials_nothing_is_posted_or_recorded(conn):
    _three_clusters(conn)
    result = xpost.sync(conn, Config(dashboard_url=BASE, x=XSettings(enabled=True)), now=MORNING,
                        send=lambda *a, **k: pytest.fail("posted without credentials"))
    assert result.stopped and _x_rows(conn) == {} and xpost.thread_state(conn) is None


def test_an_alert_the_feed_does_not_carry_is_set_aside_once_and_a_day_of_them_posts_nothing(conn):
    alert = _alert(conn, stats.FILING_KIND)  # no filing: nothing to say
    result = _run_day(conn, send=_Sender(lambda *a: pytest.fail("posted")))
    assert result.skipped == 1 and _x_rows(conn)[alert["id"]]["status"] == "skipped"
    assert xpost.thread_state(conn)["status"] == "empty"
    assert _run_day(conn, send=_Sender(lambda *a: pytest.fail("posted"))).skipped == 0


# --- the overview -------------------------------------------------------------------


def test_the_overview_counts_the_day_and_links_the_alert_log(conn):
    fid = _member_filing(conn, [dict(action="sale", ticker="PG", **B1), dict(action="purchase", ticker="KO", **TOP)])
    _alert(conn, stats.FILING_KIND, filing_id=fid)
    _alert(conn, stats.CLUSTER_KIND, ticker="NVDA", direction="buy", window_days=90, count=4)
    for t in ("BG", "UEC"):
        _alert(conn, stats.INSIDER_CLUSTER_KIND, ticker=t, direction="buy", window_days=30, count=3)
    _insider_buys(conn, [100_000_000, 1_120_000_000])
    sent = _Sender()
    _run_day(conn, send=sent)
    head = sent.posts[0][0]
    assert head == (
        "🐱 Thu Dec 10 at a glance\n"
        "⭐ Big names: $NVDA, KO, BG and PG\n"            # one cashtag a post; PG only in small trades
        "🏛 Rep. McGuire disclosed 2 trades\n"
        "🔥 4 members of Congress bought NVDA\n"
        "🔥 Insiders bought together at BG and UEC\n"
        "💼 Insider buys at 2 companies\n"
        "In the thread 🧵\n"                               # the largest buy did not fit
        f"{BASE}/alerts?utm_source=x")
    # No congressional sum or midpoint in the overview: the replies carry the ranges.
    assert "≥" not in head and "–" not in head


def test_the_overview_drops_detail_until_it_fits(conn):
    for i, last in enumerate(["Auchincloss", "Fitzpatrick", "Krishnamoorthi", "Wasserman Schultz", "Malliotakis"]):
        pid = db.upsert_politician(conn, bioguide_id=f"Z00000{i}", full_name=f"Member {last}", first="Member",
                                   last=last, chamber="house", party="D", state="NY", district=str(i + 1), active=1)
        fid = db.insert_filing(conn, chamber="house", doc_id=f"2003{i}", politician_id=pid, filer_name=last,
                               state_district=f"NY0{i + 1}", filing_type="P", filing_date="2026-12-09", year=2026,
                               pdf_url="http://x", status="notified", parse_method="text")
        db.replace_transactions(conn, fid, pid, [{
            "tx_date": "2026-12-01", "notification_date": None, "owner": None, "asset_name": "Co",
            "ticker": "PG", "asset_type": "ST", "action": "sale", "amount_min_cents": 100_100,
            "amount_max_cents": 1_500_000, "amount_exact_cents": None, "amount_raw": "",
            "description": None, "cap_gains_over_200": None, "raw_text": "", "option_kind": None}])
        _alert(conn, stats.FILING_KIND, filing_id=fid)
    for t in ("BGX", "UECX", "BHRB", "ETDX", "LONGX", "MOREX"):
        _alert(conn, stats.CLUSTER_KIND, ticker=t, direction="sell", window_days=90, count=3)
    _insider_buys(conn, [100_000_000, 1_120_000_000])
    sent = _Sender()
    _run_day(conn, send=sent)
    head = sent.posts[0][0]
    assert xpost.weighted_length(head) <= 280
    assert head.startswith("🐱 Thu Dec 10 at a glance\n⭐ Big names: $PG\n🏛 5 members of Congress disclosed 5 trades")
    assert "Largest buy" not in head and head.endswith(f"Highlights in the thread 🧵\n{BASE}/alerts?utm_source=x")


def test_preview_shows_the_latest_days_thread(conn):
    _three_clusters(conn)
    conn.execute("UPDATE alerts SET fired_at = ?", (DAY_AT,))
    out = xpost.preview(conn, _config(), 2)
    assert [label.split(",")[0] for label, _ in out] == ["overview", "reply 1/3: alert 1 (cluster)",
                                                         "reply 2/3: alert 2 (cluster)"]


def test_the_pipeline_step_is_off_by_default_and_never_raises(conn, monkeypatch):
    calls = []
    monkeypatch.setattr(xpost, "sync", lambda *a, **k: calls.append(1) or (_ for _ in ()).throw(RuntimeError("x down")))
    pipeline._post_to_x(conn, Config())  # x.enabled defaults to false
    assert calls == []
    pipeline._post_to_x(conn, _config())  # raises inside; the run carries on
    assert calls == [1]


# --- config -------------------------------------------------------------------


def test_x_settings_are_validated():
    assert _parse_x(None) == XSettings(enabled=False, max_replies=10, max_insider_filings_per_day=4)
    assert _parse_x({"enabled": True, "max_replies": 3}).max_replies == 3
    assert _parse_x({"max_replies": 0}).max_replies == 0
    assert _parse_x({"max_insider_filings_per_day": 0}).max_insider_filings_per_day == 0
    for bad in (-1, "many", True):
        with pytest.raises(ConfigError):
            _parse_x({"max_insider_filings_per_day": bad})
    with pytest.raises(ConfigError):
        _parse_x({"enabeld": True})
    with pytest.raises(ConfigError):
        _parse_x({"enabled": "false"})
    for bad in (-1, "many", True):
        with pytest.raises(ConfigError):
            _parse_x({"max_replies": bad})
    for gone in ("max_per_run", "max_age_hours"):   # the per-alert posts' settings
        with pytest.raises(ConfigError, match="unknown"):
            _parse_x({gone: 5})


def test_a_fresh_database_has_the_x_posts_table(conn):
    assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION >= 18
    assert conn.execute("SELECT COUNT(*) FROM x_posts").fetchone()[0] == 0


# --- the weekly index post ------------------------------------------------------


def test_the_weekly_index_post_says_how_the_stocks_moved_never_what_anyone_made(conn):
    from datetime import date
    from tests.test_basket import index_fixture

    index_fixture(conn)
    text = xpost.compose_index(conn, _config(), date(2026, 12, 7))
    assert text == (
        "📊 Congress vs S&P 500, Dec 7–11\n"
        "Stocks members bought: −0.5%\n"
        "Stocks they sold: +2.0%\n"
        "S&P 500: +2.0%\n"
        "Since Jan 14: bought +1.5%, sold +1.0%, S&P 500 +3.0%.\n"
        "Equal-weight indexes, by trade date; recent weeks still being filed. Not a portfolio.\n"
        f"{BASE}/rankings?view=index&utm_source=x")
    assert xpost.weighted_length(text) <= 280
    assert not re.search(r"return|profit|alpha|beat", text, re.I)


def test_the_weekly_index_is_posted_once_when_its_friday_is_on_the_line(conn):
    from tests.test_basket import WEEK_LEVELS, index_fixture

    sat = datetime(2026, 12, 12, 15, tzinfo=timezone.utc)
    assert xpost.sync_index(conn, _config(), send=lambda *a: pytest.fail("no line")) == "nothing due"
    index_fixture(conn, through="2026-12-09", levels=WEEK_LEVELS[:2])
    # The line stops on Wednesday: last week's post is the one due, and with no
    # session before that week on the line it is not ready.
    assert "not ready" in xpost.sync_index(conn, _config(), send=lambda *a: pytest.fail("not ready"), now=sat)
    index_fixture(conn)
    sent = []
    assert xpost.sync_index(conn, _config(), now=sat,
                            send=lambda creds, text: sent.append(text) or "1999") == "posted week of 2026-12-07"
    assert len(sent) == 1 and db.get_state(conn, xpost.INDEX_STATE) == "2026-12-07"
    assert '"post_id": "1999"' in db.get_state(conn, xpost.INDEX_LAST)
    assert xpost.sync_index(conn, _config(), now=sat, send=lambda *a: pytest.fail("twice")) == "nothing due"


def test_the_weekly_index_dry_run_records_nothing_and_old_weeks_stay_unposted(conn, capsys):
    from tests.test_basket import index_fixture

    index_fixture(conn)
    sat = datetime(2026, 12, 12, 15, tzinfo=timezone.utc)
    assert "previewed" in xpost.sync_index(conn, _config(), dry_run=True, now=sat,
                                           send=lambda *a: pytest.fail("a dry run posted"))
    assert "Congress vs S&P 500" in capsys.readouterr().out
    assert db.get_state(conn, xpost.INDEX_STATE) is None
    # The pipeline stalled for weeks: that week is old news, never posted.
    later = datetime(2026, 12, 30, 15, tzinfo=timezone.utc)
    assert xpost.sync_index(conn, _config(), now=later, send=lambda *a: pytest.fail("old news")) == "nothing due"


def test_a_refused_weekly_post_is_not_sent_again_and_a_failed_one_is(conn):
    from tests.test_basket import index_fixture

    index_fixture(conn)
    sat = datetime(2026, 12, 12, 15, tzinfo=timezone.utc)

    def fail(status):
        def send(*a):
            raise xpost.XError("no", status=status)
        return send

    assert "failed" in xpost.sync_index(conn, _config(), now=sat, send=fail(503))
    assert db.get_state(conn, xpost.INDEX_STATE) is None
    assert "rejected" in xpost.sync_index(conn, _config(), now=sat, send=fail(403))
    assert db.get_state(conn, xpost.INDEX_STATE) == "2026-12-07"


def test_the_pipeline_posts_the_week_only_when_asked_and_not_after_a_stop(conn, monkeypatch):
    from tests.test_basket import index_fixture

    index_fixture(conn)
    calls = []
    monkeypatch.setattr(xpost, "sync_index", lambda *a, **k: calls.append(1) or "ok")
    monkeypatch.setattr(xpost, "sync", lambda *a, **k: xpost.Result())
    pipeline._post_to_x(conn, _config())
    assert calls == []                                       # weekly_index is off by default
    pipeline._post_to_x(conn, _config(weekly_index=True))
    assert calls == [1]
    stopped = xpost.Result()
    stopped.stopped = "429"
    monkeypatch.setattr(xpost, "sync", lambda *a, **k: stopped)
    pipeline._post_to_x(conn, _config(weekly_index=True))
    assert calls == [1]


def test_weekly_index_must_be_a_boolean():
    assert _parse_x({"weekly_index": True}).weekly_index is True
    assert _parse_x({}).weekly_index is False
    with pytest.raises(ConfigError, match="weekly_index"):
        _parse_x({"weekly_index": "yes"})



# --- the same posts, by hand: drafts to the operator's chat --------------------


def _drafts_day(conn):
    """Three cluster alerts logged on DAY."""
    _three_clusters(conn)
    conn.execute("UPDATE alerts SET fired_at = ?", (DAY_AT,))
    conn.commit()


def test_drafts_send_yesterdays_thread_once_ready_to_post_by_hand(conn):
    from datetime import date
    from urllib.parse import parse_qs, urlparse

    from whale import telegram

    _drafts_day(conn)
    sent = []
    result = xpost.sync_drafts(conn, _config(), send=sent.append, now=MORNING)
    assert result.days == ["Dec 10: overview and 3 replies"] and result.stopped is None
    assert len(sent) == 1
    msg = sent[0]
    thread = xpost.build_thread(conn, _config(), date(2026, 12, 10))
    assert f"<pre>{telegram.esc(thread.head)}</pre>" in msg
    for _, text in thread.replies:
        assert f"<pre>{telegram.esc(text)}</pre>" in msg
    assert msg.index("Reply 1 of 3") < msg.index("Reply 2 of 3") < msg.index("Reply 3 of 3")
    intent = re.search(r'href="([^"]+)"', msg).group(1)
    assert intent.startswith("https://x.com/intent/post?")
    assert parse_qs(urlparse(intent).query)["text"] == [thread.head]   # the composer opens on the overview
    state = json.loads(db.get_state(conn, xpost.DRAFTS_STATE))
    assert (state["day"], state["status"]) == (DAY, "sent")
    assert conn.execute("SELECT COUNT(*) FROM x_posts").fetchone()[0] == 0   # the account posted nothing
    assert xpost.sync_drafts(conn, _config(), send=lambda m: pytest.fail("twice"), now=MORNING).days == []
    later = xpost.sync_drafts(conn, _config(), send=sent.append, now=MORNING + timedelta(days=1))
    assert later.days == ["Dec 11: nothing for X"] and len(sent) == 1


def test_a_failed_draft_is_sent_again_while_the_day_is_young_and_an_old_day_is_left(conn):
    _drafts_day(conn)

    def down(message):
        raise RuntimeError("telegram sendMessage failed: 502")

    result = xpost.sync_drafts(conn, _config(), send=down, now=MORNING)
    assert result.stopped.startswith("telegram sendMessage failed")
    assert json.loads(db.get_state(conn, xpost.DRAFTS_STATE))["status"] == "start"
    sent = []
    again = xpost.sync_drafts(conn, _config(), send=sent.append, now=MORNING + timedelta(days=1))
    assert again.days == ["Dec 10: overview and 3 replies", "Dec 11: nothing for X"] and len(sent) == 1

    db.set_state(conn, xpost.DRAFTS_STATE, json.dumps({"day": "2026-12-09", "status": "sent"}))
    gone = xpost.sync_drafts(conn, _config(), send=lambda m: pytest.fail("old news"), now=MORNING + timedelta(days=3))
    assert gone.days == ["Dec 12: nothing for X", "Dec 13: nothing for X"]


def test_a_draft_dry_run_previews_and_records_nothing(conn):
    _drafts_day(conn)
    result = xpost.sync_drafts(conn, _config(), dry_run=True, send=lambda m: pytest.fail("sent"), now=MORNING)
    assert result.days == ["Dec 10: overview and 3 replies (dry run)"] and len(result.previews) == 1
    assert db.get_state(conn, xpost.DRAFTS_STATE) is None


def test_a_day_the_account_posted_itself_is_not_sent_as_drafts(conn):
    _drafts_day(conn)
    _start(conn, DAY, "posted", post_id="id1", last_id="id4")
    result = xpost.sync_drafts(conn, _config(), send=lambda m: pytest.fail("posted already"), now=MORNING)
    assert result.days == ["Dec 10: posted by the account"]


def test_without_telegram_no_draft_is_sent_or_recorded(conn):
    _drafts_day(conn)
    result = xpost.sync_drafts(conn, Config(x=XSettings(drafts_to_telegram=True)), now=MORNING)
    assert "Telegram not configured" in result.stopped
    assert db.get_state(conn, xpost.DRAFTS_STATE) is None


def test_a_long_thread_is_split_between_posts_under_telegrams_limit():
    from datetime import date

    reply = "x" * 260 + " <&>"
    thread = xpost.Thread(date(2026, 12, 10), [], [(None, f"{i} {reply}") for i in range(30)],
                          head="🐱 Thu Dec 10 at a glance & <more>")
    messages = xpost.draft_messages(thread)
    assert len(messages) > 1 and all(len(m) <= 4096 for m in messages)
    joined = "\n\n".join(messages)
    assert [int(n) for n in re.findall(r"Reply (\d+) of 30", joined)] == list(range(1, 31))
    assert all(m.count("<pre>") == m.count("</pre>") for m in messages)   # no post cut in two
    assert "<pre>🐱 Thu Dec 10 at a glance &amp; &lt;more&gt;</pre>" in messages[0]


def test_the_weekly_index_goes_to_the_chat_once_unless_the_account_posted_it(conn):
    from datetime import date

    from tests.test_basket import index_fixture

    index_fixture(conn)
    sat = datetime(2026, 12, 12, 15, tzinfo=timezone.utc)
    sent = []
    result = xpost.sync_drafts(conn, _config(weekly_index=True), send=sent.append, now=sat)
    assert result.index == "sent week of 2026-12-07"
    text = xpost.compose_index(conn, _config(), date(2026, 12, 7))
    assert sent == [xpost.index_draft_message(date(2026, 12, 7), text)]
    assert xpost.sync_drafts(conn, _config(weekly_index=True), send=sent.append, now=sat).index == "nothing due"
    assert xpost.sync_drafts(conn, _config(), send=sent.append, now=sat).index is None   # weekly_index off

    conn.execute("DELETE FROM sync_state WHERE key = ?", (xpost.INDEX_DRAFTS_STATE,))
    db.set_state(conn, xpost.INDEX_STATE, "2026-12-07")
    conn.commit()
    assert xpost.sync_drafts(conn, _config(weekly_index=True), send=sent.append, now=sat).index == "nothing due"
    assert len(sent) == 1


def test_the_pipeline_sends_drafts_when_asked_even_with_posting_off(conn, monkeypatch):
    calls = []
    monkeypatch.setattr(xpost, "sync", lambda *a, **k: pytest.fail("posting is off"))
    monkeypatch.setattr(xpost, "sync_drafts",
                        lambda *a, **k: calls.append(1) or (_ for _ in ()).throw(RuntimeError("telegram down")))
    pipeline._post_to_x(conn, Config(x=XSettings(drafts_to_telegram=True)))   # raises inside; the run carries on
    assert calls == [1]
    pipeline._post_to_x(conn, Config())
    assert calls == [1]


def test_drafts_to_telegram_must_be_a_boolean():
    assert _parse_x({"drafts_to_telegram": True}).drafts_to_telegram is True
    assert _parse_x({}).drafts_to_telegram is False
    with pytest.raises(ConfigError, match="drafts_to_telegram"):
        _parse_x({"drafts_to_telegram": "yes"})


# --- the voice (xvoice.py) ----------------------------------------------------


def _voiced(**x):
    return _config(voice=True, **x)


def _all_lines(banks):
    return [line for bank in banks for line in bank]


FACTS = {"deadline": 45, "late_by": 12, "latest": 44, "n": 14, "year": 2026, "day": "Thu Dec 10",
         "member": "Rep. A (R-VA5)", "trades": "3 trades", "where": "Acme ($ACME)"}


def test_every_line_of_the_voice_is_short_plain_and_never_an_insinuation():
    """The joke is on the paperwork, never on a motive; an aside adds no
    figure the post does not carry, no cashtag, mention, hashtag or link."""
    for line in _all_lines(xvoice.QUIPS) + _all_lines(xvoice.OPENERS):
        text = line.format(**FACTS)
        assert not xvoice.FORBIDDEN.search(text), text
        assert not re.search(r"[@#]|https?:|\$[A-Za-z]", line), line
    for line in _all_lines(xvoice.QUIPS):
        assert xpost.weighted_length(line.format(**FACTS)) <= 72, line
    # The list itself catches what it is there for.
    for bad in ("Great timing!", "Insider trading, much?", "They knew.", "Nice profit", "Coincidence?"):
        assert xvoice.FORBIDDEN.search(bad), bad


def test_the_voice_is_off_unless_asked_for():
    assert XSettings().voice is False and _parse_x({}).voice is False
    assert _parse_x({"voice": True}).voice is True
    with pytest.raises(ConfigError, match="x.voice"):
        _parse_x({"voice": "yes"})


def test_a_voiced_post_is_the_plain_post_and_one_aside_picked_by_its_facts(conn):
    # One asset (no rotating opener): the facts are line for line the same.
    fid = _member_filing(conn, [dict(action="sale", ticker="PG", tx_date="2026-08-01", **B1)],
                         filing_date="2026-10-15")
    alert = _alert(conn, stats.FILING_KIND, filing_id=fid)
    plain = xpost.compose(conn, alert, _config()).splitlines()
    voiced = xpost.compose(conn, alert, _voiced()).splitlines()
    assert voiced[:-2] + voiced[-1:] == plain
    assert voiced[-2] in [line.format(deadline=45) for line in xvoice.FILING_LATE]   # 30 days past


def test_a_filing_at_the_buzzer_and_a_prompt_one_get_their_own_asides(conn):
    fid = _member_filing(conn, [dict(action="purchase", ticker="KO", tx_date="2026-09-20", **B4)],
                         filing_date="2026-11-03")                                   # 44 days
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _voiced())
    assert text.splitlines()[-2] in [b.format(deadline=45, latest=44) for b in xvoice.FILING_BUZZER]
    fid = _member_filing(conn, [dict(action="purchase", ticker="KO", tx_date="2026-10-30", **B4)],
                         filing_date="2026-11-03", doc="2")                          # 4 days
    text = xpost.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid), _voiced())
    assert text.splitlines()[-2] in [b.format(deadline=45) for b in xvoice.FILING_PROMPT]


def test_an_insiders_aside_follows_their_role_and_a_10b5_1_plan(conn):
    fund = _insider_filing(conn, owners=[("0001", "ARCH Venture Fund X, L.P.", 0, 0, 1, None)])
    alert = _alert(conn, stats.INSIDER_FILING_KIND, ticker="ASPE", direction="buy", insider_filing_id=fund,
                   volume_min_cents=2_000_000_000, volume_max_cents=2_000_000_000)
    assert xpost.compose(conn, alert, _voiced()).splitlines()[-2] in xvoice.INSIDER_TEN_PCT
    plan = _insider_filing(conn, owners=[("0002", "Kuan Arthur", 1, 1, 0, "CEO")], plan=1, accession="acc-2",
                           rows=[("sale", "2026-10-30", 10.0, 0)])
    alert = _alert(conn, stats.INSIDER_FILING_KIND, ticker="ASPE", direction="sell", insider_filing_id=plan,
                   volume_min_cents=1_000_000, volume_max_cents=1_000_000)
    text = xpost.compose(conn, alert, _voiced())
    assert text.splitlines()[-2] in xvoice.INSIDER_PLAN
    assert "Arthur Kuan (CEO, Director) sold $10k (shares × reported price)." in text


def test_a_thread_tells_no_joke_twice_and_is_the_same_thread_on_every_run(conn):
    for i in range(4):
        fid = _insider_filing(conn, ticker=f"S{i}", issuer=(f"000000000{i}", f"Seller {i} Inc."),
                              accession=f"acc-{i}", owners=[(f"00{i}", f"Doe Jane{i}", 1, 0, 0, "CFO")],
                              rows=[("sale", "2026-12-08", 10.0, 0)])
        _alert(conn, stats.INSIDER_FILING_KIND, ticker=f"S{i}", direction="sell", insider_filing_id=fid,
               volume_min_cents=1_000_000 * (i + 1), volume_max_cents=1_000_000 * (i + 1))
    conn.execute("UPDATE alerts SET fired_at = ?", (DAY_AT,))
    conn.commit()
    day = datetime(2026, 12, 10).date()
    thread = xpost.build_thread(conn, _voiced(), day)
    asides = [text.splitlines()[-1] for _, text in thread.replies]
    assert len(asides) == 4 and len(set(asides)) == 4
    assert all(a in xvoice.INSIDER_SELL for a in asides)
    again = xpost.build_thread(conn, _voiced(), day)
    assert [t for _, t in again.replies] == [t for _, t in thread.replies] and again.head == thread.head
    assert thread.head.splitlines()[0] in [t.format(day="Thu Dec 10") for t in xvoice.OVERVIEW_TITLE]
    assert "Congress was quiet. The C-suite was not." in thread.head.splitlines()


def test_an_aside_never_pushes_a_post_past_280_or_its_facts_off_it(conn):
    rows = [dict(action="purchase", ticker=f"T{i:02d}", **B4) for i in range(30)]
    fid = _member_filing(conn, rows)
    alert = _alert(conn, stats.FILING_KIND, filing_id=fid)
    text = xpost.compose(conn, alert, _voiced())
    lines = text.splitlines()
    assert xpost.weighted_length(text) <= xpost.MAX_WEIGHT
    assert sum(line.startswith("↗ Bought") for line in lines) >= xpost.VOICED_MIN_ITEMS
    assert any(line.startswith("Traded Sep 24 · filed Nov 1") for line in lines)


def test_the_weekly_aside_compares_the_week_and_never_says_who_won_money():
    assert xvoice.week_banks(0.017, 0.010, 0.0) == [xvoice.WEEK_BOUGHT_AHEAD]
    assert xvoice.week_banks(0.002, 0.010, 0.012) == [xvoice.WEEK_SPY_AHEAD]
    assert xvoice.week_banks(-0.031, -0.034, -0.0312) == [xvoice.WEEK_ALL_RED, xvoice.WEEK_EVEN]
