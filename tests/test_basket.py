"""Congress vs S&P 500 and Insiders vs S&P 500: indexes of the stocks bought and sold.

Every track-record decision enters a basket at the close of its t0 and is
held 90 trading days; a basket moves by the plain average of its
constituents' close-to-close moves. No bracket or value enters it. The step
keeps running sums per population, reads twenty tickers a request (Congress's
first, a ticker both traded once), adds only the sessions each decision is
still owed, subtracts a decision that disappears, and publishes each line
through the last session every stock has been read to — never backwards.
"""

import pytest

from whale import basket, db, pipeline, stats, track
from whale.config import BasketSettings, ConfigError, load_config
from whale.prices import PricesThrottled
from tests.test_insider_track_record import _form4
from tests.test_track_record import CAL, DOWN, SPY, UP, FakeClient, _config, _filing, _now, _rows


class Client(FakeClient):
    """The track record's fake source, with the batch read the basket step uses."""

    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.batches = []

    def fetch_many(self, tickers, start, end):
        self.batches.append(list(tickers))
        return {t: self.fetch(t, start, end) for t in tickers}


@pytest.fixture
def conn(tmp_path):
    c = db.connect(tmp_path / "t.sqlite3")
    yield c
    c.close()


@pytest.fixture(autouse=True)
def small_baskets(monkeypatch):
    # The real floor is 20 constituents; these markets have a handful.
    monkeypatch.setattr(stats, "BASKET_MIN_CONSTITUENTS", 1)


# --- the pure functions -----------------------------------------------------------


def test_a_constituent_moves_close_to_close_for_its_hold_and_no_longer():
    cal = CAL[:10]
    closes = {d: 10.0 * (1.1 ** i) for i, d in enumerate(cal)}
    moves = stats.basket_moves(cal, closes, 2, hold=3)
    assert [d for d, _ in moves] == cal[3:6]            # enters at the close of t0
    assert all(m == pytest.approx(0.1) for _, m in moves)
    assert len(stats.basket_moves(cal, closes, 8, hold=3)) == 1   # the calendar ends first


def test_a_missing_close_carries_nothing_and_the_next_move_spans_the_gap():
    cal = CAL[:6]
    closes = {cal[0]: 10.0, cal[1]: 11.0, cal[3]: 12.1, cal[4]: 12.1}
    moves = dict(stats.basket_moves(cal, closes, 0, hold=5))
    assert cal[2] not in moves and cal[5] not in moves   # no close, and a series that stopped
    assert moves[cal[3]] == pytest.approx(0.1)           # 11.0 -> 12.1 across the gap
    # No close on t0 itself: it enters at its first close after it.
    assert dict(stats.basket_moves(cal, {cal[2]: 5.0, cal[3]: 6.0}, 0, hold=5)) == {
        cal[3]: pytest.approx(0.2)}


def test_a_break_in_the_series_is_not_a_move_and_the_entry_close_is_the_first_one():
    cal = CAL[:6]
    closes = {cal[0]: 2.0, cal[1]: 2.2, cal[2]: 0.02, cal[3]: 0.022, cal[4]: 3.0, cal[5]: 3.3}
    moves = dict(stats.basket_moves(cal, closes, 0, hold=5))
    # The fall to a hundredth and the jump back are breaks; the moves around them stand.
    assert sorted(moves) == [cal[1], cal[3], cal[5]]
    assert all(m == pytest.approx(0.1) for m in moves.values())
    assert stats.basket_entry_close(cal, closes, 0) == 2.0
    assert stats.basket_entry_close(cal, {cal[2]: 7.0}, 0) == 7.0
    assert stats.basket_entry_close(cal, {}, 0) is None


def test_the_line_is_the_plain_average_rebased_where_every_basket_is_populated():
    cal = CAL[:4]
    bench = {cal[0]: 50.0, cal[1]: 100.0, cal[2]: 110.0, cal[3]: 99.0}
    full = {cal[1]: (0.0, 2), cal[2]: (0.10, 2), cal[3]: (-0.20, 2)}
    days = {s: dict(full) for s in stats.BASKET_SERIES}
    days["bought_trade"] = {cal[0]: (0.5, 2), **full}    # one basket starts earlier
    days["sold_trade"] = {cal[1]: (0.0, 2), cal[2]: (0.30, 3)}   # and one has an empty session
    rows = stats.basket_levels(cal, bench, days, min_constituents=2)
    assert [r["date"] for r in rows] == cal[1:]          # starts where all four qualify
    assert rows[0]["spy"] == rows[0]["bought_trade"] == 100.0
    assert rows[1]["spy"] == pytest.approx(110.0)
    assert rows[1]["bought_trade"] == pytest.approx(105.0)       # 0.10 / 2 constituents
    assert rows[2]["bought_trade"] == pytest.approx(105.0 * 0.9)
    assert rows[1]["sold_trade"] == pytest.approx(110.0)
    assert rows[2]["sold_trade"] == pytest.approx(110.0)         # nobody held: stays put
    assert rows[2]["n_sold_trade"] == 0
    assert stats.basket_levels(cal, bench, days, min_constituents=5) == []


# --- the step ---------------------------------------------------------------------


def _market(conn):
    """Two filings: Jane bought UP, John sold DOWN, both traded 2026-03-02."""
    a = _filing(conn, "1", "2026-03-10")
    _rows(conn, a, [{"ticker": "UP", "tx_date": "2026-03-02"}])
    b = _filing(conn, "2", "2026-03-12", name="John Roe")
    _rows(conn, b, [{"ticker": "DOWN", "tx_date": "2026-03-02", "action": "sale"}])
    return a, b


def _fill(conn, day, client=None, **kw):
    client = client or Client({"SPY": SPY, "UP": UP, "DOWN": DOWN})
    track.sync(conn, _config(), client=Client({"SPY": SPY, "UP": UP, "DOWN": DOWN}), now=_now(day))
    track.sync(conn, _config(), client=Client({"SPY": SPY, "UP": UP, "DOWN": DOWN}), now=_now(day),
               population=track.INSIDERS)
    return basket.sync(conn, _config(), client=client, now=_now(day), **kw), client


def _levels(conn, prefix=""):
    return {r["date"]: r for r in conn.execute(f"SELECT * FROM {prefix}basket_levels")}


def test_the_baskets_follow_their_stocks_from_each_clocks_start(conn):
    _market(conn)
    result, client = _fill(conn, "2026-04-30")
    congress = result.pop("congress")
    assert result.status.startswith("ok") and congress.rebuilt, result.status
    assert congress.members == 4                         # two decisions, two clocks
    assert client.batches == [["DOWN", "UP"]]            # one request for both
    levels = _levels(conn)
    # The line starts where all four baskets hold something: the session
    # after the later disclosure clock's t0 (filed 03-12 -> t0 03-13).
    start = CAL[CAL.index("2026-03-13") + 1]
    assert min(levels) == start and max(levels) == "2026-04-30" == congress.through
    last = levels["2026-04-30"]
    n = CAL.index("2026-04-30") - CAL.index(start)
    assert last["spy"] == pytest.approx(100 * 1.001 ** n)
    assert last["bought_trade"] == pytest.approx(100 * 1.003 ** n)
    assert last["bought_disclosure"] == pytest.approx(100 * 1.003 ** n)
    # The sold basket is the stock itself, not a short: DOWN fell.
    assert last["sold_trade"] == pytest.approx(100 * 0.999 ** n)
    model = conn.execute("SELECT * FROM basket_model").fetchone()
    assert (model["hold_sessions"], model["start_date"], model["through"]) == (90, start, "2026-04-30")
    assert model["provisional_after"] == "2026-03-16"    # 45 days before the last session
    assert (model["decisions_bought"], model["decisions_sold"]) == (1, 1)
    # No insider traded: their tables stay empty and say so.
    assert _levels(conn, "insider_") == {}
    assert result.pop("insiders").status == "ok: no measured decisions yet"


def test_a_decision_leaves_its_basket_after_ninety_sessions(conn):
    _market(conn)
    _fill(conn, "2026-10-23")
    out = CAL[CAL.index("2026-03-02") + 90]              # the trade clock's last held session
    days = {(r["series"], r["date"]): r["n"] for r in conn.execute("SELECT * FROM basket_days")}
    assert days[("bought_trade", out)] == 1
    assert ("bought_trade", CAL[CAL.index(out) + 1]) not in days
    assert sum(1 for (s, _), n in days.items() if s == "bought_trade") == 90
    after = CAL[CAL.index("2026-03-13") + 91]            # every hold is over
    levels = _levels(conn)
    assert levels[after]["n_bought_disclosure"] == 0
    assert levels[after]["bought_disclosure"] == levels["2026-10-23"]["bought_disclosure"]


def test_a_later_run_adds_only_the_new_sessions_and_an_idle_one_asks_nothing(conn):
    _market(conn)
    _fill(conn, "2026-04-29")
    before = conn.execute("SELECT SUM(n) FROM basket_days").fetchone()[0]
    result, client = _fill(conn, "2026-04-30")
    assert sorted(client.calls) == ["DOWN", "SPY", "UP"]
    assert conn.execute("SELECT SUM(n) FROM basket_days").fetchone()[0] == before + 4
    assert max(_levels(conn)) == "2026-04-30"
    again, client = _fill(conn, "2026-04-30")
    assert again.status == "ok: up to date" and client.calls == []


def test_the_line_trails_a_stock_not_read_yet_instead_of_showing_half_a_day(conn, monkeypatch):
    monkeypatch.setattr(basket, "SPARK_MAX_SYMBOLS", 1)    # one ticker a request, to stop between
    _market(conn)
    _fill(conn, "2026-04-29")
    ticks = iter(range(1000))
    result, client = _fill(conn, "2026-04-30", budget_seconds=1.5, clock=lambda: next(ticks))
    assert client.batches == [["DOWN"]] and result.left == 1
    # UP is owed 04-30, so the line still ends at 04-29: never DOWN's day without UP's.
    assert max(_levels(conn)) == "2026-04-29" == result.pop("congress").through
    result, _ = _fill(conn, "2026-04-30")
    assert result.left == 0 and max(_levels(conn)) == "2026-04-30"


def test_a_late_filing_never_moves_the_line_backwards(conn):
    _market(conn)
    _fill(conn, "2026-04-30")
    shown = dict(_levels(conn)["2026-04-30"])
    late = _filing(conn, "7", "2026-04-29", name="Ann Poe")
    _rows(conn, late, [{"ticker": "SLOW", "tx_date": "2026-03-05"}])  # a trade from March, filed now
    slow = {d: 20.0 * (1.002 ** i) for i, d in enumerate(CAL)}
    stuck = Client({"SPY": SPY, "UP": UP, "DOWN": DOWN, "SLOW": slow}, fail={"SLOW": PricesThrottled("429")})
    track.sync(conn, _config(), client=Client({"SPY": SPY, "SLOW": slow}), now=_now("2026-04-30"))
    result = basket.sync(conn, _config(), client=stuck, now=_now("2026-04-30"))
    # SLOW reopens March and could not be read: the line keeps what it showed.
    assert result.status.startswith("throttled")
    assert not result.pop("congress").rebuilt and dict(_levels(conn)["2026-04-30"]) == shown
    result, _ = _fill(conn, "2026-04-30", client=Client({"SPY": SPY, "UP": UP, "DOWN": DOWN, "SLOW": slow}))
    assert result.pop("congress").rebuilt
    assert _levels(conn)["2026-04-30"]["bought_trade"] != pytest.approx(shown["bought_trade"])


def test_a_decision_that_disappears_is_subtracted_again(conn):
    a, _ = _market(conn)
    extra = _filing(conn, "3", "2026-03-12", name="Ann Poe")
    _rows(conn, extra, [{"ticker": "DOWN", "tx_date": "2026-03-02"}])     # a second buy
    _fill(conn, "2026-04-30")
    mixed = _levels(conn)["2026-04-30"]["bought_trade"]
    conn.execute("DELETE FROM filings WHERE id = ?", (extra,))
    conn.commit()
    result, _ = _fill(conn, "2026-04-30")
    assert result.pop("congress").removed == 2 and result.pop("congress").rebuilt
    assert conn.execute("SELECT COUNT(*) FROM basket_members").fetchone()[0] == 4
    assert conn.execute("SELECT MAX(n) FROM basket_days WHERE series = 'bought_trade'").fetchone()[0] == 1
    n = CAL.index("2026-04-30") - CAL.index(min(_levels(conn)))
    alone = _levels(conn)["2026-04-30"]["bought_trade"]
    assert alone == pytest.approx(100 * 1.003 ** n) and alone > mixed


def test_a_stock_under_a_dollar_at_entry_never_enters_and_is_counted(conn):
    _market(conn)
    penny = _filing(conn, "9", "2026-03-12", name="Ann Poe")
    _rows(conn, penny, [{"ticker": "MICR", "tx_date": "2026-03-02", "action": "sale"}])
    # A sub-penny quote that "moves" 170-fold in a session, as the source served it.
    micr = {d: (0.0003 if d < "2026-04-01" else 0.0511) for d in CAL}
    client = Client({"SPY": SPY, "UP": UP, "DOWN": DOWN, "MICR": micr})
    track.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    result = basket.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    assert result.pop("congress").rebuilt
    assert conn.execute("SELECT COUNT(*) FROM basket_members WHERE skipped = 1").fetchone()[0] == 2
    assert conn.execute("SELECT MAX(n) FROM basket_days WHERE series = 'sold_trade'").fetchone()[0] == 1
    last = _levels(conn)["2026-04-30"]
    n = CAL.index("2026-04-30") - CAL.index(min(_levels(conn)))
    assert last["sold_trade"] == pytest.approx(100 * 0.999 ** n)      # DOWN alone
    model = conn.execute("SELECT * FROM basket_model").fetchone()
    assert (model["decisions_sold"], model["decisions_under_floor"], model["min_entry_close"]) == (1, 1, 1.0)
    # Gone again: nothing was added for it, so nothing is subtracted.
    conn.execute("DELETE FROM filings WHERE id = ?", (penny,))
    conn.commit()
    track.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    basket.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    assert _levels(conn)["2026-04-30"]["sold_trade"] == pytest.approx(last["sold_trade"])
    assert conn.execute("SELECT MIN(n) FROM basket_days").fetchone()[0] >= 0


def test_a_ticker_without_a_series_is_asked_once_a_session_and_blocks_nothing(conn):
    _market(conn)
    client = Client({"SPY": SPY, "UP": UP, "DOWN": DOWN})
    track.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    gone = Client({"SPY": SPY, "UP": UP})
    result = basket.sync(conn, _config(), client=gone, now=_now("2026-04-30"))
    assert result.errors == 1 and result.pop("congress").rebuilt
    gone.calls.clear()
    conn.execute("DELETE FROM sync_state WHERE key = ?", (basket.STATE_COMPLETE,))
    basket.sync(conn, _config(), client=gone, now=_now("2026-04-30"))
    assert "DOWN" not in gone.calls


def test_a_throttle_stops_the_step_and_keeps_what_was_published(conn):
    _market(conn)
    _fill(conn, "2026-04-29")
    client = Client({"SPY": SPY, "UP": UP, "DOWN": DOWN}, fail={"DOWN": PricesThrottled("429")})
    track_client = Client({"SPY": SPY, "UP": UP, "DOWN": DOWN})
    track.sync(conn, _config(), client=track_client, now=_now("2026-04-30"))
    result = basket.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    assert result.status.startswith("throttled") and result.left == 2
    assert max(_levels(conn)) == "2026-04-29"
    assert db.get_state(conn, basket.STATE_STATUS).startswith("throttled")


def test_the_published_line_waits_for_owed_members_but_not_for_missing_series():
    cal = CAL[:200]
    row = lambda t0, through, stale=0, checked=None: {"t0": t0, "through": through, "stale": stale, "checked": checked}
    held_to = cal[cal.index("2026-01-05") + 90]
    done = row("2026-01-05", held_to)                    # its hold is over: waits for nothing
    behind = row(cal[150], cal[160])                     # owed sessions after cal[160]
    assert basket.published_through([done], cal) == cal[-1]
    assert basket.published_through([done, behind], cal) == cal[160]
    assert basket.published_through([done, row(cal[150], cal[150], checked=cal[-1])], cal) == cal[-1]
    assert basket.published_through([done, row(cal[120], cal[199], stale=1)], cal) == cal[120]


def test_rebuild_starts_from_the_decisions_again(conn):
    _market(conn)
    _fill(conn, "2026-04-30")
    first = dict(_levels(conn)["2026-04-30"])
    basket.reset(conn)
    assert _levels(conn) == {}
    _fill(conn, "2026-04-30")
    assert dict(_levels(conn)["2026-04-30"]) == pytest.approx(first)


def test_disabled_and_dry_runs_do_nothing_and_a_fault_never_reaches_the_run(conn, monkeypatch):
    _market(conn)
    config = _config()
    config.basket = BasketSettings(enabled=False)
    assert basket.sync(conn, config, now=_now("2026-04-30")).status.startswith("skipped")
    pipeline._sync_basket(conn, _config(), dry_run=True)
    for pop in basket.POPULATIONS:
        assert db.get_state(conn, pop.state_status).startswith("skipped")

    def boom(*a, **k):
        raise RuntimeError("no")
    monkeypatch.setattr(basket, "sync", boom)
    pipeline._sync_basket(conn, _config())
    assert db.get_state(conn, basket.STATE_STATUS) == "error: no"
    assert db.get_state(conn, basket.INSIDERS.state_status) == "error: no"


def test_config_rejects_a_typo(tmp_path):
    path = tmp_path / "config.yaml"
    path.write_text("basket:\n  budget: 5\n")
    with pytest.raises(ConfigError, match="unknown key"):
        load_config(path)


# --- insiders ----------------------------------------------------------------------


def _insiders(conn):
    """Two Form 4s: Ann Exec bought UP, Bo Director sold DOWN, both 2026-03-02."""
    _form4(conn, "i-1", "2026-03-04", [("0000000011", "Ann Exec")], [("2026-03-02", "purchase")])
    _form4(conn, "i-2", "2026-03-04", [("0000000022", "Bo Director")], [("2026-03-02", "sale")],
           ticker="DOWN")


def test_insiders_get_their_own_line_from_their_own_decisions(conn):
    _insiders(conn)
    result, client = _fill(conn, "2026-04-30")
    insiders = result.pop("insiders")
    assert insiders.rebuilt and insiders.members == 4 and insiders.through == "2026-04-30"
    assert result.pop("congress").status == "ok: no measured decisions yet"
    assert _levels(conn) == {}                             # never in Congress's tables
    levels = _levels(conn, "insider_")
    start = min(levels)
    n = CAL.index("2026-04-30") - CAL.index(start)
    assert levels["2026-04-30"]["bought_trade"] == pytest.approx(100 * 1.003 ** n)
    assert levels["2026-04-30"]["sold_trade"] == pytest.approx(100 * 0.999 ** n)
    model = conn.execute("SELECT * FROM insider_basket_model").fetchone()
    assert (model["decisions_bought"], model["decisions_sold"]) == (1, 1)
    assert model["provisional_after"] == "2026-04-23"        # a week: Form 4 is due in two business days


def test_both_populations_share_one_request_per_ticker_and_never_one_line(conn):
    _market(conn)
    _insiders(conn)
    result, client = _fill(conn, "2026-04-30")
    assert client.batches == [["DOWN", "UP"]]              # read once, for both
    assert result.pop("congress").rebuilt and result.pop("insiders").rebuilt
    # Each population's counts are its own.
    for prefix in ("", "insider_"):
        assert conn.execute(f"SELECT MAX(n) FROM {prefix}basket_days").fetchone()[0] == 1
    # Congress is read first: with room for one ticker, it is a congressional one.
    conn.execute("DELETE FROM sync_state WHERE key LIKE '%basket_complete_through'")
    only = _filing(conn, "8", "2026-04-29", name="Cy Doe")
    _rows(conn, only, [{"ticker": "SLOW", "tx_date": "2026-04-28"}])
    _form4(conn, "i-3", "2026-04-29", [("0000000033", "Di Officer")], [("2026-04-28", "purchase")],
           ticker="ALSO")
    ticks = iter(range(1000))
    series = {"SPY": SPY, "UP": UP, "DOWN": DOWN, "SLOW": UP, "ALSO": UP}
    track.sync(conn, _config(), client=Client(series), now=_now("2026-04-30"))
    track.sync(conn, _config(), client=Client(series), now=_now("2026-04-30"), population=track.INSIDERS)
    one = Client(series)
    import whale.basket as b
    old = b.SPARK_MAX_SYMBOLS
    b.SPARK_MAX_SYMBOLS = 1
    try:
        basket.sync(conn, _config(), client=one, now=_now("2026-04-30"), budget_seconds=1.5,
                    clock=lambda: next(ticks))
    finally:
        b.SPARK_MAX_SYMBOLS = old
    assert one.batches == [["SLOW"]]


# --- audit ------------------------------------------------------------------------


def test_the_audit_reports_each_line_and_warns_only_when_it_falls_behind(conn, monkeypatch):
    from datetime import date

    from whale import audit

    assert audit.check_basket(conn, date(2026, 5, 1)) == []          # nothing measured
    _market(conn)
    monkeypatch.setattr(basket, "SPARK_MAX_SYMBOLS", 1)
    ticks = iter(range(1000))
    _fill(conn, "2026-04-30", budget_seconds=1.5, clock=lambda: next(ticks))
    filling = audit.check_basket(conn, date(2026, 5, 1))
    assert [(f.severity, f.code) for f in filling] == [(audit.INFO, "basket_coverage")]
    assert "no line yet" in filling[0].title

    _fill(conn, "2026-04-30")
    _insiders(conn)
    _fill(conn, "2026-04-30")
    fresh = audit.check_basket(conn, date(2026, 5, 1))
    assert [(f.severity, f.code) for f in fresh] == [(audit.INFO, "basket_coverage"),
                                                     (audit.INFO, "insider_basket_coverage")]
    assert fresh[1].title.startswith("Insiders vs S&P 500")
    late = audit.check_basket(conn, date(2026, 5, 20))
    assert [(f.severity, f.code) for f in late] == [
        (audit.INFO, "basket_coverage"), (audit.WARN, "basket_stale"),
        (audit.INFO, "insider_basket_coverage"), (audit.WARN, "insider_basket_stale")]


def test_a_run_that_stops_before_publishing_leaves_the_work_for_the_next(conn):
    _market(conn)
    _fill(conn, "2026-04-30")
    late = _filing(conn, "7", "2026-04-29", name="Ann Poe")
    _rows(conn, late, [{"ticker": "SLOW", "tx_date": "2026-03-05"}])
    track.sync(conn, _config(), client=Client({"SPY": SPY, "SLOW": UP}), now=_now("2026-04-30"))
    walled = Client({"SPY": SPY}, fail={"SPY": PricesThrottled("429")})
    assert basket.sync(conn, _config(), client=walled, now=_now("2026-04-30")).status.startswith("throttled")
    # Same session, nothing new reconciled: still not "up to date", SLOW is owed.
    again = Client({"SPY": SPY, "UP": UP, "DOWN": DOWN, "SLOW": UP})
    result = basket.sync(conn, _config(), client=again, now=_now("2026-04-30"))
    assert ["SLOW"] in again.batches and result.pop("congress").rebuilt


def test_a_stock_missing_the_latest_close_holds_the_line_until_it_has_it(conn):
    _market(conn)
    _fill(conn, "2026-04-29")
    lagging = {d: c for d, c in UP.items() if d != "2026-04-30"}
    result, client = _fill(conn, "2026-04-30", client=Client({"SPY": SPY, "UP": lagging, "DOWN": DOWN}))
    # DOWN has 04-30, UP does not yet: the line stays at 04-29, not half a day.
    assert result.pop("congress").through == "2026-04-29"
    owed = conn.execute("SELECT through, checked FROM basket_members WHERE ticker = 'UP' AND clock = 'trade'").fetchone()
    assert owed["through"] == "2026-04-29" and owed["checked"] != "2026-04-30"
    result, client = _fill(conn, "2026-04-30")
    assert client.batches == [["UP"]]                      # only what is still owed
    assert result.pop("congress").through == "2026-04-30"
    n = CAL.index("2026-04-30") - CAL.index(min(_levels(conn)))
    assert _levels(conn)["2026-04-30"]["bought_trade"] == pytest.approx(100 * 1.003 ** n)


def test_a_series_that_stopped_long_ago_is_done_and_holds_nothing(conn):
    _market(conn)
    ended = {d: c for d, c in DOWN.items() if d <= "2026-04-10"}   # delisted mid-hold
    result, _ = _fill(conn, "2026-04-30", client=Client({"SPY": SPY, "UP": UP, "DOWN": ended}))
    assert result.pop("congress").through == "2026-04-30"
    row = conn.execute("SELECT through FROM basket_members WHERE ticker = 'DOWN' AND clock = 'trade'").fetchone()
    assert row["through"] == "2026-04-30"


# --- one week of the line ---------------------------------------------------------

# The same figures as `WEEK` in web/lib/basket.test.ts: the weekly recap page
# and the Python surfaces (the X post, the digest) must read a week alike.
WEEK_LEVELS = [
    # date, spy, bought_trade, sold_trade
    ("2026-12-04", 101.0, 102.0, 99.0),
    ("2026-12-07", 102.0, 101.0, 100.0),
    ("2026-12-11", 103.02, 101.49, 100.98),
]


def index_fixture(conn, through="2026-12-11", levels=WEEK_LEVELS):
    """A published Congress line, as basket.rebuild_levels leaves it."""
    conn.execute("DELETE FROM basket_levels")
    conn.execute("DELETE FROM basket_model")
    for d, spy, b, s in levels:
        conn.execute("INSERT INTO basket_levels (date, spy, bought_trade, sold_trade, bought_disclosure, "
                     "sold_disclosure, n_bought_trade, n_sold_trade, n_bought_disclosure, n_sold_disclosure) "
                     "VALUES (?,?,?,?,?,?,30,30,30,30)", (d, spy, b, s, b, s))
    conn.execute("INSERT INTO basket_model (id, hold_sessions, min_constituents, start_date, through, "
                 "provisional_after, decisions_bought, decisions_sold, min_entry_close, "
                 "decisions_under_floor, built_at) VALUES (1, 90, 20, '2026-01-14', ?, '2026-10-27', "
                 "100, 100, 1.0, 0, 'x')", (through,))
    conn.commit()


def test_a_week_is_its_last_session_against_the_one_before_it(conn):
    from datetime import date

    index_fixture(conn)
    w = basket.week_moves(conn, date(2026, 12, 7))
    assert (w.first, w.last, w.complete, w.provisional) == ("2026-12-07", "2026-12-11", True, True)
    assert w.bought == pytest.approx(-0.005)
    assert w.sold == pytest.approx(0.02)
    assert w.spy == pytest.approx(0.02)
    assert (w.bought_since, w.sold_since, w.spy_since) == pytest.approx((0.0149, 0.0098, 0.0302))
    assert basket.week_moves(conn, date(2026, 11, 30)) is None              # no session before it
    assert basket.week_moves(conn, date(2026, 12, 14)) is None              # nothing in it yet
    index_fixture(conn, through="2026-12-09", levels=WEEK_LEVELS[:2])
    partial = basket.week_moves(conn, date(2026, 12, 7))
    assert partial.last == "2026-12-07" and not partial.complete
