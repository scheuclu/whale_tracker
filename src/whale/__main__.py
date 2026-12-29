"""CLI entry point: python -m whale <command>."""

from __future__ import annotations

import argparse
import logging
from datetime import date, timedelta
from pathlib import Path

from . import db
from .config import load_config


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    parser = argparse.ArgumentParser(
        prog="whale",
        description="Congressional and corporate-insider stock-trade disclosure tracker",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("init-db", help="create the database")
    sub.add_parser("sync", help="refresh the roster and filing index only")
    sub.add_parser("status", help="pipeline and coverage status")

    p_audit = sub.add_parser(
        "audit", help="data-integrity and pipeline-health checks (markdown report)")
    p_audit.add_argument("--out", type=Path, help="write the report here instead of stdout")
    p_audit.add_argument("--fail-on", choices=("error", "warning"), default=None,
                         help="exit non-zero when a finding at this severity or worse exists")

    p_run = sub.add_parser("run", help="run the full pipeline once")
    p_run.add_argument("--dry-run", action="store_true",
                       help="print Telegram messages instead of sending them")

    p_digest = sub.add_parser(
        "digest", help="the week in one Telegram message (the poll run sends it on Mondays "
                       "when telegram.digest is on)")
    p_digest.add_argument("--dry-run", action="store_true",
                          help="print the digest instead of sending it; records nothing")
    p_digest.add_argument("--days", type=int, default=7,
                          help="window on filing date, in days (default 7)")

    p_backfill = sub.add_parser(
        "backfill", help="parse already-seen filings into the DB without notifying")
    p_backfill.add_argument("--year", type=int, help="limit to one filing year")
    p_backfill.add_argument("--limit", type=int, help="max filings to parse")
    p_backfill.add_argument("--chamber", choices=("house", "senate", "all"), default="all",
                            help="which chamber's indexed filings to parse (default: all)")

    sub.add_parser(
        "backfill-options",
        help="re-derive each stored row's option contract (kind, strike, expiry) "
             "from its asset name and description")

    p_capture = sub.add_parser(
        "capture-scans",
        help="store every scanned filing's pages and the grid reader's rows for the "
             "/scans inspection view (no API key needed; resumable)")
    p_capture.add_argument("--limit", type=int, help="max filings to capture")
    p_capture.add_argument("--budget-seconds", type=float, default=600,
                           help="stop after this long; the next run continues (default 600)")
    p_capture.add_argument("--pdf-dir", type=Path,
                           help="read PDFs from here when present and save downloads here")

    p_tickers = sub.add_parser("tickers", help="ticker leaderboard")
    p_tickers.add_argument("--since", type=_parse_since, default=None, metavar="30d",
                           help="rolling window, e.g. 30d (default: all time)")
    p_tickers.add_argument("--by", choices=("volume", "politicians"), default="volume")
    p_tickers.add_argument("--limit", type=int, default=20)

    p_ticker = sub.add_parser("ticker", help="detail for one ticker")
    p_ticker.add_argument("symbol")
    p_ticker.add_argument("--since", type=_parse_since, default=None, metavar="90d")

    p_people = sub.add_parser("politicians", help="most active members")
    p_people.add_argument("--since", type=_parse_since, default=None, metavar="90d")
    p_people.add_argument("--limit", type=int, default=25)

    # SEC Form 4 (corporate insiders)
    sub.add_parser("sync-insiders", help="pull new SEC Form 4 filings (no notifications)")

    p_bfi = sub.add_parser(
        "backfill-insiders", help="load Form 4 history from EDGAR's daily index")
    p_bfi.add_argument("--from", dest="start", type=date.fromisoformat, metavar="YYYY-MM-DD",
                       help="first day, inclusive")
    p_bfi.add_argument("--to", dest="end", type=date.fromisoformat, metavar="YYYY-MM-DD",
                       help="last day, inclusive (default: yesterday)")
    p_bfi.add_argument("--budget-seconds", type=float, default=None,
                       help="stop after this long and say where to resume "
                            "(default 480; 2700 with --history)")
    p_bfi.add_argument("--limit", type=int, help="max filings to examine")
    p_bfi.add_argument("--history", action="store_true",
                       help="load history from before the live feed's first day back to --from, "
                            "newest day first; resumable: run again with the same --from to "
                            "continue (no --to: the history ends where the feed began)")
    p_bfi.add_argument("--max-db-mb", type=float, default=None,
                       help="with --history: stop before the database file passes this many MB "
                            "(default 65; GitHub refuses files over 100 MB)")
    p_bfi.add_argument("--recompute-late", action="store_true",
                       help="only rebuild the derived late flag, then exit")
    p_bfi.add_argument("--recompute-implausible", action="store_true",
                       help="only re-judge the derived implausible-value flag (beyond belief, "
                            "against the issuer's other filings, and a price the filing's "
                            "own rows contradict) on every stored row, then exit")

    p_classify = sub.add_parser(
        "classify-issuers",
        help="fetch EDGAR SIC codes for every traded ticker and Form 4 issuer, "
             "and fold them into industry groups (resumable; needs EDGAR_USER_AGENT)")
    p_classify.add_argument("--budget-seconds", type=float, default=600,
                            help="stop after this long; the next run continues (default 600)")

    p_track = sub.add_parser(
        "track-record",
        help="measure how the stock moved after each member's trades, against SPY, and "
             "rebuild the track-record scores (resumable; the first fill takes a while)")
    p_track.add_argument("--budget-seconds", type=float, default=0,
                         help="stop fetching after this long; the next run continues "
                              "(default 0 = until done)")
    p_track.add_argument("--rescore", action="store_true",
                         help="rebuild the scores even if no measurement changed")
    p_track.add_argument("--insiders", action="store_true",
                         help="the corporate insiders' track record (Form 4 filers) instead of "
                              "the members'; own tables, never one ranking with them")

    p_basket = sub.add_parser(
        "basket",
        help="update the Congress vs S&P 500 and Insiders vs S&P 500 baskets: indexes of "
             "the stocks bought and sold, from the track-record decisions (resumable)")
    p_basket.add_argument("--budget-seconds", type=float, default=0,
                          help="stop fetching after this long; the next run continues "
                               "(default 0 = until done)")
    p_basket.add_argument("--rebuild", action="store_true",
                          help="forget what was added and start from the decisions again "
                               "(after a rule change)")
    p_basket.add_argument("--only", choices=("congress", "insiders"), default=None,
                          help="one population's baskets (default: both, sharing requests)")

    p_ins = sub.add_parser("insiders", help="issuer leaderboard for insider trades")
    p_ins.add_argument("--since", type=_parse_since, default=None, metavar="30d")
    p_ins.add_argument("--by", choices=("value", "insiders"), default="value")
    p_ins.add_argument("--direction", choices=("buy", "sell"), default=None)
    p_ins.add_argument("--limit", type=int, default=25)
    p_ins.add_argument("--clusters", action="store_true",
                       help="issuers where several insiders traded the same way")

    p_insider = sub.add_parser("insider", help="insider trades in one issuer")
    p_insider.add_argument("symbol")
    p_insider.add_argument("--since", type=_parse_since, default=None, metavar="90d")

    p_ialerts = sub.add_parser(
        "insider-alerts",
        help="preview which stored filings the configured alert rules match")
    p_ialerts.add_argument("--since", type=_parse_since, default=None, metavar="30d")
    p_ialerts.add_argument("--limit", type=int, default=20)
    p_ialerts.add_argument("--show-message", action="store_true",
                           help="print the Telegram message each match would send")

    p_x = sub.add_parser(
        "x-post", help="post the day's thread to the public X account (see config.yaml `x`)")
    p_x.add_argument("--dry-run", action="store_true",
                     help="print what the next run would post; post and record nothing")
    p_x.add_argument("--preview", type=int, metavar="N",
                     help="print the thread of the latest day with alerts (today so far included): "
                          "the overview and up to N replies, whatever was posted; no network, no writes")

    p_channel = sub.add_parser(
        "channel-post",
        help="send pending alerts to the public Telegram channel (config.yaml "
             "`telegram.public_channel`)")
    p_channel.add_argument("--dry-run", action="store_true",
                           help="print what the next run would send; send and record nothing")
    p_channel.add_argument("--preview", type=int, metavar="N",
                           help="print the posts the latest N alerts would make, whatever their "
                                "age or state; no network, no writes")

    p_prices = sub.add_parser(
        "fetch-prices",
        help="refresh daily closes for every alerted ticker and the benchmark, rebuild "
             "the post-alert outcomes, and print the per-kind summary")
    p_prices.add_argument("--budget-seconds", type=float, default=None,
                          help="stop after this long; the next run continues "
                               "(default: prices.budget_seconds)")

    args = parser.parse_args(argv)
    config = load_config()

    if args.command == "init-db":
        db.connect(config.db_path).close()
        print(f"database ready at {config.db_path}")
        return 0

    if args.command == "audit":
        from . import audit

        text, findings = audit.report(config.db_path)
        if args.out:
            args.out.write_text(text)
            print(f"audit written to {args.out}")
        else:
            print(text)
        if args.fail_on:
            worst = {"error": (audit.ERROR,), "warning": (audit.ERROR, audit.WARN)}[args.fail_on]
            if any(f.severity in worst for f in findings):
                return 1
        return 0

    if args.command == "sync":
        from . import pipeline

        conn = db.connect(config.db_path)
        try:
            pipeline.sync(conn, config)
        finally:
            conn.close()
        return 0

    if args.command == "run":
        from . import pipeline

        pipeline.run(config, dry_run=args.dry_run)
        return 0

    if args.command == "digest":
        from . import digest

        if args.days < 1:
            parser.error("--days must be at least 1")
        if not (args.dry_run or config.telegram_configured):
            parser.error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are not set; "
                         "use --dry-run to preview the digest")
        conn = db.connect(config.db_path)
        try:
            digest.send(conn, config, days=args.days, dry_run=args.dry_run)
        finally:
            conn.close()
        if not args.dry_run:
            print("weekly digest sent")
        return 0

    if args.command == "backfill":
        from . import pipeline

        count = pipeline.backfill(config, args.year, args.limit, args.chamber)
        print(f"parsed {count} filing(s) into the knowledge base (no notifications sent)")
        return 0

    if args.command == "backfill-options":
        from . import options

        conn = db.connect(config.db_path)
        try:
            seen, structured = options.backfill(conn)
            conn.commit()
        finally:
            conn.close()
        print(f"options: {structured} of {seen} row(s) carry a parsed contract")
        return 0

    if args.command == "capture-scans":
        from . import scan_capture

        conn = db.connect(config.db_path)
        try:
            result = scan_capture.capture_scans(
                conn, limit=args.limit, budget_seconds=args.budget_seconds,
                pdf_dir=args.pdf_dir)
        finally:
            conn.close()
        print(f"scan capture: {result.summary()}")
        return 0

    if args.command == "sync-insiders":
        from . import insiders

        conn = db.connect(config.db_path)
        try:
            result = insiders.sync(conn, config)
        finally:
            conn.close()
        print(f"insiders: {result.summary()}")
        return 0

    if args.command == "backfill-insiders":
        from . import insiders

        conn = db.connect(config.db_path)
        try:
            if args.recompute_late:
                print(f"recomputed the late flag on {insiders.recompute_late(conn)} row(s)")
                return 0
            if args.recompute_implausible:
                flagged = insiders.recompute_implausible(conn)
                print(f"re-judged the implausible flag: {flagged} row(s) flagged")
                return 0
            if args.start is None:
                parser.error("backfill-insiders requires --from YYYY-MM-DD")
            if args.history:
                if args.end is not None or args.limit is not None:
                    parser.error("--history takes no --to or --limit: it walks back from the "
                                 "live feed's first day to --from")
                ceiling = insiders.HISTORY_MAX_DB_MB if args.max_db_mb is None else args.max_db_mb
                try:
                    history = insiders.load_history(
                        conn, config, args.start,
                        budget_seconds=(insiders.HISTORY_BUDGET_SECONDS
                                        if args.budget_seconds is None else args.budget_seconds),
                        max_db_bytes=int(ceiling * 1_000_000))
                except insiders.HistoryRefused as exc:
                    parser.error(str(exc))
                print(f"insiders history: {history.summary()}")
                print(f"database: {insiders.database_bytes(conn) / 1e6:.1f} MB "
                      f"(ceiling {ceiling:.0f} MB)")
                failed = (history.aborted or "").startswith(("throttled", "error", "skipped"))
                return 1 if failed else 0
            if args.max_db_mb is not None:
                parser.error("--max-db-mb applies to --history only")
            end = args.end or (date.today() - timedelta(days=1))
            result = insiders.backfill_range(
                conn, config, args.start, end,
                budget_seconds=480 if args.budget_seconds is None else args.budget_seconds,
                limit=args.limit)
        finally:
            conn.close()
        print(f"insiders backfill: {result.summary()}")
        return 0

    if args.command == "classify-issuers":
        from . import issuers

        conn = db.connect(config.db_path)
        try:
            result = issuers.classify(conn, config, budget_seconds=args.budget_seconds)
        finally:
            conn.close()
        print(f"issuers: {result.summary()}")
        return 0

    if args.command == "track-record":
        from . import track

        conn = db.connect(config.db_path)
        try:
            population = track.INSIDERS if args.insiders else track.CONGRESS
            result = track.sync(conn, config, budget_seconds=args.budget_seconds,
                                rescore=args.rescore, population=population)
        finally:
            conn.close()
        print(f"track record ({population.name}): {result.summary()}")
        return 0 if not result.status.startswith(("error", "blocked", "throttled")) else 1

    if args.command == "basket":
        from . import basket

        conn = db.connect(config.db_path)
        try:
            pops = tuple(p for p in basket.POPULATIONS if args.only in (None, p.name))
            if args.rebuild:
                basket.reset(conn, pops)
            result = basket.sync(conn, config, budget_seconds=args.budget_seconds, populations=pops)
        finally:
            conn.close()
        print(f"basket: {result.summary()}")
        return 0 if not result.status.startswith(("error", "blocked", "throttled")) else 1

    from . import query

    if args.command == "x-post":
        from . import xpost

        conn = db.connect(config.db_path)
        try:
            if args.preview:
                for label, text in xpost.preview(conn, config, args.preview):
                    print(f"\n── {label} · {xpost.weighted_length(text)}/280")
                    print(text)
                # The weekly index post for the latest week the line covers,
                # posted or not.
                monday = xpost.latest_index_week(conn)
                if monday is not None:
                    text = xpost.compose_index(conn, config, monday)
                    if text:
                        print(f"\n── weekly index, week of {monday} · {xpost.weighted_length(text)}/280")
                        print(text)
                return 0
            if not config.x.enabled and not args.dry_run:
                print("x.enabled is false in config.yaml; nothing posted (use --dry-run or --preview)")
                return 1
            result = xpost.sync(conn, config, dry_run=args.dry_run)
            for text in result.previews:
                print(f"\n── {xpost.weighted_length(text)}/280\n{text}")
            print(f"\nx: {result.summary()}" + (" (dry run)" if args.dry_run else ""))
        finally:
            conn.close()
        return 0

    if args.command == "channel-post":
        from . import channel

        conn = db.connect(config.db_path)
        try:
            if args.preview:
                for alert_id, kind, text in channel.preview(conn, config, args.preview):
                    print(f"\n── alert {alert_id} ({kind})")
                    print(text)
                return 0
            if not config.telegram.public_channel and not args.dry_run:
                print("telegram.public_channel is not set in config.yaml; nothing sent "
                      "(use --dry-run or --preview)")
                return 1
            if not config.telegram.public_channel:
                print("telegram.public_channel is not set; previewing as if it were")
                config.telegram.public_channel = "@preview"
            result = channel.sync(conn, config, dry_run=args.dry_run)
            for text in result.previews:
                print(f"\n──\n{text}")
            print(f"\nchannel: {result.summary()}" + (" (dry run)" if args.dry_run else ""))
        finally:
            conn.close()
        return 0

    if args.command == "fetch-prices":
        from . import prices

        conn = db.connect(config.db_path)
        try:
            result = prices.sync(conn, config, budget_seconds=args.budget_seconds)
            print(f"prices: {result.summary()}")
            query.print_outcome_summary(conn)
        finally:
            conn.close()
        return 0

    if args.command == "tickers":
        query.top_tickers(config, args.since, args.by, args.limit)
    elif args.command == "ticker":
        query.ticker_detail(config, args.symbol, args.since)
    elif args.command == "politicians":
        query.politicians(config, args.since, args.limit)
    elif args.command == "insiders":
        if args.clusters:
            query.insider_clusters(config)
        else:
            query.insider_issuers(config, args.since, args.by, args.direction, args.limit)
    elif args.command == "insider":
        query.insider_detail(config, args.symbol, args.since)
    elif args.command == "insider-alerts":
        query.insider_alert_preview(config, args.since, args.limit, args.show_message)
    elif args.command == "status":
        query.pipeline_status(config)
    return 0


def _parse_since(value: str) -> int:
    return int(value.rstrip("dD"))


if __name__ == "__main__":
    raise SystemExit(main())
