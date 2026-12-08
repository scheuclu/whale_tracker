"""A transcribed row's dates enter no delay, lateness or first/last trade date.

The vision model reads the dates on a scanned paper filing and nothing checks
it: by 2026-12-08 it had read a typed "01/21/2026" as 2016 across McCaul's
February filing and 2026 as 2020–2024 on others, and the late ranking named
three members as up to ten years late. The amount quarantine (stats.
counts_toward_volume) is extended to dates: the row is shown and labelled,
and no figure is computed from its trade date — in Python, in the dashboard's
SQL (the actual text of web/lib/queries.ts, run against the same fixture),
in the Telegram prefix and marker, the weekly digest, the audit and X.
"""

import re
from datetime import date

import pytest

from whale import audit, db, digest, pipeline, stats, telegram, xpost
from whale.config import AlertSettings, Config
from whale.stats import LATE_FILING_KIND

from test_vision_quarantine import QUERIES_TS, _sql_from_ts, _ts_const

TODAY = date(2026, 7, 1)
LOWEST = (100_100, 1_500_000)


@pytest.fixture
def conn(tmp_path):
    c = db.connect(tmp_path / "t.sqlite3")
    yield c
    c.close()


@pytest.fixture
def sent(monkeypatch):
    messages = []
    monkeypatch.setattr(telegram, "send_message",
                        lambda token, chat, text, **kw: messages.append(text))
    return messages


def _config() -> Config:
    config = Config(telegram_bot_token="t", telegram_chat_id="c")
    config.alerts = AlertSettings(late_filing_days=45)
    return config


def _member(conn, bioguide, name):
    return db.upsert_politician(conn, bioguide_id=bioguide, full_name=name,
                                first=name.split()[0], last=name.split()[-1],
                                chamber="house", party="R", state="TX", district="10",
                                active=1)


def _filing(conn, pid, name, doc_id, method, tx_dates, filing_date="2026-06-28",
            status="parsed", notification=None):
    fid = db.insert_filing(
        conn, chamber="house", doc_id=doc_id, politician_id=pid, filer_name=name,
        state_district="TX10", filing_type="P", filing_date=filing_date, year=2026,
        pdf_url=f"http://clerk/{doc_id}.pdf", status=status, parse_method=method)
    db.replace_transactions(conn, fid, pid, [
        {"asset_name": f"Asset {i}", "ticker": None if method == "vision" else f"TK{i}",
         "asset_type": None if method == "vision" else "ST", "action": "purchase",
         "tx_date": d, "notification_date": notification or d,
         "amount_min_cents": LOWEST[0], "amount_max_cents": LOWEST[1],
         "amount_exact_cents": None}
        for i, d in enumerate(tx_dates)])
    conn.commit()
    return fid


def _misread_scan(conn, status="parsed", filing_date="2026-06-28", doc_id="8221326"):
    """McCaul's case: the form prints 01/21/2026, the model read 2016."""
    pid = _member(conn, "M001157", "Michael T. McCaul")
    return _filing(conn, pid, "Michael T. McCaul", doc_id, "vision",
                   ["2016-01-21", "2016-01-29"], filing_date=filing_date, status=status,
                   notification="2016-02-05")


# --- stats.py -------------------------------------------------------------------


def test_a_transcribed_row_has_no_delay_and_no_lag():
    assert stats.disclosure_delay_days("2016-01-21", "2026-02-11") == 3674
    assert stats.disclosure_delay_days("2016-01-21", "2026-02-11", transcribed=True) is None
    assert stats.notification_lag_days("2016-01-21", "2016-02-05") == 15
    assert stats.notification_lag_days("2016-01-21", "2016-02-05", transcribed=True) is None


def test_the_transcribed_predicate_is_the_volume_quarantines():
    assert stats.is_transcribed(stats.TRANSCRIBED_METHOD)
    for method in ("text", "efd_html", None):
        assert not stats.is_transcribed(method)
        assert stats.counts_toward_volume(method)
    assert not stats.counts_toward_volume(stats.TRANSCRIBED_METHOD)


def test_a_transcribed_filing_is_never_all_late():
    delays = [stats.disclosure_delay_days(d, "2026-02-11", transcribed=True)
              for d in ("2016-01-21", "2016-01-29")]
    assert stats.filing_late_by_days(delays, 45) is None


def test_member_stats_measure_only_text_dates(conn):
    _misread_scan(conn, status="backfilled")
    pid = _member(conn, "T000001", "Tommy Text")
    _filing(conn, pid, "Tommy Text", "t1", "text", ["2026-03-01"], status="backfilled")
    by_name = {a["name"]: a for a in stats.politician_stats(conn)}
    scan, text = by_name["Michael T. McCaul"], by_name["Tommy Text"]
    assert scan["trade_count"] == 2 and scan["transcribed_count"] == 2
    assert scan["avg_delay_days"] is None and scan["late_count"] == 0
    assert scan["avg_lag_days"] is None
    assert text["avg_delay_days"] == 119 and text["late_count"] == 1


def test_a_transcribed_date_is_no_tickers_last_trade(conn):
    pid = _member(conn, "T000001", "Tommy Text")
    _filing(conn, pid, "Tommy Text", "t1", "text", ["2026-03-01"], status="backfilled")
    scan = _filing(conn, pid, "Tommy Text", "s1", "vision", ["2026-06-01"], status="backfilled")
    # A ticker on a scan row is rare (#50 reads one from the asset name), but
    # its date must not become the ticker's last trade when it is.
    conn.execute("UPDATE transactions SET ticker = 'TK0' WHERE filing_id = ?", (scan,))
    conn.commit()
    s = stats.ticker_stats(conn, today=TODAY)["TK0"]
    assert s.trade_count == 2 and s.last_tx_date == "2026-03-01"


# --- the dashboard's SQL agrees ----------------------------------------------------


def test_dashboard_delay_and_lateness_agree_with_stats(conn):
    _misread_scan(conn, status="backfilled")
    pid = _member(conn, "T000001", "Tommy Text")
    _filing(conn, pid, "Tommy Text", "t1", "text", ["2026-03-01", "2026-06-20"],
            status="backfilled")
    delay = _sql_from_ts(_ts_const("DISCLOSURE_DELAY"))
    lag = _sql_from_ts(_ts_const("LAG"))
    # `LATE` also interpolates the deadline, a number rather than a fragment.
    deadline = re.search(r"export const STOCK_ACT_DEADLINE_DAYS = (\d+);", QUERIES_TS.read_text())
    assert deadline and int(deadline.group(1)) == stats.STOCK_ACT_DEADLINE_DAYS
    late = _sql_from_ts(_ts_const("LATE").replace("${STOCK_ACT_DEADLINE_DAYS}", deadline.group(1)))
    measured_date = _sql_from_ts(_ts_const("MEASURED_TX_DATE"))
    inconsistent = _sql_from_ts(_ts_const("DATES_INCONSISTENT"))
    rows = conn.execute(f"""
        SELECT t.tx_date, t.notification_date, f.filing_date, f.parse_method,
               {delay} AS delay, {lag} AS lag, ({late}) AS late,
               {measured_date} AS measured_date, {inconsistent} AS inconsistent
        FROM transactions t JOIN filings f ON f.id = t.filing_id ORDER BY t.id
    """).fetchall()
    assert len(rows) == 4
    for r in rows:
        transcribed = stats.is_transcribed(r["parse_method"])
        assert r["delay"] == stats.disclosure_delay_days(
            r["tx_date"], r["filing_date"], transcribed=transcribed)
        assert r["lag"] == stats.notification_lag_days(
            r["tx_date"], r["notification_date"], transcribed=transcribed)
        assert r["measured_date"] == (None if transcribed else r["tx_date"])
        assert r["inconsistent"] == 0
        if transcribed:
            assert r["delay"] is None and r["late"] is None
    assert [r["late"] for r in rows if r["parse_method"] == "text"] == [1, 0]


def test_the_plain_delay_is_kept_for_form4_and_differs_only_on_scans(conn):
    # insider-queries.ts reads its Form 4 delay with `DELAY`; a congressional
    # query must use `DISCLOSURE_DELAY`, which adds the transcription test.
    _misread_scan(conn, status="backfilled")
    plain = _sql_from_ts(_ts_const("DELAY"))
    row = conn.execute(f"SELECT {plain} AS d FROM transactions t "
                       "JOIN filings f ON f.id = t.filing_id ORDER BY t.id").fetchone()
    assert row["d"] == 3811


# --- Telegram: prefix, per-row delay, marker -----------------------------------------


def _late_rows(conn):
    return conn.execute("SELECT * FROM alerts WHERE kind = ?", (LATE_FILING_KIND,)).fetchall()


def test_a_misread_scan_is_neither_prefixed_nor_recorded_late(conn, sent):
    _misread_scan(conn)
    assert pipeline.notify_pending(conn, _config()) == 1
    msg = sent[0]
    assert "late by" not in msg
    assert "d delay)" not in msg, "no per-row delay from a model's reading"
    assert "traded 01/21" in msg and telegram.TRANSCRIBED_LABEL in msg
    assert _late_rows(conn) == []
    # Still delivered and logged as the filing it is.
    assert conn.execute("SELECT status FROM filings").fetchone()["status"] == "notified"


def test_a_text_filing_with_the_same_dates_is_still_late(conn, sent):
    pid = _member(conn, "T000001", "Tommy Text")
    _filing(conn, pid, "Tommy Text", "t1", "text", ["2026-03-01", "2026-04-01"])
    pipeline.notify_pending(conn, _config())
    assert sent[0].startswith("⚠️ late by 74 days")  # due 04/15, filed 06/28
    assert len(_late_rows(conn)) == 1


def test_a_long_transcribed_filing_summary_says_its_dates_are_transcribed(conn, sent):
    pid = _member(conn, "M001157", "Michael T. McCaul")
    _filing(conn, pid, "Michael T. McCaul", "big", "vision",
            [f"2016-01-{d:02d}" for d in range(1, 29)] * 2)
    pipeline.notify_pending(conn, _config())
    msg = sent[0]
    assert "too many to list" in msg
    assert "traded 01/01–01/28 (as transcribed)" in msg
    assert "later" not in msg.split("By bracket")[0], "no 'filed N–Md later' span"
    assert "late by" not in msg


# --- the weekly digest, the audit, X -----------------------------------------------------


def test_the_digest_lists_no_transcribed_filing_as_late(conn):
    _misread_scan(conn, status="notified", filing_date="2026-06-28")
    pid = _member(conn, "T000001", "Tommy Text")
    _filing(conn, pid, "Tommy Text", "t1", "text", ["2026-03-01"], status="notified")
    d = digest.build(conn, _config(), today=TODAY)
    assert [f.member for f in d.late] == ["Tommy Text"]
    assert d.transcribed_count == 2


def test_the_audit_lists_no_transcribed_filing_as_late(conn):
    _misread_scan(conn, status="notified")
    assert audit.check_late_filings(conn, TODAY) == []


def test_x_gives_a_transcribed_filing_its_filing_date_alone():
    dates = ["2016-01-21", "2016-01-29"]
    assert xpost._when(dates, "2026-02-11", transcribed=True) == "Filed Feb 11"
    assert "years later" not in (xpost._when(dates, "2026-02-11") or "")
    assert xpost._when(dates, "2026-02-11").startswith("Traded")
