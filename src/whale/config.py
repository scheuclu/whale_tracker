"""Configuration: config.yaml + environment secrets."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CONFIG_FILE = REPO_ROOT / "config.yaml"
DEFAULT_DB_PATH = REPO_ROOT / "data" / "trades.sqlite3"

DEFAULT_CLUSTER_ASSET_TYPES = ["ST", "OP", "EF", "ET", "CT", "RS", "SA"]


# More than one lowest-bracket ($1,001–$15,000) trade. 83% of equity-like
# rows sit in that bracket, so a member whose bracket floors in the window add
# up to less than this is trading at the base rate, not converging on anything.
DEFAULT_MIN_MEMBER_FLOOR_USD = 15_001


@dataclass
class AlertSettings:
    # 90 days, not 30: the window is on trade date and must absorb the
    # STOCK Act's 45-day disclosure deadline. See config.yaml.
    window_days: int = 90
    # A cluster must clear BOTH of these. Either alone is base rate: see
    # config.yaml for the measured alert history behind that.
    min_politicians: int = 3
    min_volume_usd: int = 500_000
    # A member counts towards min_politicians only if the FLOORS of their
    # brackets in the window — never the midpoints, which are estimates — sum
    # to at least this. 0 turns the control off.
    min_member_floor_usd: int = DEFAULT_MIN_MEMBER_FLOOR_USD
    cluster_asset_types: list[str] = field(
        default_factory=lambda: list(DEFAULT_CLUSTER_ASSET_TYPES)
    )
    # A filing whose EVERY trade was disclosed more than this many days after
    # it was made leads its Telegram message with "⚠️ late by N days" and is
    # recorded once as a `late_filing` alert. 45 is the STOCK Act's deadline
    # (`stats.STOCK_ACT_DEADLINE_DAYS`); 0 turns both off.
    late_filing_days: int = 45
    # Every options trade by any member is its own alert, split per
    # transaction like a watched member's filing and sent ahead of the
    # routine digests. Off by default: it is a firehose by design.
    options_every_trade: bool = False
    # Whether a parsed option counts toward a ticker's direction in the
    # cluster finder: a call as a buy, a put as a sell, and selling the
    # contract the reverse. Off, a row with a parsed contract counts toward
    # neither direction — a bought put is not a "buy". See stats.trade_direction.
    cluster_count_options: bool = False

    @property
    def min_volume_cents(self) -> int:
        return self.min_volume_usd * 100

    @property
    def min_member_floor_cents(self) -> int:
        return self.min_member_floor_usd * 100


@dataclass
class IngestSettings:
    years: list[int] = field(default_factory=lambda: [2026])
    # 14, not 7: the Clerk's index lags the filing date by up to a week in the
    # observed corpus, and a filing older than this on first sight is history,
    # never announced. See config.yaml for the measurements.
    max_filing_age_days: int = 14


# What the alerts block may say. Same contract as the rules and the
# watchlist below: `options_every_trades: true` would otherwise sit in
# config.yaml looking like a setting while alerting on nothing.
ALERT_KEYS = frozenset({
    "window_days", "min_politicians", "min_volume_usd", "min_member_floor_usd",
    "cluster_asset_types", "late_filing_days", "options_every_trade",
    "cluster_count_options",
})

# What a rule may say. Anything else is a typo, and a typo that silently
# never matches is worse than a crash at startup.
RULE_KEYS = frozenset({
    "name", "kind", "direction", "min_value_usd", "roles", "titles",
    "exclude_10b5_1", "require_10b5_1", "min_insiders", "window_days",
})
RULE_KINDS = frozenset({"filing", "cluster"})
RULE_DIRECTIONS = frozenset({"buy", "sell", "any"})
RULE_ROLES = frozenset({"director", "officer", "ten_percent_owner", "other"})


class ConfigError(ValueError):
    """config.yaml says something this code cannot honour."""


@dataclass
class InsiderRule:
    """One alert criterion, as written in config.yaml.

    A `filing` rule is evaluated against each newly stored Form 4: the
    conditions describe one direction's open-market trades within that filing.
    A `cluster` rule is evaluated against issuers where several insiders
    traded the same way inside a window. Rules are tried in order and the
    first match names the alert, so put the specific ones first.
    """

    name: str
    kind: str = "filing"
    direction: str = "any"
    min_value_usd: int = 0
    # Empty means "any" for both: a rule that lists no roles does not care.
    roles: list[str] = field(default_factory=list)
    # Case-insensitive substrings matched against the officer title as filed.
    titles: list[str] = field(default_factory=list)
    exclude_10b5_1: bool = False
    require_10b5_1: bool = False
    # Cluster rules only.
    min_insiders: int = 3
    window_days: int | None = None

    @property
    def min_value_cents(self) -> int:
        return self.min_value_usd * 100

    def wants(self, direction: str) -> bool:
        return self.direction in ("any", direction)


def _parse_rule(raw: dict, index: int) -> InsiderRule:
    where = f"insiders.alerts[{index}]"
    if not isinstance(raw, dict):
        raise ConfigError(f"{where} must be a mapping, not {type(raw).__name__}")
    unknown = set(raw) - RULE_KEYS
    if unknown:
        raise ConfigError(
            f"{where} has unknown key(s) {sorted(unknown)}; "
            f"allowed: {sorted(RULE_KEYS)}"
        )
    name = str(raw.get("name") or "").strip()
    if not name:
        raise ConfigError(f"{where} needs a name — it is what the alert is called")

    kind = str(raw.get("kind", "filing")).lower()
    if kind not in RULE_KINDS:
        raise ConfigError(f"{where} kind {kind!r} must be one of {sorted(RULE_KINDS)}")
    direction = str(raw.get("direction", "any")).lower()
    if direction not in RULE_DIRECTIONS:
        raise ConfigError(
            f"{where} direction {direction!r} must be one of {sorted(RULE_DIRECTIONS)}")
    roles = [str(r).lower() for r in (raw.get("roles") or [])]
    bad_roles = set(roles) - RULE_ROLES
    if bad_roles:
        raise ConfigError(f"{where} role(s) {sorted(bad_roles)} unknown; "
                          f"allowed: {sorted(RULE_ROLES)}")
    rule = InsiderRule(
        name=name,
        kind=kind,
        direction=direction,
        min_value_usd=int(raw.get("min_value_usd", 0)),
        roles=roles,
        titles=[str(t).lower() for t in (raw.get("titles") or [])],
        exclude_10b5_1=bool(raw.get("exclude_10b5_1", False)),
        require_10b5_1=bool(raw.get("require_10b5_1", False)),
        min_insiders=int(raw.get("min_insiders", 3)),
        window_days=(None if raw.get("window_days") is None else int(raw["window_days"])),
    )
    if rule.exclude_10b5_1 and rule.require_10b5_1:
        raise ConfigError(f"{where} cannot both require and exclude the 10b5-1 flag")
    if rule.kind == "cluster" and (rule.roles or rule.titles):
        # A cluster is counted per issuer across filings, so a per-person
        # condition has nothing to attach to. Say so rather than ignore it.
        raise ConfigError(
            f"{where} is a cluster rule, so roles/titles do not apply — "
            "they describe one filer, and a cluster spans several")
    return rule


def _refire_growth(raw) -> float:
    """The cluster re-fire factor, which must be able to damp anything.

    Below 1.0 the growth test collapses into "one more insider" — the old
    every-poll behaviour — but reads in config.yaml as if it were tuned. That
    is exactly the silent no-op this project refuses to ship, so it raises.
    """
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise ConfigError(
            f"insiders.cluster_refire_growth must be a number, not {raw!r}") from None
    if value < 1.0:
        raise ConfigError(
            f"insiders.cluster_refire_growth is {value}; it must be at least 1.0 "
            "(1.0 = re-fire on every extra insider, 1.5 = only when half as "
            "many again have joined)")
    return value


def _member_floor(raw) -> int:
    """The per-member bracket floor, a whole number of dollars, 0 or more.

    A negative value would admit every member — one whose window holds a
    single $1,001 trade included — while reading in config.yaml as if it were
    tuned. That is the silent no-op this project refuses to ship, so it raises.
    """
    try:
        value = int(raw)
    except (TypeError, ValueError):
        raise ConfigError(
            f"alerts.min_member_floor_usd must be a whole number of dollars, "
            f"not {raw!r}") from None
    if value < 0:
        raise ConfigError(
            f"alerts.min_member_floor_usd is {value}; it must be 0 (off) or more")
    return value


def _late_filing_days(raw) -> int:
    """`alerts.late_filing_days`: whole days past the trade, 0 for off.

    A negative value would call every filing late, or none, depending on how
    it was read — while sitting in config.yaml looking tuned. It raises.
    """
    try:
        value = int(raw)
    except (TypeError, ValueError):
        raise ConfigError(
            f"alerts.late_filing_days must be a whole number of days, not {raw!r}") from None
    if value < 0:
        raise ConfigError(
            f"alerts.late_filing_days is {value}; it must be 0 (off) or more")
    return value


def _flag(raw, key: str) -> bool:
    """A true/false switch, and nothing else.

    `bool("false")` is True: a quoted or misspelt value would turn a feature
    on while config.yaml reads as if it were off. That is the silent
    misconfiguration this project refuses to ship, so anything but a YAML
    boolean raises.
    """
    if isinstance(raw, bool):
        return raw
    raise ConfigError(f"{key} must be true or false, not {raw!r}")


def _refire_days(raw) -> int:
    """The filing-rule cooldown length. 0 turns it off; less makes no sense."""
    try:
        value = int(raw)
    except (TypeError, ValueError):
        raise ConfigError(
            f"insiders.filing_refire_days must be a whole number of days, not {raw!r}"
        ) from None
    if value < 0:
        raise ConfigError(
            f"insiders.filing_refire_days is {value}; it must be 0 (off) or more")
    return value
def _seconds(raw, key: str) -> float:
    """A non-negative number of seconds for `key`; 0 means no limit."""
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise ConfigError(f"{key} must be a number of seconds, not {raw!r}") from None
    if value < 0:
        raise ConfigError(f"{key} is {value}; it must be 0 (no limit) or a number of seconds")
    return value


def _budget_seconds(raw) -> float:
    """`insiders.gap_repair_budget_seconds`: seconds per poll run, or 0 for off.

    A negative budget means nothing, yet would sit in config.yaml looking
    like a setting. That is the silent no-op this project refuses, so it
    raises.
    """
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise ConfigError(
            f"insiders.gap_repair_budget_seconds must be a number, not {raw!r}") from None
    if value < 0:
        raise ConfigError(
            f"insiders.gap_repair_budget_seconds is {value}; it must be 0 (automatic "
            "gap repair off) or a number of seconds")
    return value


@dataclass
class InsiderSettings:
    """SEC Form 4 ingestion. See config.yaml for the reasoning behind each."""

    enabled: bool = True
    # Only filings whose open-market buys or sells sum to at least this much
    # in one direction are stored. ~420 Form 4s a day; this is the knob that
    # keeps the git-committed database sane.
    min_trade_usd: int = 50_000
    # 30 days, not 90: Form 4 is due two business days after the trade, so a
    # trade-date window has no reporting lag to absorb.
    cluster_window_days: int = 30
    min_insiders: int = 3
    # How much bigger a cluster must get before it is worth reporting again.
    # 1.5 = "half as many insiders again". Form 4's two-day deadline makes a
    # coordinated purchase arrive as a burst, so +1 insider per poll is the
    # normal shape of one event, not news. See stats.is_new_insider_cluster.
    cluster_refire_growth: float = 1.5
    # Filing-rule cooldown. After an alert, the same primary owner filing
    # again in the same issuer and direction within this many days is folded
    # into history rather than sent, unless the run's cumulative value has
    # grown `cluster_refire_growth`× past what was last reported. One
    # accumulation programme is one decision: Nippon Life buying Corebridge
    # sent 24 alerts in 33 days. 0 turns the cooldown off.
    filing_refire_days: int = 30
    # A filing older than this on first sight is history, never a
    # notification: it stops a backlog being replayed into Telegram.
    max_filing_age_days: int = 7
    # How long one poll run may spend walking the daily index to repair a
    # recorded feed gap, after the live feed has been read. 0 switches the
    # automatic repair off and leaves the gap to `backfill-insiders`.
    gap_repair_budget_seconds: float = 480
    # No rules means no insider alerts, which is the safe default: an absent
    # config block must never start sending.
    alerts: list[InsiderRule] = field(default_factory=list)

    @property
    def min_trade_cents(self) -> int:
        return self.min_trade_usd * 100

    @property
    def alerting(self) -> bool:
        return bool(self.alerts)

    def rules_of_kind(self, kind: str) -> list[InsiderRule]:
        return [r for r in self.alerts if r.kind == kind]


@dataclass
class IssuerSettings:
    """Industry classification from EDGAR SIC codes (issuers.py, #55)."""

    # Seconds one poll run may spend fetching issuer records from EDGAR,
    # after the insider sync. 0 switches the step off in the poll run;
    # `whale classify-issuers` still runs with an explicit budget.
    budget_seconds: float = 90.0
    # How old a stored classification may be before it is fetched again.
    refresh_days: int = 7


def _refresh_days(raw) -> int:
    """`issuers.refresh_days`: at least one day. Zero would re-fetch every
    issuer on every run, which is the whole corpus against EDGAR eight times
    a day while reading in config.yaml as if it were tuned."""
    try:
        value = int(raw)
    except (TypeError, ValueError):
        raise ConfigError(
            f"issuers.refresh_days must be a whole number of days, not {raw!r}") from None
    if value < 1:
        raise ConfigError(f"issuers.refresh_days is {value}; it must be at least 1")
    return value


# Where daily closes come from. Both are unofficial, key-less public series;
# see prices.py for what each does and config.yaml for why the default is
# what it is. Anything else is a typo that would silently price nothing.
PRICE_SOURCES = ("yahoo", "stooq")


def _price_source(raw) -> str:
    value = str(raw or "").strip().lower()
    if value not in PRICE_SOURCES:
        raise ConfigError(
            f"prices.source {raw!r} must be one of {list(PRICE_SOURCES)}")
    return value


@dataclass
class PricesSettings:
    """Daily closes for alerted tickers, and the alert-outcome measurement
    built on them. See config.yaml."""

    enabled: bool = True
    source: str = "yahoo"
    # Seconds one poll run may spend fetching; 0 = no limit. Tickers the
    # budget leaves behind are refreshed on the next run.
    budget_seconds: float = 60


# What `track_record` may say. An unknown key is a typo, and a typo'd
# budget or minimum would sit in config.yaml looking tuned while doing nothing.
TRACK_RECORD_KEYS = frozenset({"enabled", "budget_seconds", "min_decisions", "min_filings"})


@dataclass
class TrackRecordSettings:
    """The members' track record (track.py): how the stock moved after each
    decision, against SPY. See config.yaml."""

    enabled: bool = True
    # Seconds one poll run may spend fetching price series; 0 = no limit.
    # What the budget leaves behind waits for the next run.
    budget_seconds: float = 300
    # Matured decisions a member needs before they are ranked, and how many
    # filings they must be spread over.
    min_decisions: int = 8
    min_filings: int = 3


def _parse_track_record(raw) -> TrackRecordSettings:
    raw = raw or {}
    if not isinstance(raw, dict):
        raise ConfigError(f"track_record must be a mapping, not {raw!r}")
    unknown = set(raw) - TRACK_RECORD_KEYS
    if unknown:
        raise ConfigError(f"track_record has unknown key(s) {sorted(unknown)}; "
                          f"allowed: {sorted(TRACK_RECORD_KEYS)}")
    try:
        minimum = int(raw.get("min_decisions", 8))
    except (TypeError, ValueError):
        raise ConfigError("track_record.min_decisions must be a whole number, "
                          f"not {raw.get('min_decisions')!r}") from None
    if minimum < 2:
        raise ConfigError(f"track_record.min_decisions is {minimum}; it must be at least 2")
    try:
        filings = int(raw.get("min_filings", 3))
    except (TypeError, ValueError):
        raise ConfigError("track_record.min_filings must be a whole number, "
                          f"not {raw.get('min_filings')!r}") from None
    if filings < 1:
        raise ConfigError(f"track_record.min_filings is {filings}; it must be at least 1")
    return TrackRecordSettings(
        enabled=_flag(raw.get("enabled", True), "track_record.enabled"),
        budget_seconds=_seconds(raw.get("budget_seconds", 300), "track_record.budget_seconds"),
        min_decisions=minimum,
        min_filings=filings,
    )


BASKET_KEYS = frozenset({"enabled", "budget_seconds"})


@dataclass
class BasketSettings:
    """Congress vs S&P 500 (basket.py): the index of the stocks members
    bought and sold. See config.yaml."""

    enabled: bool = True
    # Seconds one poll run may spend fetching price series; 0 = no limit.
    budget_seconds: float = 60


def _parse_basket(raw) -> BasketSettings:
    raw = raw or {}
    if not isinstance(raw, dict):
        raise ConfigError(f"basket must be a mapping, not {raw!r}")
    unknown = set(raw) - BASKET_KEYS
    if unknown:
        raise ConfigError(f"basket has unknown key(s) {sorted(unknown)}; "
                          f"allowed: {sorted(BASKET_KEYS)}")
    return BasketSettings(
        enabled=_flag(raw.get("enabled", True), "basket.enabled"),
        budget_seconds=_seconds(raw.get("budget_seconds", 60), "basket.budget_seconds"),
    )


# What a watchlist entry may say. Same contract as the insider rules: an
# unrecognised key is a typo, and a typo here would silently watch nobody.
WATCH_KEYS = frozenset({"name", "bioguide_id", "every_trade"})


@dataclass
class WatchedMember:
    """A member whose trades are worth an immediate, individual alert."""

    name: str
    bioguide_id: str | None = None
    # Off would mean "watch but say nothing", which is what an absent entry
    # already does; it exists so the intent is explicit in config.yaml.
    every_trade: bool = True

    def matches(self, bioguide_id: str | None, filer_name: str | None) -> bool:
        """Whether this filing is theirs.

        The bioguide ID is authoritative when the roster matched the filing.
        The name is a fallback for when it did not: an unmatched filing still
        carries the name printed on the PDF, and a watched member going
        unreported because the roster missed them is the failure this is for.
        """
        if self.bioguide_id and bioguide_id:
            return self.bioguide_id.upper() == bioguide_id.upper()
        return bool(filer_name) and _normalise_name(filer_name) == _normalise_name(self.name)


def _normalise_name(name: str) -> str:
    # Filings print "Hon. Nancy Pelosi" and "Nancy  Pelosi" alike.
    cleaned = re.sub(r"\b(hon|mr|mrs|ms|dr)\.?\s+", "", name.strip(), flags=re.I)
    return " ".join(cleaned.lower().replace(".", " ").split())


@dataclass
class WatchlistSettings:
    """Members flagged for per-trade alerting. Empty means the feature is off."""

    members: list[WatchedMember] = field(default_factory=list)

    @property
    def active(self) -> bool:
        return any(m.every_trade for m in self.members)

    def match(self, bioguide_id: str | None,
              filer_name: str | None) -> WatchedMember | None:
        for m in self.members:
            if m.every_trade and m.matches(bioguide_id, filer_name):
                return m
        return None


def _parse_watch(raw: dict, index: int) -> WatchedMember:
    where = f"watchlist[{index}]"
    if not isinstance(raw, dict):
        raise ConfigError(f"{where} must be a mapping, not {type(raw).__name__}")
    unknown = set(raw) - WATCH_KEYS
    if unknown:
        raise ConfigError(
            f"{where} has unknown key(s) {sorted(unknown)}; allowed: {sorted(WATCH_KEYS)}")
    name = str(raw.get("name") or "").strip()
    if not name:
        raise ConfigError(
            f"{where} needs a name — it identifies the member and labels the alert")
    bioguide = raw.get("bioguide_id")
    bioguide = str(bioguide).strip().upper() if bioguide else None
    if bioguide and not re.fullmatch(r"[A-Z]\d{6}", bioguide):
        # A malformed ID would fall through to the name match and look like it
        # worked, which hides the typo until someone checks why alerts differ.
        raise ConfigError(
            f"{where} bioguide_id {bioguide!r} is not a bioguide ID "
            "(a letter followed by six digits, e.g. P000197)")
    return WatchedMember(name=name, bioguide_id=bioguide,
                         every_trade=bool(raw.get("every_trade", True)))


# What the `telegram:` block may say. Same contract as the rules and the
# watchlist: an unknown key is a typo, and `digest: true` under a misspelt
# key would read as configured while sending nothing.
X_KEYS = frozenset({"enabled", "max_replies", "max_insider_filings_per_day", "weekly_index",
                    "drafts_to_telegram", "voice"})


@dataclass
class XSettings:
    """Public X posts mirroring the alert log (xpost.py). Off by default: an
    absent block must never start posting. The credentials stay in the
    environment."""

    enabled: bool = False
    # Replies under a day's overview post (xpost.build_thread), the most
    # telling first; the overview still counts the whole day.
    max_replies: int = 10
    # Single-insider Form 4 replies per day's thread (largest first, buys
    # before sales); the rest stay on the dashboard. They are ~80% of the
    # alert log, and an account that posts every one of them reads as a
    # Form 4 firehose rather than a Congress tracker. 0 posts none.
    max_insider_filings_per_day: int = 4
    # One post a week with the Congress vs S&P 500 index (xpost.sync_index).
    # Off unless asked for, like everything here.
    weekly_index: bool = False
    # The same posts as text to post by hand, sent to the operator's Telegram
    # chat (xpost.sync_drafts): each finished day's thread, and the weekly
    # index post when `weekly_index` is on. Independent of `enabled`.
    drafts_to_telegram: bool = False
    # The account's voice (xvoice.py): rotating openers and one dry aside per
    # post, picked by the post's facts. The facts are written the same either
    # way. Off unless asked for.
    voice: bool = False


def _parse_x(raw) -> XSettings:
    if raw is None:
        return XSettings()
    if not isinstance(raw, dict):
        raise ConfigError(f"x must be a mapping, not {type(raw).__name__}")
    unknown = set(raw) - X_KEYS
    if unknown:
        raise ConfigError(f"x has unknown key(s) {sorted(unknown)}; allowed: {sorted(X_KEYS)}")
    enabled = raw.get("enabled", False)
    if not isinstance(enabled, bool):
        # As for telegram.digest: bool("false") is True.
        raise ConfigError(f"x.enabled must be true or false, not {enabled!r}")
    raw_replies = raw.get("max_replies", 10)
    if isinstance(raw_replies, bool):
        raise ConfigError(f"x.max_replies must be a whole number, not {raw_replies!r}")
    try:
        replies = int(raw_replies)
    except (TypeError, ValueError):
        raise ConfigError(f"x.max_replies must be a whole number, not {raw_replies!r}") from None
    if replies < 0:
        raise ConfigError(f"x.max_replies is {replies}; 0 posts the overview alone, it cannot be negative")
    raw_cap = raw.get("max_insider_filings_per_day", 4)
    if isinstance(raw_cap, bool):
        raise ConfigError(f"x.max_insider_filings_per_day must be a whole number, not {raw_cap!r}")
    try:
        insider_cap = int(raw_cap)
    except (TypeError, ValueError):
        raise ConfigError(f"x.max_insider_filings_per_day must be a whole number, not {raw_cap!r}") from None
    if insider_cap < 0:
        raise ConfigError(f"x.max_insider_filings_per_day is {insider_cap}; 0 posts none, it cannot be negative")
    weekly = raw.get("weekly_index", False)
    if not isinstance(weekly, bool):
        raise ConfigError(f"x.weekly_index must be true or false, not {weekly!r}")
    drafts = raw.get("drafts_to_telegram", False)
    if not isinstance(drafts, bool):
        raise ConfigError(f"x.drafts_to_telegram must be true or false, not {drafts!r}")
    voice = raw.get("voice", False)
    if not isinstance(voice, bool):
        raise ConfigError(f"x.voice must be true or false, not {voice!r}")
    return XSettings(enabled=enabled, max_replies=replies,
                     max_insider_filings_per_day=insider_cap, weekly_index=weekly,
                     drafts_to_telegram=drafts, voice=voice)


TELEGRAM_KEYS = frozenset({"digest", "public_channel", "public_max_age_hours", "public_max_per_run"})

# A public channel's @username (5–32 letters, digits or underscores, starting
# with a letter), or the numeric id Telegram gives a channel (-100…).
_CHANNEL_RE = re.compile(r"@[A-Za-z][A-Za-z0-9_]{4,31}|-100\d{6,}")


@dataclass
class TelegramSettings:
    """Message-level options; the bot secrets stay in the environment."""

    # The weekly digest, sent by the poll run on the first run after Monday
    # 07:00 UTC. Off by default: an absent block must never start sending.
    digest: bool = False
    # The public channel the alert log is mirrored to (channel.py), as
    # `@username` or a numeric chat id. None (absent or empty) means off.
    public_channel: str | None = None
    # Alerts older than this are not posted: it keeps the first run after
    # turning the channel on from replaying the history.
    public_max_age_hours: float = 24
    # Channel posts per run; Telegram lets a bot post about 20 a minute to
    # one chat, and the step paces itself to that.
    public_max_per_run: int = 10


def _parse_public_channel(raw) -> str | None:
    if raw is None:
        return None
    if isinstance(raw, int) and not isinstance(raw, bool):
        raw = str(raw)  # YAML reads an unquoted -100… id as a number
    if not isinstance(raw, str):
        raise ConfigError(f"telegram.public_channel must be text, not {raw!r}")
    value = raw.strip()
    if not value:
        return None
    if not _CHANNEL_RE.fullmatch(value):
        # A t.me link is the obvious thing to paste and the API refuses it.
        raise ConfigError(
            f"telegram.public_channel is {raw!r}; give the channel's @username "
            "(as in https://t.me/<username>) or its numeric id (-100…)")
    return value


def _parse_telegram(raw) -> TelegramSettings:
    if raw is None:
        return TelegramSettings()
    if not isinstance(raw, dict):
        raise ConfigError(f"telegram must be a mapping, not {type(raw).__name__}")
    unknown = set(raw) - TELEGRAM_KEYS
    if unknown:
        raise ConfigError(
            f"telegram has unknown key(s) {sorted(unknown)}; allowed: {sorted(TELEGRAM_KEYS)}")
    digest = raw.get("digest", False)
    if not isinstance(digest, bool):
        # YAML reads `yes`/`on` as booleans but a quoted "true" as a string,
        # and bool("false") is True: a string here would silently turn the
        # digest on, or off, regardless of what it says.
        raise ConfigError(f"telegram.digest must be true or false, not {digest!r}")
    try:
        age = float(raw.get("public_max_age_hours", 24))
    except (TypeError, ValueError):
        raise ConfigError("telegram.public_max_age_hours must be a number of hours, "
                          f"not {raw.get('public_max_age_hours')!r}") from None
    if age <= 0:
        raise ConfigError("telegram.public_max_age_hours must be more than 0")
    try:
        per_run = int(raw.get("public_max_per_run", 10))
    except (TypeError, ValueError):
        raise ConfigError("telegram.public_max_per_run must be a whole number, "
                          f"not {raw.get('public_max_per_run')!r}") from None
    if per_run < 1:
        raise ConfigError(f"telegram.public_max_per_run is {per_run}; it must be at least 1")
    return TelegramSettings(digest=digest,
                            public_channel=_parse_public_channel(raw.get("public_channel")),
                            public_max_age_hours=age, public_max_per_run=per_run)


@dataclass
class Config:
    alerts: AlertSettings = field(default_factory=AlertSettings)
    ingest: IngestSettings = field(default_factory=IngestSettings)
    insiders: InsiderSettings = field(default_factory=InsiderSettings)
    issuers: IssuerSettings = field(default_factory=IssuerSettings)
    watchlist: WatchlistSettings = field(default_factory=WatchlistSettings)
    telegram: TelegramSettings = field(default_factory=TelegramSettings)
    prices: PricesSettings = field(default_factory=PricesSettings)
    track_record: TrackRecordSettings = field(default_factory=TrackRecordSettings)
    basket: BasketSettings = field(default_factory=BasketSettings)
    x: XSettings = field(default_factory=XSettings)
    senate_enabled: bool = True
    # Scanned-PDF transcription; see config.yaml for the measured accuracy
    # and the quarantine that lets it be on.
    vision_enabled: bool = False
    # Seconds of model time one poll run may spend on scans; 0 = no limit.
    # The first run with vision on had 53 scans queued, spent the job's whole
    # 20-minute timeout on them and was killed before the commit step, so
    # nothing it read was kept. Scans past the budget stay queued, and each
    # model call's timeout is what is left of it.
    vision_budget_seconds: float = 480
    db_path: Path = DEFAULT_DB_PATH
    # Public URL of the dashboard, for links in messages. None means the
    # links are relative paths: still the right page, just not clickable.
    dashboard_url: str | None = None

    # Secrets from environment.
    telegram_bot_token: str | None = None
    telegram_chat_id: str | None = None
    gemini_api_key: str | None = None
    senate_proxy_url: str | None = None
    # SEC requires "<project> <contact e-mail>"; without it EDGAR serves an
    # HTML refusal page instead of filings, so the insider step skips itself.
    edgar_user_agent: str | None = None
    # OAuth 1.0a for the public X account (@fatcatwatching); all four or none.
    x_api_key: str | None = None
    x_api_secret: str | None = None
    x_access_token: str | None = None
    x_access_token_secret: str | None = None

    @property
    def telegram_configured(self) -> bool:
        return bool(self.telegram_bot_token and self.telegram_chat_id)

    @property
    def insiders_configured(self) -> bool:
        return bool(self.edgar_user_agent and self.edgar_user_agent.strip())


def _env(name: str) -> str | None:
    """An optional secret from the environment; blank means unset.

    GitHub Actions passes an undefined secret as an empty string, and "" is
    not "no proxy": `httpx.Client(proxy="")` raises before any request is
    made, which was recorded as a Senate failure on every run (#16).
    """
    value = os.environ.get(name)
    if value is None or not value.strip():
        return None
    return value


def load_config(config_file: Path = DEFAULT_CONFIG_FILE,
                db_path: Path = DEFAULT_DB_PATH) -> Config:
    raw = {}
    if config_file.exists():
        raw = yaml.safe_load(config_file.read_text()) or {}

    a = raw.get("alerts") or {}
    unknown_alert_keys = set(a) - ALERT_KEYS
    if unknown_alert_keys:
        raise ConfigError(
            f"alerts has unknown key(s) {sorted(unknown_alert_keys)}; "
            f"allowed: {sorted(ALERT_KEYS)}")
    alerts = AlertSettings(
        window_days=int(a.get("window_days", 90)),
        min_politicians=int(a.get("min_politicians", 3)),
        min_volume_usd=int(a.get("min_volume_usd", 500_000)),
        min_member_floor_usd=_member_floor(
            a.get("min_member_floor_usd", DEFAULT_MIN_MEMBER_FLOOR_USD)),
        cluster_asset_types=[
            str(t).upper()
            for t in (a.get("cluster_asset_types") or DEFAULT_CLUSTER_ASSET_TYPES)
        ],
        late_filing_days=_late_filing_days(a.get("late_filing_days", 45)),
        options_every_trade=_flag(a.get("options_every_trade", False),
                                  "alerts.options_every_trade"),
        cluster_count_options=_flag(a.get("cluster_count_options", False),
                                    "alerts.cluster_count_options"),
    )

    i = raw.get("ingest") or {}
    ingest = IngestSettings(
        years=[int(y) for y in (i.get("years") or [2026])],
        max_filing_age_days=int(i.get("max_filing_age_days", 14)),
    )

    n = raw.get("insiders") or {}
    insiders = InsiderSettings(
        enabled=bool(n.get("enabled", True)),
        min_trade_usd=int(n.get("min_trade_usd", 50_000)),
        cluster_window_days=int(n.get("cluster_window_days", 30)),
        min_insiders=int(n.get("min_insiders", 3)),
        cluster_refire_growth=_refire_growth(n.get("cluster_refire_growth", 1.5)),
        filing_refire_days=_refire_days(n.get("filing_refire_days", 30)),
        max_filing_age_days=int(n.get("max_filing_age_days", 7)),
        gap_repair_budget_seconds=_budget_seconds(n.get("gap_repair_budget_seconds", 480)),
        alerts=[_parse_rule(r, i) for i, r in enumerate(n.get("alerts") or [])],
    )

    s = raw.get("issuers") or {}
    issuers = IssuerSettings(
        budget_seconds=_seconds(s.get("budget_seconds", 90), "issuers.budget_seconds"),
        refresh_days=_refresh_days(s.get("refresh_days", 7)),
    )

    watchlist = WatchlistSettings(
        members=[_parse_watch(w, i) for i, w in enumerate(raw.get("watchlist") or [])])

    dashboard_url = str((raw.get("dashboard") or {}).get("url") or "").strip().rstrip("/") or None

    p = raw.get("prices") or {}
    prices = PricesSettings(
        enabled=bool(p.get("enabled", True)),
        source=_price_source(p.get("source", "yahoo")),
        budget_seconds=_seconds(p.get("budget_seconds", 60), "prices.budget_seconds"),
    )

    return Config(
        alerts=alerts,
        ingest=ingest,
        insiders=insiders,
        issuers=issuers,
        watchlist=watchlist,
        telegram=_parse_telegram(raw.get("telegram")),
        prices=prices,
        track_record=_parse_track_record(raw.get("track_record")),
        basket=_parse_basket(raw.get("basket")),
        x=_parse_x(raw.get("x")),
        senate_enabled=bool((raw.get("senate") or {}).get("enabled", True)),
        vision_enabled=bool((raw.get("vision") or {}).get("enabled", False)),
        vision_budget_seconds=_seconds((raw.get("vision") or {}).get("budget_seconds", 480),
                                       "vision.budget_seconds"),
        db_path=db_path,
        dashboard_url=dashboard_url,
        telegram_bot_token=_env("TELEGRAM_BOT_TOKEN"),
        telegram_chat_id=_env("TELEGRAM_CHAT_ID"),
        gemini_api_key=_env("GEMINI_API_KEY"),
        senate_proxy_url=_env("SENATE_PROXY_URL"),
        edgar_user_agent=_env("EDGAR_USER_AGENT"),
        x_api_key=_env("X_API_KEY"),
        x_api_secret=_env("X_API_SECRET"),
        x_access_token=_env("X_ACCESS_TOKEN"),
        x_access_token_secret=_env("X_ACCESS_TOKEN_SECRET"),
    )
