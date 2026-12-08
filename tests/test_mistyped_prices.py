"""A price its own filing contradicts: the decimal slip.

Loop Industries (LOOP) filed a Form 4 on 2026-11-30 for one director's two
purchases on 2026-11-25 of the same common stock: 15,893,835 shares at
$203.00 and 596,165 at $0.2030. LOOP closed at $0.153 that day. The first
row is the slip, worth $3.2B as filed; it went out on Telegram as a
"$3226.6M" insider buy and topped every insider list. The stored
`implausible` flag compared only with the issuer's *other* filings, and LOOP
had none. The flag now includes the filing's own rows
(`stats.form4_mistyped_rows`), at ingest, in the re-judge, and in the
schema-20 migration that corrects the stored rows.
"""

import sqlite3
from datetime import date

import pytest

from whale import audit, db, edgar, form4, insider_alerts, insiders, pipeline, stats, telegram, xpost
from whale.config import Config, _parse_rule

LOOP_CIK = "0001504678"
GEYGAN = "0001733547"
TITLE = "Common stock, par value $0.0001 per share"
# The filing's two rows, as filed: (code, shares, price, title).
LOOP_ROWS = [("P", 15_893_835.0, 203.0, TITLE), ("P", 596_165.0, 0.203, TITLE)]
# LOOP's closes around the trade date, as `prices` holds them.
LOOP_CLOSES = [("2026-11-20", 0.24), ("2026-11-23", 0.214), ("2026-11-24", 0.136),
               ("2026-11-25", 0.153), ("2026-11-27", 0.128), ("2026-11-30", 0.125)]
TODAY = date(2026, 11, 30)


def _rows(*specs):
    """Rows for the pure functions: (action, price[, title])."""
    return [{"action": s[0], "price_per_share": s[1], "security_title": s[2] if len(s) > 2 else "Common Stock"}
            for s in specs]


# --- the rule ----------------------------------------------------------------


def test_the_loop_filing_with_nothing_to_compare_flags_both_rows():
    # The night it was filed: two rows, no history, no closes. One is wrong
    # and nothing says which, so neither value is counted.
    assert stats.form4_mistyped_prices([203.0, 0.203]) == [True, True]
    assert stats.form4_mistyped_prices([203.0, 0.203], [None, None]) == [True, True]


def test_the_close_on_the_day_names_the_slip():
    assert stats.form4_mistyped_prices([203.0, 0.203], [0.153, None]) == [True, False]
    # The issuer's other filings do the same when there are any.
    assert stats.form4_mistyped_prices([203.0, 0.203], [None, 0.19]) == [True, False]


def test_a_yardstick_agreeing_with_no_row_believes_none():
    assert stats.form4_mistyped_prices([203.0, 0.203], [10.0]) == [True, True]


def test_yardsticks_that_disagree_with_each_other_believe_none():
    assert stats.form4_mistyped_prices([203.0, 0.203], [0.153, 190.0]) == [True, True]


def test_a_majority_of_the_filings_own_rows_names_the_outlier():
    assert stats.form4_mistyped_prices([40.0, 40.0, 40.0, 2_000.0]) == [False, False, False, True]
    # Not a majority: three rows, each pair of neighbours agreeing, the ends 300× apart.
    assert stats.form4_mistyped_prices([1.0, 15.0, 300.0]) == [True, True, True]


def test_the_majority_and_the_yardstick_must_agree():
    # Four rows at $10 and one at $1,000, against a reference of $900: the
    # evidence contradicts itself, so nothing in the group is believed.
    assert stats.form4_mistyped_prices([10.0] * 4 + [1_000.0], [900.0]) == [True] * 5
    assert stats.form4_mistyped_prices([10.0] * 4 + [1_000.0], [10.5]) == [False] * 4 + [True]


def test_rows_that_agree_are_never_judged_by_this_rule():
    # A weighted-average spread, however far from any yardstick: the issuer-
    # relative branch of form4_is_implausible is the one that compares a
    # whole filing with elsewhere.
    assert stats.form4_mistyped_prices([218.01, 219.72, 223.75], [0.5]) == [False, False, False]
    # 20× apart exactly still agrees, as in form4_prices_disagree.
    assert stats.form4_mistyped_prices([1.0, 20.0]) == [False, False]


def test_an_unpriced_row_is_never_flagged():
    assert stats.form4_mistyped_prices([203.0, None, 0.203, 0.0], [0.153]) == [True, False, False, False]
    assert stats.form4_mistyped_prices([203.0, None, 0.203, 0.0]) == [True, False, True, False]


def test_the_other_wide_spreads_in_the_stored_history_are_left_alone():
    # Pampa Energy: ordinary shares at $3.105 beside ADSs at $77.628 (one
    # ADS is 25 shares). Different securities, both right.
    pam = _rows(("purchase", 3.105, "Cammon Stock"), ("purchase", 77.628, "American Depositary shares"))
    # Three Lions, a SPAC: bought at $10.00, sold founder shares at $0.007.
    # Opposite directions, both right.
    tlac = _rows(("purchase", 10.0, "Ordinary Shares"), ("sale", 0.007, "Ordinary Shares"))
    never = lambda group: pytest.fail("a group that agrees needs no yardstick")  # noqa: E731
    assert stats.form4_mistyped_rows(pam, never) == [False, False]
    assert stats.form4_mistyped_rows(tlac, never) == [False, False]


def test_one_security_is_one_group_whatever_its_case_and_spacing():
    rows = _rows(("purchase", 203.0, TITLE), ("purchase", 0.203, "  COMMON STOCK, par value $0.0001   per share"))
    assert stats.form4_mistyped_rows(rows, lambda group: [0.153]) == [True, False]


def test_yardsticks_are_looked_up_only_for_a_group_that_disagrees():
    asked = []
    rows = _rows(("purchase", 10.0), ("purchase", 10.2), ("sale", 203.0), ("sale", 0.203))
    flags = stats.form4_mistyped_rows(rows, lambda group: asked.append(len(group)) or [0.2])
    assert flags == [False, False, True, False] and asked == [2]


# --- the yardsticks ----------------------------------------------------------


@pytest.fixture
def conn(tmp_path):
    c = db.connect(tmp_path / "t.sqlite3")
    yield c
    c.close()


def test_the_close_yardstick_is_the_median_within_a_week_of_the_trades(conn):
    db.upsert_prices(conn, "LOOP", "yahoo", LOOP_CLOSES + [("2026-10-01", 9.0), ("2026-12-20", 9.0)])
    close, issuer = stats.form4_price_references(conn, "LOOP", LOOP_CIK, ["2026-11-25"])
    assert close == pytest.approx(0.1445) and issuer is None
    # Nothing near the trade date: no close.
    assert stats.form4_price_references(conn, "LOOP", LOOP_CIK, ["2026-06-01"])[0] is None
    # A date that is not one is no window at all.
    assert stats.form4_price_references(conn, "LOOP", LOOP_CIK, ["2026-11-31"])[0] is None


def test_no_prices_table_is_no_close(tmp_path):
    # The schema-4 migration re-judges rows before `prices` exists (schema 14).
    raw = sqlite3.connect(tmp_path / "old.sqlite3")
    raw.row_factory = sqlite3.Row
    raw.executescript(db._DDL + db._INSIDER_DDL)
    assert stats.form4_price_references(raw, "LOOP", LOOP_CIK, ["2026-11-25"]) == [None, None]
    raw.close()


# --- at ingest ----------------------------------------------------------------


def _xml(rows, ticker="LOOP", issuer_cik=LOOP_CIK, tx_date="2026-11-25", owner=GEYGAN) -> str:
    txs = "".join(
        f"""<nonDerivativeTransaction>
              <securityTitle><value>{title}</value></securityTitle>
              <transactionDate><value>{tx_date}</value></transactionDate>
              <transactionCoding><transactionCode>{code}</transactionCode></transactionCoding>
              <transactionAmounts>
                <transactionShares><value>{shares}</value></transactionShares>
                <transactionPricePerShare><value>{price}</value></transactionPricePerShare>
                <transactionAcquiredDisposedCode><value>{'A' if code == 'P' else 'D'}</value></transactionAcquiredDisposedCode>
              </transactionAmounts>
              <postTransactionAmounts><sharesOwnedFollowingTransaction><value>1</value></sharesOwnedFollowingTransaction></postTransactionAmounts>
              <ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature>
            </nonDerivativeTransaction>"""
        for code, shares, price, title in rows
    )
    return f"""<?xml version="1.0"?>
<ownershipDocument>
  <documentType>4</documentType>
  <periodOfReport>{tx_date}</periodOfReport>
  <issuer><issuerCik>{issuer_cik}</issuerCik><issuerName>Loop Industries, Inc.</issuerName>
          <issuerTradingSymbol>{ticker}</issuerTradingSymbol></issuer>
  <reportingOwner>
    <reportingOwnerId><rptOwnerCik>{owner}</rptOwnerCik><rptOwnerName>GEYGAN JEFFREY RICHART</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship><isDirector>1</isDirector></reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>{txs}</nonDerivativeTable>
</ownershipDocument>"""


def _store(conn, rows, accession="0001733547-26-000004", status="parsed", **kw) -> int:
    doc = form4.parse_form4(_xml(rows, **kw))
    header = form4.SecHeader(accession=accession, form_type="4", filed_date="2026-11-30",
                             accepted_at=None, period_of_report="2026-11-25",
                             issuer_cik=doc.issuer_cik, issuer_name=doc.issuer_name)
    ref = edgar.FilingRef(accession=accession, form_type="4", cik=doc.issuer_cik, filed_date="2026-11-30")
    fid = insiders.store_filing(conn, header, doc, ref, "feed", status)
    conn.commit()
    return fid


def _flags(conn, filing_id):
    return [r[0] for r in conn.execute(
        "SELECT implausible FROM insider_transactions WHERE filing_id = ? ORDER BY id", (filing_id,))]


def test_ingest_flags_both_rows_when_nothing_says_which_is_wrong(conn):
    fid = _store(conn, LOOP_ROWS)
    assert _flags(conn, fid) == [1, 1]
    row = conn.execute("SELECT * FROM insider_transactions WHERE filing_id = ? ORDER BY id", (fid,)).fetchone()
    # Stored as filed: the flag is the only change.
    assert (row["shares"], row["price_per_share"]) == (15_893_835.0, 203.0)
    assert row["amount_exact_cents"] == row["amount_min_cents"] == row["amount_max_cents"] == 322_644_850_500


def test_ingest_keeps_the_row_the_close_confirms(conn):
    db.upsert_prices(conn, "LOOP", "yahoo", LOOP_CLOSES)
    fid = _store(conn, LOOP_ROWS)
    assert _flags(conn, fid) == [1, 0]


def test_a_row_already_flagged_is_no_evidence_against_its_neighbours(conn):
    # SIMPPLE (SPPL): 1 share at $1 beside the aggregate consideration in a
    # price cell. The second is beyond belief on its own; the first is left
    # with nothing to disagree with, and stands.
    fid = _store(conn, [("S", 1.0, 1.0, "Ordinary Shares"), ("S", 189_309.0, 270_711.87, "Ordinary Shares")],
                 ticker="SPPL", issuer_cik="0001879726")
    assert _flags(conn, fid) == [0, 1]


def test_a_reparse_reaches_the_same_verdict(conn):
    fid = _store(conn, LOOP_ROWS)
    assert _store(conn, LOOP_ROWS) == fid and _flags(conn, fid) == [1, 1]


# --- alerts --------------------------------------------------------------------


@pytest.fixture
def sent(monkeypatch):
    messages = []
    monkeypatch.setattr(telegram, "send_message", lambda token, chat, text, **kw: messages.append(text))
    return messages


def _config(*rules) -> Config:
    config = Config(telegram_bot_token="t", telegram_chat_id="c",
                    edgar_user_agent="whale-tracker test@example.com")
    config.insiders.alerts = [_parse_rule(r, i) for i, r in enumerate(rules)]
    return config


# config.yaml's rule for a director's buy.
LARGE_BUY = {"name": "Large insider buy", "direction": "buy", "roles": ["officer", "director"],
             "min_value_usd": 1_000_000}


def test_the_slip_alone_cannot_clear_a_value_floor(conn, sent):
    # LOOP as it was filed: no history, no closes, so neither row counts.
    _store(conn, LOOP_ROWS)
    assert pipeline.notify_insiders(conn, _config(LARGE_BUY), today=TODAY) == 0
    assert sent == []
    assert conn.execute("SELECT COUNT(*) FROM alerts").fetchone()[0] == 0


def test_with_the_close_known_only_the_real_row_counts(conn, sent):
    db.upsert_prices(conn, "LOOP", "yahoo", LOOP_CLOSES)
    fid = _store(conn, LOOP_ROWS)
    rows, _ = insider_alerts.load_filing(conn, fid)
    assert insider_alerts._direction_value(rows) == 12_102_150  # $121k, under the $1M floor
    assert pipeline.notify_insiders(conn, _config(LARGE_BUY), today=TODAY) == 0 and sent == []


def test_a_filing_whose_other_rows_qualify_alerts_on_them_and_notes_the_slip(conn, sent):
    # $2M of real buying beside a row typed at 100× its price: the alert is
    # the $2M, and the slipped row is listed as filed with the note.
    db.upsert_prices(conn, "LOOP", "yahoo", [(d, 2.0) for d, _ in LOOP_CLOSES])
    _store(conn, [("P", 1_000_000.0, 2.0, TITLE), ("P", 15_000_000.0, 200.0, TITLE)])
    assert pipeline.notify_insiders(conn, _config(LARGE_BUY), today=TODAY) == 1
    (msg,) = sent
    assert "bought <b>$2M</b> of Loop Industries" in msg
    assert "15,000,000 sh @ $200.00 = $3000M · <i>price as filed looks mistyped; value not counted</i>" in msg
    assert "1,000,000 sh @ $2.00 = <b>$2M</b>" in msg
    alert = conn.execute("SELECT * FROM alerts").fetchone()
    assert (alert["volume_min_cents"], alert["volume_max_cents"]) == (200_000_000, 200_000_000)


def test_the_public_feed_stays_quiet_about_a_filing_with_a_flagged_row(conn, sent):
    # A row beyond belief on its own ($6B) beside a real one at the same
    # price: the prices agree, so only the stored flag can keep it off X.
    _store(conn, [("P", 10_000.0, 200.0, TITLE), ("P", 30_000_000.0, 200.0, TITLE)])
    config = _config({"name": "Director buys", "direction": "buy", "roles": ["director"],
                      "min_value_usd": 1_000_000})
    config.dashboard_url = "https://www.fatcatwatch.com"
    assert pipeline.notify_insiders(conn, config, today=TODAY) == 1
    alert = conn.execute("SELECT * FROM alerts").fetchone()
    assert alert["volume_min_cents"] == 200_000_000
    assert xpost.compose(conn, alert, config) is None
    conn.execute("UPDATE insider_transactions SET implausible = 0")
    assert xpost.compose(conn, alert, config) is not None


def test_a_rule_without_a_floor_says_why_there_is_no_value(conn, sent):
    _store(conn, LOOP_ROWS)
    any_buy = {"name": "Director buys", "direction": "buy", "roles": ["director"]}
    assert pipeline.notify_insiders(conn, _config(any_buy), today=TODAY) == 1
    assert "bought <b>an amount not counted (price as filed looks mistyped)</b>" in sent[0]
    assert conn.execute("SELECT volume_min_cents FROM alerts").fetchone()[0] is None


def test_the_slip_leaves_every_total_and_cluster(conn):
    db.upsert_prices(conn, "LOOP", "yahoo", LOOP_CLOSES)
    _store(conn, LOOP_ROWS)
    (s,) = stats.insider_issuer_stats(conn, today=TODAY).values()
    assert s.buy_count == 2 and s.implausible_count == 1
    assert s.buy_volume.mid_cents == 12_102_150


# --- the stored rows -------------------------------------------------------------


def _as_committed(conn):
    """The LOOP filing as the committed database holds it: both rows
    stored with `implausible = 0` before the rule existed."""
    fid = _store(conn, LOOP_ROWS, status="notified")
    conn.execute("UPDATE insider_transactions SET implausible = 0 WHERE filing_id = ?", (fid,))
    conn.commit()
    return fid


def test_the_stored_rows_are_corrected_once_and_only_by_the_new_rule(conn):
    fid = _as_committed(conn)
    db.upsert_prices(conn, "LOOP", "yahoo", LOOP_CLOSES)
    assert insiders.recompute_mistyped_prices(conn) == 1
    assert _flags(conn, fid) == [1, 0]
    assert insiders.recompute_mistyped_prices(conn) == 0
    assert _flags(conn, fid) == [1, 0]


def test_the_correction_moves_no_other_flag(conn):
    # Amass Brands (AMSS): sold at $12.07 in May, at $0.18 in December. The
    # full re-judge flags the May row against a history that now includes
    # December; the migration must not.
    may = _store(conn, [("S", 2_000.0, 12.07, "Common Stock")], ticker="AMSS",
                 issuer_cik="0002000001", accession="0001140361-26-044234", tx_date="2026-05-21")
    _store(conn, [("S", 535_058.0, 0.1825, "Common Stock")], ticker="AMSS",
           issuer_cik="0002000001", accession="0001140361-26-047036", tx_date="2026-12-02")
    assert _flags(conn, may) == [0]
    assert insiders.recompute_mistyped_prices(conn) == 0
    assert _flags(conn, may) == [0]
    assert insiders.recompute_implausible(conn) == 1 and _flags(conn, may) == [1]


def test_the_full_rejudge_includes_the_new_rule(conn):
    fid = _as_committed(conn)
    assert insiders.recompute_implausible(conn) == 2
    assert _flags(conn, fid) == [1, 1]
    db.upsert_prices(conn, "LOOP", "yahoo", LOOP_CLOSES)
    # The re-judge, unlike the migration, can lift a flag once a yardstick exists.
    assert insiders.recompute_implausible(conn) == 1
    assert _flags(conn, fid) == [1, 0]


def test_a_schema_18_database_is_corrected_on_connect(tmp_path):
    path = tmp_path / "v18.sqlite3"
    conn = db.connect(path)
    fid = _as_committed(conn)
    db.upsert_prices(conn, "LOOP", "yahoo", LOOP_CLOSES)
    conn.execute("PRAGMA user_version = 18")
    conn.commit()
    conn.close()

    conn = db.connect(path)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION >= 20
    assert _flags(conn, fid) == [1, 0]
    conn.close()
    again = db.connect(path)
    assert _flags(again, fid) == [1, 0]
    again.close()


# --- audit ---------------------------------------------------------------------


def test_the_audit_names_the_new_slip_and_why(conn):
    db.upsert_prices(conn, "LOOP", "yahoo", LOOP_CLOSES)
    _store(conn, LOOP_ROWS, status="notified")
    first_seen = conn.execute("SELECT first_seen_at FROM insider_filings").fetchone()[0]
    (found,) = audit.check_insider_implausible_values(conn, today=date.fromisoformat(first_seen[:10]))
    assert found.severity == audit.WARN and found.code == "insider_implausible_values"
    assert found.evidence == ["0001733547-26-000004  LOOP  purchase  15,893,835 × $203.00 = "
                              "$3,226,448,505  (its filing's own prices disagree)"]


def test_the_audit_does_not_repeat_settled_rows_every_week(conn):
    _store(conn, LOOP_ROWS, status="notified")
    conn.execute("UPDATE insider_filings SET first_seen_at = '2026-11-30T23:46:14Z'")
    (found,) = audit.check_insider_implausible_values(conn, today=date(2026, 12, 14))
    assert found.severity == audit.INFO
    assert found.title == ("2 insider row(s) in 1 filing(s) carry an implausible as-filed value; "
                           "none new in the last 7 days")
