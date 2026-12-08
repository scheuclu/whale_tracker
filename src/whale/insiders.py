"""SEC Form 4 ingestion: discover, fetch, filter, store.

Roughly 420 Form 4s are filed every business day and most are compensation
plumbing — option exercises, tax withholding, grants, gifts. The database is
committed to git every three hours, so this step keeps only filings whose
open-market purchases or sales reach the configured floor in one direction,
and stores only those rows. Rejected filings are not recorded; the cursor is
what stops them being re-examined.

The cursor is a watermark. Filings are processed oldest → newest and the
cursor is written after every one, kept or rejected, so a run that stops
part-way (throttled, network error, out of time) has finished everything at
or below the cursor and touched nothing above it; the next tick continues.
If the feed has forgotten more than it remembers — an outage longer than
about two business days — the run records a gap, and the poll runs that
follow repair it from the daily index (`repair_gap`), a time budget at a
time, once the live feed has been read.

A kept filing enters as `parsed` only when alert rules exist and it is recent
enough to be worth interrupting for; otherwise it enters as `backfilled`,
which is history for the dashboard and never announced. That gate is what
stops a first run — or a long backfill — replaying days of filings into
Telegram.

History from before the live feed's first day is a separate walk
(`load_history`): newest day first, so what is loaded is always one
unbroken span ending where the live record begins, resumable from its own
state key, stored as history whatever its date, and stopped by a ceiling
on the database file's size as well as by time.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import statistics
import time
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date, timedelta

import httpx

from . import db, edgar, form4, house, stats
from .config import Config
from .edgar import EdgarClient, EdgarThrottled, FilingRef
from .form4 import Form4, SecHeader, Transaction

log = logging.getLogger(__name__)

# Leaves room in the 20-minute job for the House steps and a gap repair
# (`repair_gap`, budgeted by `insiders.gap_repair_budget_seconds`).
SYNC_BUDGET_SECONDS = 420
BACKFILL_BUDGET_SECONDS = 480

STATE_CURSOR = "edgar_cursor"
STATE_STATUS = "edgar_status"
STATE_SKIPPED = "edgar_skipped"
STATE_GAP = "edgar_gap"
STATE_BACKFILL_THROUGH = "edgar_backfill_through"
# The oldest day `load_history` has walked to the end; everything from it to
# the live feed's first day is loaded.
STATE_HISTORY_FROM = "edgar_history_from"

# A history load runs in its own dispatch job (insider-history.yml, timeout
# 60 minutes): 45 minutes of walking, measured at ~0.15 s a request on the
# runner, is about 18,000 requests — 15 to 35 business days of history at
# the 500 to 1,200 Form 4s a day seen in early December 2026.
HISTORY_BUDGET_SECONDS = 2700
# Stop before the committed file grows past this. GitHub refuses a push with
# a file over 100 MB, and the dashboard reads the file through the contents
# API, which serves at most 100 MB; a kept filing costs ~2.6 KB and the file
# grows ~10 MB a month on its own, so the headroom left is the real budget.
HISTORY_MAX_DB_MB = 65

# History: stored for the dashboard, never announced.
HISTORY_STATUS = "backfilled"
# Owed a notification. `notify_insiders` decides whether a rule wants it.
PENDING_STATUS = "parsed"


@dataclass
class SyncResult:
    seen: int = 0
    stored: int = 0
    skipped: Counter = field(default_factory=Counter)
    cursor: str | None = None
    aborted: str | None = None

    def summary(self) -> str:
        skipped = ", ".join(f"{k} {v}" for k, v in sorted(self.skipped.items())) or "none"
        text = f"{self.stored} stored / {self.seen} seen; skipped: {skipped}"
        if self.aborted:
            text += f"; stopped early ({self.aborted})"
        return text


# --- live sync ---------------------------------------------------------------


def sync(conn: sqlite3.Connection, config: Config, client: EdgarClient | None = None,
         today: date | None = None, budget_seconds: float = SYNC_BUDGET_SECONDS,
         clock=time.monotonic) -> SyncResult:
    """Pull everything the feed has published since the cursor. Never raises
    for the failures it knows about; `pipeline` guards the rest."""
    result = SyncResult()
    if not config.insiders.enabled:
        return result
    if not config.insiders_configured:
        log.warning("%s not set; skipping insider sync", edgar.USER_AGENT_ENV)
        _set_status(conn, f"skipped: {edgar.USER_AGENT_ENV} not set")
        return result
    if "@" not in (config.edgar_user_agent or ""):
        log.warning("%s carries no contact e-mail; SEC may refuse the traffic",
                    edgar.USER_AGENT_ENV)

    own_client = client is None
    client = client or EdgarClient(config.edgar_user_agent)
    started = clock()
    cursor = db.get_state(conn, STATE_CURSOR)
    result.cursor = cursor
    try:
        try:
            refs, reached, amendments = _discover_feed(client, cursor)
        except Exception as exc:
            log.warning("EDGAR feed discovery failed: %s", exc)
            result.aborted = _abort_reason(exc)
            _set_status(conn, result.aborted)
            return result
        result.skipped["amendments"] = amendments
        result.seen = len(refs)
        known = db.known_accessions(conn, [r.accession for r in refs])

        for ref in refs:
            if clock() - started > budget_seconds:
                result.aborted = "budget"
                break
            if ref.accession in known:
                outcome = "known"
            else:
                try:
                    outcome = process_filing(conn, config, client, ref, source="feed",
                                             today=today)
                except (EdgarThrottled, httpx.HTTPError) as exc:
                    # Transient: stop here, cursor stays at the last success.
                    result.aborted = _abort_reason(exc)
                    break
                except Exception:
                    # One malformed filing must not wedge the cursor forever.
                    log.exception("insider filing %s failed", ref.accession)
                    outcome = "error"
            _tally(result, outcome)
            result.cursor = ref.updated_utc
            db.set_state(conn, STATE_CURSOR, ref.updated_utc)
            conn.commit()

        _finish_sync(conn, result, reached, cursor, today)
    finally:
        if own_client:
            client.close()
    return result


def _discover_feed(client: EdgarClient, cursor: str | None) -> tuple[list[FilingRef], bool, int]:
    """Page newest-first until the cursor is reached or the feed runs out.

    Returns refs oldest → newest, whether the cursor was reached (a first run
    counts as reached), and how many amendments were skipped.
    """
    entries = []
    amendments: set[str] = set()
    reached = cursor is None
    start = 0
    while start < edgar.FEED_CAP:
        page = edgar.fetch_feed_page(client, start)
        stop = False
        for e in page:
            if cursor and e.updated_utc <= cursor:
                # Seeing the cursor's own second proves continuity; entries at
                # exactly that second are still re-examined (strict < stops).
                reached = True
                if e.updated_utc < cursor:
                    stop = True
                    break
            if e.form_type != "4":
                if e.form_type == "4/A":
                    amendments.add(e.accession)
                continue
            entries.append(e)
        if stop or len(page) < edgar.FEED_PAGE:
            break
        start += edgar.FEED_PAGE
    refs = edgar.group_feed(entries)
    refs.sort(key=lambda r: (r.updated_utc or "", r.accession))
    return refs, reached, len(amendments)


def _finish_sync(conn: sqlite3.Connection, result: SyncResult, reached: bool,
                 previous_cursor: str | None, today: date | None) -> None:
    db.set_state(conn, STATE_SKIPPED, json.dumps(dict(result.skipped), sort_keys=True))
    if result.aborted and result.aborted != "budget":
        status = result.aborted
    elif not reached:
        start = (previous_cursor or "")[:10]
        end = (today or date.today()).isoformat()
        db.set_state(conn, STATE_GAP, f"{start}..{end}")
        status = (f"gap: feed ran out before reaching the cursor ({previous_cursor}); "
                  f"run `python -m whale backfill-insiders --from {start} --to {end}`")
        log.warning(status)
    else:
        status = f"ok: {result.stored} stored / {result.seen} seen"
        if result.aborted == "budget":
            status += " (out of time; continuing next run)"
    db.set_state(conn, STATE_STATUS, status)
    conn.commit()


# --- one filing --------------------------------------------------------------


def ingest_status(config: Config, filing_date: str | None,
                  today: date | None = None) -> str:
    """Whether a newly stored filing is owed a notification.

    With no rules configured nothing would ever read `parsed`, and a filing
    already older than the age gate is history — both land as history so a
    first run cannot replay days of filings into Telegram.
    """
    if not config.insiders.alerting:
        return HISTORY_STATUS
    recent = house.is_recent(filing_date, config.insiders.max_filing_age_days, today)
    return PENDING_STATUS if recent else HISTORY_STATUS


def process_filing(conn: sqlite3.Connection, config: Config, client: EdgarClient,
                   ref: FilingRef, source: str, status: str | None = None,
                   today: date | None = None) -> str:
    """Fetch, parse, filter and maybe store one filing. Returns the outcome:
    stored | below_floor | no_price | no_open_market | other_form | not_found | parse_failed."""
    text = edgar.fetch_submission(client, ref)
    if text is None:
        return "not_found"
    header, xml = form4.parse_submission(text)
    if header.form_type and header.form_type != "4":
        return "other_form"
    if xml is None:
        _store_failed(conn, header, ref, source, "no ownership XML in submission")
        return "parse_failed"
    try:
        doc = form4.parse_form4(xml)
    except Exception as exc:
        _store_failed(conn, header, ref, source, f"parse error: {exc}")
        return "parse_failed"

    rows = form4.open_market(doc.transactions)
    if not rows:
        return "no_open_market"
    if form4.keep_reason(doc, config.insiders.min_trade_cents) is None:
        # An unknown value cannot clear a value floor; say which it was.
        return "no_price" if all(t.value_cents is None for t in rows) else "below_floor"

    if status is None:
        status = ingest_status(config, header.filed_date or ref.filed_date, today)
    store_filing(conn, header, doc, ref, source, status)
    return "stored"


def store_filing(conn: sqlite3.Connection, header: SecHeader, doc: Form4, ref: FilingRef,
                 source: str, status: str) -> int:
    """Filing, owners and open-market rows — all or nothing."""
    accession = header.accession or ref.accession
    filing_date = header.filed_date or ref.filed_date
    if not filing_date:
        raise ValueError(f"{accession}: no filing date in header or feed")
    try:
        filing_id = db.insert_insider_filing(
            conn,
            accession=accession,
            form_type=header.form_type or ref.form_type,
            issuer_cik=doc.issuer_cik,
            issuer_name=doc.issuer_name,
            ticker=doc.ticker,
            ticker_as_filed=doc.ticker_as_filed,
            period_of_report=doc.period_of_report or header.period_of_report,
            filing_date=filing_date,
            accepted_at=header.accepted_at,
            aff_10b5_one=None if doc.aff_10b5_one is None else int(doc.aff_10b5_one),
            source=source,
            source_url=ref.index_url,
            status=status,
            remarks=doc.remarks,
        )
        if filing_id is None:
            # Already known (a re-parse after a fix): keep the row, refresh
            # its children and status.
            filing_id = db.insider_filing_id(conn, accession)
            db.set_insider_status(conn, filing_id, status, None)
        for owner in doc.owners:
            db.upsert_insider(conn, owner.cik, owner.name)
        db.replace_insider_owners(conn, filing_id, [_owner_row(o) for o in doc.owners])
        # The issuer's price history is the yardstick for an implausible
        # value; this filing's own rows are not part of it.
        reference = stats.issuer_reference_price(conn, doc.issuer_cik, exclude_filing_id=filing_id)
        rows = [_tx_row(t, filing_date, reference) for t in form4.open_market(doc.transactions)]
        flag_mistyped_prices(conn, rows, ticker=doc.ticker, issuer_cik=doc.issuer_cik,
                             filing_id=filing_id, filing_date=filing_date)
        db.replace_insider_transactions(conn, filing_id, rows)
    except Exception:
        conn.rollback()
        raise
    return filing_id


def _store_failed(conn: sqlite3.Connection, header: SecHeader, ref: FilingRef,
                  source: str, error: str) -> None:
    """Keep an unreadable filing visible and re-parseable, with no children."""
    filing_date = header.filed_date or ref.filed_date or (ref.updated_utc or "")[:10] or None
    if not filing_date:
        raise ValueError(f"{ref.accession}: cannot record a failure without a filing date")
    accession = header.accession or ref.accession
    filing_id = db.insert_insider_filing(
        conn, accession=accession, form_type=header.form_type or ref.form_type,
        issuer_cik=header.issuer_cik, issuer_name=header.issuer_name,
        filing_date=filing_date, accepted_at=header.accepted_at, source=source,
        source_url=ref.index_url, status="failed", last_error=error[:500],
    )
    if filing_id is None:
        db.set_insider_status(conn, db.insider_filing_id(conn, accession), "failed", error[:500])
    log.warning("insider filing %s unreadable: %s", accession, error)


def _owner_row(o: form4.Owner) -> dict:
    return {
        "cik": o.cik, "is_director": o.is_director, "is_officer": o.is_officer,
        "is_ten_percent_owner": o.is_ten_percent_owner, "is_other": o.is_other,
        "officer_title": o.officer_title, "other_text": o.other_text,
    }


def _tx_row(t: Transaction, filing_date: str, reference_price: float | None = None) -> dict:
    value = t.value_cents
    # A deemed execution date, when given, is when the clock starts.
    late = stats.form4_is_late(t.deemed_execution_date or t.tx_date, filing_date)
    implausible = stats.form4_is_implausible(
        _float(t.shares), _float(t.price_per_share), value, reference_price)
    return {
        "tx_date": t.tx_date,
        "tx_date_as_filed": t.tx_date_as_filed,
        "deemed_execution_date": t.deemed_execution_date,
        "security_title": t.security_title,
        "transaction_code": t.transaction_code,
        "action": t.action,
        "acquired_disposed": t.acquired_disposed,
        "timeliness": t.timeliness,
        "shares": _float(t.shares),
        "price_per_share": _float(t.price_per_share),
        # Exact figure: min = max = exact, or all None. Never 0 for unknown.
        "amount_min_cents": value,
        "amount_max_cents": value,
        "amount_exact_cents": value,
        "shares_after": _float(t.shares_after),
        "direct_or_indirect": t.direct_or_indirect,
        "nature_of_ownership": t.nature_of_ownership,
        "footnotes": "\n".join(t.footnotes) or None,
        "late": None if late is None else int(late),
        "implausible": None if implausible is None else int(implausible),
    }


def _float(value) -> float | None:
    return None if value is None else float(value)


def flag_mistyped_prices(conn: sqlite3.Connection, rows: list[dict], *, ticker: str | None,
                         issuer_cik: str | None, filing_id: int | None,
                         filing_date: str | None) -> int:
    """Fold the within-filing price check into each row's `implausible`.

    `rows` are one filing's transaction dicts (`_tx_row`'s shape). A row
    whose price the filing's own rows contradict (`stats.form4_mistyped_rows`)
    is flagged like any implausible value; a row with no value keeps its
    NULL — it is already counted nowhere. A row already flagged takes no
    part in the comparison and is never cleared. Returns how many rows it
    newly flagged.
    """
    def references(group: list[dict]) -> list[float | None]:
        return stats.form4_price_references(
            conn, ticker, issuer_cik, [r["tx_date"] or filing_date for r in group],
            exclude_filing_id=filing_id)

    flagged = 0
    for row, bad in zip(rows, stats.form4_mistyped_rows(rows, references)):
        if bad and row["amount_exact_cents"] is not None:
            flagged += row["implausible"] != 1
            row["implausible"] = 1
    return flagged


def _tally(result: SyncResult, outcome: str) -> None:
    if outcome == "stored":
        result.stored += 1
    elif outcome != "known":
        result.skipped[outcome] += 1


def _abort_reason(exc: Exception) -> str:
    return f"throttled: {exc}" if isinstance(exc, EdgarThrottled) else f"error: {exc}"


def _set_status(conn: sqlite3.Connection, status: str) -> None:
    db.set_state(conn, STATE_STATUS, status)
    conn.commit()


# --- backfill ----------------------------------------------------------------


def backfill_range(conn: sqlite3.Connection, config: Config, start: date, end: date,
                   client: EdgarClient | None = None,
                   budget_seconds: float = BACKFILL_BUDGET_SECONDS,
                   limit: int | None = None, clock=time.monotonic,
                   status: str | None = HISTORY_STATUS,
                   today: date | None = None) -> SyncResult:
    """Walk the daily form index from `start` to `end`, inclusive.

    Independent of the feed cursor. Progress is recorded per completed day in
    `edgar_backfill_through`; a run that stops early logs where to resume,
    and a recorded feed gap narrows to the days it did not reach.
    A day holds 500 to 1,200 Form 4s (2026-12-03/04) at ~0.15 s a request
    on the runner, one to three minutes per day of history, so callers chunk
    by time budget rather than by day count. For history from before the
    live feed, use `load_history`, which keeps its own progress.

    Every filing enters with `status`: history by default, which is what the
    manual command means. None applies the feed's own age gate
    (`ingest_status`) instead, for a gap repair standing in for poll runs
    that were lost — the alerts those runs owed are still sent, and anything
    older than the gate is history as it would have been from the feed.
    """
    result = SyncResult()
    if not config.insiders_configured:
        log.warning("%s not set; cannot backfill insiders", edgar.USER_AGENT_ENV)
        return result

    own_client = client is None
    client = client or EdgarClient(config.edgar_user_agent)
    started = clock()

    def out_of_time() -> bool:
        return clock() - started > budget_seconds

    day = start
    try:
        while day <= end:
            if out_of_time():
                result.aborted = "budget"
                break
            if day.weekday() >= 5:
                day += timedelta(days=1)
                continue
            if not _walk_day(conn, config, client, day, result, status=status, today=today,
                             out_of_time=out_of_time, limit=limit):
                break
            db.set_state(conn, STATE_BACKFILL_THROUGH, day.isoformat())
            conn.commit()
            day += timedelta(days=1)

        if result.aborted:
            log.warning("backfill stopped (%s); resume with --from %s", result.aborted, day)
            # Every day before the one it stopped on was walked to the end.
            _clear_gap_if_covered(conn, start, day - timedelta(days=1))
        else:
            _clear_gap_if_covered(conn, start, end)
    finally:
        if own_client:
            client.close()
    return result


def _walk_day(conn: sqlite3.Connection, config: Config, client: EdgarClient, day: date,
              result: SyncResult, *, status: str | None, today: date | None,
              out_of_time: Callable[[], bool], limit: int | None = None) -> bool:
    """Examine every Form 4 in one day's index. True when the day was walked
    to the end (a day with no index counts: weekend or holiday); False when
    it stopped part-way, with the reason in `result.aborted`. The caller
    records progress only for a day this returns True for."""
    try:
        rows = edgar.fetch_daily_index(client, day)
    except (EdgarThrottled, httpx.HTTPError) as exc:
        result.aborted = _abort_reason(exc)
        return False
    if rows is None:
        log.info("no daily index for %s (holiday?)", day)
        return True

    refs = edgar.group_index([r for r in rows if r.form_type == "4"])
    result.skipped["amendments"] += len({r.accession for r in rows if r.form_type == "4/A"})
    known = db.known_accessions(conn, [r.accession for r in refs])
    for ref in refs:
        if limit is not None and result.seen >= limit:
            result.aborted = "limit"
            return False
        if out_of_time():
            result.aborted = "budget"
            return False
        result.seen += 1
        if ref.accession in known:
            continue
        try:
            outcome = process_filing(conn, config, client, ref, source="index",
                                     status=status, today=today)
        except (EdgarThrottled, httpx.HTTPError) as exc:
            result.aborted = _abort_reason(exc)
            return False
        except Exception:
            log.exception("insider filing %s failed", ref.accession)
            outcome = "error"
        _tally(result, outcome)
        conn.commit()
    log.info("backfilled %s: %d Form 4 filing(s) examined", day, len(refs))
    return True


# --- history from before the live feed ------------------------------------------


@dataclass
class HistoryResult(SyncResult):
    target: date | None = None       # how far back was asked for
    newest: date | None = None       # the history's newest day: the live feed's first
    loaded_from: date | None = None  # the oldest day walked so far; None = nothing yet

    @property
    def done(self) -> bool:
        return self.loaded_from is not None and self.target is not None \
            and self.loaded_from <= self.target

    def summary(self) -> str:
        text = super().summary()
        if self.loaded_from is None:
            return f"{text}; no history loaded yet (target {self.target})"
        span = f"history loaded {self.loaded_from}..{self.newest}"
        if self.done:
            return f"{text}; {span}, complete back to {self.target}"
        return f"{text}; {span}; {self.target} not reached yet: run again to continue"


class HistoryRefused(ValueError):
    """A history load that could not be kept away from the alert windows."""


def history_newest_day(conn: sqlite3.Connection, config: Config, today: date) -> date:
    """The newest day a history load may walk, inclusive.

    The live feed's first stored day: the history ends where the feed's
    record begins, and that day itself is walked because a first feed read
    reaches only part of its oldest day. Never later than the longest
    cluster window allows (plus the two days EDGAR takes to close an
    index): a cluster is looked for in a window ending today, so history
    inside it could complete a convergence and be announced. A filing the
    history stores is `backfilled` whatever its date; this keeps it out of
    every cluster too.
    """
    windows = [r.window_days or config.insiders.cluster_window_days
               for r in config.insiders.rules_of_kind("cluster")]
    window = max([config.insiders.cluster_window_days, *windows])
    newest = _final_index_day(today) - timedelta(days=window)
    row = conn.execute(
        "SELECT MIN(filing_date) FROM insider_filings WHERE source = 'feed'").fetchone()
    if row and row[0]:
        newest = min(newest, date.fromisoformat(row[0][:10]))
    return newest


def database_bytes(conn: sqlite3.Connection) -> int:
    """The database file's size as SQLite lays it out: what git commits."""
    pages = conn.execute("PRAGMA page_count").fetchone()[0]
    return pages * conn.execute("PRAGMA page_size").fetchone()[0]


def load_history(conn: sqlite3.Connection, config: Config, target: date,
                 client: EdgarClient | None = None,
                 budget_seconds: float = HISTORY_BUDGET_SECONDS,
                 max_db_bytes: int | None = HISTORY_MAX_DB_MB * 1_000_000,
                 today: date | None = None, clock=time.monotonic) -> HistoryResult:
    """Walk the daily index back from the live feed's first day to `target`.

    **Newest day first**, so whatever has been loaded is one unbroken span
    ending where the live record begins: a run that stops early leaves no
    hole for the dashboard's monthly figures to fall into, and the track
    record's history start (MIN(filing_date)) is true. Progress is the
    oldest day walked to the end (`edgar_history_from`); running again with
    the same or an earlier target continues below it, and a target already
    reached costs no request. It never touches the feed cursor, the gap or
    `edgar_backfill_through`, which the gap repair also writes.

    Every filing enters as history (`backfilled`), never `parsed`, and the
    walk stays out of every cluster window (`history_newest_day`), so
    nothing it stores can be announced. It stops on its time budget and,
    before starting a day, once the database file has reached
    `max_db_bytes`: the file is committed on every run and GitHub refuses
    a push containing a file over 100 MB.
    """
    today = today or date.today()
    result = HistoryResult(target=target)
    result.newest = history_newest_day(conn, config, today)
    stored = db.get_state(conn, STATE_HISTORY_FROM)
    result.loaded_from = date.fromisoformat(stored) if stored else None
    if target > result.newest:
        raise HistoryRefused(
            f"--from {target} is after {result.newest}, the newest day history may "
            f"cover (the live feed's first day, or outside the longest cluster window)")
    if result.done:
        log.info("insider history already loaded back to %s", result.loaded_from)
        return result
    if not config.insiders_configured:
        log.warning("%s not set; cannot load insider history", edgar.USER_AGENT_ENV)
        result.aborted = f"skipped: {edgar.USER_AGENT_ENV} not set"
        return result

    own_client = client is None
    client = client or EdgarClient(config.edgar_user_agent)
    started = clock()

    def out_of_time() -> bool:
        return clock() - started > budget_seconds

    day = (result.loaded_from - timedelta(days=1)) if result.loaded_from else result.newest
    try:
        while day >= target:
            if out_of_time():
                result.aborted = "budget"
                break
            if max_db_bytes is not None and database_bytes(conn) >= max_db_bytes:
                result.aborted = (f"size ceiling: the database is "
                                  f"{database_bytes(conn) / 1e6:.1f} MB, the limit "
                                  f"{max_db_bytes / 1e6:.0f} MB")
                break
            if day.weekday() < 5 and not _walk_day(
                    conn, config, client, day, result, status=HISTORY_STATUS, today=today,
                    out_of_time=out_of_time):
                break
            result.loaded_from = day
            db.set_state(conn, STATE_HISTORY_FROM, day.isoformat())
            conn.commit()
            day -= timedelta(days=1)
    finally:
        if own_client:
            client.close()
    if result.aborted:
        log.warning("insider history stopped (%s) with %s still to walk; run again with "
                    "--from %s to continue", result.aborted, day, target)
    return result


def _clear_gap_if_covered(conn: sqlite3.Connection, start: date, end: date) -> None:
    """`start..end` has been walked to the end: clear the recorded gap when
    that covers all of it, or narrow the gap to the days still unwalked when
    it covers the start. The gap only ever shortens from the front, so it
    cannot clear before its last day has been walked; a walk that leaves the
    gap's first day unexamined changes nothing."""
    gap = db.get_state(conn, STATE_GAP)
    span = _parse_gap(gap)
    if span is None:
        return
    gap_start, gap_end = span
    if start > gap_start or end < gap_start:
        return
    if end >= gap_end:
        db.set_state(conn, STATE_GAP, None)
        log.info("insider feed gap %s repaired", gap)
    else:
        remaining = f"{end + timedelta(days=1)}..{gap_end}"
        db.set_state(conn, STATE_GAP, remaining)
        log.info("insider feed gap %s narrowed to %s", gap, remaining)
    conn.commit()


def _parse_gap(gap: str | None) -> tuple[date, date] | None:
    if not gap or ".." not in gap:
        return None
    try:
        start, end = (date.fromisoformat(s) for s in gap.split("..", 1))
    except ValueError:
        return None
    return start, end


# --- gap repair, inside the poll run -----------------------------------------


def repair_gap(conn: sqlite3.Connection, config: Config, feed: SyncResult,
               client: EdgarClient | None = None, today: date | None = None,
               budget_seconds: float | None = None,
               clock=time.monotonic) -> SyncResult | None:
    """Walk the daily index for the recorded feed gap, inside a time budget.

    Runs after the live feed (`feed` is that sync's result, for the status
    line) so a long repair can never starve it. Days are walked oldest first
    and the gap narrows to whatever is left: it clears only once its last day
    has been walked to the end, and a day EDGAR may still be writing is left
    for a later run (`_final_index_day`). Never raises — an unexpected
    failure is recorded in `edgar_status` instead. Returns the walk's result,
    or None when there was nothing to do.
    """
    gap = db.get_state(conn, STATE_GAP)
    span = _parse_gap(gap)
    if span is None or not config.insiders_configured:
        return None
    if budget_seconds is None:
        budget_seconds = config.insiders.gap_repair_budget_seconds
    if budget_seconds <= 0:
        return None  # switched off; the gap stays for `backfill-insiders`
    gap_start, gap_end = span
    today = today or date.today()
    end = min(gap_end, _final_index_day(today))
    feed_text = f"feed {feed.stored} stored / {feed.seen} seen"
    if end < gap_start:
        _set_status(conn, f"ok: {feed_text}; gap {gap} waits for EDGAR to close its "
                          f"daily index; repair resumes {gap_start + timedelta(days=2)}")
        return None
    try:
        result = backfill_range(conn, config, gap_start, end, client=client,
                                budget_seconds=budget_seconds, clock=clock,
                                status=None, today=today)
    except Exception as exc:
        log.exception("insider feed gap %s repair failed", gap)
        _set_status(conn, f"error: gap {gap} repair failed: {exc}; {feed_text}")
        return None
    remaining = db.get_state(conn, STATE_GAP)
    walked = f"{result.stored} stored / {result.seen} seen from the daily index"
    if result.aborted == "budget":
        status = (f"ok: {feed_text}; gap {gap} repair out of time ({walked}), "
                  f"{remaining} remains; continuing next run")
    elif result.aborted:
        status = (f"{result.aborted}; gap {gap} repair stopped ({walked}), "
                  f"{remaining} remains; {feed_text}")
    elif remaining:
        status = (f"ok: {feed_text}; gap {gap} repaired through {end} ({walked}); "
                  f"{remaining} waits for EDGAR to close its daily index")
    else:
        status = f"ok: {feed_text}; gap {gap} repaired ({walked})"
    _set_status(conn, status)
    log.info("insider feed gap %s: %s", gap, result.summary())
    return result


def _final_index_day(today: date) -> date:
    """The newest day whose daily index can be taken as complete.

    EDGAR accepts Form 4s until 10 PM ET, and only once that window has
    closed — 03:00 UTC the next day — is the day's `form.idx` final. `today`
    is the runner's calendar date with no time of day, so a run in the first
    hours of a UTC day may precede yesterday's close; walking an index EDGAR
    is still writing would mark the day covered with filings missing, and
    the gap would clear early. Staying two days behind costs a day's delay
    on the last day of a gap and nothing else.
    """
    return today - timedelta(days=2)


def recompute_late(conn: sqlite3.Connection) -> int:
    """Rebuild the derived `late` flag from the stored dates."""
    rows = conn.execute(
        """SELECT t.id, t.tx_date, t.deemed_execution_date, f.filing_date
           FROM insider_transactions t JOIN insider_filings f ON f.id = t.filing_id"""
    ).fetchall()
    for r in rows:
        late = stats.form4_is_late(r["deemed_execution_date"] or r["tx_date"], r["filing_date"])
        conn.execute("UPDATE insider_transactions SET late = ? WHERE id = ?",
                     (None if late is None else int(late), r["id"]))
    conn.commit()
    return len(rows)


def reparse_trade_dates(conn: sqlite3.Connection) -> int:
    """Parse offset-suffixed trade dates already stored verbatim, as ingest
    now does, and derive `late` for them. Rows that do not match are left
    exactly as they are. Returns how many rows were re-parsed."""
    rows = conn.execute(
        """SELECT t.id, t.tx_date, t.deemed_execution_date, f.filing_date
           FROM insider_transactions t JOIN insider_filings f ON f.id = t.filing_id
           WHERE t.tx_date IS NOT NULL AND t.tx_date_as_filed IS NULL"""
    ).fetchall()
    reparsed = 0
    for r in rows:
        tx_date, as_filed = form4.parse_filed_date(r["tx_date"])
        if as_filed is None:
            continue
        late = stats.form4_is_late(r["deemed_execution_date"] or tx_date, r["filing_date"])
        conn.execute(
            "UPDATE insider_transactions SET tx_date = ?, tx_date_as_filed = ?, late = ? WHERE id = ?",
            (tx_date, as_filed, None if late is None else int(late), r["id"]),
        )
        reparsed += 1
    conn.commit()
    return reparsed


def recompute_implausible(conn: sqlite3.Connection) -> int:
    """Rebuild the derived `implausible` flag for every stored row.

    The issuer-relative branch of the rule depends on what else is stored, so
    a flag set at ingest can go stale as an issuer's history fills in; this
    re-judges every row against the current table, with the same two parts
    as ingest: `stats.form4_is_implausible` per row, then the filing's own
    rows (`flag_mistyped_prices`). Its inputs never include the flag itself,
    so a second run changes nothing. Returns how many rows are now flagged.
    """
    rows = conn.execute(
        """SELECT t.id, t.filing_id, f.issuer_cik, f.ticker, f.filing_date, f.status,
                  t.action, t.security_title, t.tx_date, t.shares, t.price_per_share,
                  t.amount_exact_cents
           FROM insider_transactions t JOIN insider_filings f ON f.id = t.filing_id
           ORDER BY t.filing_id, t.id"""
    ).fetchall()
    # Reference prices per (issuer, filing) in memory: one query per row would
    # be thousands of median scans over the same few rows.
    by_issuer: dict[str, list[sqlite3.Row]] = {}
    for r in rows:
        by_issuer.setdefault(r["issuer_cik"], []).append(r)
    by_filing: dict[int, list[dict]] = {}
    for r in rows:
        others = [
            x["price_per_share"] for x in by_issuer[r["issuer_cik"]]
            if x["filing_id"] != r["filing_id"] and x["status"] in db.COUNTED_STATUSES
            and x["price_per_share"] is not None and x["price_per_share"] > 0
        ]
        verdict = stats.form4_is_implausible(
            r["shares"], r["price_per_share"], r["amount_exact_cents"],
            statistics.median(others) if others else None)
        row = dict(r)
        row["implausible"] = None if verdict is None else int(verdict)
        by_filing.setdefault(r["filing_id"], []).append(row)
    flagged = 0
    for filing_id, filing_rows in by_filing.items():
        _flag_stored_filing(conn, filing_id, filing_rows)
        for row in filing_rows:
            flagged += row["implausible"] == 1
            conn.execute("UPDATE insider_transactions SET implausible = ? WHERE id = ?",
                         (row["implausible"], row["id"]))
    conn.commit()
    return flagged


def recompute_mistyped_prices(conn: sqlite3.Connection) -> int:
    """Add the within-filing price check to every stored row's flag, and
    change nothing else. Returns how many rows it newly flagged.

    What the schema-20 migration runs. Not `recompute_implausible`, because
    re-judging the issuer-relative branch against today's table moves other
    flags too: on 2026-12-08 it would have flagged five Amass Brands (AMSS)
    sales at $3.96–$12.07 from May, real trades of a stock that later fell
    to $0.18, against a median that now includes the December filing. This
    adds exactly what the new rule finds. Its verdicts never read the flag,
    so a second run adds nothing.
    """
    rows = conn.execute(
        """SELECT t.id, t.filing_id, f.issuer_cik, f.ticker, f.filing_date,
                  t.action, t.security_title, t.tx_date, t.price_per_share,
                  t.amount_exact_cents, t.implausible
           FROM insider_transactions t JOIN insider_filings f ON f.id = t.filing_id
           ORDER BY t.filing_id, t.id"""
    ).fetchall()
    by_filing: dict[int, list[dict]] = {}
    for r in rows:
        by_filing.setdefault(r["filing_id"], []).append(dict(r))
    added = 0
    for filing_id, filing_rows in by_filing.items():
        newly = _flag_stored_filing(conn, filing_id, filing_rows)
        if newly:
            for row in filing_rows:
                conn.execute("UPDATE insider_transactions SET implausible = ? WHERE id = ?",
                             (row["implausible"], row["id"]))
            added += newly
    conn.commit()
    return added


def _flag_stored_filing(conn: sqlite3.Connection, filing_id: int, rows: list[dict]) -> int:
    first = rows[0]
    return flag_mistyped_prices(conn, rows, ticker=first["ticker"], issuer_cik=first["issuer_cik"],
                                filing_id=filing_id, filing_date=first["filing_date"])
