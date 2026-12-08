"""Public Telegram channel: the alert log, mirrored (`telegram.public_channel`).

Every message the pipeline delivers to the operator's chat is a row in
`alerts` (db.record_alert). This step sends the ones a public channel should
carry to the channel named in `telegram.public_channel`, with the same bot,
and records each in `channel_posts`, so an alert reaches the channel once and
a failed send is tried again by the next run. The private chat is untouched:
the step runs after every message step, nothing here can hold a message back,
and it never raises into the pipeline.

What the channel carries, and why:

- `filing`, `cluster`, `insider_filing`, `insider_cluster`: the message as
  it was sent (`alerts.message`), so the channel reads exactly like the chat
  and follows the same range rules. A filing nobody could read is the
  exception: its message carries the pipeline's own error, an operator's
  note, and the dashboard's scans page is where the public sees those.
- `watchlist` (and `options`, the same per-trade shape): never the per-trade
  message. The watchlist is the operator's private configuration, and a
  "🚨 WATCHLIST" header, or a filing arriving split per trade, would say
  who is on it. The first such alert of a filing posts that filing as the
  routine filing message (`pipeline.routine_filing_message`, rebuilt from
  the stored rows), unless the filing had its own `filing` message; later
  rows and replays are skipped. A watched filing the routine path would not
  have announced at all — already older than `ingest.max_filing_age_days`
  when it was first seen, which only a watched member bypasses — is skipped
  too, since posting it would single the member out.
- `late_filing` is a marker, not a message; the filing's own message says
  it was late.

Each post ends with a link to the dashboard page it is about, tagged
`utm_source=telegram`. Bounded like the X mirror: alerts older than
`telegram.public_max_age_hours` are never sent (which also keeps the first
run after turning the channel on from replaying the history), at most
`telegram.public_max_per_run` per run, paced to Telegram's per-chat limit,
and the first failed send ends the step for the run.
"""

from __future__ import annotations

import logging
import re
import sqlite3
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone

import httpx

from . import db, house, stats, telegram
from .config import Config

log = logging.getLogger(__name__)

API_URL = "https://api.telegram.org/bot{token}/sendMessage"
UTM = "utm_source=telegram"
SITE_NAME = "FatCat Watch"

# Sent as they were sent to the chat.
FORWARDED_KINDS = (stats.FILING_KIND, stats.CLUSTER_KIND, stats.INSIDER_FILING_KIND,
                   stats.INSIDER_CLUSTER_KIND)
# One message per trade of a filing: the channel gets the filing instead, once.
PER_TRADE_KINDS = (stats.WATCHLIST_KIND, stats.OPTIONS_KIND)
CARRIED_KINDS = FORWARDED_KINDS + PER_TRADE_KINDS

# Telegram lets a bot post about 20 messages a minute to one chat.
PACE_SECONDS = 3.1
TIMEOUT_SECONDS = 15
# Room kept under Telegram's limit when the link is added: `len` counts code
# points with the HTML tags, Telegram counts UTF-16 units without them.
_LINK_MARGIN = 64
_CIK_RE = re.compile(r"\d{10}")
# A 400 that is about this message, not about the channel or the bot: the
# same text would be refused again, so it is never resent.
_MESSAGE_FAULTS = ("can't parse entities", "message is too long", "text must be non-empty")


# --- composing ----------------------------------------------------------------


def compose(conn: sqlite3.Connection, alert, config: Config) -> str | None:
    """The channel post for one alert row, or None when the channel does not
    carry it (see the module docstring)."""
    kind = alert["kind"]
    if kind in PER_TRADE_KINDS:
        body = _filing_for_per_trade(conn, alert, config)
    elif kind == stats.FILING_KIND:
        body = alert["message"]
        if telegram.is_unparsed_message(body) or not _has_rows(conn, alert["filing_id"]):
            body = None
    elif kind in FORWARDED_KINDS:
        body = alert["message"]
    else:
        return None
    if not body:
        return None
    return with_link(body, page_url(conn, alert, config.dashboard_url))


def with_link(body: str, url: str | None) -> str:
    """`body` and a last line linking to `url`, when it fits."""
    if not url:
        return body
    link = f'\n\n<a href="{telegram.esc(url)}">More on {SITE_NAME} →</a>'
    if len(body) + len(link) > telegram.TELEGRAM_LIMIT - _LINK_MARGIN:
        return body
    return body + link


def _has_rows(conn, filing_id: int | None) -> bool:
    if filing_id is None:
        return False
    return conn.execute("SELECT 1 FROM transactions WHERE filing_id = ? LIMIT 1",
                        (filing_id,)).fetchone() is not None


def _filing(conn, filing_id: int | None):
    """The filing joined to its member, the shape `db.filings_by_status` gives."""
    if filing_id is None:
        return None
    return conn.execute(
        """SELECT f.*, p.full_name AS member_name, p.party, p.bioguide_id,
                  p.chamber AS member_chamber
           FROM filings f LEFT JOIN politicians p ON p.id = f.politician_id
           WHERE f.id = ?""", (filing_id,)).fetchone()


def _carries_filing(conn, alert) -> bool:
    """Whether this per-trade alert is the one that posts its filing: the
    filing had no `filing` message of its own, and this is the first per-trade
    alert logged for it (a replayed watchlist filing logs its repeats). The
    rule the X mirror uses (xpost._carries_filing)."""
    if alert["filing_id"] is None:
        return False
    marks = ", ".join("?" for _ in PER_TRADE_KINDS)
    row = conn.execute(
        f"""SELECT SUM(kind = ?) AS filing_alerts,
                   MIN(CASE WHEN kind IN ({marks}) THEN id END) AS first_per_trade
            FROM alerts WHERE filing_id = ?""",
        (stats.FILING_KIND, *PER_TRADE_KINDS, alert["filing_id"])).fetchone()
    return not row["filing_alerts"] and row["first_per_trade"] == alert["id"]


def announced_routinely(filing, config: Config) -> bool:
    """Whether the routine path would have announced this filing: it was
    within `ingest.max_filing_age_days` when the pipeline first saw it. Only
    a watched member's filing is announced otherwise."""
    try:
        seen = date.fromisoformat((filing["first_seen_at"] or "")[:10])
    except ValueError:
        return False
    return house.is_recent(filing["filing_date"], config.ingest.max_filing_age_days, today=seen)


def _filing_for_per_trade(conn, alert, config: Config) -> str | None:
    if not _carries_filing(conn, alert):
        return None
    filing = _filing(conn, alert["filing_id"])
    if filing is None or not announced_routinely(filing, config):
        return None
    rows = [dict(r) for r in db.transactions_for_filing(conn, filing["id"])]
    if not rows:
        return None
    from . import pipeline

    text, _ = pipeline.routine_filing_message(conn, config, filing, rows)
    return text


def page_url(conn, alert, base_url: str | None) -> str | None:
    """The dashboard page an alert is about, tagged for the channel; None
    without `dashboard.url` (a relative link is not clickable in Telegram)."""
    if not base_url:
        return None
    kind = alert["kind"]
    path, fragment = None, ""
    if kind == stats.FILING_KIND or kind in PER_TRADE_KINDS:
        filing = _filing(conn, alert["filing_id"])
        if filing is not None:
            path = telegram.member_page_url(filing["member_name"] or filing["filer_name"], None,
                                            filing["bioguide_id"])
    elif kind == stats.CLUSTER_KIND:
        if alert["ticker"]:
            path = telegram.ticker_page_url(alert["ticker"])
    elif kind in (stats.INSIDER_FILING_KIND, stats.INSIDER_CLUSTER_KIND):
        symbol = alert["ticker"]
        if symbol and not _CIK_RE.fullmatch(symbol):
            path, fragment = telegram.ticker_page_url(symbol), "#insiders"
        elif kind == stats.INSIDER_FILING_KIND and alert["insider_filing_id"] is not None:
            owner = conn.execute(
                """SELECT o.insider_cik, i.name FROM insider_filing_owners o
                   LEFT JOIN insiders i ON i.cik = o.insider_cik
                   WHERE o.filing_id = ? ORDER BY o.owner_index LIMIT 1""",
                (alert["insider_filing_id"],)).fetchone()
            if owner is not None:
                slug = telegram._slugify(owner["name"] or "") or "insider"
                path = f"/insiders/{slug}-{owner['insider_cik']}"
        if path is None:
            path = "/insiders"
    if path is None:
        return None
    return f"{base_url.rstrip('/')}{path}?{UTM}{fragment}"


# --- sending ------------------------------------------------------------------


class ChannelError(Exception):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status

    @property
    def rejected(self) -> bool:
        """Telegram refused this message itself (bad HTML, too long): sending
        it again would be refused again. Anything else — a rate limit, the bot
        not an admin of the channel, a wrong channel name, an outage — is the
        same for every message, and ends the step for the run."""
        return self.status == 400 and any(f in str(self).lower() for f in _MESSAGE_FAULTS)


def send_channel(bot_token: str, chat: str, text: str, client: httpx.Client | None = None) -> str:
    """Post `text` (Telegram HTML) to `chat`; returns the message id, or
    raises ChannelError. One attempt: a retry is the next run's job."""
    http = client if client is not None else httpx.Client(timeout=TIMEOUT_SECONDS)
    try:
        res = http.post(API_URL.format(token=bot_token),
                        json={"chat_id": chat, "text": text, "parse_mode": "HTML",
                              "disable_web_page_preview": True})
    except httpx.HTTPError as exc:
        # The URL carries the bot token; the exception text must not.
        raise ChannelError(f"request failed: {type(exc).__name__}") from None
    finally:
        if client is None:
            http.close()
    try:
        body = res.json()
    except ValueError:
        body = {}
    if res.status_code != 200 or not body.get("ok"):
        detail = body.get("description") if isinstance(body, dict) else None
        raise ChannelError(f"HTTP {res.status_code}: {(detail or res.text)[:300]}", res.status_code)
    try:
        return str(body["result"]["message_id"])
    except (KeyError, TypeError) as exc:
        raise ChannelError(f"unexpected reply: {res.text[:300]}", res.status_code) from exc


# --- the step -----------------------------------------------------------------


@dataclass
class Result:
    posted: int = 0
    failed: int = 0
    rejected: int = 0
    skipped: int = 0
    left: int = 0
    stopped: str | None = None
    previews: list[str] = field(default_factory=list)

    def summary(self) -> str:
        out = (f"{self.posted} posted, {self.failed} failed, {self.rejected} rejected, "
               f"{self.skipped} not for the channel, {self.left} left for the next run")
        return out + (f"; stopped: {self.stopped}" if self.stopped else "")


def pending(conn: sqlite3.Connection, max_age_hours: float, now: datetime | None = None) -> list:
    """Alerts of a carried kind, young enough, not yet sent or set aside."""
    now = now or datetime.now(timezone.utc)
    since = (now - timedelta(hours=max_age_hours)).strftime("%Y-%m-%dT%H:%M:%SZ")
    marks = ", ".join("?" for _ in CARRIED_KINDS)
    return conn.execute(
        f"""SELECT a.* FROM alerts a LEFT JOIN channel_posts c ON c.alert_id = a.id
            WHERE a.kind IN ({marks}) AND a.fired_at >= ?
              AND (c.alert_id IS NULL OR c.status = 'failed')
            ORDER BY a.fired_at, a.id""", (*CARRIED_KINDS, since)).fetchall()


def _record(conn, alert_id: int, chat: str, status: str, message_id: str | None = None,
            error: str | None = None) -> None:
    conn.execute(
        """INSERT INTO channel_posts (alert_id, chat, status, message_id, attempts, error, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(alert_id) DO UPDATE SET chat = excluded.chat, status = excluded.status,
             message_id = excluded.message_id, attempts = channel_posts.attempts + excluded.attempts,
             error = excluded.error, updated_at = excluded.updated_at""",
        (alert_id, chat, status, message_id, 0 if status == "skipped" else 1, error, db.now_iso()))
    conn.commit()


def sync(conn: sqlite3.Connection, config: Config, dry_run: bool = False,
         send=send_channel, now: datetime | None = None, sleep=time.sleep) -> Result:
    """Send what is pending to the channel, oldest first, at most
    `telegram.public_max_per_run`. A dry run composes the same posts and
    records nothing."""
    result = Result()
    settings = config.telegram
    chat = settings.public_channel
    if not chat:
        result.stopped = "telegram.public_channel is not set"
        return result
    if config.telegram_chat_id and chat == config.telegram_chat_id.strip():
        # The private chat named as the public channel would get every
        # message twice; refuse rather than guess which one was meant.
        result.stopped = "telegram.public_channel is the private chat (TELEGRAM_CHAT_ID)"
        return result
    if not config.telegram_bot_token and not dry_run:
        result.stopped = "TELEGRAM_BOT_TOKEN is not set"
        return result
    queue = pending(conn, settings.public_max_age_hours, now)
    for i, alert in enumerate(queue):
        if result.posted + result.failed + result.rejected >= settings.public_max_per_run:
            result.left = len(queue) - i
            break
        text = compose(conn, alert, config)
        if text is None:
            result.skipped += 1
            if not dry_run:
                _record(conn, alert["id"], chat, "skipped")
            continue
        if dry_run:
            result.previews.append(text)
            result.posted += 1
            continue
        if result.posted + result.rejected:
            sleep(PACE_SECONDS)
        try:
            message_id = send(config.telegram_bot_token, chat, text)
        except ChannelError as exc:
            if exc.rejected:
                result.rejected += 1
                _record(conn, alert["id"], chat, "rejected", error=str(exc)[:300])
                log.warning("channel: alert %s refused by Telegram, not resent: %s", alert["id"], exc)
                continue
            result.failed += 1
            _record(conn, alert["id"], chat, "failed", error=str(exc)[:300])
            log.warning("channel: alert %s not sent: %s", alert["id"], exc)
            result.stopped = str(exc)[:160]
            result.left = len(queue) - i - 1
            break
        _record(conn, alert["id"], chat, "posted", message_id=message_id)
        result.posted += 1
        log.info("channel: posted alert %s as message %s", alert["id"], message_id)
    return result


def preview(conn: sqlite3.Connection, config: Config, limit: int) -> list[tuple[int, str, str]]:
    """The posts the latest `limit` carried alerts would make, whatever their
    age or state: (alert id, kind, text). For reviewing before turning it on."""
    marks = ", ".join("?" for _ in CARRIED_KINDS)
    rows = conn.execute(f"SELECT * FROM alerts WHERE kind IN ({marks}) ORDER BY fired_at DESC, id DESC",
                        CARRIED_KINDS).fetchall()
    out = []
    for alert in rows:
        text = compose(conn, alert, config)
        if text is not None:
            out.append((alert["id"], alert["kind"], text))
        if len(out) >= limit:
            break
    return out
