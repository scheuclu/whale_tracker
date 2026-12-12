"""Congress vs S&P 500: an index of the stocks members bought and sold.

Every track-record decision enters a basket at the close of its t0 and is
held 90 trading days; a basket moves by the plain average of its
constituents' close-to-close moves. No bracket enters it. The step keeps
running sums, adds only the sessions each decision is still owed, subtracts a
decision that disappears, and rebuilds the published line only when nothing
is left to add.
"""

import pytest

from whale import basket, db, pipeline, stats, track
from whale.config import BasketSettings, ConfigError, load_config
from whale.prices import PricesThrottled
from tests.test_track_record import CAL, DOWN, SPY, UP, FakeClient, _config, _filing, _now, _rows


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


def _fill(conn, day, **kw):
    client = FakeClient({"SPY": SPY, "UP": UP, "DOWN": DOWN})
    track.sync(conn, _config(), client=client, now=_now(day))
    client.calls.clear()
    return basket.sync(conn, _config(), client=client, now=_now(day), **kw), client


def _levels(conn):
    return {r["date"]: r for r in conn.execute("SELECT * FROM basket_levels")}


def test_the_baskets_follow_their_stocks_from_each_clocks_start(conn):
    _market(conn)
    result, _ = _fill(conn, "2026-04-30")
    assert result.status.startswith("ok") and result.rebuilt, result.status
    assert result.members == 4                           # two decisions, two clocks
    levels = _levels(conn)
    # The line starts where all four baskets hold something: the session
    # after the later disclosure clock's t0 (filed 03-12 -> t0 03-13).
    start = CAL[CAL.index("2026-03-13") + 1]
    assert min(levels) == start and max(levels) == "2026-04-30"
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


def test_the_line_waits_until_nothing_is_left_to_add(conn):
    _market(conn)
    ticks = iter(range(1000))
    result, client = _fill(conn, "2026-04-30", budget_seconds=1.5, clock=lambda: next(ticks))
    assert result.left == 1 and not result.rebuilt
    assert _levels(conn) == {}
    result, _ = _fill(conn, "2026-04-30")
    assert result.left == 0 and result.rebuilt and _levels(conn)


def test_a_decision_that_disappears_is_subtracted_again(conn):
    a, _ = _market(conn)
    extra = _filing(conn, "3", "2026-03-12", name="Ann Poe")
    _rows(conn, extra, [{"ticker": "DOWN", "tx_date": "2026-03-02"}])     # a second buy
    _fill(conn, "2026-04-30")
    mixed = _levels(conn)["2026-04-30"]["bought_trade"]
    conn.execute("DELETE FROM filings WHERE id = ?", (extra,))
    conn.commit()
    result, _ = _fill(conn, "2026-04-30")
    assert result.removed == 2 and result.rebuilt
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
    client = FakeClient({"SPY": SPY, "UP": UP, "DOWN": DOWN, "MICR": micr})
    track.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    result = basket.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    assert result.rebuilt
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
    client = FakeClient({"SPY": SPY, "UP": UP, "DOWN": DOWN})
    track.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    gone = FakeClient({"SPY": SPY, "UP": UP})
    result = basket.sync(conn, _config(), client=gone, now=_now("2026-04-30"))
    assert result.errors == 1 and result.rebuilt
    gone.calls.clear()
    conn.execute("DELETE FROM sync_state WHERE key = ?", (basket.STATE_COMPLETE,))
    basket.sync(conn, _config(), client=gone, now=_now("2026-04-30"))
    assert "DOWN" not in gone.calls


def test_a_throttle_stops_the_step_and_keeps_what_was_published(conn):
    _market(conn)
    _fill(conn, "2026-04-29")
    client = FakeClient({"SPY": SPY, "UP": UP, "DOWN": DOWN}, fail={"DOWN": PricesThrottled("429")})
    track_client = FakeClient({"SPY": SPY, "UP": UP, "DOWN": DOWN})
    track.sync(conn, _config(), client=track_client, now=_now("2026-04-30"))
    result = basket.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    assert result.status.startswith("throttled") and not result.rebuilt
    assert max(_levels(conn)) == "2026-04-29"
    assert db.get_state(conn, basket.STATE_STATUS).startswith("throttled")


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
    assert db.get_state(conn, basket.STATE_STATUS).startswith("skipped")

    def boom(*a, **k):
        raise RuntimeError("no")
    monkeypatch.setattr(basket, "sync", boom)
    pipeline._sync_basket(conn, _config())
    assert db.get_state(conn, basket.STATE_STATUS) == "error: no"


def test_config_rejects_a_typo(tmp_path):
    path = tmp_path / "config.yaml"
    path.write_text("basket:\n  budget: 5\n")
    with pytest.raises(ConfigError, match="unknown key"):
        load_config(path)


# --- audit ------------------------------------------------------------------------


def test_the_audit_reports_the_line_and_warns_only_when_it_falls_behind(conn):
    from datetime import date

    from whale import audit

    assert audit.check_basket(conn, date(2026, 5, 1)) == []          # nothing measured
    _market(conn)
    client = FakeClient({"SPY": SPY, "UP": UP, "DOWN": DOWN})
    track.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    ticks = iter(range(1000))
    basket.sync(conn, _config(), client=client, now=_now("2026-04-30"),
                budget_seconds=1.5, clock=lambda: next(ticks))
    filling = audit.check_basket(conn, date(2026, 5, 1))
    assert [(f.severity, f.code) for f in filling] == [(audit.INFO, "basket_coverage")]
    assert "first fill" in filling[0].title

    basket.sync(conn, _config(), client=client, now=_now("2026-04-30"))
    fresh = audit.check_basket(conn, date(2026, 5, 1))
    assert [(f.severity, f.code) for f in fresh] == [(audit.INFO, "basket_coverage")]
    late = audit.check_basket(conn, date(2026, 5, 20))
    assert [(f.severity, f.code) for f in late] == [(audit.INFO, "basket_coverage"),
                                                    (audit.WARN, "basket_stale")]
