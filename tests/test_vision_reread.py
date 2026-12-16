"""Scans an older join left partly unread are read again once per
`vision.JOIN_VERSION`, and the new reading replaces the stored one only when
it joins more rows. The filing stays on the dashboard throughout: its status
and rows are never touched by an attempt that fails or reads less.
"""

import json

import pytest

from whale import db, pipeline, vision
from whale.config import Config
from whale.ptr import Transaction
from whale.vision import ScannedFiling, ScanUnreadable, VisionServiceError

CONFIG = Config(vision_enabled=True, gemini_api_key="k", vision_budget_seconds=480)


def _tx(i):
    return Transaction(asset_name=f"Asset {i}", action="purchase", amount_raw="$1,001 - $15,000",
                       tx_date="2026-09-01")


def _reading(n):
    return ScannedFiling(filer_name="X", state_district="CA17", transactions=[_tx(i) for i in range(n)])


@pytest.fixture
def conn(tmp_path, monkeypatch):
    c = db.connect(tmp_path / "t.sqlite3")
    monkeypatch.setattr(pipeline.house, "fetch_pdf", lambda url: b"%PDF")
    monkeypatch.setattr(pipeline, "_capture_scan", lambda *a, **k: None)
    yield c
    c.close()


def _scan(conn, doc, rows=2, page_errors=("the grid found 17 transaction row(s) on this page but the model placed 18 here",),
          status="backfilled", updated="2026-11-01T00:00:00Z"):
    fid = db.insert_filing(conn, chamber="house", doc_id=doc, politician_id=None, filer_name="X",
                           state_district="CA17", filing_type="P", filing_date="2026-10-01", year=2026,
                           pdf_url=f"http://x/{doc}.pdf", status=status, parse_method="vision")
    db.replace_transactions(conn, fid, None, [pipeline._transaction_row(_tx(i)) for i in range(rows)])
    for page_no, error in enumerate((None, *page_errors), 1):
        conn.execute("INSERT INTO scan_pages (filing_id, page_no, width, height, dpi, rotation, png, error) "
                     "VALUES (?, ?, 10, 10, 110, 0, x'00', ?)", (fid, page_no, error))
    conn.execute("UPDATE filings SET updated_at = ? WHERE id = ?", (updated, fid))
    conn.commit()
    return fid


def _version_began(conn, at="2026-12-16T00:47:49Z"):
    conn.execute("INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?)",
                 (pipeline.REFUSED_RETRY_STATE, str(vision.JOIN_VERSION), at))
    conn.commit()


def _rows(conn, fid):
    return conn.execute("SELECT COUNT(*) FROM transactions WHERE filing_id = ?", (fid,)).fetchone()[0]


def _status(conn, fid):
    return conn.execute("SELECT status, last_error FROM filings WHERE id = ?", (fid,)).fetchone()


def _parse(result):
    def parse(pdf, config, allow_vision=True, timeout=None):
        if isinstance(result, Exception):
            raise result
        return result, "vision"
    return parse


def test_a_better_reading_replaces_the_stored_one_and_the_filing_keeps_its_status(conn, monkeypatch):
    fid = _scan(conn, "9116437", status="notified")
    _version_began(conn)
    better = _reading(5)
    better.pages = [vision.PageJoin(1, 5, 5, joined=5), vision.PageJoin(2, 3, 4, error="the grid found 3 …")]
    monkeypatch.setattr(pipeline, "_parse_bytes", _parse(better))
    assert pipeline.reread_partial_scans(conn, CONFIG, 480) == 1
    assert _rows(conn, fid) == 5
    status, note = _status(conn, fid)
    assert status == "notified" and note.startswith("partially read: 1 page(s)")
    state = json.loads(db.get_state(conn, pipeline.PARTIAL_REREAD_STATE))
    assert state["version"] == vision.JOIN_VERSION and state["done"] == ["9116437"]
    # Once per version.
    monkeypatch.setattr(pipeline, "_parse_bytes", lambda *a, **k: pytest.fail("read twice"))
    assert pipeline.reread_partial_scans(conn, CONFIG, 480) == 0


@pytest.mark.parametrize("result", [_reading(2), _reading(1), ScanUnreadable("the model's reply was not usable JSON")])
def test_a_reading_that_is_no_better_or_refused_leaves_the_filing_alone(conn, monkeypatch, result):
    fid = _scan(conn, "9115726")
    _version_began(conn)
    before = _status(conn, fid)
    monkeypatch.setattr(pipeline, "_parse_bytes", _parse(result))
    assert pipeline.reread_partial_scans(conn, CONFIG, 480) == 0
    assert _rows(conn, fid) == 2 and tuple(_status(conn, fid)) == tuple(before)
    assert json.loads(db.get_state(conn, pipeline.PARTIAL_REREAD_STATE))["done"] == ["9115726"]


def test_a_failed_model_call_stops_the_step_and_is_tried_next_run(conn, monkeypatch):
    first = _scan(conn, "a")
    _scan(conn, "b")
    _version_began(conn)
    calls = []

    def down(*a, **k):
        calls.append(1)
        raise VisionServiceError("HTTP 503", 503)

    monkeypatch.setattr(pipeline, "_parse_bytes", down)
    assert pipeline.reread_partial_scans(conn, CONFIG, 480) == 0
    assert calls == [1] and _rows(conn, first) == 2
    assert db.get_state(conn, pipeline.PARTIAL_REREAD_STATE) is None
    monkeypatch.setattr(pipeline, "_parse_bytes", _parse(_reading(3)))
    assert pipeline.reread_partial_scans(conn, CONFIG, 480) == 2


def test_only_scans_read_by_an_older_join_with_pages_missing_are_read_again(conn, monkeypatch):
    _scan(conn, "older")
    _scan(conn, "read-under-this-version", updated="2026-12-16T08:46:22Z")
    _scan(conn, "separator-sheet-only", page_errors=("no table on this page",))
    _scan(conn, "complete", page_errors=())
    _version_began(conn)
    seen = []

    def parse(pdf, config, allow_vision=True, timeout=None):
        seen.append(timeout)
        return _reading(3), "vision"

    monkeypatch.setattr(pipeline, "_parse_bytes", parse)
    monkeypatch.setattr(pipeline.house, "fetch_pdf", lambda url: url.encode())
    assert pipeline.reread_partial_scans(conn, CONFIG, 480) == 1
    assert json.loads(db.get_state(conn, pipeline.PARTIAL_REREAD_STATE))["done"] == ["older"]


def test_the_step_shares_the_runs_model_budget(conn, monkeypatch):
    _scan(conn, "a")
    _version_began(conn)
    monkeypatch.setattr(pipeline, "_parse_bytes", lambda *a, **k: pytest.fail("no budget left"))
    tally = pipeline.RunTally()
    tally.vision_seconds = 450.0                      # parse_pending spent most of 480 s
    pipeline._reread_partial_scans(conn, CONFIG, tally)
    seen = []
    monkeypatch.setattr(pipeline, "_parse_bytes",
                        lambda pdf, config, allow_vision=True, timeout=None: seen.append(timeout) or (_reading(3), "vision"))
    tally.vision_seconds = 100.0
    pipeline._reread_partial_scans(conn, CONFIG, tally)
    assert seen == [380.0] and tally.scans_transcribed == 1


def test_without_vision_nothing_is_read(conn, monkeypatch):
    _scan(conn, "a")
    _version_began(conn)
    monkeypatch.setattr(pipeline, "_parse_bytes", lambda *a, **k: pytest.fail("vision is off"))
    assert pipeline.reread_partial_scans(conn, Config(vision_enabled=False, gemini_api_key="k"), 480) == 0
    assert pipeline.reread_partial_scans(conn, Config(vision_enabled=True, gemini_api_key=None), 480) == 0


def test_parse_pending_reports_its_model_time(tmp_path, monkeypatch):
    import itertools

    c = db.connect(tmp_path / "t.sqlite3")
    db.insert_filing(c, chamber="house", doc_id="s", politician_id=None, filer_name="X", state_district="CA01",
                     filing_type="P", filing_date="2026-10-01", year=2026, pdf_url="http://x/s.pdf", status="new")
    c.commit()
    monkeypatch.setattr(pipeline.house, "fetch_pdf", lambda url: b"scan")
    monkeypatch.setattr(pipeline, "_parse_bytes", lambda *a, **k: (_reading(1), "vision"))
    monkeypatch.setattr(pipeline, "_capture_scan", lambda *a, **k: None)
    tally = pipeline.RunTally()
    clock = itertools.count(0, 120)
    pipeline.parse_pending(c, CONFIG, clock=lambda: next(clock), tally=tally)
    assert tally.vision_seconds == 120
    c.close()
