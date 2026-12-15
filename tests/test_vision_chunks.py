"""Long scans are transcribed in parts (CHUNK_PAGES) and the headings are
checked per part against the layouts on that part's pages.

Two things refused every long spreadsheet filing before: one reply for 41
or 56 pages broke off at the model's output limit, and the headings were
compared with the first page alone, which is the printed cover form and
not the spreadsheet behind it. The model is never called here.
"""

import io
import threading

import pytest

from whale import paper_form, vision
from whale.paper_form import GridPage, GridReading, GridRow, Layout
from whale.vision import (ScanUnreadable, VisionServiceError, chunk_ranges, join, merge_parts,
                          parse_scanned, split_pdf, transcribe_in_parts)

COVER = Layout(3, 0, 11)         # the printed form: Purchase, Sale, Exchange
SHEET = Layout(3, 2, 11)         # the spreadsheet: those, Capital Gains, Partial
SHEET_HEADINGS = ["Purchase", "Sale", "Exchange", "Capital Gains Exceed $200", "Partial Transaction"]


def page(index, n_rows, layout=SHEET):
    rows = [GridRow(page=index, top=100 * i, bottom=100 * i + 60, layout=layout,
                    amount_marks=[1], type_marks=[0], date_ink=0.2) for i in range(n_rows)]
    return GridPage(index, 0, rows, layout)


def reply(*pages, headings=SHEET_HEADINGS, **extra):
    """A part's transcription: one purchase per given page number."""
    data = {"filer_name": None, "state_district": None, "type_columns": headings,
            "amount_letters": "A-K", "transactions": [
                {"page": p, "asset_name": f"Asset p{p} #{i}", "action": "purchase",
                 "amount_column": "B", "tx_date": "2026-05-01"} for i, p in enumerate(pages)]}
    data.update(extra)
    return data


def pdf(n_pages: int) -> bytes:
    from PIL import Image

    pages = [Image.new("L", (220, 170), 255) for _ in range(n_pages)]
    buf = io.BytesIO()
    pages[0].save(buf, format="PDF", save_all=True, append_images=pages[1:])
    return buf.getvalue()


# --- the parts -------------------------------------------------------------------


def test_a_short_scan_is_one_part_and_a_long_one_is_filled_evenly():
    assert chunk_ranges(1) == [(0, 1)]
    assert chunk_ranges(8) == [(0, 8)]
    assert chunk_ranges(9) == [(0, 5), (5, 9)]
    assert [b - a for a, b in chunk_ranges(41)] == [7, 7, 7, 7, 7, 6]
    assert [b - a for a, b in chunk_ranges(56)] == [8] * 7
    for n in range(1, 120):
        ranges = chunk_ranges(n)
        assert ranges[0][0] == 0 and ranges[-1][1] == n
        assert all(a[1] == b[0] for a, b in zip(ranges, ranges[1:]))
        assert all(0 < b - a <= vision.CHUNK_PAGES for a, b in ranges)


def test_split_pdf_copies_each_range_into_its_own_file():
    import pdfplumber

    parts = split_pdf(pdf(11), [(0, 6), (6, 11)])
    counts = []
    for part in parts:
        with pdfplumber.open(io.BytesIO(part)) as doc:
            counts.append(len(doc.pages))
    assert counts == [6, 5]


def test_split_pdf_declines_a_file_whose_page_count_is_not_the_grids():
    assert split_pdf(pdf(3), [(0, 5), (5, 10)]) is None


def test_a_short_scan_is_sent_whole_with_the_whole_timeout():
    seen = []

    def call(part, left):
        seen.append((part, left))
        return reply(1)

    assert transcribe_in_parts(b"pdf", 8, call, timeout=300) == reply(1)
    assert seen == [(b"pdf", 300)]


def test_a_long_scan_is_sent_in_parts_and_rows_get_the_filings_page_numbers(monkeypatch):
    monkeypatch.setattr(vision, "split_pdf", lambda b, ranges: [f"part{i}".encode() for i in range(len(ranges))])

    def call(part, left):
        if part == b"part0":
            return reply(1, 2, 5, filer_name="Member", state_district="CA17", headings=["Purchase", "Sale", "Exchange"])
        return reply(1, 4, 4)

    data = transcribe_in_parts(b"pdf", 9, call)
    assert [m["page"] for m in data["transactions"]] == [1, 2, 5, 6, 9, 9]
    assert data["filer_name"] == "Member" and data["state_district"] == "CA17"
    assert [(p["first_page"], p["last_page"], len(p["type_columns"]), p["error"])
            for p in data["parts"]] == [(1, 5, 3, None), (6, 9, 5, None)]


def test_parts_are_in_flight_together_but_never_more_than_the_workers(monkeypatch):
    monkeypatch.setattr(vision, "split_pdf", lambda b, ranges: [b"p"] * len(ranges))
    lock, state = threading.Lock(), {"now": 0, "peak": 0}
    gate = threading.Barrier(vision.CHUNK_WORKERS, timeout=5)

    def call(part, left):
        with lock:
            state["now"] += 1
            state["peak"] = max(state["peak"], state["now"])
        try:
            gate.wait()
        except threading.BrokenBarrierError:
            pass
        with lock:
            state["now"] -= 1
        return reply()

    transcribe_in_parts(b"pdf", vision.CHUNK_PAGES * vision.CHUNK_WORKERS * 2, call)
    assert state["peak"] == vision.CHUNK_WORKERS


def test_an_unusable_reply_costs_its_part_only(monkeypatch):
    monkeypatch.setattr(vision, "split_pdf", lambda b, ranges: [b"a", b"b"])

    def call(part, left):
        if part == b"a":
            raise ScanUnreadable("the model's reply was not usable JSON: cut off")
        return reply(1, 2)

    data = transcribe_in_parts(b"pdf", 9, call)
    assert [m["page"] for m in data["transactions"]] == [6, 7]
    assert data["parts"][0]["error"].startswith("the model's reply was not usable JSON")

    grid = GridReading([page(i, 1) for i in range(5)] + [page(5, 1), page(6, 1), page(7, 0), page(8, 0)])
    parsed = join(data, grid)
    assert parsed.row_indexes == [5, 6]
    assert [p.page_no for p in parsed.unread_pages] == [1, 2, 3, 4, 5]
    assert parsed.unread_pages[0].error.startswith("pages 1-5: the model's reply was not usable JSON")


def test_no_usable_part_refuses_the_scan(monkeypatch):
    monkeypatch.setattr(vision, "split_pdf", lambda b, ranges: [b"a", b"b"])

    def call(part, left):
        raise ScanUnreadable("the model returned an empty reply")

    with pytest.raises(ScanUnreadable, match="no part of the scan could be transcribed; pages 1-5: the model returned"):
        transcribe_in_parts(b"pdf", 9, call)


def test_a_failed_call_ends_the_attempt_and_the_parts_not_started_are_not_sent(monkeypatch):
    monkeypatch.setattr(vision, "CHUNK_WORKERS", 1)
    monkeypatch.setattr(vision, "split_pdf", lambda b, ranges: [bytes([i]) for i in range(len(ranges))])
    sent = []

    def call(part, left):
        sent.append(part)
        if part == b"\x01":
            raise VisionServiceError("credits depleted", 402)
        return reply()

    with pytest.raises(VisionServiceError, match="credits depleted") as info:
        transcribe_in_parts(b"pdf", 40, call, timeout=300)
    assert info.value.halts_run and not info.value.timed_out
    assert sent == [b"\x00", b"\x01"]


def test_each_part_is_given_what_is_left_and_none_starts_under_the_floor(monkeypatch):
    monkeypatch.setattr(vision, "CHUNK_WORKERS", 1)
    monkeypatch.setattr(vision, "split_pdf", lambda b, ranges: [b"p"] * len(ranges))
    clock = {"t": 1000.0}
    monkeypatch.setattr(vision.time, "monotonic", lambda: clock["t"])
    given = []

    def call(part, left):
        given.append(left)
        clock["t"] += 100
        return reply()

    with pytest.raises(VisionServiceError, match="ran out before pages 17-24 were sent") as info:
        transcribe_in_parts(b"pdf", 40, call, timeout=250)
    assert given == [250, 150]          # 50 s left is under the 60 s floor
    assert info.value.timed_out and info.value.elapsed == 200


def test_a_row_the_model_places_outside_its_part_sets_the_part_aside():
    data = merge_parts([(0, 5), (5, 9)], [reply(1, 6), reply(1)])
    assert "placed a row on page 6 of a 5-page part" in data["parts"][0]["error"]
    assert [m["page"] for m in data["transactions"]] == [6]
    no_page = reply(1)
    del no_page["transactions"][0]["page"]
    data = merge_parts([(0, 5), (5, 6)], [no_page, no_page])
    assert data["parts"][0]["error"] and not data["parts"][1]["error"]   # a one-page part needs none
    assert [m["page"] for m in data["transactions"]] == [6]


# --- the headings ------------------------------------------------------------------


def test_a_cover_form_before_a_spreadsheet_no_longer_refuses_the_filing():
    # 9116142 and four more: page 1 is the printed form, the rest the
    # member's spreadsheet, and the model gives the spreadsheet's headings.
    grid = GridReading([page(0, 0, COVER), page(1, 2), page(2, 1)])
    parsed = join(reply(2, 2, 3), grid)
    assert parsed.row_indexes == [0, 1, 2] and parsed.note() is None
    # The cover's own headings fit as well.
    assert join(reply(2, 2, 3, headings=["Purchase", "Sale", "Exchange"]), grid).note() is None


def test_the_flag_columns_may_be_left_out_of_the_headings():
    # Spreadsheet pages only, and the model lists the type block alone.
    grid = GridReading([page(0, 1), page(1, 1)])
    assert join(reply(1, 2, headings=["Purchase", "Sale", "Exchange"]), grid).note() is None
    with pytest.raises(ScanUnreadable, match="grid has 3 or 5 tick columns before the dates but the model read 4"):
        join(reply(1, 2, headings=["Purchase", "Sale", "Partial Sale", "Exchange"]), grid)


def test_headings_no_page_has_still_refuse_a_scan_read_in_one_call():
    grid = GridReading([page(0, 0, COVER), page(1, 1)])
    with pytest.raises(ScanUnreadable, match="grid has 3 or 5 tick columns before the dates but the model read 4"):
        join(reply(2, headings=["Purchase", "Sale", "Partial Sale", "Exchange"]), grid)
    with pytest.raises(ScanUnreadable, match="amount columns A-K but the model read"):
        join(reply(2, amount_letters="A-J"), grid)


def test_a_part_whose_headings_do_not_fit_its_own_pages_is_set_aside_alone():
    grid = GridReading([page(0, 1, COVER), page(1, 1)])
    data = merge_parts([(0, 1), (1, 2)], [reply(1), reply(1)])   # five headings on the cover page
    data["parts"][0]["type_columns"] = ["Purchase", "Sale", "Partial Sale", "Exchange"]
    parsed = join(data, grid)
    assert parsed.row_indexes == [1]
    assert parsed.unread_pages[0].error.startswith("pages 1-1: the grid has 3 tick columns")
    # Five headings on a cover page of three is the spreadsheet's list: no layout here has it.
    assert join(merge_parts([(0, 1), (1, 2)], [reply(1), reply(1)]), grid).lost_rows == 1
    assert parsed.lost_rows == 1


# --- end to end ---------------------------------------------------------------------


def test_parse_scanned_reads_a_long_scan_part_by_part(monkeypatch):
    n = 2 * vision.CHUNK_PAGES + 1
    grid = GridReading([page(0, 0, COVER)] + [page(i, 2) for i in range(1, n)])
    monkeypatch.setattr(paper_form, "read_pdf", lambda b: grid)
    sizes = []

    def transcribe(part, api_key):
        import pdfplumber

        with pdfplumber.open(io.BytesIO(part)) as doc:
            pages = len(doc.pages)
        first = not sizes
        sizes.append(pages)
        placed = [p for p in range(1, pages + 1) for _ in range(2)]
        return reply(*(placed[2:] if first else placed), filer_name="Member" if first else None)

    monkeypatch.setattr(vision, "CHUNK_WORKERS", 1)
    parsed = parse_scanned(pdf(n), "key", transcribe=transcribe)
    assert sizes == [6, 6, 5]
    assert len(parsed.transactions) == 2 * (n - 1) and parsed.note() is None
    assert parsed.filer_name == "Member"
    assert parsed.row_indexes == list(range(2 * (n - 1)))
