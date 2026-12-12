"""Congress vs S&P 500: an index of the stocks members bought, and sold.

Not anyone's portfolio. A filing gives a bracket, not a position, and says
nothing of what a member already held, so there is no honest account value to
draw. What can be drawn without inventing anything is a rule:

* every track-record decision (`track_decisions`, `exclusion IS NULL`: one
  member, ticker, direction and filing) enters a basket at the close of its
  t0 and leaves `stats.BASKET_HOLD_SESSIONS` trading days later;
* a basket's move on a session is the plain average of its constituents'
  close-to-close moves that session — every decision weighs one, and no
  bracket, midpoint or amount enters it (CLAUDE.md, "Track record");
* four baskets: stocks bought and stocks sold, each on the trade clock (t0 =
  first session on or after the trade date: the member's own timing, known
  only in hindsight) and on the disclosure clock (t0 = first session after
  the filing date: the earliest anyone else could have followed);
* SPY's own closes are the benchmark and the calendar;
* a stock enters only if it closed at $1 or more on its entry session
  (`stats.BASKET_MIN_ENTRY_CLOSE`), and a close more than five times the
  previous one (or under a fifth) is a break in the series, not a move
  (`stats.BASKET_BREAK_RATIO`). Both exist because an equal-weight average
  gives one garbage quote the say of a real company.

The sold basket is the stocks themselves, not a short: a line under SPY's
means the stocks fell behind after members sold them.

The trade-clock baskets are revised as filings arrive — a trade filed today
joins on its trade date, weeks back — so their last 45 days (the STOCK Act
deadline) are provisional. The disclosure-clock baskets are never revised.

Series are never stored (the database is committed on every run). What is
stored is the running sum: `basket_days` holds, per basket and session, the
sum of the constituents' moves and their count, and `basket_members` records
how far each decision has been added, so a run only fetches a ticker whose
decision still has sessions to add. A decision that disappears or changes
(a re-parse) is subtracted again from a fresh fetch of its series. The
published line, `basket_levels`, is rebuilt only when nothing is left to add,
so it never shows a half-updated day. `basket_model` says what it stands on.

Runs last in the poll run, under `basket.budget_seconds` and the run's soft
deadline, resumably, and never raises into the pipeline
(`pipeline._sync_basket`). `whale basket` is the manual fill.
"""

from __future__ import annotations

import logging
import sqlite3
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone

from . import db, stats
from .config import Config
from .prices import PriceClient, PricesBlocked, PricesThrottled, final_through

log = logging.getLogger(__name__)

STATE_STATUS = "basket_status"
# The last final session a run finished all its work for; a later run with
# the same final session and an unchanged set of decisions makes no request.
STATE_COMPLETE = "basket_complete_through"

LOOKBACK_DAYS = 10


@dataclass
class BasketResult:
    status: str
    members: int = 0        # (decision, clock) pairs in the baskets
    added: int = 0          # pairs new this run
    removed: int = 0        # pairs whose decision is gone or changed
    tickers_due: int = 0
    fetched: int = 0
    errors: int = 0         # fetch failed or returned nothing; asked again tomorrow
    left: int = 0           # due, but the run stopped first
    rebuilt: bool = False   # basket_levels rewritten this run

    def summary(self) -> str:
        return (f"{self.status} — {self.members} basket member(s) ({self.added} new, "
                f"{self.removed} removed); {self.fetched} of {self.tickers_due} ticker(s) "
                f"fetched ({self.errors} without data, {self.left} left for the next run); "
                f"levels {'rebuilt' if self.rebuilt else 'unchanged'}")


def _series_name(direction: str, clock: str) -> str:
    return f"{'bought' if direction == 'buy' else 'sold'}_{clock}"


def _wanted(conn: sqlite3.Connection) -> dict[tuple[int, str], tuple[str, str, str]]:
    """(decision id, clock) -> (ticker, direction, t0) for every measured decision."""
    out = {}
    for r in conn.execute("SELECT id, ticker, direction, t0_trade, t0_disclosure "
                          "FROM track_decisions WHERE exclusion IS NULL"):
        for clock in stats.TRACK_CLOCKS:
            t0 = r[f"t0_{clock}"]
            if t0:
                out[(r["id"], clock)] = (r["ticker"], r["direction"], t0)
    return out


def reconcile(conn: sqlite3.Connection) -> tuple[int, int]:
    """Bring `basket_members` in line with the decisions: new pairs are
    inserted with nothing added yet; a pair whose decision is gone or changed
    is marked `stale` (subtracted, then deleted, once its series is read), or
    deleted outright when nothing of it was ever added. Returns (new, stale)."""
    wanted = _wanted(conn)
    have = {(r["decision_id"], r["clock"]): r for r in conn.execute("SELECT * FROM basket_members")}
    added = removed = 0
    for key, row in have.items():
        if row["stale"]:
            removed += 1
            continue
        if wanted.get(key) == (row["ticker"], row["direction"], row["t0"]):
            continue
        removed += 1
        if row["through"] > row["t0"]:
            conn.execute("UPDATE basket_members SET stale = 1, checked = NULL "
                         "WHERE decision_id = ? AND clock = ?", key)
        else:
            conn.execute("DELETE FROM basket_members WHERE decision_id = ? AND clock = ?", key)
    current = {(r["decision_id"], r["clock"]) for r in conn.execute(
        "SELECT decision_id, clock FROM basket_members")}
    for key, (ticker, direction, t0) in wanted.items():
        if key in current:
            continue  # unchanged, or stale and waiting to be subtracted first
        conn.execute("INSERT INTO basket_members (decision_id, clock, ticker, direction, t0, "
                     "through, stale) VALUES (?,?,?,?,?,?,0)", (*key, ticker, direction, t0, t0))
        added += 1
    return added, removed


def _post(conn, series: str, moves: list[tuple[str, float]], sign: int) -> None:
    for day, move in moves:
        conn.execute(
            "INSERT INTO basket_days (series, date, move_sum, n) VALUES (?,?,?,?) "
            "ON CONFLICT(series, date) DO UPDATE SET move_sum = move_sum + excluded.move_sum, "
            "n = n + excluded.n", (series, day, sign * move, sign))


def sync(conn: sqlite3.Connection, config: Config, *, client: PriceClient | None = None,
         now: datetime | None = None, budget_seconds: float | None = None,
         deadline: float | None = None, clock=time.monotonic) -> BasketResult:
    """Add the sessions each decision is owed, and rebuild the line when
    nothing is left. `budget_seconds` overrides `basket.budget_seconds`
    (0 = no limit); `deadline` is the pipeline's absolute `clock()` cap."""
    settings = config.basket
    if not settings.enabled:
        result = BasketResult("skipped: basket.enabled is false")
        db.set_state(conn, STATE_STATUS, result.status)
        conn.commit()
        return result

    now = now or datetime.now(timezone.utc)
    today = now.date()
    final = final_through(now)
    budget = settings.budget_seconds if budget_seconds is None else budget_seconds
    ends = [d for d in ((clock() + budget) if budget else None, deadline) if d is not None]
    stop_at = min(ends) if ends else None

    added, removed = reconcile(conn)
    conn.commit()
    members = conn.execute("SELECT * FROM basket_members").fetchall()
    result = BasketResult("", members=sum(1 for m in members if not m["stale"]),
                          added=added, removed=removed)
    have_levels = conn.execute("SELECT COUNT(*) FROM basket_levels").fetchone()[0] > 0
    if not members:
        result.status = "ok: no measured decisions yet"
    elif (not added and not removed and db.get_state(conn, STATE_COMPLETE) == final
          and have_levels):
        result.status = "ok: up to date"
    if result.status:
        db.set_state(conn, STATE_STATUS, result.status)
        conn.commit()
        return result

    own_client = client is None
    client = client or PriceClient(config.prices.source)
    try:
        stopped = _advance(conn, client, members, today, final, stop_at, clock, result)
    finally:
        if own_client:
            client.close()
    if stopped:
        result.status = stopped
    else:
        result.status = (f"ok: {result.fetched} ticker(s) fetched, {result.left} left for "
                         "the next run")
    db.set_state(conn, STATE_STATUS, result.status)
    conn.commit()
    if result.left:
        log.warning("basket: %d ticker(s) left for the next run", result.left)
    return result


def _advance(conn, client, members, today: date, final: str, stop_at, clock,
             result: BasketResult) -> str | None:
    start = min(date.fromisoformat(m["t0"]) for m in members) - timedelta(days=LOOKBACK_DAYS)
    try:
        bars = client.fetch(stats.BENCHMARK_TICKER, start, today)
    except PricesThrottled as exc:
        return f"throttled: {exc}"
    except PricesBlocked as exc:
        return f"blocked: {exc}"
    except Exception as exc:
        return f"error: benchmark {stats.BENCHMARK_TICKER}: {exc}"[:300]
    bench = {b.date: b.close for b in bars if b.date <= final and b.close > 0}
    calendar = sorted(bench)
    if not calendar:
        return f"error: no {stats.BENCHMARK_TICKER} closes from the source"
    position = {d: i for i, d in enumerate(calendar)}
    last = len(calendar) - 1

    def target(m) -> str | None:
        """The session this member is owed through: the end of its hold, or
        the calendar's end. None when its t0 is not on the calendar."""
        i0 = position.get(m["t0"])
        return None if i0 is None else calendar[min(i0 + stats.BASKET_HOLD_SESSIONS, last)]

    due: dict[str, list] = {}
    for m in members:
        if m["checked"] == calendar[-1]:
            continue  # asked today already (no series, or a failed request)
        if m["stale"] or ((t := target(m)) is not None and t > m["through"]):
            due.setdefault(m["ticker"], []).append(m)

    def order(ticker: str):
        work = due[ticker]
        return (not any(m["stale"] for m in work),            # subtractions first
                not any(m["through"] == m["t0"] for m in work),  # then never-added
                min(m["through"] for m in work), ticker)        # then longest behind

    tickers = sorted(due, key=order)
    result.tickers_due = len(tickers)
    stopped: str | None = None
    for index, ticker in enumerate(tickers):
        if stop_at is not None and clock() >= stop_at:
            result.left = len(tickers) - index
            break
        work = due[ticker]
        first = date.fromisoformat(min(m["t0"] for m in work)) - timedelta(days=LOOKBACK_DAYS)
        try:
            series = client.fetch(ticker, first, today)
        except (PricesThrottled, PricesBlocked) as exc:
            result.left = len(tickers) - index
            kind = "throttled" if isinstance(exc, PricesThrottled) else "blocked"
            stopped = f"{kind}: {exc}"
            break
        except Exception as exc:
            log.warning("basket: %s failed: %s", ticker, exc)
            series = None
        closes = {b.date: b.close for b in (series or []) if b.date <= final and b.close > 0}
        if not closes:
            # No series today: ask again after the next session, not every run.
            result.errors += 1
            conn.execute("UPDATE basket_members SET checked = ? WHERE ticker = ? AND "
                         "(stale = 1 OR through < ?)", (calendar[-1], ticker, calendar[-1]))
            conn.commit()
            continue
        result.fetched += 1
        for m in work:
            key = (m["decision_id"], m["clock"])
            i0 = position.get(m["t0"])
            moves = stats.basket_moves(calendar, closes, i0) if i0 is not None else []
            name = _series_name(m["direction"], m["clock"])
            # Decided once, when the entry close is first seen, and kept: a
            # later split rewrites the adjusted history, and what was added
            # must stay what is subtracted.
            skipped = m["skipped"]
            if skipped is None and i0 is not None:
                entry = stats.basket_entry_close(calendar, closes, i0)
                if entry is not None:
                    skipped = int(entry < stats.BASKET_MIN_ENTRY_CLOSE)
            if m["stale"]:
                if not skipped:
                    _post(conn, name, [(d, v) for d, v in moves if d <= m["through"]], -1)
                conn.execute("DELETE FROM basket_members WHERE decision_id = ? AND clock = ?", key)
                continue
            upto = target(m)
            if not skipped:
                _post(conn, name, [(d, v) for d, v in moves if m["through"] < d <= upto], 1)
            conn.execute("UPDATE basket_members SET through = ?, checked = ?, skipped = ? "
                         "WHERE decision_id = ? AND clock = ?", (upto, calendar[-1], skipped, *key))
        conn.commit()

    if stopped or result.left:
        return stopped
    # A subtracted pair's decision may have come back in a new shape (a
    # changed t0): it is inserted by the next run's reconcile, so the line
    # waits for that run rather than being drawn without it.
    added, _ = reconcile(conn)
    conn.commit()
    if added:
        result.added += added
        result.left = added
        return None
    rebuild_levels(conn, calendar, bench)
    result.rebuilt = True
    db.set_state(conn, STATE_COMPLETE, final)
    return None


def rebuild_levels(conn: sqlite3.Connection, calendar: list[str], bench: dict[str, float]) -> None:
    """`basket_levels` and `basket_model`, wholesale, from the running sums."""
    days: dict[str, dict[str, tuple[float, int]]] = {s: {} for s in stats.BASKET_SERIES}
    for r in conn.execute("SELECT series, date, move_sum, n FROM basket_days"):
        if r["series"] in days:
            days[r["series"]][r["date"]] = (r["move_sum"], r["n"])
    rows = stats.basket_levels(calendar, bench, days)
    conn.execute("DELETE FROM basket_levels")
    conn.execute("DELETE FROM basket_model")
    if not rows:
        return
    cols = ["date", "spy"] + list(stats.BASKET_SERIES) + [f"n_{s}" for s in stats.BASKET_SERIES]
    conn.executemany(
        f"INSERT INTO basket_levels ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
        [[row[c] for c in cols] for row in rows])
    counts = {s: 0 for s in stats.BASKET_SERIES}
    for r in conn.execute("SELECT direction, clock, COUNT(*) AS n FROM basket_members "
                          "WHERE stale = 0 AND through > t0 AND skipped = 0 GROUP BY 1, 2"):
        counts[_series_name(r["direction"], r["clock"])] = r["n"]
    through = rows[-1]["date"]
    provisional = (date.fromisoformat(through)
                   - timedelta(days=stats.BASKET_PROVISIONAL_DAYS)).isoformat()
    under = conn.execute("SELECT COUNT(DISTINCT decision_id) FROM basket_members "
                         "WHERE stale = 0 AND skipped = 1").fetchone()[0]
    conn.execute(
        "INSERT INTO basket_model (id, hold_sessions, min_constituents, start_date, through, "
        "provisional_after, decisions_bought, decisions_sold, min_entry_close, "
        "decisions_under_floor, built_at) VALUES (1,?,?,?,?,?,?,?,?,?,?)",
        (stats.BASKET_HOLD_SESSIONS, stats.BASKET_MIN_CONSTITUENTS, rows[0]["date"], through,
         provisional, counts["bought_trade"], counts["sold_trade"],
         stats.BASKET_MIN_ENTRY_CLOSE, under, db.now_iso()))


def reset(conn: sqlite3.Connection) -> None:
    """Forget everything added, for `whale basket --rebuild` (a rule change:
    the hold, the inclusion). The next sync starts from the decisions again."""
    for table in ("basket_days", "basket_members", "basket_levels", "basket_model"):
        conn.execute(f"DELETE FROM {table}")
    conn.execute("DELETE FROM sync_state WHERE key = ?", (STATE_COMPLETE,))
    conn.commit()
