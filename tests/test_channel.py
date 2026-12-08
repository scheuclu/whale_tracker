"""The public Telegram channel mirrors the alert log (channel.py).

The channel gets what the private chat got, as sent, with a link back to the
dashboard, except what would expose the operator's private configuration (the
watchlist) or the pipeline's own errors. An alert is sent once, a failed send
is tried again by the next run, a dry run records nothing, and the step is
bounded and can never cost the private chat a message.
"""

from datetime import datetime, timedelta, timezone

import httpx
import pytest

from whale import channel, db, pipeline, stats, telegram
from whale.config import (Config, ConfigError, TelegramSettings, WatchedMember, WatchlistSettings,
                          _parse_telegram)

BASE = "https://www.fatcatwatch.com"
CHANNEL = "@fatcatwatch"
PELOSI = WatchedMember(name="Nancy Pelosi", bioguide_id="P000197")


@pytest.fixture
def conn(tmp_path):
    c = db.connect(tmp_path / "t.sqlite3")
    yield c
    c.close()


def _config(watch=(), **telegram_settings):
    settings = dict(public_channel=CHANNEL) | telegram_settings
    config = Config(dashboard_url=BASE, telegram=TelegramSettings(**settings),
                    telegram_bot_token="123:abc", telegram_chat_id="42")
    config.watchlist = WatchlistSettings(members=list(watch))
    return config


def _pelosi_filing(conn, filing_date="2026-11-06", first_seen=None, doc="20035780", n=2):
    pid = db.upsert_politician(conn, bioguide_id="P000197", full_name="Nancy Pelosi", first="Nancy",
                               last="Pelosi", chamber="house", party="D", state="CA", district="11",
                               active=1)
    # Seen the day it was filed, as the routine path expects, unless told otherwise.
    extra = {"first_seen_at": first_seen or f"{filing_date}T12:00:00Z"}
    fid = db.insert_filing(conn, chamber="house", doc_id=doc, politician_id=pid,
                           filer_name="Nancy Pelosi", state_district="CA11", filing_type="P",
                           filing_date=filing_date, year=2026, pdf_url=f"http://clerk/{doc}.pdf",
                           status="parsed", **extra)
    rows = [{"tx_date": "2026-10-07", "notification_date": None, "owner": "SP",
             "asset_name": f"Asset {i} - Common Stock", "ticker": f"TK{i}", "asset_type": "ST",
             "action": "sale", "amount_min_cents": 5_000_100, "amount_max_cents": 10_000_000,
             "amount_exact_cents": None, "cap_gains_over_200": None, "description": None,
             "raw_text": ""} for i in range(n)]
    db.replace_transactions(conn, fid, pid, rows)
    conn.commit()
    return fid


def _alert(conn, kind, **kw):
    aid = db.record_alert(conn, kind, kw.pop("ticker", None), kw.pop("direction", None),
                          kw.pop("window_days", 0), kw.pop("count", 1), **kw)
    conn.commit()
    return conn.execute("SELECT * FROM alerts WHERE id = ?", (aid,)).fetchone()


def _clusters(conn):
    return [_alert(conn, stats.CLUSTER_KIND, ticker=t, direction="buy", window_days=90, count=3,
                   message=f"🔥 <b>CLUSTER ALERT — {t}</b>\n3 politicians bought")
            for t in ("AAA", "BBB", "CCC")]


def _rows(conn):
    return {r["alert_id"]: dict(r) for r in conn.execute("SELECT * FROM channel_posts")}


# --- config -------------------------------------------------------------------


def test_the_channel_is_off_unless_named():
    assert Config().telegram.public_channel is None
    assert _parse_telegram({"digest": False}).public_channel is None
    assert _parse_telegram({"public_channel": ""}).public_channel is None
    assert _parse_telegram({"public_channel": "  "}).public_channel is None


def test_a_channel_is_an_at_username_or_a_numeric_id():
    assert _parse_telegram({"public_channel": "@fatcatwatch"}).public_channel == "@fatcatwatch"
    # YAML reads an unquoted id as a number.
    assert _parse_telegram({"public_channel": -1001234567890}).public_channel == "-1001234567890"
    for wrong in ("https://t.me/fatcatwatch", "fatcatwatch", "@abc", True):
        with pytest.raises(ConfigError, match="public_channel"):
            _parse_telegram({"public_channel": wrong})


def test_the_bounds_are_checked():
    settings = _parse_telegram({"public_max_age_hours": 6, "public_max_per_run": 3})
    assert (settings.public_max_age_hours, settings.public_max_per_run) == (6, 3)
    for bad in ({"public_max_age_hours": 0}, {"public_max_per_run": 0},
                {"public_max_per_run": "many"}, {"public_channels": "@fatcatwatch"}):
        with pytest.raises(ConfigError):
            _parse_telegram(bad)


def test_the_shipped_config_leaves_the_channel_off():
    from whale.config import load_config

    assert load_config().telegram.public_channel is None


# --- composing ----------------------------------------------------------------


def test_a_filing_is_sent_as_it_was_with_a_link_to_the_member_page(conn):
    fid = _pelosi_filing(conn)
    sent = "🏛 <b>New filing — Rep. Nancy Pelosi (D-CA11)</b>\nFiled 2026-11-06 · 2 transactions"
    text = channel.compose(conn, _alert(conn, stats.FILING_KIND, filing_id=fid, message=sent), _config())
    assert text == (sent + "\n\n"
                    f'<a href="{BASE}/members/nancy-pelosi-p000197?utm_source=telegram">'
                    "More on FatCat Watch →</a>")


def test_clusters_and_insider_alerts_link_their_ticker_page(conn):
    cluster = _clusters(conn)[0]
    assert f'{BASE}/tickers/AAA?utm_source=telegram"' in channel.compose(conn, cluster, _config())
    insider = _alert(conn, stats.INSIDER_CLUSTER_KIND, ticker="ECVT", direction="buy", window_days=30,
                     count=3, message="🔥 <b>Insider cluster buying — ECVT</b>")
    assert f'{BASE}/tickers/ECVT?utm_source=telegram#insiders"' in channel.compose(conn, insider, _config())
    # Keyed on an issuer CIK: no ticker page to link.
    by_cik = _alert(conn, stats.INSIDER_CLUSTER_KIND, ticker="0002124080", direction="buy",
                    window_days=30, count=3, message="🔥 <b>Insider cluster buying — Aspen</b>")
    assert f'{BASE}/insiders?utm_source=telegram"' in channel.compose(conn, by_cik, _config())


def test_an_unreadable_filing_stays_private(conn):
    pid = db.upsert_politician(conn, bioguide_id="X000001", full_name="X Y", first="X", last="Y",
                               chamber="house", party="R", state="WI", district="8", active=1)
    fid = db.insert_filing(conn, chamber="house", doc_id="1", politician_id=pid, filer_name="X Y",
                           state_district="WI08", filing_type="P", filing_date="2026-11-01", year=2026,
                           pdf_url="http://x/1.pdf", status="failed", parse_method="vision_error")
    note = telegram.format_unparsed("X Y", "R", "WI", "8", "house", "2026-11-01", "http://x/1.pdf",
                                    reason="vision_error: HTTP 503 from the model")
    alert = _alert(conn, stats.FILING_KIND, filing_id=fid, message=note)
    assert channel.compose(conn, alert, _config()) is None
    # Even once the scan is read later: the logged message is still the note.
    _pelosi_filing(conn)  # (rows for another filing do not count)
    db.replace_transactions(conn, fid, pid, [{
        "tx_date": "2026-10-01", "notification_date": None, "owner": None, "asset_name": "A",
        "ticker": "A", "asset_type": "ST", "action": "purchase", "amount_min_cents": 100_100,
        "amount_max_cents": 1_500_000, "amount_exact_cents": None, "cap_gains_over_200": None,
        "description": None, "raw_text": ""}])
    assert channel.compose(conn, alert, _config()) is None


def test_a_watched_members_filing_reads_like_any_other_filing(conn):
    fid = _pelosi_filing(conn)
    watched = [_alert(conn, stats.WATCHLIST_KIND, ticker=f"TK{i}", direction="sell", filing_id=fid,
                      message=f"🚨 <b>WATCHLIST — Rep. Nancy Pelosi (D-CA11)</b>\ntransaction {i + 1} of 2")
               for i in range(2)]
    config = _config(watch=[PELOSI])
    text = channel.compose(conn, watched[0], config)
    assert "WATCHLIST" not in text and "transaction 1 of 2" not in text
    rows = [dict(r) for r in db.transactions_for_filing(conn, fid)]
    filing = channel._filing(conn, fid)
    routine, _ = pipeline.routine_filing_message(conn, config, filing, rows)
    assert text.startswith(routine) and text.startswith("🏛 <b>New filing — Rep. Nancy Pelosi")
    # Once per filing: the other trades of it, and replays, are set aside.
    assert channel.compose(conn, watched[1], config) is None
    replay = _alert(conn, stats.WATCHLIST_KIND, ticker="TK0", direction="sell", filing_id=fid,
                    message="🚨 <b>WATCHLIST — …</b>")
    assert channel.compose(conn, replay, config) is None


def test_a_watched_filing_only_a_watched_member_would_get_announced_is_not_sent(conn):
    # Filed in July, first seen in November: past the 14-day cutoff, so it was
    # announced only because the member is watched. Posting it would say so.
    fid = _pelosi_filing(conn, filing_date="2026-07-01", first_seen="2026-11-06T10:00:00Z")
    alert = _alert(conn, stats.WATCHLIST_KIND, ticker="TK0", direction="sell", filing_id=fid,
                   message="🚨 <b>WATCHLIST</b>")
    assert channel.compose(conn, alert, _config(watch=[PELOSI])) is None
    fresh = _pelosi_filing(conn, filing_date="2026-11-01", first_seen="2026-11-06T10:00:00Z", doc="2")
    alert = _alert(conn, stats.WATCHLIST_KIND, ticker="TK0", direction="sell", filing_id=fresh,
                   message="🚨 <b>WATCHLIST</b>")
    assert channel.compose(conn, alert, _config(watch=[PELOSI])) is not None


def test_an_option_alert_leaves_its_filing_to_the_filings_own_message(conn):
    fid = _pelosi_filing(conn, n=1)
    option = _alert(conn, stats.OPTIONS_KIND, ticker="TK0", filing_id=fid, message="🎯 <b>OPTIONS</b>")
    assert channel.compose(conn, option, _config()).startswith("🏛 <b>New filing")
    _alert(conn, stats.FILING_KIND, filing_id=fid, message="🏛 <b>New filing</b>")
    assert channel.compose(conn, option, _config()) is None


def test_the_late_filing_marker_is_not_a_message(conn):
    _alert(conn, stats.LATE_FILING_KIND, ticker="20035480", direction="house", window_days=45)
    assert channel.pending(conn, 24) == []


def test_without_a_dashboard_url_the_message_goes_without_a_link(conn):
    cluster = _clusters(conn)[0]
    config = _config()
    config.dashboard_url = None
    assert channel.compose(conn, cluster, config) == cluster["message"]


def test_the_link_is_left_off_a_message_already_at_telegrams_limit():
    body = "x" * (telegram.TELEGRAM_LIMIT - 30)
    assert channel.with_link(body, f"{BASE}/tickers/A") == body
    assert channel.with_link("hi", f"{BASE}/tickers/A&<").endswith(
        f'<a href="{BASE}/tickers/A&amp;&lt;">More on FatCat Watch →</a>')


# --- sending ------------------------------------------------------------------


def test_send_channel_posts_html_and_returns_the_message_id():
    seen = {}

    def handler(request: httpx.Request):
        seen["url"] = str(request.url)
        seen["body"] = request.content
        return httpx.Response(200, json={"ok": True, "result": {"message_id": 77}})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert channel.send_channel("123:abc", CHANNEL, "<b>hi</b>", client) == "77"
    assert seen["url"] == "https://api.telegram.org/bot123:abc/sendMessage"
    assert b'"chat_id":"@fatcatwatch"' in seen["body"] and b'"parse_mode":"HTML"' in seen["body"]


def test_send_errors_say_whether_the_message_itself_was_refused():
    def reply(status, description):
        return httpx.MockTransport(lambda r: httpx.Response(
            status, json={"ok": False, "error_code": status, "description": description}))

    cases = [(400, "Bad Request: can't parse entities: unsupported start tag", True),
             (400, "Bad Request: chat not found", False),
             (403, "Forbidden: bot is not a member of the channel chat", False),
             (429, "Too Many Requests: retry after 30", False)]
    for status, description, rejected in cases:
        with httpx.Client(transport=reply(status, description)) as client:
            with pytest.raises(channel.ChannelError) as err:
                channel.send_channel("123:abc", CHANNEL, "hi", client)
        assert err.value.rejected is rejected, description


def test_a_network_failure_does_not_put_the_bot_token_in_the_error():
    def boom(request):
        raise httpx.ConnectError(f"cannot reach {request.url}")

    with httpx.Client(transport=httpx.MockTransport(boom)) as client:
        with pytest.raises(channel.ChannelError) as err:
            channel.send_channel("123:secret-token", CHANNEL, "hi", client)
    assert "secret-token" not in str(err.value)


# --- the step -----------------------------------------------------------------


def test_each_alert_is_sent_once_oldest_first_and_paced(conn):
    alerts = _clusters(conn)
    sent, pauses = [], []
    result = channel.sync(conn, _config(), send=lambda token, chat, text: sent.append((chat, text)) or str(len(sent)),
                          sleep=pauses.append)
    assert result.posted == 3
    assert [chat for chat, _ in sent] == [CHANNEL] * 3
    assert ["AAA" in sent[0][1], "BBB" in sent[1][1], "CCC" in sent[2][1]] == [True] * 3
    assert pauses == [channel.PACE_SECONDS] * 2
    assert _rows(conn)[alerts[0]["id"]] | {"updated_at": None} == {
        "alert_id": alerts[0]["id"], "chat": CHANNEL, "status": "posted", "message_id": "1",
        "attempts": 1, "error": None, "updated_at": None}
    assert channel.sync(conn, _config(), send=lambda *a: pytest.fail("sent twice")).posted == 0


def test_a_dry_run_composes_and_records_nothing(conn):
    _clusters(conn)
    config = _config()
    config.telegram_bot_token = None
    result = channel.sync(conn, config, dry_run=True, send=lambda *a: pytest.fail("a dry run sent"))
    assert len(result.previews) == 3 and _rows(conn) == {}


def test_a_failed_send_stops_the_run_and_is_retried_next_run(conn):
    alerts = _clusters(conn)

    def down(token, chat, text):
        raise channel.ChannelError("HTTP 429: Too Many Requests", 429)

    result = channel.sync(conn, _config(), send=down, sleep=lambda s: None)
    assert (result.posted, result.failed, result.left) == (0, 1, 2) and result.stopped
    assert _rows(conn)[alerts[0]["id"]]["status"] == "failed"
    result = channel.sync(conn, _config(), send=lambda *a: "ok", sleep=lambda s: None)
    assert result.posted == 3 and _rows(conn)[alerts[0]["id"]]["attempts"] == 2


def test_a_message_telegram_refuses_is_not_resent_and_the_rest_go_out(conn):
    alerts = _clusters(conn)

    def picky(token, chat, text):
        if "AAA" in text:
            raise channel.ChannelError("HTTP 400: Bad Request: can't parse entities", 400)
        return "ok"

    result = channel.sync(conn, _config(), send=picky, sleep=lambda s: None)
    assert (result.rejected, result.posted) == (1, 2)
    assert _rows(conn)[alerts[0]["id"]]["status"] == "rejected"
    assert channel.sync(conn, _config(), send=lambda *a: pytest.fail("resent")).posted == 0


def test_sends_per_run_are_capped_and_old_alerts_never_go_out(conn):
    _clusters(conn)
    result = channel.sync(conn, _config(public_max_per_run=2), send=lambda *a: "ok", sleep=lambda s: None)
    assert (result.posted, result.left) == (2, 1)
    later = datetime.now(timezone.utc) + timedelta(hours=25)
    assert channel.sync(conn, _config(), send=lambda *a: pytest.fail("old news"), now=later).posted == 0


def test_the_private_chat_is_never_used_as_the_public_channel(conn):
    _clusters(conn)
    config = _config(public_channel="-1001234567890")
    config.telegram_chat_id = "-1001234567890"
    result = channel.sync(conn, config, send=lambda *a: pytest.fail("sent to the private chat"))
    assert "private chat" in result.stopped and _rows(conn) == {}


def test_without_a_bot_token_nothing_is_sent_or_recorded(conn):
    _clusters(conn)
    config = _config()
    config.telegram_bot_token = None
    result = channel.sync(conn, config, send=lambda *a: pytest.fail("sent without a token"))
    assert result.stopped and _rows(conn) == {}


def test_the_pipeline_step_is_off_by_default_and_never_raises(conn, monkeypatch):
    calls = []
    monkeypatch.setattr(channel, "sync",
                        lambda *a, **k: calls.append(1) or (_ for _ in ()).throw(RuntimeError("down")))
    pipeline._post_to_channel(conn, Config())
    assert calls == []
    pipeline._post_to_channel(conn, _config())  # raises inside; the run carries on
    assert calls == [1]


def test_through_the_pipeline_the_chat_gets_the_watchlist_and_the_channel_a_filing(conn, monkeypatch):
    private = []
    monkeypatch.setattr(telegram, "send_message", lambda token, chat, text, **kw: private.append(text))
    _pelosi_filing(conn, filing_date=datetime.now(timezone.utc).date().isoformat())
    config = _config(watch=[PELOSI])
    assert pipeline.notify_pending(conn, config) == 2
    assert all(t.startswith("🚨 <b>WATCHLIST") for t in private)
    public = []
    result = channel.sync(conn, config, send=lambda token, chat, text: public.append(text) or "1",
                          sleep=lambda s: None)
    assert (result.posted, result.skipped) == (1, 1)
    assert "🏛 <b>New filing — Rep. Nancy Pelosi (D-CA11)</b>\nFiled" in public[0]
    assert "WATCHLIST" not in public[0] and "TK0" in public[0] and "TK1" in public[0]


def test_the_migration_adds_the_table(tmp_path):
    raw = db.connect(tmp_path / "m.sqlite3")
    raw.execute("DROP TABLE channel_posts")
    raw.execute("PRAGMA user_version = 18")
    raw.commit()
    raw.close()
    again = db.connect(tmp_path / "m.sqlite3")
    assert again.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION >= 19
    assert again.execute("SELECT COUNT(*) FROM channel_posts").fetchone()[0] == 0
    again.close()
