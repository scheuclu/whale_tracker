"""Congress vs S&P 500, and Insiders vs S&P 500: indexes of the stocks they
bought, and sold.

Not anyone's portfolio. A filing gives a bracket (or, on a Form 4, one
trade), not a position, and says nothing of what the filer already held, so
there is no honest account value to draw. What can be drawn without
inventing anything is a rule:

* every track-record decision (`exclusion IS NULL`: one filer, ticker,
  direction and filing) enters a basket at the close of its t0 and leaves
  `stats.BASKET_HOLD_SESSIONS` trading days later;
* a basket's move on a session is the plain average of its constituents'
  close-to-close moves that session — every decision weighs one, and no
  bracket, midpoint, value or amount enters it (CLAUDE.md, "Track record");
* four baskets: stocks bought and stocks sold, each on the trade clock (t0 =
  first session on or after the trade date: the filer's own timing, known
  only in hindsight) and on the disclosure clock (t0 = first session after
  the filing date: the earliest anyone else could have followed);
* SPY's own closes are the benchmark and the calendar;
* a stock enters only if it closed at $1 or more on its entry session
  (`stats.BASKET_MIN_ENTRY_CLOSE`), and a close more than five times the
  previous one (or under a fifth) is a break in the series, not a move
  (`stats.BASKET_BREAK_RATIO`). Both exist because an equal-weight average
  gives one garbage quote the say of a real company.

Two populations run through the same rule, each in tables of its own and
never one line: members of Congress (`CONGRESS`, reading `track_decisions`,
tables `basket_*`) and corporate insiders (`INSIDERS`, reading
`insider_track_decisions`: the primary reporting owner's Form 4 decisions,
tables `insider_basket_*`). Only the price requests are shared — a symbol's
series does not depend on who traded it — and Congress's are made first.

The sold basket is the stocks themselves, not a short: a line under SPY's
means the stocks fell behind after they were sold.

The trade-clock baskets are revised as filings arrive — a trade filed today
joins on its trade date, weeks back — so their last 45 days (the STOCK Act
deadline; a week for Form 4's two business days) are provisional. The
disclosure-clock baskets are never revised.

Series are never stored (the database is committed on every run). What is
stored is the running sum: `*basket_days` holds, per basket and session,
the sum of the constituents' moves and their count, and `*basket_members`
records how far each decision has been added, so a run only fetches a
ticker whose decision still has sessions to add. A decision that disappears
or changes (a re-parse) is subtracted again from a fresh fetch of its
series. Series are read through `PriceClient.fetch_many`: twenty symbols a
request, because the poll job runs only a few times a day and the insiders
alone keep ~2,200 tickers inside their hold.

The published line, `*basket_levels`, runs through the last session every
constituent has been read to (`published_through`): never a half-updated
day, and when the budget runs out it trails by a session or two rather than
standing still. It never moves backwards: a late filing that reopens an
earlier session keeps the line where it was until that stock is read.
`*basket_model` says what it stands on.

Runs last in the poll run, under `basket.budget_seconds` and the run's soft
deadline, resumably, and never raises into the pipeline
(`pipeline._sync_basket`). `whale basket` is the manual fill.
"""

from __future__ import annotations

import bisect
import logging
import sqlite3
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone

from . import db, stats
from .config import Config
from .prices import PriceClient, PricesBlocked, PricesThrottled, SPARK_MAX_SYMBOLS, final_through

log = logging.getLogger(__name__)

LOOKBACK_DAYS = 10


@dataclass(frozen=True)
class Population:
    """Whose decisions a set of baskets holds, and the tables they live in."""

    name: str        # 'congress' | 'insiders'
    label: str       # for logs and the audit
    decisions: str   # the track-record decisions table it reads
    prefix: str      # its tables' prefix
    provisional_days: int  # trade-clock days that may still gain filings

    @property
    def members(self) -> str:
        return f"{self.prefix}basket_members"

    @property
    def days(self) -> str:
        return f"{self.prefix}basket_days"

    @property
    def levels(self) -> str:
        return f"{self.prefix}basket_levels"

    @property
    def model(self) -> str:
        return f"{self.prefix}basket_model"

    @property
    def state_status(self) -> str:
        return f"{self.prefix}basket_status"

    @property
    def state_complete(self) -> str:
        # The last final session a run finished all its work for; a later run
        # with the same final session and unchanged decisions makes no request.
        return f"{self.prefix}basket_complete_through"


CONGRESS = Population("congress", "Congress vs S&P 500", "track_decisions", "",
                      stats.BASKET_PROVISIONAL_DAYS)
INSIDERS = Population("insiders", "Insiders vs S&P 500", "insider_track_decisions", "insider_",
                      stats.BASKET_INSIDER_PROVISIONAL_DAYS)
POPULATIONS = (CONGRESS, INSIDERS)

# Congress's keys, under the names the audit and earlier code know.
STATE_STATUS = CONGRESS.state_status
STATE_COMPLETE = CONGRESS.state_complete


@dataclass
class PopulationResult:
    status: str = ""
    members: int = 0         # (decision, clock) pairs in the baskets
    added: int = 0           # pairs new this run
    removed: int = 0         # pairs whose decision is gone or changed
    rebuilt: bool = False    # the published line rewritten this run
    through: str | None = None  # the published line's last session


@dataclass
class BasketResult:
    status: str
    tickers_due: int = 0
    requests: int = 0        # price requests made (twenty tickers each)
    fetched: int = 0         # tickers with a series
    errors: int = 0          # tickers without one today; asked again next session
    left: int = 0            # due, but the run stopped first
    populations: dict[str, PopulationResult] = field(default_factory=dict)

    def pop(self, name: str) -> PopulationResult:
        return self.populations.setdefault(name, PopulationResult())

    def summary(self) -> str:
        parts = [f"{name}: {p.members} member(s) ({p.added} new, {p.removed} removed), line "
                 f"{'rebuilt' if p.rebuilt else 'unchanged'} through {p.through or 'none'}"
                 for name, p in self.populations.items()]
        return (f"{self.status} — {self.fetched} of {self.tickers_due} ticker(s) read in "
                f"{self.requests} request(s) ({self.errors} without data, {self.left} left for "
                f"the next run); " + "; ".join(parts))


def _series_name(direction: str, clock: str) -> str:
    return f"{'bought' if direction == 'buy' else 'sold'}_{clock}"


def _wanted(conn: sqlite3.Connection, pop: Population) -> dict[tuple[int, str], tuple[str, str, str]]:
    """(decision id, clock) -> (ticker, direction, t0) for every measured decision."""
    out = {}
    for r in conn.execute(f"SELECT id, ticker, direction, t0_trade, t0_disclosure "
                          f"FROM {pop.decisions} WHERE exclusion IS NULL"):
        for clock in stats.TRACK_CLOCKS:
            t0 = r[f"t0_{clock}"]
            if t0:
                out[(r["id"], clock)] = (r["ticker"], r["direction"], t0)
    return out


def reconcile(conn: sqlite3.Connection, pop: Population = CONGRESS) -> tuple[int, int]:
    """Bring the members in line with the decisions: new pairs are inserted
    with nothing added yet; a pair whose decision is gone or changed is
    marked `stale` (subtracted, then deleted, once its series is read), or
    deleted outright when nothing of it was ever added. Returns (new, stale)."""
    wanted = _wanted(conn, pop)
    have = {(r["decision_id"], r["clock"]): r for r in conn.execute(f"SELECT * FROM {pop.members}")}
    added = removed = 0
    for key, row in have.items():
        if row["stale"]:
            removed += 1
            continue
        if wanted.get(key) == (row["ticker"], row["direction"], row["t0"]):
            continue
        removed += 1
        if row["through"] > row["t0"] and not row["skipped"]:
            conn.execute(f"UPDATE {pop.members} SET stale = 1, checked = NULL "
                         "WHERE decision_id = ? AND clock = ?", key)
        else:
            conn.execute(f"DELETE FROM {pop.members} WHERE decision_id = ? AND clock = ?", key)
    current = {(r["decision_id"], r["clock"]) for r in conn.execute(
        f"SELECT decision_id, clock FROM {pop.members}")}
    for key, (ticker, direction, t0) in wanted.items():
        if key in current:
            continue  # unchanged, or stale and waiting to be subtracted first
        conn.execute(f"INSERT INTO {pop.members} (decision_id, clock, ticker, direction, t0, "
                     "through, stale) VALUES (?,?,?,?,?,?,0)", (*key, ticker, direction, t0, t0))
        added += 1
    return added, removed


def _post(conn, pop: Population, series: str, moves: list[tuple[str, float]], sign: int) -> None:
    for day, move in moves:
        conn.execute(
            f"INSERT INTO {pop.days} (series, date, move_sum, n) VALUES (?,?,?,?) "
            "ON CONFLICT(series, date) DO UPDATE SET move_sum = move_sum + excluded.move_sum, "
            "n = n + excluded.n", (series, day, sign * move, sign))


def sync(conn: sqlite3.Connection, config: Config, *, client: PriceClient | None = None,
         now: datetime | None = None, budget_seconds: float | None = None,
         deadline: float | None = None, clock=time.monotonic,
         populations: tuple[Population, ...] = POPULATIONS) -> BasketResult:
    """Add the sessions each decision is owed, and publish each line through
    the last session every constituent has been read to. `budget_seconds`
    overrides `basket.budget_seconds` (0 = no limit); `deadline` is the
    pipeline's absolute `clock()` cap."""
    settings = config.basket
    if not settings.enabled:
        result = BasketResult("skipped: basket.enabled is false")
        for pop in populations:
            result.pop(pop.name).status = result.status
            db.set_state(conn, pop.state_status, result.status)
        conn.commit()
        return result

    now = now or datetime.now(timezone.utc)
    today = now.date()
    final = final_through(now)
    budget = settings.budget_seconds if budget_seconds is None else budget_seconds
    ends = [d for d in ((clock() + budget) if budget else None, deadline) if d is not None]
    stop_at = min(ends) if ends else None

    result = BasketResult("")
    work: list[tuple[Population, list[sqlite3.Row]]] = []
    for pop in populations:
        added, removed = reconcile(conn, pop)
        conn.commit()
        members = conn.execute(f"SELECT * FROM {pop.members}").fetchall()
        pr = result.pop(pop.name)
        pr.members = sum(1 for m in members if not m["stale"])
        pr.added, pr.removed = added, removed
        pr.through = conn.execute(f"SELECT MAX(date) FROM {pop.levels}").fetchone()[0]
        if not members:
            pr.status = "ok: no measured decisions yet"
        elif not added and not removed and db.get_state(conn, pop.state_complete) == final and pr.through:
            pr.status = "ok: up to date"
        else:
            # Not complete until this run's publication says so: a run that
            # stops early must not leave the next one thinking it is.
            conn.execute("DELETE FROM sync_state WHERE key = ?", (pop.state_complete,))
            work.append((pop, members))
        if pr.status:
            db.set_state(conn, pop.state_status, pr.status)
    conn.commit()
    if not work:
        result.status = "ok: up to date"
        return result

    own_client = client is None
    client = client or PriceClient(config.prices.source)
    try:
        stopped = _advance(conn, client, work, today, final, stop_at, clock, result)
    finally:
        if own_client:
            client.close()
    result.status = stopped or (f"ok: {result.fetched} ticker(s) read in {result.requests} "
                                f"request(s), {result.left} left for the next run")
    for pop, _ in work:
        pr = result.pop(pop.name)
        pr.status = result.status
        db.set_state(conn, pop.state_status, pr.status)
    conn.commit()
    if result.left:
        log.warning("basket: %d ticker(s) left for the next run", result.left)
    return result


def _advance(conn, client, work, today: date, final: str, stop_at, clock,
             result: BasketResult) -> str | None:
    start = min(date.fromisoformat(m["t0"]) for _, members in work for m in members)
    try:
        bars = client.fetch(stats.BENCHMARK_TICKER, start - timedelta(days=LOOKBACK_DAYS), today)
    except PricesThrottled as exc:
        return f"throttled: {exc}"
    except PricesBlocked as exc:
        return f"blocked: {exc}"
    except Exception as exc:
        return f"error: benchmark {stats.BENCHMARK_TICKER}: {exc}"[:300]
    result.requests += 1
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

    # What each ticker owes, to whom, from when, and how urgently:
    # subtractions first, then Congress before insiders, never-added before
    # behind, and the oldest first within each.
    due: dict[str, list[tuple[Population, sqlite3.Row]]] = {}
    needed: dict[str, str] = {}
    rank: dict[str, tuple] = {}
    for p_rank, (pop, members) in enumerate(work):
        for m in members:
            if m["checked"] == calendar[-1]:
                continue  # asked this session already (no series, or a failed request)
            t = target(m)
            if not (m["stale"] or (t is not None and t > m["through"])):
                continue
            ticker = m["ticker"]
            due.setdefault(ticker, []).append((pop, m))
            fresh = m["through"] == m["t0"] or m["skipped"] is None
            need = m["t0"] if (m["stale"] or fresh) else m["through"]
            needed[ticker] = min(need, needed.get(ticker, need))
            key = (0 if m["stale"] else 1, p_rank, 0 if fresh else 1)
            rank[ticker] = min(key, rank.get(ticker, key))
    tickers = sorted(due, key=lambda t: (rank[t], needed[t], t))
    result.tickers_due = len(tickers)

    stopped: str | None = None
    for i in range(0, len(tickers), SPARK_MAX_SYMBOLS):
        if stop_at is not None and clock() >= stop_at:
            result.left = len(tickers) - i
            break
        chunk = tickers[i:i + SPARK_MAX_SYMBOLS]
        first = date.fromisoformat(min(needed[t] for t in chunk)) - timedelta(days=LOOKBACK_DAYS)
        try:
            series = client.fetch_many(chunk, first, today)
        except (PricesThrottled, PricesBlocked) as exc:
            result.left = len(tickers) - i
            stopped = f"{'throttled' if isinstance(exc, PricesThrottled) else 'blocked'}: {exc}"
            break
        except Exception as exc:
            log.warning("basket: %d ticker(s) from %s failed: %s", len(chunk), chunk[0], exc)
            series = {}
        result.requests += 1
        for ticker in chunk:
            closes = {b.date: b.close for b in series.get(ticker, []) if b.date <= final and b.close > 0}
            _apply(conn, ticker, due[ticker], closes, calendar, position, target, result)
        conn.commit()

    # Publish whatever is consistent, stopped or not: a line through the
    # last session every constituent has been read to is never half a day.
    # A decision subtracted for having changed comes back in its new shape
    # first, so the line is never drawn without it.
    for pop, _ in work:
        result.pop(pop.name).added += reconcile(conn, pop)[0]
        _publish(conn, pop, calendar, bench, final, result)
    conn.commit()
    return stopped


def _apply(conn, ticker: str, work, closes: dict[str, float], calendar, position, target,
           result: BasketResult) -> None:
    if not closes:
        # No series this session: ask again after the next one, not every run.
        result.errors += 1
        for pop, m in work:
            conn.execute(f"UPDATE {pop.members} SET checked = ? WHERE decision_id = ? AND clock = ?",
                         (calendar[-1], m["decision_id"], m["clock"]))
        return
    result.fetched += 1
    # A series is read up to its last close. One whose last close is more
    # than a few sessions back has ended (delisted, acquired) and is done; one
    # merely missing the latest session (the spark endpoint skips a session
    # now and then) stays owed it, and holds the line there until it has it.
    last_close = bisect.bisect_right(calendar, max(closes)) - 1
    ended = len(calendar) - 1 - last_close > stats.TRACK_SERIES_END_GRACE
    for pop, m in work:
        key = (m["decision_id"], m["clock"])
        i0 = position.get(m["t0"])
        moves = stats.basket_moves(calendar, closes, i0) if i0 is not None else []
        name = _series_name(m["direction"], m["clock"])
        # Decided once, when the entry close is first seen, and kept: a later
        # split rewrites the adjusted history, and what was added must stay
        # what is subtracted.
        skipped = m["skipped"]
        if skipped is None and i0 is not None:
            entry = stats.basket_entry_close(calendar, closes, i0)
            if entry is not None:
                skipped = int(entry < stats.BASKET_MIN_ENTRY_CLOSE)
        if m["stale"]:
            if not skipped:
                _post(conn, pop, name, [(d, v) for d, v in moves if d <= m["through"]], -1)
            conn.execute(f"DELETE FROM {pop.members} WHERE decision_id = ? AND clock = ?", key)
            continue
        owed = target(m)
        if owed is None:
            continue
        upto = owed if ended else min(owed, calendar[max(last_close, 0)])
        if upto <= m["through"]:
            if skipped != m["skipped"]:
                conn.execute(f"UPDATE {pop.members} SET skipped = ? WHERE decision_id = ? AND clock = ?",
                             (skipped, *key))
            continue
        if not skipped:
            _post(conn, pop, name, [(d, v) for d, v in moves if m["through"] < d <= upto], 1)
        # `checked` only when it is done for this session: a member still
        # owed the latest close is asked again by the next run.
        conn.execute(f"UPDATE {pop.members} SET through = ?, checked = ?, skipped = ? "
                     "WHERE decision_id = ? AND clock = ?",
                     (upto, calendar[-1] if upto == owed else m["checked"], skipped, *key))


def published_through(members, calendar: list[str]) -> str:
    """The last session every constituent has been read to.

    A member still owed sessions holds the line at its `through`; one waiting
    to be subtracted holds it at its t0 (everything it added after that is to
    come off). A member whose ticker had no series this session is not
    waited for: its sessions are added when the source has them."""
    position = {d: i for i, d in enumerate(calendar)}
    last = len(calendar) - 1
    out = calendar[-1]
    for m in members:
        if m["checked"] == calendar[-1]:
            continue
        if m["stale"]:
            out = min(out, m["t0"])
            continue
        i0 = position.get(m["t0"])
        if i0 is None:
            continue
        if calendar[min(i0 + stats.BASKET_HOLD_SESSIONS, last)] > m["through"]:
            out = min(out, m["through"])
    return out


def _publish(conn, pop: Population, calendar: list[str], bench: dict[str, float], final: str,
             result: BasketResult) -> None:
    pr = result.pop(pop.name)
    members = conn.execute(f"SELECT * FROM {pop.members}").fetchall()
    through = published_through(members, calendar)
    old = conn.execute(f"SELECT through FROM {pop.model} WHERE id = 1").fetchone()
    if old is not None and through < old["through"]:
        pr.through = old["through"]  # never backwards: wait for the reopened session
        return
    end = bisect.bisect_right(calendar, through)
    rebuild_levels(conn, pop, calendar[:end], bench)
    pr.rebuilt = True
    pr.through = conn.execute(f"SELECT MAX(date) FROM {pop.levels}").fetchone()[0]
    if through == calendar[-1]:
        db.set_state(conn, pop.state_complete, final)


def rebuild_levels(conn: sqlite3.Connection, pop: Population, calendar: list[str],
                   bench: dict[str, float]) -> None:
    """The published line and its model, wholesale, from the running sums,
    through the calendar's last session."""
    days: dict[str, dict[str, tuple[float, int]]] = {s: {} for s in stats.BASKET_SERIES}
    for r in conn.execute(f"SELECT series, date, move_sum, n FROM {pop.days}"):
        if r["series"] in days:
            days[r["series"]][r["date"]] = (r["move_sum"], r["n"])
    rows = stats.basket_levels(calendar, bench, days)
    conn.execute(f"DELETE FROM {pop.levels}")
    conn.execute(f"DELETE FROM {pop.model}")
    if not rows:
        return
    cols = ["date", "spy"] + list(stats.BASKET_SERIES) + [f"n_{s}" for s in stats.BASKET_SERIES]
    conn.executemany(
        f"INSERT INTO {pop.levels} ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
        [[row[c] for c in cols] for row in rows])
    counts = {s: 0 for s in stats.BASKET_SERIES}
    for r in conn.execute(f"SELECT direction, clock, COUNT(*) AS n FROM {pop.members} "
                          "WHERE stale = 0 AND through > t0 AND skipped = 0 GROUP BY 1, 2"):
        counts[_series_name(r["direction"], r["clock"])] = r["n"]
    through = rows[-1]["date"]
    provisional = (date.fromisoformat(through) - timedelta(days=pop.provisional_days)).isoformat()
    under = conn.execute(f"SELECT COUNT(DISTINCT decision_id) FROM {pop.members} "
                         "WHERE stale = 0 AND skipped = 1").fetchone()[0]
    conn.execute(
        f"INSERT INTO {pop.model} (id, hold_sessions, min_constituents, start_date, through, "
        "provisional_after, decisions_bought, decisions_sold, min_entry_close, "
        "decisions_under_floor, built_at) VALUES (1,?,?,?,?,?,?,?,?,?,?)",
        (stats.BASKET_HOLD_SESSIONS, stats.BASKET_MIN_CONSTITUENTS, rows[0]["date"], through,
         provisional, counts["bought_trade"], counts["sold_trade"],
         stats.BASKET_MIN_ENTRY_CLOSE, under, db.now_iso()))


def reset(conn: sqlite3.Connection, populations: tuple[Population, ...] = POPULATIONS) -> None:
    """Forget everything added, for `whale basket --rebuild` (a rule change:
    the hold, the floor, the inclusion). The next sync starts from the
    decisions again."""
    for pop in populations:
        for table in (pop.days, pop.members, pop.levels, pop.model):
            conn.execute(f"DELETE FROM {table}")
        conn.execute("DELETE FROM sync_state WHERE key = ?", (pop.state_complete,))
    conn.commit()


# --- one week of the line (the weekly X post, the Telegram digest) --------------------


@dataclass(frozen=True)
class WeekMoves:
    """How each trade-clock line moved over one week's sessions, as stored.

    A move is level(last session of the week) / level(last session before
    it) − 1, a fraction; `*_since` is level / 100 − 1 since the line's start.
    The same arithmetic as `weekMoves` in web/lib/basket.ts (the weekly
    recap page), tested on the same figures. Stocks' moves, never returns.
    """

    monday: str
    first: str          # the week's first session on the line
    last: str           # the week's last session on the line
    complete: bool      # the line reaches the week's Friday (or past it)
    provisional: bool   # the week is inside the trade clock's provisional window
    bought: float
    sold: float
    spy: float
    start_date: str
    bought_since: float
    sold_since: float
    spy_since: float


def week_moves(conn: sqlite3.Connection, monday: date, pop: Population = CONGRESS) -> WeekMoves | None:
    """The trade-clock lines over the week starting `monday`, or None when the
    line has no session in it or none before it."""
    model = conn.execute(f"SELECT * FROM {pop.model} WHERE id = 1").fetchone()
    if model is None:
        return None
    lo, hi = monday.isoformat(), (monday + timedelta(days=6)).isoformat()
    end = conn.execute(f"SELECT * FROM {pop.levels} WHERE date BETWEEN ? AND ? ORDER BY date DESC LIMIT 1",
                       (lo, hi)).fetchone()
    prev = conn.execute(f"SELECT * FROM {pop.levels} WHERE date < ? ORDER BY date DESC LIMIT 1",
                        (lo,)).fetchone()
    if end is None or prev is None:
        return None
    first = conn.execute(f"SELECT MIN(date) FROM {pop.levels} WHERE date BETWEEN ? AND ?",
                         (lo, hi)).fetchone()[0]
    base = stats.BASKET_BASE
    return WeekMoves(
        monday=lo, first=first, last=end["date"],
        complete=model["through"] >= (monday + timedelta(days=4)).isoformat(),
        provisional=end["date"] > model["provisional_after"],
        bought=end["bought_trade"] / prev["bought_trade"] - 1,
        sold=end["sold_trade"] / prev["sold_trade"] - 1,
        spy=end["spy"] / prev["spy"] - 1,
        start_date=model["start_date"],
        bought_since=end["bought_trade"] / base - 1,
        sold_since=end["sold_trade"] / base - 1,
        spy_since=end["spy"] / base - 1,
    )

