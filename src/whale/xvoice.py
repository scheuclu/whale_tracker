"""The X account's voice: varied openers and one dry aside per post.

Asked for on 2026-12-19: "make the X posts a bit more fun and sarcastic,
less repetitive pure data". The facts stay exactly what `xpost` writes (the
ranges, `≥floor`, "shares × reported price", trade date against filing
date); this module only adds words around them:

- a **quip**, the post's last line before any link, picked from the bank
  that fits the post's facts (late, filed at the buzzer, a paper scan, a
  bracket wide enough to lose a house in, a 10% owner buying more, a
  10b5-1 plan …), and dropped first when the post does not fit X's 280;
- a few **openers** in rotation for the posts that repeat every day (the
  overview's title, a member's filing, a single insider's Form 4).

The joke is on the paperwork, the brackets, the deadlines and the sheer
volume, never on a motive: a disclosed trade is not evidence of anything,
so no line says or hints that someone knew, timed or hid something
(`FORBIDDEN` is checked by the tests on every line). A quip adds no figure
the post does not already carry, no cashtag, mention, hashtag or link.

Choices are deterministic: a post's facts give a list of banks, most
telling first (a CEO buying $12M: the officer lines, then the director
lines, then the big-buy lines, then the generic ones); each bank is rotated
by a hash of the post's key (the alert id, the day), and one `Voice` per
thread takes the first line it has not used yet, so a re-run builds the
same thread and ten replies do not tell the same joke twice. A line
repeats only when every bank that fits is spent. Off unless `x.voice` is
on.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field

Bank = tuple[str, ...]

# Words no line may contain: the reply scout's list (web/lib/reply-scout.ts)
# plus the insinuations a sarcastic line could slide into.
FORBIDDEN = re.compile(
    r"\b(profit\w*|returns?|alpha|outperform\w*|beat\w*|insider trading|corrupt\w*|illegal|"
    r"crimes?|criminal|scam\w*|rigged|suspicious\w*|coinciden\w*|knew|know something|tip(ped|s)?|"
    r"inside job|timing|should (buy|sell)|buy now|sell now)\b", re.IGNORECASE)

# --- openers ------------------------------------------------------------------

OVERVIEW_TITLE: Bank = (
    "🐱 {day} at a glance",
    "🐱 {day}: who traded what",
    "🐱 The paper trail, {day}",
    "🐱 {day}, as disclosed",
    "🐱 Fresh disclosures, {day}",
)
FILING_HEAD: Bank = (
    "🏛 {member} disclosed {trades}:",
    "🏛 Fresh paperwork from {member}, {trades}:",
    "🏛 {member} has {trades} to report:",
)
INSIDER_BUY_HEAD: Bank = (
    "💼 Insider buy at {where}",
    "💼 An insider went shopping: {where}",
    "💼 {where}: an insider is buying",
)
INSIDER_SELL_HEAD: Bank = (
    "💼 Insider sale at {where}",
    "💼 An insider trimmed: {where}",
    "💼 {where}: an insider sold some",
)
BURST_BUY_HEAD: Bank = (
    "💼 {n} insider buys at {where}",
    "💼 {n} insiders went shopping: {where}",
)
BURST_SELL_HEAD: Bank = (
    "💼 {n} insider sales at {where}",
    "💼 {n} insiders trimmed: {where}",
)

# --- quips: congressional filings -------------------------------------------

FILING_LATE: Bank = (
    "The deadline is {deadline} days. Deadlines are more of a vibe, apparently.",
    "Better late than never. Technically.",
    "Filed fashionably late.",
    "The STOCK Act says {deadline} days. The calendar disagrees.",
    "Somewhere, a compliance officer just sighed.",
)
FILING_PAPER: Bank = (
    "Filed on paper. Yes, in {year}.",
    "Printed, filled in, scanned. A true classic.",
    "A paper filing, lovingly scanned for posterity.",
)
FILING_BUZZER: Bank = (
    "Filed on day {latest} of {deadline}. Cutting it fine.",
    "{deadline}-day deadline, {latest} days used. Efficient.",
    "Right at the buzzer.",
)
FILING_PROMPT: Bank = (
    "Filed within a week. Gold star.",
    "Prompt paperwork. We love to see it.",
    "A {deadline}-day deadline, and they didn't need it. Show-off.",
)
FILING_TOP: Bank = (
    "The form's top box has no ceiling. Very precise, thanks.",
    "When the bracket just says \"and up\".",
    "The law's biggest bracket has no upper end. Neither does our curiosity.",
)
FILING_WIDE: Bank = (
    "A range you could park a yacht in. Thanks, STOCK Act.",
    "Disclosed to the nearest few million, as the law allows.",
    "Brackets: the law's favourite level of precision.",
)
FILING_BUSY: Bank = (
    "{n} trades in one filing. Someone has a busy broker.",
    "{n} trades. Whoever types these up deserves a raise.",
    "{n} trades. Hope the pen held up.",
)
FILING_MIXED: Bank = (
    "Buying some, selling some. Perfectly balanced.",
    "In with one hand, out with the other.",
    "A little rebalancing never hurt anyone.",
)
FILING_SMALL: Bank = (
    "Couch-cushion money, by Capitol standards.",
    "Small tickets. Still has to be disclosed.",
    "Small change, same paperwork.",
)
FILING_BIG_BUY: Bank = (
    "Bold move: buying a company everyone has heard of.",
    "Brand-name shopping.",
)
FILING_BIG_SELL: Bank = (
    "Parting ways with a household name.",
    "Even household names get sold sometimes.",
)
FILING_ANY: Bank = (
    "Another day, another disclosure.",
    "The STOCK Act at work.",
    "Paperwork, as the law requires.",
    "Fresh from the clerk's office.",
)

# --- quips: convergences ------------------------------------------------------

CLUSTER_BUY: Bank = (
    "Great minds trade alike.",
    "Consensus is rare in Congress. Here's some.",
    "Popular pick on the Hill.",
    "Finally, something they agree on.",
)
CLUSTER_SELL: Bank = (
    "Several members, one exit.",
    "Finally, something they agree on.",
    "Consensus is rare in Congress. Here's some.",
)
INSIDER_CLUSTER_BUY: Bank = (
    "Insiders agree on something.",
    "When the people running it all buy it.",
    "{n} insiders, one shopping list.",
    "Group buy, Form 4 edition.",
    "A convergence, C-suite edition.",
    "The whole boardroom went shopping.",
)
INSIDER_CLUSTER_SELL: Bank = (
    "Several insiders, same direction.",
    "Insiders agree on something.",
    "{n} insiders, one exit.",
    "Group trim, Form 4 edition.",
    "A convergence, C-suite edition.",
)

# --- quips: Form 4 ------------------------------------------------------------

INSIDER_LATE: Bank = (
    "Form 4 is due in two business days. This one took its time.",
    "Two business days is the deadline. Apparently that's tight.",
)
INSIDER_BIG_BUY: Bank = (
    "Not exactly a rounding error.",
    "That's not pocket change, even in a boardroom.",
)
INSIDER_TEN_PCT: Bank = (
    "Already owns a tenth. Apparently not enough.",
    "A 10% owner who'd like to be an 11% owner.",
)
INSIDER_OFFICER_BUY: Bank = (
    "Management, buying management's stock.",
    "Skin in the game, now with extra skin.",
    "Eating their own cooking.",
)
INSIDER_DIRECTOR_BUY: Bank = (
    "Putting money where the board seat is.",
    "Board member, now a bigger shareholder too.",
)
INSIDER_BUY: Bank = (
    "Buying what you know.",
    "A vote of confidence, at least on paper.",
)
INSIDER_PLAN: Bank = (
    "Scheduled ahead under a 10b5-1 plan. The calendar did it.",
    "Pre-planned under 10b5-1. Autopilot engaged.",
)
INSIDER_BIG_SELL: Bank = (
    "A big sale. The form still won't say why.",
    "That's a lot of shares. Form 4 doesn't ask why.",
)
INSIDER_SELL: Bank = (
    "Why sell? Form 4 doesn't ask. It never does.",
    "Could be taxes, could be a boat. The form won't say.",
    "Some chips off the table.",
    "Diversifying, presumably. The form doesn't say.",
)
BURST_BUY: Bank = (
    "The whole team went shopping.",
    "Office-wide buying spree.",
    "Same company, same day, same direction.",
)
BURST_SELL: Bank = (
    "Everyone's trimming at once.",
    "A group trim.",
    "Same company, same day, same direction.",
)

# --- quips: the day and the week ----------------------------------------------

DAY_INSIDERS_ONLY: Bank = ("Congress was quiet. The C-suite was not.",)
DAY_CONGRESS_ONLY: Bank = ("The C-suite took the day off. Congress did not.",)
DAY_CONVERGENCE: Bank = ("Plus a convergence: several members, one stock.",)
DAY_BUSY: Bank = ("Busy day at the disclosure office.",)
DAY_ANY: Bank = (
    "Ranges as filed, jokes our own.",
    "Receipts below.",
    "All as filed. We just read the forms.",
)
WEEK_BOUGHT_AHEAD: Bank = (
    "Members' buys had the better week. It's one week.",
    "Their buys edged the index. One week proves nothing.",
)
WEEK_SPY_AHEAD: Bank = (
    "Plain old S&P 500 had the better week.",
    "The index fund took this one.",
)
WEEK_EVEN: Bank = ("Dead heat with the S&P 500.",)
WEEK_ALL_RED: Bank = ("A red week all round.", "Nobody's week, really.")

QUIPS = (FILING_LATE, FILING_PAPER, FILING_BUZZER, FILING_PROMPT, FILING_TOP, FILING_WIDE,
         FILING_BUSY, FILING_MIXED, FILING_SMALL, FILING_BIG_BUY, FILING_BIG_SELL, FILING_ANY,
         CLUSTER_BUY, CLUSTER_SELL, INSIDER_CLUSTER_BUY, INSIDER_CLUSTER_SELL, INSIDER_LATE,
         INSIDER_BIG_BUY, INSIDER_TEN_PCT, INSIDER_OFFICER_BUY, INSIDER_DIRECTOR_BUY, INSIDER_BUY,
         INSIDER_PLAN, INSIDER_BIG_SELL, INSIDER_SELL, BURST_BUY, BURST_SELL, DAY_INSIDERS_ONLY,
         DAY_CONGRESS_ONLY, DAY_CONVERGENCE, DAY_BUSY, DAY_ANY, WEEK_BOUGHT_AHEAD, WEEK_SPY_AHEAD,
         WEEK_EVEN, WEEK_ALL_RED)
OPENERS = (OVERVIEW_TITLE, FILING_HEAD, INSIDER_BUY_HEAD, INSIDER_SELL_HEAD, BURST_BUY_HEAD,
           BURST_SELL_HEAD)

# Thresholds the banks are picked by.
BUZZER_DAYS = 5               # within this many days of the deadline, and not late
PROMPT_DAYS = 7               # every trade filed within a week
WIDE_MIN_CENTS = 100_000_000  # a bracket topping out at $1M or more …
WIDE_RATIO = 4                # … whose top is at least 4× its floor ($1M–$5M, $5M–$25M)
BUSY_TRADES = 12
BIG_INSIDER_CENTS = 1_000_000_000  # $10M, shares × reported price


@dataclass
class Voice:
    """One thread's picks: lines already used in it are skipped while the
    bank has others."""

    used: set[str] = field(default_factory=set)

    def pick(self, banks: Bank | list[Bank], key: str, **facts) -> str:
        """The first unused line of the first bank that has one, each bank
        rotated by `key`; the first bank's first line when all are spent."""
        if isinstance(banks, tuple):
            banks = [banks]
        start = int(hashlib.sha256(key.encode()).hexdigest()[:8], 16)
        orders = [bank[start % len(bank):] + bank[:start % len(bank)] for bank in banks]
        line = next((b for order in orders for b in order if b not in self.used), orders[0][0])
        self.used.add(line)
        return line.format(**facts)


def filing_banks(*, late_by: int | None, transcribed: bool, delays: list[int | None],
                 deadline: int, rows: list[dict], lines: list[dict]) -> tuple[list, dict]:
    """The banks that fit a congressional filing, most telling fact first,
    and the facts their lines may quote."""
    known = [d for d in delays if d is not None]
    latest = max(known) if known and len(known) == len(delays) else None
    facts = {"deadline": deadline, "late_by": late_by, "latest": latest, "n": len(rows)}
    amounts = [(r.get("amount_min_cents"), r.get("amount_max_cents")) for r in rows
               if r.get("amount_exact_cents") is None] if not transcribed else []
    actions = {"buy" if line["action"] == "purchase" else "sell"
               for line in lines if line["action"] in ("purchase", "sale", "sale_partial")}
    fits = [
        (FILING_LATE, late_by is not None),
        (FILING_PAPER, transcribed),
        (FILING_BUZZER, late_by is None and latest is not None and bool(deadline)
         and deadline - BUZZER_DAYS < latest <= deadline),
        (FILING_PROMPT, latest is not None and latest <= PROMPT_DAYS),
        (FILING_TOP, any(lo is not None and hi is None for lo, hi in amounts)),
        (FILING_WIDE, any(lo and hi and hi >= WIDE_MIN_CENTS and hi >= WIDE_RATIO * lo
                          for lo, hi in amounts)),
        (FILING_BUSY, len(rows) >= BUSY_TRADES),
        (FILING_MIXED, len(actions) == 2),
        (FILING_SMALL, bool(lines) and all(line["small"] for line in lines)),
        (FILING_BIG_BUY, any(line["big"] and line["action"] == "purchase" for line in lines)),
        (FILING_BIG_SELL, any(line["big"] and line["action"] in ("sale", "sale_partial")
                              for line in lines)),
    ]
    return [bank for bank, fit in fits if fit] + [FILING_ANY], facts


def insider_banks(*, side: str, owner, value_cents: int | None, plan: bool,
                  late: bool) -> list[Bank]:
    """The banks that fit one insider's Form 4 (`side` is "bought" or
    "sold"), most telling first: a role says more than a size."""
    officer = owner is not None and bool(owner["officer_title"] or owner["is_officer"])
    director = owner is not None and bool(owner["is_director"])
    big = value_cents is not None and value_cents >= BIG_INSIDER_CENTS
    if side == "bought":
        fits = [
            (INSIDER_LATE, late),
            (INSIDER_TEN_PCT, owner is not None and bool(owner["is_ten_percent_owner"])
             and not (officer or director)),
            (INSIDER_OFFICER_BUY, officer),
            (INSIDER_DIRECTOR_BUY, director),
            (INSIDER_BIG_BUY, big),
        ]
        return [bank for bank, fit in fits if fit] + [INSIDER_BUY]
    fits = [(INSIDER_LATE, late), (INSIDER_PLAN, plan), (INSIDER_BIG_SELL, big)]
    return [bank for bank, fit in fits if fit] + [INSIDER_SELL]


def day_bank(*, congress_members: int, insiders: bool, convergence: bool) -> Bank:
    if convergence:
        return DAY_CONVERGENCE
    if insiders and not congress_members:
        return DAY_INSIDERS_ONLY
    if congress_members and not insiders:
        return DAY_CONGRESS_ONLY
    if congress_members >= 4:
        return DAY_BUSY
    return DAY_ANY


def week_banks(bought: float, sold: float, spy: float) -> list[Bank]:
    """The week's moves as fractions (0.017 is +1.7%); "even" is within the
    0.1 point the post prints."""
    if abs(bought - spy) < 0.001:
        compare = WEEK_EVEN
    else:
        compare = WEEK_BOUGHT_AHEAD if bought > spy else WEEK_SPY_AHEAD
    return ([WEEK_ALL_RED] if max(bought, sold, spy) < 0 else []) + [compare]
