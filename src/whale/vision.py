"""Scanned paper PTRs: a vision model transcribes the text, the printed grid
is read geometrically, and the two are joined row by row.

About 11% of House PTRs are filed on paper and scanned to image-only PDFs
with no text layer, so `ptr.py` cannot read them. Two readers share the
work, each on what it is good at:

* The model (Gemini) transcribes what is *written*: filer name, state and
  district, asset names, dates, owner codes. Those were right on every row of
  every trial measured for issue #1.
* `paper_form` reads what is *ticked*: the amount column and the transaction
  type. The paper form records both as rows of checkboxes, and every model
  tested misreads those — it loses count across the long grid — in about a
  quarter of rows. The grid is ruled and printed, so the boxes are found from
  the rules and the ink inside each is measured. The grid is authoritative
  for amount and type; the model's own reading of them is only a check.

The join is by row order, page by page. Each page is matched on its own:
the model says which page every row is on, the grid knows how many rows it
found there, and a page whose counts disagree is refused alone — its grid
rows are stored unjoined and its transcription dropped — while the other
pages keep their rows. A page whose grid could not be decomposed yields no
rows and carries the reason. A row whose model type contradicts the grid's
keeps the grid's type and is flagged (`scan_rows.status = 'type_disputed'`);
only when the disputed share of a filing passes `MAX_DISPUTED_SHARE` is
the whole filing refused, since at that rate the rows are not aligned and a
half-matched filing would put one row's amount on another's asset.

A long scan goes to the model in parts of at most `CHUNK_PAGES` pages, a few
at a time, and the replies are put back together with the filing's own page
numbers before the join. One reply for a 41- or 56-page filing ran into the
model's output limit and broke off mid-row (8221322, 8221358), and the
longer the file, the more rows the model placed on the wrong page. A part
whose reply cannot be used costs its own pages, like a refused page; the
headings are checked per part, against the layouts of that part's pages.

Transcribed rows are stored with the filing marked `parse_method =
'vision'`, which `stats.py` and the dashboard quarantine from every volume
figure (they count as trades, never as money). The path is still off by
default (`vision.enabled`); see config.yaml for what turning it on does.
"""

from __future__ import annotations

import io
import json
import logging
import math
import re
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field

from .ptr import ParsedFiling, Transaction

log = logging.getLogger(__name__)

MODEL = "gemini-3.8-flash"

PROMPT = """This is a scanned US House "Periodic Transaction Report" (STOCK Act disclosure),
filed on PAPER. Transcribe the written text; the ticked boxes are read by
another program from the printed grid, so you need not be careful with them.

The table has these blocks, left to right: an owner code (SP, DC or JT),
the full asset name, a "Type of Transaction" block of tick columns, one or
two dates, and an "Amount of Transaction" block of lettered tick columns.
Some filers attach their own spreadsheet with the same columns instead of
using the printed form; read it the same way. The asset column says
"Provide full name, not ticker symbol", so these forms carry NO ticker:
return null for ticker and never infer one from the company name.

Return JSON only:

{
  "filer_name": "name without the Hon./Rep. prefix",
  "state_district": "two-letter state plus district, e.g. WI08",
  "type_columns": ["the tick-column headings between the asset name and the dates, left to right, as printed, e.g. Purchase, Sale, Partial Sale, Exchange"],
  "amount_letters": "the first and last letters printed over the amount columns, e.g. A-K",
  "transactions": [
    {
      "page": 1,
      "asset_name": "the full asset name exactly as written",
      "ticker": null,
      "owner": "SP, DC, JT, or null if blank",
      "action": "your own reading of the ticked type: purchase, sale, sale_partial, exchange, or null",
      "tx_date": "YYYY-MM-DD",
      "notification_date": "YYYY-MM-DD or null",
      "amount_column": "your own reading of the ticked amount column's letter, or null"
    }
  ]
}

Rules:
- List EVERY transaction row, in the order printed, page by page, top to
  bottom. Do not merge, reorder or skip rows, and do not add rows: the rows
  are matched one-to-one with the grid by position.
- "page" is the 1-based page of this PDF the row is printed on. Give it on
  every row: the rows are matched to the grid page by page, and a page
  whose count disagrees is set aside on its own.
- A row is a transaction if it has an asset name AND a transaction date. A
  line that only names an account, trust or sub-holding, with no date and
  no ticks, is a heading, not a transaction: leave it out. A name that
  wraps onto a second line is one row.
- The printed "Example: Mega Corp Common Stock" row on page 1 is not a
  transaction.
- Two-digit years are 20xx: 07/22/26 is 2026-07-22.
- This file may be an excerpt of a longer filing. A filer name or district
  not printed on these pages is null, and "type_columns" and
  "amount_letters" are the headings printed on these pages.
- If a tick is unclear, return null for it. A missing reading is fine; a
  guessed one is not.
- Return no prose, only the JSON object.
"""


class VisionUnavailable(Exception):
    """No API key, or a dependency of this path is not installed."""


class ScanUnreadable(Exception):
    """The scan was read by both readers but cannot be reconciled, its grid
    could not be found, or the model's reply could not be used (empty, not
    JSON, a request the service rejected as invalid). A verdict on this scan
    under the current rules. The message says why."""


class VisionServiceError(Exception):
    """The model call failed before there was a reply to judge: the service
    refused it (billing, quota, a key it rejects, an outage) or the
    connection dropped. Says nothing about the scan, so the pipeline stores
    it as `vision_error` and tries again on the next run.

    The prepaid credits running out (402, 2026-10-29) and Google closing
    connections mid-request ("Server disconnected", 2026-10-17/18) were both
    stored as plain parse errors, which nothing ever retries: eight filings
    stayed unread after the service recovered.
    """

    def __init__(self, message: str, code: int | None = None, elapsed: float = 0.0,
                 timed_out: bool = False):
        super().__init__(message)
        self.code = code
        self.elapsed = elapsed
        # The call ran into the timeout it was given (the run's remaining
        # model budget), so how it ended says only that it needed longer.
        self.timed_out = timed_out

    @property
    def halts_run(self) -> bool:
        """The key, billing or model name is the problem, so every other call
        this run would fail the same way."""
        return self.code in HALTING_CODES

    @property
    def slow(self) -> bool:
        """The call ran for minutes before it failed. Retrying it every run
        would spend the run's model time (and push the track record past its
        deadline) on a filing that may fail the same way, so the pipeline
        tries it again a day later instead. A key or billing failure is never
        slow: it is answered at once."""
        return not self.halts_run and self.elapsed > SLOW_CALL_SECONDS


# HTTP statuses that fail every request alike: a rejected key (401), billing
# (402: prepaid credits spent), permission (403), a retired model name (404).
HALTING_CODES = frozenset({401, 402, 403, 404})
# HTTP statuses worth another try later: timeout, conflict, rate or quota
# limits, and the server's own failures.
TRANSIENT_CODES = frozenset({408, 409, 429})
# A failed call that ran longer than this is "slow". Refusals of billing or
# quota come back in a second or two; the dropped connections of 2026-10-17/18
# came after minutes of work on 32- to 56-page scans (one of them, 8221358,
# read 562 rows on retry, so a slow failure is worth retrying, just not
# every run).
SLOW_CALL_SECONDS = 60
# A call that failed after this share of its timeout is taken to have run into
# it. The SDK applies the timeout per phase (connect, upload, read) and sends
# it to the server as X-Server-Timeout, so a cut-off call fails at about its
# timeout, by whichever side gives up first.
TIMED_OUT_SHARE = 0.9


def service_error(exc: BaseException, elapsed: float = 0.0) -> Exception | None:
    """What a failed model call means for the filing, or None for a failure
    that is not the service's (a bug, which must keep raising as one).

    A VisionServiceError is retried every run. Another 4xx is the service
    judging this request (a PDF it will not take, say), which repeats on
    every attempt: a ScanUnreadable, retried once per JOIN_VERSION.
    """
    try:
        from google.genai import errors as genai_errors
    except ImportError:  # pragma: no cover - the vision extra is installed wherever this runs
        genai_errors = None
    if genai_errors is not None and isinstance(exc, genai_errors.APIError):
        code = getattr(exc, "code", None)
        text = str(exc)[:300]
        if code in HALTING_CODES or code in TRANSIENT_CODES or (isinstance(code, int) and code >= 500):
            return VisionServiceError(text, code, elapsed)
        return ScanUnreadable(f"the model service rejected the request: {text}")
    try:
        import httpx
        transport = (httpx.TransportError,)
    except ImportError:  # pragma: no cover
        transport = ()
    if isinstance(exc, transport + (TimeoutError, ConnectionError)):
        return VisionServiceError(f"connection failed: {exc}"[:300], None, elapsed)
    return None


# The paper form's amount grid, column letter → bracket. Column K is not an
# amount — it flags a transaction in a spouse's or dependent child's asset
# over $1,000,000 — so it yields no bracket.
AMOUNT_COLUMNS: dict[str, str | None] = {
    "A": "$1,001 - $15,000",
    "B": "$15,001 - $50,000",
    "C": "$50,001 - $100,000",
    "D": "$100,001 - $250,000",
    "E": "$250,001 - $500,000",
    "F": "$500,001 - $1,000,000",
    "G": "$1,000,001 - $5,000,000",
    "H": "$5,000,001 - $25,000,000",
    "I": "$25,000,001 - $50,000,000",
    "J": "Over $50,000,000",
    "K": None,
}

ACTIONS = {"purchase", "sale", "sale_partial", "exchange"}

# A row whose model type contradicts the grid's keeps the grid's type and is
# flagged. A page is refused on its own, and a filing as a whole, only when
# the disputed rows are at least MIN_DISPUTED_ROWS *and* more than
# MAX_DISPUTED_SHARE of the rows joined. The model misreads about a quarter
# of boxes (issue #1; the prompt tells it not to be careful with them), so a
# quarter is what an aligned join looks like, and one or two disputes are
# slips whatever the size: the first day's refusals (#51) were 2 of 6, 2 of
# 3 and 3 of 98 rows, and on every one the grid was right by eye. Rows out
# of step — a wrapped name split and a row merged on the same page, which
# the per-page count check cannot see — dispute several rows in a run on
# that page, well past a quarter of it; that is what refuses it. Two was
# the limit when counts were only checked filing-wide, because a shift on
# one page could then hide behind a miscount on another; per-page counts
# catch that case before the types are compared.
MAX_DISPUTED_SHARE = 0.25
MIN_DISPUTED_ROWS = 3

# Bumped when the join learns to read something it refused before. The
# pipeline (`retry_scanned`) re-queues every `vision_failed` filing once per
# version, so a refusal is retried exactly when the rule that refused it
# changed, never every run.
JOIN_VERSION = 3

# A scan longer than this goes to the model in parts of at most this many
# pages. A spreadsheet page holds up to 19 rows and a row is ~250 characters
# of reply, so a part is ~40,000 characters at most; the replies that broke
# off at the output limit did so past 93,000 and 157,000 (41 and 56 pages).
# Shorter parts also keep the model's page numbers honest: three 23- to
# 43-page filings sent whole lost 20 to 26 pages each to rows placed on the
# wrong page. Nearly every scan is shorter than this and is one call, as
# before.
CHUNK_PAGES = 8
# Parts in flight at once. The run's model budget is wall time, and a
# 56-page filing is seven parts: one after another they would not fit it.
CHUNK_WORKERS = 3
# No call starts with less of its time left than this (or all of it, when it
# was given less): a call given a few seconds can only be cut off, and would
# spend a request learning that. The pipeline applies the same floor before
# a filing's first call.
MIN_CALL_SECONDS = 60

Transcriber = Callable[[bytes, str], dict]


@dataclass
class PageJoin:
    """How one page of the PDF was joined."""
    page_no: int                   # 1-based
    grid_rows: int                 # transaction rows the grid found on the page
    model_rows: int                # rows the model placed on the page
    error: str | None = None       # why the page yielded no rows, if it did not
    joined: int = 0                # transactions made from the page
    disputed: int = 0              # of those, with the model's type contradicting the grid's


@dataclass
class ScannedFiling(ParsedFiling):
    """A `ParsedFiling` read from a scan, with the join's page-by-page
    account: which grid row (`scan_rows.row_index`) each transaction came
    from, which pages yielded nothing, and which rows are disputed."""
    pages: list[PageJoin] = field(default_factory=list)
    row_indexes: list[int] = field(default_factory=list)     # per transaction
    disputed_rows: list[int] = field(default_factory=list)   # grid row indexes
    grid: object = None                                      # the GridReading joined

    @property
    def unread_pages(self) -> list[PageJoin]:
        return [p for p in self.pages if p.error]

    @property
    def lost_rows(self) -> int:
        """Rows the model transcribed on pages that yielded none."""
        return sum(p.model_rows for p in self.pages if p.error)

    def note(self) -> str | None:
        """A one-line account of what the join left out, for `last_error`.
        Each page's reason is cut to its first clause; the whole of it is on
        the page itself (`scan_pages.error`)."""
        if not self.unread_pages:
            return None
        parts = [f"page {p.page_no}: {_brief(p.error)}" for p in self.unread_pages]
        return (f"partially read: {len(self.unread_pages)} page(s) yielded no rows "
                f"({self.lost_rows} transcribed row(s) dropped) — " + "; ".join(parts))


def _brief(reason: str) -> str:
    """The first clause of a page's reason: the grid reader lists every
    orientation it tried, and a refused page every disputed row."""
    first = reason.split(";", 1)[0]
    if "(" in first and ")" not in first:
        first = first[:first.index("(")].rstrip()
    return first.strip()


def _page_error(page) -> str:
    """A grid page's reason without the `page N: ` the reader prefixes —
    the join names the page itself."""
    return re.sub(rf"^page {page.index + 1}: ", "", page.error or "")


def amount_from_column(letter: str | None) -> str | None:
    """Map a paper-form amount column letter to its bracket text."""
    if not letter:
        return None
    return AMOUNT_COLUMNS.get(str(letter).strip().upper()[:1])


def parse_scanned(pdf_bytes: bytes, api_key: str | None,
                  transcribe: Transcriber | None = None,
                  timeout: float | None = None) -> ScannedFiling:
    """Read a scanned PTR. Raises VisionUnavailable without a key or the
    `vision` extra, ScanUnreadable when the readings cannot be reconciled or
    the reply cannot be used, VisionServiceError when the model call fails.

    `transcribe` replaces the model call (tests pass a stub); the grid is
    always read, and first, so an unreadable grid costs no API call.
    `timeout` is the most seconds the model calls may take together (None:
    no limit). A scan of more than CHUNK_PAGES pages is transcribed in parts.
    """
    if not api_key:
        raise VisionUnavailable("GEMINI_API_KEY not set")
    grid = read_grid(pdf_bytes)
    if transcribe is not None:
        def call(part: bytes, left: float | None) -> dict:
            return transcribe(part, api_key)
    else:
        def call(part: bytes, left: float | None) -> dict:
            return _transcribe(part, api_key, left)
    data = transcribe_in_parts(pdf_bytes, len(grid.pages), call, timeout)
    return join(data, grid)


def chunk_ranges(n_pages: int, size: int | None = None) -> list[tuple[int, int]]:
    """The parts a scan of `n_pages` is sent in, as 0-based [start, stop)
    page ranges: as few as hold `size` pages each, evenly filled, so 41
    pages are six parts of seven or six and never five of eight and a
    stray page."""
    size = size or CHUNK_PAGES
    if n_pages <= size:
        return [(0, n_pages)]
    parts = math.ceil(n_pages / size)
    per = math.ceil(n_pages / parts)
    return [(a, min(a + per, n_pages)) for a in range(0, n_pages, per)]


def split_pdf(pdf_bytes: bytes, ranges: list[tuple[int, int]]) -> list[bytes] | None:
    """One PDF per page range, pages copied as they are. None when the file
    does not have the pages the grid reader counted, so the caller sends it
    whole rather than number pages wrongly."""
    import pypdfium2 as pdfium

    source = pdfium.PdfDocument(pdf_bytes)
    try:
        if len(source) != ranges[-1][1]:
            return None
        parts = []
        for start, stop in ranges:
            part = pdfium.PdfDocument.new()
            try:
                part.import_pages(source, list(range(start, stop)))
                buf = io.BytesIO()
                part.save(buf)
                parts.append(buf.getvalue())
            finally:
                part.close()
        return parts
    finally:
        source.close()


def transcribe_in_parts(pdf_bytes: bytes, n_pages: int,
                        call: Callable[[bytes, float | None], dict],
                        timeout: float | None = None) -> dict:
    """The transcription of the whole scan: one call for a short one, one
    per part for a long one, CHUNK_WORKERS at a time, merged by `merge_parts`.

    `timeout` bounds all of it: each call is given what is left when it
    starts. A call the service failed ends the filing's attempt as that
    VisionServiceError (the parts not yet started are not sent; `elapsed`
    is the whole attempt's): half a filing is not stored, and the pipeline
    already knows when to try a failed call again. A part whose reply
    cannot be used (ScanUnreadable) is carried as that part's reason, and
    only its pages are lost; when no part could be used the scan is refused.
    """
    ranges = chunk_ranges(n_pages)
    parts = split_pdf(pdf_bytes, ranges) if len(ranges) > 1 else None
    if parts is None:
        return call(pdf_bytes, timeout)

    started = time.monotonic()
    # Set by the worker whose call failed, so the parts still queued are not
    # sent: with a spent key every one of them would be a refused request.
    stop = threading.Event()

    def one(index: int) -> dict | None:
        if stop.is_set():
            return None
        left = None
        if timeout:
            spent = time.monotonic() - started
            left = timeout - spent
            if left < min(MIN_CALL_SECONDS, timeout):
                first, last = ranges[index][0] + 1, ranges[index][1]
                raise VisionServiceError(
                    f"the model time for this scan ran out before pages "
                    f"{first}-{last} were sent", None, spent, timed_out=True)
        try:
            return call(parts[index], left)
        except ScanUnreadable:
            raise
        except BaseException:
            stop.set()
            raise

    replies: list[dict | None] = [None] * len(parts)
    unusable: dict[int, str] = {}
    failed: list[VisionServiceError] = []
    with ThreadPoolExecutor(max_workers=CHUNK_WORKERS) as pool:
        futures = {pool.submit(one, i): i for i in range(len(parts))}
        try:
            for future in as_completed(futures):
                index = futures[future]
                try:
                    replies[index] = future.result()
                except ScanUnreadable as exc:
                    unusable[index] = str(exc)
                except VisionServiceError as exc:
                    stop.set()
                    failed.append(exc)
        except BaseException:
            stop.set()
            raise
    if failed:
        # A key or billing error stops the run's other calls, so it is the
        # one to report when parts failed differently.
        exc = next((e for e in failed if e.halts_run), failed[0])
        exc.elapsed = time.monotonic() - started
        exc.timed_out = exc.timed_out or (
            bool(timeout) and not exc.halts_run and exc.elapsed >= timeout * TIMED_OUT_SHARE)
        raise exc
    if len(unusable) == len(parts):
        first = min(unusable)
        raise ScanUnreadable(
            f"no part of the scan could be transcribed; pages "
            f"{ranges[first][0] + 1}-{ranges[first][1]}: {unusable[first]}")
    return merge_parts(ranges, replies, unusable)


def merge_parts(ranges: list[tuple[int, int]], replies: list[dict | None],
                unusable: dict[int, str] | None = None) -> dict:
    """One transcription from the parts' replies: rows in page order with
    the filing's page numbers, and under "parts" each part's page range, the
    headings it read and why it cannot be used, if it cannot.

    A part's rows are placed by the page the model gave within that part. A
    row with no page, or one outside the part, cannot be placed (shifting it
    into a neighbouring part would spoil that page's count too), so the part
    is set aside with its pages and nothing of it is joined.
    """
    unusable = unusable or {}
    data: dict = {"filer_name": None, "state_district": None, "transactions": [], "parts": []}
    for index, (start, stop) in enumerate(ranges):
        reply = replies[index] if isinstance(replies[index], dict) else {}
        part = {"first_page": start + 1, "last_page": stop,
                "type_columns": reply.get("type_columns"),
                "amount_letters": reply.get("amount_letters"),
                "error": unusable.get(index)}
        data["parts"].append(part)
        if part["error"]:
            continue
        for key in ("filer_name", "state_district"):
            if not data[key] and isinstance(reply.get(key), str) and reply[key].strip():
                data[key] = reply[key]
        rows = []
        for m in reply.get("transactions") or []:
            if not isinstance(m, dict) or not m.get("asset_name"):
                continue
            try:
                page_no = int(m.get("page"))
            except (TypeError, ValueError):
                page_no = 1 if stop - start == 1 else None
            if page_no is None or not 1 <= page_no <= stop - start:
                part["error"] = (
                    f"the model placed a row on page {m.get('page')!r} of a "
                    f"{stop - start}-page part")
                break
            rows.append({**m, "page": start + page_no})
        if part["error"]:
            continue
        data["transactions"].extend(rows)
    return data


def read_grid(pdf_bytes: bytes):
    """The printed grid's reading of every page. A page that could not be
    decomposed is carried with its reason; ScanUnreadable only when no page
    at all could be, so there is nothing to join and no model call to make."""
    from . import paper_form

    try:
        grid = paper_form.read_pdf(pdf_bytes)
    except ImportError as exc:
        raise VisionUnavailable(f"grid reader dependency missing: {exc}") from exc
    except paper_form.GridNotFound as exc:
        raise ScanUnreadable(f"grid: {exc}") from exc
    if grid.unread and not grid.readable:
        raise ScanUnreadable("grid: " + "; ".join(p.error for p in grid.unread))
    return grid


def _transcribe(pdf_bytes: bytes, api_key: str, timeout: float | None = None) -> dict:
    """The model's transcription of the scan. `timeout` bounds the call: on
    2026-11-01 the call for 8221322 (56 pages) never returned, and the poll
    job was killed at its 20-minute limit with nothing committed. The budget
    is checked before a call starts, so without this one stuck call outlived
    it; the SDK's default is to wait forever (and never to retry)."""
    try:
        from google import genai
        from google.genai import types
    except ImportError as exc:
        raise VisionUnavailable(f"google-genai not installed: {exc}") from exc

    # Gemini 3.x deprecates the sampling parameters (temperature, top_p,
    # top_k); the migration guide says to drop them rather than pin them.
    config: dict = {"response_mime_type": "application/json"}
    if timeout:
        config["http_options"] = {"timeout": max(1000, int(timeout * 1000))}  # milliseconds
    client = genai.Client(api_key=api_key)
    started = time.monotonic()
    try:
        response = client.models.generate_content(
            model=MODEL,
            contents=[
                types.Part.from_bytes(data=pdf_bytes, mime_type="application/pdf"),
                PROMPT,
            ],
            config=config,
        )
    except Exception as exc:
        elapsed = time.monotonic() - started
        classified = service_error(exc, elapsed)
        if classified is None:
            raise
        if isinstance(classified, VisionServiceError) and timeout and elapsed >= timeout * TIMED_OUT_SHARE:
            classified.timed_out = True
        raise classified from exc
    return reply_object(response)


def reply_object(response) -> dict:
    """The JSON object in a model response, or ScanUnreadable when the reply
    cannot be used. An unusable reply is a verdict on this attempt, not an
    outage: retrying it every run would spend minutes of model time per
    run on a filing that breaks the same way (8221358's reply ran past
    93,000 characters and broke off mid-row, which is why long scans are
    now sent in parts), so it waits for the next JOIN_VERSION like any
    refusal."""
    finish = _finish_reason(response)
    suffix = f" (finish reason {finish})" if finish and finish != "STOP" else ""
    text = (getattr(response, "text", None) or "").strip()
    if not text:
        raise ScanUnreadable(f"the model returned an empty reply{suffix}")
    try:
        return json_object(text)
    except ValueError as exc:  # json.JSONDecodeError included
        raise ScanUnreadable(f"the model's reply was not usable JSON: {exc}{suffix}") from exc


def _finish_reason(response) -> str | None:
    try:
        reason = response.candidates[0].finish_reason
    except (AttributeError, IndexError, TypeError):
        return None
    return getattr(reason, "name", None) or (str(reason) if reason else None)


def json_object(text: str) -> dict:
    """The JSON object in a model reply.

    The request asks for JSON only, but a reply can still arrive fenced
    (```json … ```) or with a sentence around it, and the first live run lost
    a filing to exactly that. The outermost object is taken; a reply with no
    object at all is still an error the caller reports.
    """
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end < start:
        raise ValueError(f"vision returned no JSON object: {text[:80]!r}")
    return json.loads(text[start:end + 1])


def join(data: dict, grid) -> ScannedFiling:
    """Marry the model's text to the grid's ticks, row by row, page by page.

    The grid supplies amount and type. The model's own readings of them are
    compared: a contradiction on the type flags the row (the grid's type is
    kept), and a page — or the filing — with disputes past the threshold
    above is refused rather than joined wrongly. Amount disagreements are
    logged only — that the model gets them wrong is the measured reason the
    grid reader exists.

    Pages are matched on their own counts. A page the grid could not
    decompose yields no transactions, whatever the model read there; a page
    where the two counts differ is refused alone, its grid rows left
    unjoined. If the model gave no page numbers at all the rows are matched
    in order across the filing, as before, and a count mismatch cannot be
    localised, so it refuses the filing.

    The headings the model read are checked against the grid per part of
    the transcription (`data["parts"]`; a scan sent whole is one part). A
    part that fails, or whose reply could not be used, yields nothing on
    its pages; when the scan was one part, that refuses the filing.
    """
    model_rows = [r for r in (data.get("transactions") or []) if r.get("asset_name")]
    paged = _by_page(model_rows)
    grid_pages = list(grid.pages)
    part_errors = _part_errors(data, grid_pages)

    result = ScannedFiling(
        filer_name=(data.get("filer_name") or "").strip() or None,
        state_district=(data.get("state_district") or "").strip() or None,
        grid=grid,
    )

    # The grid's rows per page, each with its filing-wide index: the order
    # `scan_capture` stores them in, so a transaction can point at its row.
    per_page: list[list[tuple[int, object]]] = []
    row_index = 0
    for page in grid_pages:
        rows = []
        for g in page.rows:
            if g.populated:
                rows.append((row_index, g))
                row_index += 1
        per_page.append(rows)

    if paged is None:
        # No page numbers: one sequence against the whole grid.
        total = sum(len(rows) for rows in per_page)
        if len(model_rows) != total:
            raise ScanUnreadable(
                f"the grid has {total} transaction rows but the model "
                f"transcribed {len(model_rows)}")
        paged, cursor = {}, 0
        for index, rows in enumerate(per_page):
            paged[index + 1] = model_rows[cursor:cursor + len(rows)]
            cursor += len(rows)

    type_conflicts: list[str] = []
    amount_conflicts = 0
    for index, page in enumerate(grid_pages):
        page_no = index + 1
        rows = per_page[index]
        m_rows = paged.pop(page_no, [])
        pj = PageJoin(page_no, len(rows), len(m_rows))
        result.pages.append(pj)
        if page.error:
            pj.error = _page_error(page)
            continue
        if page_no in part_errors:
            pj.error = part_errors[page_no]
            continue
        if len(rows) != len(m_rows):
            pj.error = (f"the grid found {len(rows)} transaction row(s) on this page "
                        f"but the model placed {len(m_rows)} here")
            continue
        page_txs, page_disputed = [], []
        for (ri, g), m in zip(rows, m_rows):
            tx, disputed, conflict = _join_row(m, g, ri)
            page_txs.append((ri, tx))
            if disputed:
                page_disputed.append((ri, disputed))
            amount_conflicts += conflict
        if _too_disputed(len(page_disputed), len(page_txs)):
            pj.error = (f"the model's transaction type contradicts the grid on "
                        f"{len(page_disputed)} of {len(page_txs)} rows on this page "
                        f"({'; '.join(d for _, d in page_disputed)})")
            continue
        pj.joined = len(page_txs)
        pj.disputed = len(page_disputed)
        for ri, tx in page_txs:
            result.transactions.append(tx)
            result.row_indexes.append(ri)
        for ri, disputed in page_disputed:
            result.disputed_rows.append(ri)
            type_conflicts.append(disputed)
    for page_no, m_rows in sorted(paged.items()):
        # Rows the model put on a page the PDF does not have.
        result.pages.append(PageJoin(
            page_no, 0, len(m_rows),
            error=f"the model placed {len(m_rows)} row(s) on page {page_no}, "
                  f"which the PDF does not have"))

    joined = len(result.transactions)
    if _too_disputed(len(type_conflicts), joined):
        raise ScanUnreadable(
            f"the model's transaction type contradicts the grid on "
            f"{len(type_conflicts)} of {joined} rows ({'; '.join(type_conflicts)})")
    if type_conflicts:
        log.info("type disagreement on %d of %d rows, grid kept: %s",
                 len(type_conflicts), joined, "; ".join(type_conflicts))
    if amount_conflicts:
        log.info("model's amount letter differed from the grid on %d of %d rows; "
                 "grid kept", amount_conflicts, joined)
    unread = result.unread_pages
    if unread and not joined:
        raise ScanUnreadable("no page could be joined: " + "; ".join(
            f"page {p.page_no}: {p.error}" for p in unread))
    if unread:
        log.warning("%s", result.note())
    return result


def _too_disputed(disputed: int, joined: int) -> bool:
    """Whether this many disputed rows among this many joined ones is past
    the threshold at the top of the module."""
    return disputed >= MIN_DISPUTED_ROWS and disputed > MAX_DISPUTED_SHARE * joined


def _by_page(model_rows: list[dict]) -> dict[int, list[dict]] | None:
    """The model's rows grouped by the page it put them on, in order; None
    when any row lacks a page number (then the rows are one sequence)."""
    pages: dict[int, list[dict]] = {}
    for m in model_rows:
        try:
            page_no = int(m.get("page"))
        except (TypeError, ValueError):
            return None
        pages.setdefault(page_no, []).append(m)
    return pages or None


def _join_row(m: dict, g, row_index: int) -> tuple[Transaction, str | None, int]:
    """One transaction from a model row and its grid row. Returns it, the
    type dispute (a description, or None), and whether the amount differed."""
    model_action = str(m.get("action") or "").strip().lower() or None
    disputed = None
    if model_action in ACTIONS and g.action and _direction(model_action) != _direction(g.action):
        disputed = f"row {row_index + 1}: model {model_action}, grid {g.action}"
    model_letter = (str(m.get("amount_column") or "").strip().upper()[:1]) or None
    amount_conflict = int(bool(model_letter and g.amount and model_letter != g.amount))

    if g.amount is None:
        log.info("no single amount tick for %r (ticks %s); row kept without one",
                 m.get("asset_name"), g.amount_marks)
    tx = Transaction(
        asset_name=str(m["asset_name"]).strip(),
        action=g.action or "unknown",
        ticker=None,
        asset_type=None,
        owner=(str(m.get("owner") or "").strip().upper() or None),
        tx_date=m.get("tx_date"),
        notification_date=m.get("notification_date"),
        amount_raw=amount_from_column(g.amount),
        cap_gains_over_200=g.cap_gains,
        raw_text=(
            f"(scanned filing: text transcribed by {MODEL}; "
            f"amount column {g.amount or '?'} and type {g.action or '?'} read "
            f"from the printed grid, page {g.page + 1}; model read "
            f"{model_letter or '?'} / {model_action or '?'}"
            + ("; type disputed, grid kept" if disputed else "") + ")"
        ),
    )
    return tx, disputed, amount_conflict


def _direction(action: str) -> str:
    return "sale" if action in ("sale", "sale_partial") else action


def _part_errors(data: dict, grid_pages: list) -> dict[int, str]:
    """Why each page of a part that cannot be joined yields nothing, by
    1-based page number: the part's reply was unusable, or its headings do
    not match the grid on its pages. A scan transcribed in one call is one
    part, and its heading mismatch refuses the filing as it always did."""
    parts = data.get("parts") or [{
        "first_page": 1, "last_page": len(grid_pages),
        "type_columns": data.get("type_columns"),
        "amount_letters": data.get("amount_letters"),
    }]
    errors: dict[int, str] = {}
    for part in parts:
        first, last = int(part["first_page"]), int(part["last_page"])
        reason = part.get("error")
        if not reason:
            layouts = [p.layout for p in grid_pages[first - 1:last] if p.layout is not None]
            reason = _header_mismatch(part, layouts)
            if reason and len(parts) == 1:
                raise ScanUnreadable(reason)
        if reason:
            for page_no in range(first, last + 1):
                errors[page_no] = f"pages {first}-{last}: {reason}"
    return errors


def _header_mismatch(headings: dict, layouts: list) -> str | None:
    """Why the headings the model read do not fit the grid, or None. The
    column counts the grid found must match them, or the count-based meaning
    of the columns is not safe to use.

    One heading list is compared with every layout on the pages it was read
    from, and fits when it matches any of them. A filing is often the
    printed form as a cover page (Purchase, Sale, Exchange) in front of the
    member's own spreadsheet (the same three plus "Capital Gains" and
    "Partial Transaction"): the model gives the spreadsheet's five headings,
    and comparing them with the first page alone refused five filings of 18
    to 41 pages whose every spreadsheet page the grid had read as three plus
    two. Each row is still read by the layout of its own page.

    The flag columns may be counted or not. They are printed beside the
    "Type of Transaction" block, not under it, and the model is asked for
    the headings of the type block: on spreadsheet pages alone it answered
    with all five on some parts of 9116142 and with "Purchase, Sale,
    Exchange" on others. What the count guards is the type block (three
    columns and four mean different things); the flag columns are found by
    their own full-height rules and are only ever none or two.
    """
    if not layouts:
        return None
    letters = str(headings.get("amount_letters") or "").strip().upper()
    found = re.findall(r"[A-K]", letters)
    if found:
        expected = sorted({layout.letters[-1] for layout in layouts})
        if found[-1] not in expected:
            return (f"the grid has amount columns A-{' or A-'.join(expected)} but the "
                    f"model read the headings as {letters!r}")
    columns = headings.get("type_columns")
    if isinstance(columns, list) and columns:
        counts = sorted({n for layout in layouts
                         for n in (layout.type_columns, layout.type_columns + layout.flag_columns)})
        if len(columns) not in counts:
            return (f"the grid has {' or '.join(map(str, counts))} tick columns before "
                    f"the dates but the model read {len(columns)} headings "
                    f"({', '.join(map(str, columns))})")
    return None
