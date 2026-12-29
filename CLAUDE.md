# Project instructions

## Name: FatCat Watch, code says `whale`

The product is **FatCat Watch** at https://www.fatcatwatch.com (formerly
Whale Tracker). User-facing copy uses the new name (`SITE_NAME` in
`web/lib/site.ts`, re-exported by `web/lib/methodology.ts`; the wordmark in
`web/app/brand.tsx`, the mark in `web/lib/brand.ts`); code identifiers keep
`whale` — the package, `python -m whale`, the repo, workflow and DB names,
env vars. Do not rename those. Keep the tone playful, never accusatory: a
disclosed trade is not evidence of wrongdoing. The apex → www and the old
`whaletracker-blue.vercel.app` → www 308s live in Vercel → Project →
Domains, not in code.

## Workflow: all changes via PR

Never commit or push directly to `main`. For every change: create a feature
branch, commit there, push, and open a PR for review.

**Exception:** the scheduled GitHub Actions workflow commits
`data/trades.sqlite3` (pipeline state) directly to `main` — that is by design
and must stay.

## Web Analytics: instrument custom events for new features

Vercel Web Analytics is active on the production dashboard. Whenever adding or
modifying user-facing features on the web app (`web/`), consider whether user
interactions should be instrumented with custom events:

- Use `trackEvent(name, properties)` from `web/lib/analytics.ts`.
- Instrument meaningful user actions (e.g. search submissions, filter toggles,
  table sorts, row navigations, share button clicks, outbound filing links).
- Never log personally identifiable information (PII).
- `trackEvent` is safe to call across browser and server contexts (safely no-ops
  during SSR, node unit tests, or if an ad blocker prevents analytics loading).
- Never call `track` from `@vercel/analytics` directly: it drops any event sent
  before `<Analytics />` has defined `window.va`, which is every event fired
  while a page starts up. `trackEvent` defines the SDK's queue first. Until it
  did (2026-11-03), production had recorded no `sign_in_complete` at all.
- Analytics is mounted only through `app/site-analytics.tsx`, whose
  `beforeSend` (`lib/analytics-filter.ts`) drops the page view and events of
  a browser that contradicts itself: `Chrome/N` in the UA but another
  Chromium version in `navigator.userAgentData`, a Firefox/Safari UA with
  `userAgentData`, desktop Chrome without it, a Windows/macOS UA on another
  `navigator.platform`, a HeadlessChrome brand, webdriver. From 2026-11-20
  scrapers that rotate their UA made up nearly all counted views. Rules are
  contradictions only, never behaviour: "no referrer, one page view, a deep
  page" is also a reader opening a Telegram or X alert. Nothing is blocked.

## Non-negotiable: amounts are ranges

The STOCK Act requires only a bracket ("$1,001 - $15,000"). Any code path that
collapses a bracket to a single number without labelling it an estimate is a
bug, not a simplification.

- Store `amount_min_cents` / `amount_max_cents`; `amount_exact_cents` only when
  the filing itself states a precise figure.
- The open-ended top bracket has `max = NULL`. A total containing one is
  reported as `≥floor` — never given an invented upper bound.
- `Volume` in `stats.py` and the `MID`/`sinceClause` helpers in
  `web/lib/queries.ts` both encode this. Keep them in agreement.

Likewise: reproduce what was filed. A few filings carry mistyped dates; the
parser stays faithful to the PDF and the UI flags the row rather than
"correcting" the data or rendering a nonsensical negative delay.

## Architecture notes

- `data/trades.sqlite3` is both pipeline state and knowledge base; the
  dashboard (`web/`, Next.js on Vercel) fetches it server-side with a short TTL
  and queries it with better-sqlite3. The re-check is a conditional GET (the
  blob's ETag), so an unchanged file is a 304, not an 18 MB download.
- **Dashboard staleness bound: 120 s** after the pipeline's commit lands, the
  same bound the old 120 s DB TTL gave. Pages render per request (they read
  `searchParams`) but `next.config.ts` adds `CDN-Cache-Control` so Vercel's CDN
  holds each URL (query string and Next's `Vary` headers in the key) briefly:
  DB re-check 30 s + CDN 60 s + stale-while-revalidate 30 s, all in
  `web/lib/cache-policy.ts`, whose test fails if the sum exceeds 120 s.
  Raising any term means stating the new bound. Text computed from the clock
  at render time can trail by that much: the header's "synced X ago" is
  recomputed in the browser (`app/live-relative-time.tsx`). `/api/*` routes
  set their own headers and are excluded.
- Filing status is a state machine (`src/whale/db.py`). Two details matter:
  `backfill_queued` is deliberately distinct from `new` so a backfill cannot
  swallow filings still owed a notification, and `notified_at` is separate from
  `status` so an unreadable filing can be reported once while staying
  re-parseable if a vision key is added later.
- `src/whale/ptr.py` parses by **word coordinates**, not reflowed text.
  `pdftotext`-style extraction runs adjacent columns together. Form labels
  carry `\x00` padding glyphs, which is how sub-field lines are detected.
- The cluster window is measured on **trade date** and defaults to 90 days
  because it must absorb the 45-day disclosure deadline. Over the full corpus
  (3,576 dated rows, 2026-10-17) the trade→filing delay is p50 25 / p90 ~80
  days, but that tail is a handful of year-long catch-up filings (450 rows
  exceed 45 days; five filings hold 379 of them). On 2026 trade dates alone it
  is p50 24 / p90 38. A 30-day window is only ever about half-populated.
- A cluster needs **both** `min_politicians` and `min_volume_usd`, and a member
  counts only if their bracket **floors** in the window sum to
  `min_member_floor_usd` (default $15,001: more than one lowest-bracket trade).
  83% of equity-like rows are $1,001–$15,000 and MSFT alone had 11 distinct
  buyers in 2026 filings, so participation without the floor is base rate.
  There is no single-member cluster; one large trade is that filing's own
  message. Members below the floor are named in the alert but never counted.
  Dedupe compares against the last alert's count only while that alert's own
  window (`fired_at + window_days`) still overlaps today's; the 33 alerts sent
  under the old rule recorded inflated counts, and they age out this way.
- Cluster alerts consider only equity-like asset types. Members roll Treasury
  bills constantly; one member alone filed 99 T-bill transactions in 2026.
- Senate eFD answers GitHub's US runners without a proxy (`ok: 100 filings
  seen` on 2026-10-17, #40); the "Akamai blocks datacenter IPs" story was
  never observed — every earlier run failed on an empty proxy string before
  reaching the site. What eFD does refuse is non-US addresses (a 403 on the
  agreement page itself). `SENATE_PROXY_URL` stays documented as a fallback
  for the day eFD refuses the runner, and must then be a *sticky* US proxy:
  the agreement is bound to the accepting IP. `senate.py` must still never
  raise into the pipeline. `sync_state.senate_status` is prefixed `ok:` /
  `blocked:` / `error:`; `blocked` is eFD refusing us (403, challenge page,
  the agreement form served where data belongs) and now *warns* in the audit
  with the proxy named as the fix; `error` is the request failing on our side
  (empty proxy URL, DNS, timeout) and warns separately. Blank environment
  secrets read as unset: GitHub Actions passes an undefined secret as `""`,
  which is how Senate went unattempted for every run while reading as the
  block (#16).
- Senate PTRs are eFD HTML pages, not PDFs. `src/whale/senate_ptr.py` reads
  the nine-column transactions table and emits `ptr.py`'s shapes, mapping the
  eFD vocabulary onto the House codes so nothing downstream learns the
  chamber: owner Self → NULL, Spouse → SP, Joint → JT, Dependent Child → DC;
  type Purchase → purchase, Sale (Full) → sale, Sale (Partial) →
  sale_partial, Exchange → exchange; asset type only where the meaning is the
  same (Stock → ST, Stock Option → OP, Corporate Bond → CS, Municipal
  Security → GS, Mutual Fund → MF, Exchange Traded Fund → EF …) — otherwise
  `asset_type` is NULL and the Senate label is kept in `description`, never a
  guessed code, because `cluster_asset_types` filters on it. Ticker `--` is
  NULL. Brackets go through `amounts.parse_amount`. The Comment column and
  the asset sub-detail (option strike/expiry, bond coupon/maturity) go in
  `description`; the nine cells joined by ` | ` in `raw_text`. No
  notification date or capital-gains box exists on the Senate form: both
  stay NULL. Senate dates are stored ISO; the rows indexed before the parser
  existed (MM/DD/YYYY, `year = 0`) are normalised idempotently by
  `pipeline._normalise_senate_rows` on every sync and backfill.
- A page without that exact table (an annual report, the agreement form, a
  template change) raises `SenateParseError` and the filing is `failed` with
  `parse_method = 'error'` — never "parsed, empty". **Paper Senate filings**
  (`/search/view/paper/<id>/`) are scanned page images: classified by URL,
  never fetched, `failed` with `parse_method = 'efd_paper'`, reported once
  through the unparsed message like a House scan, and never transcribed.
  The cluster window and asset-type filter are shared with the House by
  design: both chambers have the same 45-day deadline.
- **Disclosure delay is trade date -> filing date**, never the report's
  "Notification Date" column. Notification is when the *member* learned of the
  trade: someone trading their own account is notified same-day, so that column
  reads 0 however long the filing took, and using it halves the apparent
  lateness. Both are kept — `disclosure_delay_days` and `notification_lag_days`
  in `stats.py`, mirrored by `DISCLOSURE_DELAY`/`LAG` in `web/lib/queries.ts`.
  Keep the Python and SQL definitions in agreement. Both are NULL for a
  transcribed row (below). The plain `DELAY` fragment has no transcription
  test and exists only because the Form 4 trade list reads it under that
  name (insider tables have no `parse_method`); a congressional query never
  uses it (`web/lib/transcribed-dates.test.ts` scans for it).
- Scanned-PDF transcription (`vision.enabled`) is **on since 2026-10-17**, and
  only because transcribed rows are quarantined from every volume figure,
  cluster and value floor (https://github.com/scheuclu/whale_tracker/issues/1, #42). It was off until that
  quarantine existed. The quarantine is the condition, not a detail: a
  transcribed row must never enter a total, and the grid reader, not the
  model, decides amount and type. **Its dates are quarantined too** (since
  2026-12-08): nothing checks the model's reading of a date, and it had read
  a typed "01/21/2026" as 2016 across McCaul's 51-row February filing and
  2026 as 2020–2024 on others, which ranked three members as up to ten years
  late (3,693 / 2,220 / 1,873 days). So a transcribed row has no disclosure
  delay or notification lag (`stats.disclosure_delay_days(...,
  transcribed=)`, `DISCLOSURE_DELAY`), is never late, never takes a filing's
  late prefix or `late_filing` marker, and bounds no first/last trade date
  (`MEASURED_TX_DATE`: member spans, "last traded", coverage). It is still
  shown on its row, its date marked "date unverified" with the scan linked.
  Late shares are over measured rows (`MEASURED`), and the late view says
  how many transcribed rows and paper-only members it leaves out: they are
  unmeasured, not on time. "Reproduce what was filed" does not protect a
  model's year; but nor is a year ever corrected — no plausibility rule
  either: a one-year misread looks exactly like a real catch-up filing (Keith
  Self's form does print 01/10/25, Tracey Mann's 08/20/2024). Windows by
  trade date (last 30/90 days, trades per month) still place a transcribed
  row where it was read; they count trades and sum nothing, a stated gap.
  Vision off plus a stored key is a
  legitimate state for debugging; the filings then wait as `failed`/`scanned`
  and are re-queued by `pipeline.retry_scanned` when it is turned back on.
  Model time per run is capped by `vision.budget_seconds` (480 s; scans past
  it stay `new` for the next run), and **each call's timeout is what is left
  of it** (`HttpOptions.timeout`, which the SDK also sends as the server's
  deadline: a cut-off call comes back as a 504 at about its timeout). No call
  starts with under `pipeline.VISION_MIN_CALL_SECONDS` (60) left. Checking
  the budget only before a call was not a cap: the SDK waits forever by
  default, and on 2026-11-01 the call for 8221322 (56 pages) never returned.
  The poll job's timeout is 20 minutes and the commit step is last, so an
  uncapped backlog or a stuck call is killed and commits nothing: the first
  run with vision on did exactly that with 53 scans (2026-10-17), and every
  scheduled run after it would have repeated it; the stuck call did it once
  (2026-11-01; the next run's calls for the same scans ended in ~5-minute
  disconnects, and runs overshot the budget to 604–659 s of model time).
- The hybrid join (`vision.join`) is **per page** (#51): the model gives
  every row a page number, the grid knows its rows per page, and a page whose
  counts disagree is refused alone — its grid rows stored `page_refused`, its
  transcription dropped — while the rest of the filing is parsed, with a
  "partially read" note in `last_error` and the page's reason in
  `scan_pages.error`. A page the grid cannot decompose yields nothing the same
  way. A row whose model type contradicts the grid keeps the grid's type and is
  stored `type_disputed`; a page or filing is refused for disputes only past
  `MAX_DISPUTED_SHARE` with `MIN_DISPUTED_ROWS` (a quarter, and three: the
  model misreads a quarter of boxes, so fewer is noise — the three filings
  refused on day one had 2 of 6, 2 of 3 and 3 of 98, all the grid's call right
  by eye). `transactions` are linked to `scan_rows` by `row_index`, not by
  count. Refused scans (`vision_failed`) are re-queued **once per
  `vision.JOIN_VERSION`** (stamped in `sync_state`), so bump it when the join
  learns something and never retry them every run. An unusable model reply
  (empty, broken JSON, a 4xx the service gives this request) is a refusal
  too.
- **A scan of more than `vision.CHUNK_PAGES` (8) pages goes to the model in
  parts**, `CHUNK_WORKERS` (3) at a time, each a PDF of its own pages
  (`vision.split_pdf`, pypdfium2), and `merge_parts` puts the replies back
  under the filing's page numbers before the join. One reply for 41 or 56
  pages broke off at the output limit (8221322, 8221358: `MAX_TOKENS`), and
  whole long files had rows placed on the wrong page (three filings lost
  20–26 pages each). The parts share the call's timeout (what is left of
  the run's budget when each starts; none starts under
  `vision.MIN_CALL_SECONDS`). A part the service fails ends the filing's
  attempt as that `VisionServiceError` and the parts not yet sent stay
  unsent; a part whose reply is unusable, or that places a row outside its
  own pages, costs its pages only (`scan_pages.error`, "pages a-b: …").
  **Headings are checked per part against the layouts on its own pages and
  fit when they match any of them, with or without the two flag columns**:
  a filing is often the printed form as cover page (three type columns) in
  front of a spreadsheet (three plus "Capital Gains" and "Partial"), and
  comparing the model's list with page 1 alone refused five whole filings.
  The grid reader's `GridRow.labels` keeps the spreadsheet's printed
  column-label row (text in most amount cells) from counting as a
  transaction; it was a row on 89 pages of nine filings, each then one
  over the model's count and refused. Measured on 9116142 (41 pages,
  2026-12-15): refused whole before; 565 rows from 38 pages in 188 s after.
- **Scans an older join left partly unread are read again** once per
  `vision.JOIN_VERSION` (`pipeline.reread_partial_scans`, state
  `sync_state.vision_partial_reread`): parsed House scans with a page that
  yielded nothing (not "no table on this page"), last parsed before the
  version's first run. Unlike a refused scan they are on the dashboard, so
  they are never re-queued as `new` (that hides their rows until a run has
  model time): the filing keeps its status and rows, and the new reading
  replaces them only when it joins more rows. A refusal or a worse reading
  is recorded as tried and left; a failed model call is tried next run.
  It runs after `parse_pending` in what is left of the run's model budget
  (`RunTally.vision_seconds`), so never-read scans come first.
- **A failed model call is `vision_error`, not a verdict** (`vision.
  VisionServiceError`): HTTP 401/402/403/404/408/409/429/5xx and dropped
  connections. Reported once as unread like any failure, re-queued by
  `retry_scanned` **every run**, and read as history once the service
  answers; a call that ran past `vision.SLOW_CALL_SECONDS` (60) before
  failing waits **24 h** instead (a 56-page scan's call runs ~6 minutes, so
  an every-run retry would eat the run's budget and the track record's
  deadline). A call that runs into its timeout (`timed_out`) is that slow
  failure only when it had the whole budget; cut off by a budget earlier
  scans had spent, it says nothing about the scan and stays `new`,
  unlabelled and unreported. Retries queue after never-attempted scans. A key/billing/
  model-name error (401/402/403/404) stops the run's other model calls, so
  the remaining scans wait as `new`. Before this label
  the same failures were plain `error`, which nothing re-queues: eight scans
  (dropped connections 2026-10-17/18, a broken reply, spent prepaid credits
  2026-10-29) stayed unread; `pipeline.relabel_vision_errors` moves rows
  with the old "vision parse failed:" text over, idempotently. A bug in our
  own code on the reply stays `error`. Audit `check_vision_errors` WARNs
  while any wait, quoting the latest error.
- Scanned paper filings are **captured for inspection** in the same database
  (`scan_pages`: one 1-bit PNG per page at 110 dpi, oriented the way
  `paper_form.py` turned it; `scan_rows`: every row the grid reader found,
  with column edges, ticked cells, margins and a link to the transaction when
  the hybrid path has made one). Same file, not a second one, because the
  dashboard fetches exactly one file and `poll.yml` commits exactly one — and
  that file is committed on every run, so the capture is budgeted at **15 MB**
  for the corpus (the 2026 scans are ~6 MB). `whale capture-scans` is the
  resumable catch-up; the pipeline captures each scan it meets. Nothing in
  these tables feeds a statistic; `/scans` is the audit trail.
- `src/whale/audit.py` powers the weekly self-review. Two standing rules: a
  check that fires every week on benign data is itself a defect (fix the check),
  and a check that raises must report `check_failed` rather than be swallowed —
  an unknown must never read as a pass. Real tickers collide with asset-type
  codes (ST is Sensata, AB is AllianceBernstein); do not "fix" that. There is
  deliberately no shape check on `insider_filings.ticker`: it comes from an XML
  element rather than a column split, and real values include exchange-prefixed
  foreign symbols like `ASX:LNW`. Placeholders (`NONE`, `N/A`, also bracketed
  like `[NONE]`) are not a shape check: `form4.normalize_ticker` maps them to
  NULL, and a schema bump re-runs `db._rederive_insider_tickers` for stored rows.
- A ticker read from the asset name — `(BHP)` on a row whose ticker column
  is empty (#50) — is marked by appending `ptr.TICKER_FROM_NAME_NOTE` to
  `description`; that is the only provenance (no schema column) and
  `audit.check_tickers_from_asset_names` counts on it. On a House row only
  the form's own `(SYM) [XX]` slot counts, wherever it sits in the cell —
  `(THE)` and `(AMI) Labs` are not tickers; the Senate name column has no
  slot, so any single parenthesised symbol counts. Two different symbols
  mean no ticker. `pipeline._derive_tickers_from_names` re-derives stored
  rows on every sync and backfill, idempotently.
- Committee seats (`committees`, `committee_members`) come from the same
  congress-legislators dataset as the roster and are refreshed inside
  `roster.sync`. They are a snapshot of the *current* Congress with no
  history, so a refresh replaces both tables wholesale in one transaction
  that rolls back on a bad fetch, keeping the previous snapshot; a seat whose
  bioguide id is not in `politicians` is dropped and counted, never invented.
  Subcommittees are `committees` rows with `parent_id`, keyed
  `<parent><two-digit code>` (`HSIF16`) the way the membership file keys
  them. The web queries guard on the tables existing: the committed database
  gains a new schema version only on the pipeline's next run after a merge.
- Tests: `.venv/bin/python -m pytest -q` (run before every PR).
- Dashboard tests: `cd web && npm test` (unit tests in `lib/*.test.ts`,
  every query against the committed database) and the Playwright e2e suite
  in `web/e2e/` against a production build:
  `cd web && NEXT_PUBLIC_SITE_URL=http://localhost:3245 npm run build && npm run test:e2e`
  (the origin is inlined at build time and the canonical checks compare
  against it; the config starts `next start` on port 3245, or reuses a
  server already there). Both run in CI (`.github/workflows/web.yml`) on
  every PR touching `web/**` or the database, and daily on main; a failed
  run uploads the HTML report and traces as an artifact. A new page or
  route is one line in `web/e2e/routes.ts`. Known bugs are pinned with
  `test.fail` and a note — remove the annotation when the fix lands, since
  the test then fails as "unexpectedly passed".

## Watchlist (per-member alerting)

- `watchlist` in `config.yaml` names members whose **every transaction** is its
  own alert. Empty or absent means the feature is off; `every_trade: false`
  keeps an entry documented but inert.
- A watched filing is **split per transaction** rather than sent through
  `telegram.format_filing`. That formatter degrades to fit Telegram's 4096
  characters — dropping context, then asset detail, then transactions — and a
  40-transaction filing is exactly when the truncation would hide the trade
  being watched for. Each message carries `transaction i of n` so the filing
  stays reconstructable.
- Watched filings **bypass `ingest.max_filing_age_days`** in `sync`. That
  cutoff stops a first run replaying a year of everyone's history; a member
  named explicitly is the case it is not protecting against. Still bounded by
  `ingest.years`.
- `bioguide_id` is authoritative and checked first; `name` is the fallback for
  a filing the roster failed to match, since an unmatched filing still carries
  the name printed on the PDF. A malformed `bioguide_id` raises `ConfigError`
  rather than falling through to the name match and looking like it worked —
  extend `WATCH_KEYS` when adding a key.
- The filing is marked notified only when **every** transaction was delivered,
  so a partial failure replays the whole filing. For a watched member a
  duplicate alert is a smaller harm than a missing one.
- Watched filings are sent **before** routine ones and must stay exempt from
  any batching or suppression added later — that exemption is the feature.

## SEC Form 4 (corporate insiders)

- Insider data lives in its own tables (`insiders`, `insider_filings`,
  `insider_filing_owners`, `insider_transactions`). Never join it into the
  politician tables or aggregates: every politician query filters on status
  alone, so shared tables would fold insider volume into member leaderboards.
- **Insider values are exact but computed**: `shares × price as filed`, stored
  with `min = max = exact`. A row with no price (or a zero price) has all three
  NULL — an unknown value is never 0. Filers may report a weighted-average
  price; the real range is only in the footnote text kept on the row. Label
  values "shares × reported price", never "disclosed range".
- **`insider_transactions.implausible` is derived once in Python**, like
  `late`, and every surface reads it: totals, lists, clusters, alert value
  floors, the digest, the API, the chat tools, X, the weekly recap. A flagged
  row is shown as filed with the note "price as filed looks mistyped; value
  not counted" (`MISTYPED_PRICE_NOTE` in `web/lib/methodology.ts`,
  `telegram.MISTYPED_NOTE`) and counts as a trade, never as a value. Two
  rules set it. `stats.form4_is_implausible`, per row: a value above $5B,
  a price above $10,000 on 1,000+ shares (the aggregate consideration typed
  into the price cell: SLBT's $10T), or a price 20× the issuer's other
  filings' median. `stats.form4_mistyped_rows`, within the filing: rows of
  one direction and one security title priced more than 20× apart cannot all
  be right (LOOP, 2026-11-30: $203.00 beside $0.2030 on a $0.15 stock, a
  $3.2B "director buy" sent to Telegram before the rule existed). Rows
  already flagged take no part. A row keeps its value only if every
  yardstick there is agrees with it within 20× — the ticker's stored
  `prices` closes within a week of the trade (a yardstick, never a value),
  the issuer's other filings, a strict majority of the group's own rows —
  and at least one exists; with none, every row of the group is flagged,
  since an unknown value is never a guess. Grouping by direction and title
  is what leaves real spreads alone (PAM's ordinary shares beside its ADSs,
  a SPAC buying at $10 and selling founder shares at $0.007); real spreads
  inside one group reach 6× at most. A filing whose other rows clear a
  rule's floor alerts on them and lists the flagged row with the note.
  `backfill-insiders --recompute-implausible` re-judges everything (both
  rules, against today's table); the schema-22 migration ran only
  `insiders.recompute_mistyped_prices`, which adds the within-filing verdicts
  and moves no other flag, because the full re-judge would also have
  flagged five real AMSS sales from May against a history that now includes
  the stock at $0.18. The audit WARNs only for flagged rows in filings first
  seen that week.
- Ingestion keeps only filings whose open-market `P`/`S` rows reach
  `insiders.min_trade_usd` in one direction, and only those rows. Rejected
  filings are not stored; `sync_state.edgar_cursor` is a per-filing watermark
  written oldest → newest, so an aborted run loses nothing and re-fetches
  nothing. Do not "fix" a stuck run by resetting the cursor — run
  `backfill-insiders` for the range instead.
- **History from before the live feed** (first feed day 2026-09-10) is
  `insiders.load_history`: `backfill-insiders --history --from D`, or the
  dispatch-only `insider-history.yml` (45 minutes a run, same concurrency
  group as the poll, dispatch again with the same day to continue). It walks
  **newest day first** from the feed's first day, so what is loaded is one
  unbroken span ending where the live record begins (no hole for monthly
  figures, and `MIN(filing_date)` is the track record's true history start);
  its progress is `edgar_history_from`, never `edgar_backfill_through`, which
  the gap repair writes. Everything it stores is `backfilled` whatever its
  date, and it never walks inside a cluster window
  (`history_newest_day`), so none of it can be announced.
- **Size is the binding limit on history.** The database is committed on every
  poll run; GitHub refuses a push containing a file over 100 MB, and the
  dashboard's contents-API read serves at most 100 MB. Past that, every run's
  commit fails *after* its Telegram messages went out, so the next run
  re-sends them. A kept filing costs ~2.6 KB (footnote text is half of it),
  a month of history 5–9 MB (Oct / Nov 2026 measured), and the file grew from
  23 MB to 37 MB between 2026-11-01 and 2026-12-07 on its own. `load_history`
  stops before a day once the file reaches `--max-db-mb` (default 65): raise
  it only together with a plan for the growth.
- The feed caps at 2000 entries (~2 business days); the daily `form.idx` is the
  gap-free source. SEC allows 10 req/s and requires a contact e-mail in the
  User-Agent (`EDGAR_USER_AGENT`); undeclared clients get an HTML refusal page,
  sometimes with a 200. `edgar.EdgarClient` handles both; never bypass it.
- **`insider_transactions.late` is derived once in Python** (`stats.form4_is_late`:
  two business days, federal holidays excluded, from the deemed execution date
  when present). SQL reads the column and must not re-derive it — the holiday
  logic has no defensible SQL twin. Recompute with `backfill-insiders --recompute-late`.
- "Distinct insiders" always means primary reporting owners (`owner_index = 0`):
  a joint filing is one decision. Show filing counts next to insider counts.
- The insider cluster window is 30 days, not 90: Form 4 has a 2-business-day
  deadline, so there is no reporting lag to absorb.
- `4/A`, Forms 3/5 and the derivative table are not ingested yet (counted in
  `sync_state.edgar_skipped`).
- `insiders.sync` runs after every congressional step in `pipeline.run` and
  must never raise into it; only the price step (`prices.sync`, #53), the
  issuer classification (#55), the track record and the Congress vs S&P 500
  baskets run after it, under the same rule.

## Issuer classification (SIC sectors)

- `src/whale/issuers.py` (#55) resolves every ticker in `transactions` and
  every issuer CIK in `insider_filings` to an EDGAR SIC code, through
  `edgar.EdgarClient` only, and folds it into one of twelve groups. The
  SIC → group table is the module docstring; `_SIC_RANGES` is its code, and
  the two must stay in step.
- Two tables, schema 9: `issuers` is one row per CIK, `issuer_tickers` is
  symbol → CIK **including symbols EDGAR does not list** (cik NULL), so an
  unknown ticker is recorded as unknown and not looked up again before the
  weekly refresh. Both dashboard joins are one-to-one; a CIK with several
  symbols (BRK.A, BRK.B) is one issuer with two ticker rows.
- **Unknown stays unknown.** No SIC (ETF trusts, funds) → NULL group, never
  guessed from the name; an SIC outside every range → `Other`. Sector views
  show the unclassified remainder as a row of its own so groups never sum
  to more than they describe. A sector is a label on a row, never a figure:
  it must not enter any volume arithmetic.
- The fill runs after the insider alerts and the price step in `pipeline.run`
  (only the track record comes later), under
  `issuers.budget_seconds`, never-fetched issuers first, committed per
  issuer, and never raises; `whale classify-issuers --budget-seconds N` is
  the manual form. A failed refresh keeps the earlier classification.
- The dashboard reads whatever database the pipeline last committed, which
  may predate the migration, so every sector query goes through
  `hasIssuerTables` and reports nothing rather than "no such table".

## Alert outcomes (`prices`, `alert_outcomes`, the /alerts summary)

- `prices` holds daily closes for the tickers alerts have named plus SPY,
  from an **unofficial external series** (`prices.source`: `yahoo` default,
  `stooq` per issue #53 — walled by a browser check on 2026-10-18, reported
  as `blocked`, never solved). It exists for one descriptive measurement and
  is **never shown as advice**. Coverage is what the source carries: no
  series for CIK-keyed insider alerts, exchange-prefixed foreign symbols or
  anything the source does not know; those alerts read "no prices yet" or
  "no price series", not 0.
- An outcome is the **ticker's move, not a trade's return**: close(t0+h) /
  close(t0) − 1 at h = 5/20/60 trading days, minus SPY over the same
  sessions. No bracket, midpoint or position enters it. t0 is the first
  session on or after the alert's **US-Eastern** date (an 02:00Z alert went
  out the previous evening), so an alert sent after the close measures from
  that close and includes the next open's reaction. The calendar is SPY's
  own series, so holidays fall out without a calendar of their own.
- **Derived once in Python** (`stats.alert_outcomes`), stored by
  `prices.sync` after every refresh, and only **read** by SQL and
  `web/lib/outcome-queries.ts`. The aggregate (median signed excess, hit
  rate, n per kind and horizon) is computed twice — `stats.outcome_summary`
  and `summarize` in the web query — on the same stored rows; both are
  tested against the same hand-made fixture. A sell alert's hit is a fall
  (`signed_excess`); an alert with no one direction is excluded. Under
  `MIN_OUTCOME_SAMPLE` (5, mirrored as `MIN_SAMPLE`) a figure is
  "insufficient data", never a number.
- A horizon the series does not reach yet is NULL and reads "pending", not
  0; a session's close is stored only after 16:05 ET. Each ticker is
  refreshed once per UTC day under `prices.budget_seconds`, benchmark first
  then longest-unseen, so a throttle rotates through the list. The web
  queries tolerate a database without the tables (the committed file
  migrates only when the pipeline next runs).
- Audit: `check_price_coverage` (INFO, right after `check_alert_recording`)
  reports alerts with a t0 close over all alerts and the source status;
  `prices_stale` WARNs only when a ticker has had no newer close for more
  than 5 trading days **and** the step has not successfully asked for it
  since — a series the source answered for with nothing newer (a buyout)
  is evidence, not a weekly warning.

## Track record (`/rankings`, `track_*` tables)

- The user's brief: "estimate how well each member is actually doing with
  their trades, so we can rank who's the best". Decided: **members of
  Congress only** for now; rank by **timing** (the stock's move after the
  trade date vs SPY) and **show both clocks** (the same from the disclosure);
  framing **"Track record" — whose trades were followed by the biggest
  market-beating moves**. Never "best trader", "profit", "returns" or
  "alpha"; always the stock's move, with uncertainty, not advice and not
  evidence of wrongdoing. The quoting rule is `track-record` in
  `web/lib/methodology.ts`.
- **Unit = decision**: (member, ticker, direction, filing). Repeated rows for
  one ticker in one filing are one decision dated by its earliest trade.
  Included: `purchase` / `sale` / `sale_partial` of `ST`/`EF`/`ET` rows with a
  ticker. Excluded and counted (`stats.TRACK_EXCLUSIONS`, first match wins):
  transcribed (quarantine), exchange, no ticker, option (`option_kind` or
  `OP`), non-equity (incl. NULL asset type), date as filed (missing, future,
  after its filing or notification date — never corrected), no price series.
- **Measure**: close(t0+h)/close(t0) − 1 minus SPY's over the same sessions,
  h = 30/90/180 trading days, negated for a sale. Trade clock t0 = first
  session on or after the trade date; disclosure clock t0 = first session
  **strictly after** the filing date. SPY's own series is the calendar. Closes
  are split-adjusted as Yahoo serves them; dividends ignored on both sides.
  **No dollar amount enters it**: brackets are not amounts, so every decision
  weighs one — do not "improve" it with bracket weights.
- **Scores** (`stats.track_scores`): both clocks on the *same* decisions
  (those matured on both), so their gap is timing lost to the delay. Mean
  signed excess, shrunk by n/(n+k); k = σ²/τ² by method of moments with each
  member's own variance (DerSimonian–Laird style), fitted on members with ≥5
  decisions. A pooled, decision-weighted σ² was rejected: one 584-decision
  portfolio set everyone's noise level and τ² went negative at 90 days. k NULL
  (no spread detected; 180 days on 2026-10-24) shrinks everything to zero. A
  member is ranked only with ≥ `min_decisions` (8) over ≥ `min_filings` (3)
  filings — a one-filing member's bootstrap interval was narrow and away from
  zero on nine tickers bought one day. Ranked members get a 90% two-stage
  bootstrap interval (filings, then decisions within them) and a luck
  percentile (same dates and directions, tickers swapped for other members'
  within ±7 days, never past ±30, ≥3 other members, else that decision sits
  out; < 80% left → NULL — a 2024 catch-up filing has no comparable universe).
  Fixed seed per (member, clock, horizon): deterministic.
- **Derived once in Python, read by SQL**: `track_decisions` (one row per
  decision incl. excluded ones, signed excess per clock × horizon),
  `track_scores` (member × horizon, both clocks, rank, qualifies),
  `track_model` (k, base-rate mean), `track_coverage`, `track_price_fetches`.
  `web/lib/track-queries.ts` only reads them and never computes a score; the
  web guards on the tables existing ("being computed").
- **Series are never stored**: `track.sync` fetches through
  `prices.PriceClient` (same source, User-Agent, pacing, `blocked`/`throttled`
  handling) only for tickers with a horizon that matured since the series was
  last read (`checked_through`) or a new decision; a ticker with no series is
  re-asked after 30 days. A series that stopped more than 5 sessions before
  SPY's (`stats.series_ended`: delisted, acquired) stamps `series_ended` on
  its decisions: horizons past it never mature, so they leave every pending
  count and show in coverage as a subset of "included". It runs **last** in `pipeline.run`, never raises
  (`pipeline._sync_track_record`), under `track_record.budget_seconds` (240)
  and a run-level cap (`TRACK_RUN_SOFT_LIMIT_S`, 900 s into the run) so the
  20-minute job reaches its commit. A run with nothing matured makes no
  request (`track_record_complete_through`). `whale track-record` is the
  manual fill (first fill ≈ 1,050 requests, ~9 minutes).
- Audit `check_track_record`: INFO coverage; WARN `track_record_stale` only
  when an eligible decision's 30-day horizon is a week overdue and its series
  was never read past it (an ended series is read once and left alone).
- **Insiders** (schema 17): same pure functions, own tables
  (`insider_track_decisions/_scores/_model/_coverage`, keyed on the primary
  owner's CIK), own ranking (`/rankings?view=insiders`). `track.py` runs both
  through `Population` objects (`CONGRESS`, the default, and `INSIDERS`);
  the pipeline runs congress then insiders under the shared deadline, each
  guarded separately. `track_price_fetches` is shared (a symbol's series is
  population-free). Insider rows are excluded only for no ticker or dates as
  filed (`stats.insider_track_row_exclusion`). Never rows in the
  congressional tables, never one ranking. Manual fill:
  `whale track-record --insiders`. The live Form 4 record starts 2026-09-10;
  ranks at the default 90-day horizon need decisions older than ~130
  calendar days, so until they mature they come only from history loaded by
  `insider-history.yml` (see *SEC Form 4*). After a load, the poll runs'
  track step fetches a series for every insider ticker again (~2,100, 0.5 s
  each, 240 s a run) before the new decisions are scored.

## Congress vs S&P 500 (`/rankings?view=index`, `basket_*` tables) and Insiders vs S&P 500

- The user asked for "a congress vs sp500 chart, an actual value-go-up chart
  tracking members" (2026-12-12). Decided: **an index of stocks built by a
  rule, never a portfolio.** A filing gives a bracket, not a position, and
  says nothing of prior holdings or exits, so an account-value line would be
  invented. Never "Congress returned", "Congress's portfolio", "profit" or
  "alpha"; the quoting rule is `congress-index` in `web/lib/methodology.ts`
  and the page's caption is that rule's text.
- **The rule** (`stats.basket_moves`, `stats.basket_levels`): every
  track-record decision (`track_decisions`, `exclusion IS NULL` — same unit,
  same exclusions) enters a basket at the close of its t0 and leaves
  `BASKET_HOLD_SESSIONS` (90, the track record's default horizon) trading
  days later. A basket's daily move is the **plain average** of its
  constituents' close-to-close moves: every decision weighs one, **no
  bracket or amount enters it** — do not "improve" it with bracket weights.
  Four baskets: bought / sold × trade clock / disclosure clock. The sold
  basket is the stocks themselves, not a short. SPY is benchmark and
  calendar. All five lines are 100 on the first session every basket holds
  `BASKET_MIN_CONSTITUENTS` (20). Dividends ignored on every line.
- **Two guards against bad prices**, because a plain average gives one
  garbage quote the say of a real company: a stock enters only if it closed
  at `BASKET_MIN_ENTRY_CLOSE` ($1) or more on its entry session (decided
  once and stored in `basket_members.skipped`, counted on the page), and a
  close beyond `BASKET_BREAK_RATIO` (5×, either way) of the previous one is
  a break in the series and carries nothing. On the first fill (2026-12-12)
  MICR, a sub-penny quote, "moved" +16,933% in one session and lifted the
  whole sold basket 36%.
- **The trade-clock lines are revised** as filings arrive (a trade filed
  today joins on its trade date), so sessions after
  `basket_model.provisional_after` (45 days back) are drawn as provisional.
  The disclosure-clock lines are never revised.
- **Series are never stored** here either. `basket_days` keeps running sums
  (per basket and session: sum of moves, count); `basket_members` records
  how far each (decision, clock) has been added, so a run fetches only
  tickers with a decision still inside its hold, once per session. A
  decision that disappears or changes is **subtracted** from a fresh fetch
  of its series, then re-added in its new shape before the line is drawn.
- **Twenty tickers a request** (`PriceClient.fetch_many`, Yahoo's spark
  endpoint, same User-Agent, pacing and refusal handling). The poll job runs
  only three or four times a day (GitHub drops most scheduled runs) and the
  insiders keep ~2,200 tickers inside their hold, so one request per ticker
  never kept up; the first fill of both populations is ~145 requests (83 s,
  2026-12-12). Spark's closes are the chart endpoint's (1,903 compared, no
  difference) but it skips a session now and then (ACN 2024-04-30): a
  series is advanced only to its last close, the next move spans a gap, and
  a series more than `TRACK_SERIES_END_GRACE` sessions short is treated as
  ended (delisted, acquired). Against a one-request-per-ticker fill the
  Congress line differed by at most 0.09 index points.
- **Published through the last session every constituent has been read
  to** (`basket.published_through`): never a half-updated day, and when the
  budget runs out the line trails by a session rather than standing still.
  A member still owed the latest close (a fund's NAV not out yet) holds the
  line there; a ticker with no series this session does not. The line
  **never moves backwards**: a late filing that reopens an earlier session
  keeps the published line until that stock is read.
- **Insiders vs S&P 500** (`/rankings?view=insider-index`, schema 21,
  `insider_basket_*`): the same rule over `insider_track_decisions`, its own
  tables, its own page reached by the index page's "Whose trades" switch
  (the nav marks "vs S&P 500" for both), card, endpoint
  (`/api/v1/insider-index`) and chat tool (`get_insider_index`). Never one
  line or one total with Congress. Provisional for a week, not 45 days
  (`BASKET_INSIDER_PROVISIONAL_DAYS`: Form 4 is due in two business days).
  Its history starts with the stored Form 4s (September 2026).
- Runs after the track record in `pipeline.run` (`_sync_basket`), both
  populations in one step sharing requests (Congress's first, subtractions
  before anything), never raises, under `basket.budget_seconds` (60) and the
  run's soft deadline. `whale basket` does it by hand (`--only congress|
  insiders`), `--rebuild` starts over after a rule change (the hold, the
  floor, the inclusion).
- **Derived once in Python, read by SQL**: `web/lib/basket-queries.ts` reads
  the two tables and computes no level; the web guards on the tables and on
  the line existing ("being computed"). The chart
  (`web/app/rankings/index-chart.tsx`) follows the data-viz rules: bought
  blue, sold orange, SPY mid grey dashed, every line named and its value
  printed.
- **A week on the line** (`basket.week_moves`, mirrored by `weekMoves` in
  `web/lib/basket.ts`, both tested on the same figures): the trade-clock
  lines' last stored level in the week against the last one before it,
  minus one. Quoted by the weekly X post, the Telegram digest and the
  weekly recap page (`web/app/weekly/index-week.tsx`, "from the start to
  that week's end", not to today). Congress only. The reader email is a
  daily digest of follows and carries no index line.
- Audit `check_basket`: per population, INFO the line's span and levels;
  WARN `basket_stale` / `insider_basket_stale` only when a published line is
  more than 5 trading days behind.
- **Surfaces** (decided in #157): the page opens on the trade clock; a
  home-page tile (`web/app/home-index.tsx`, shown only once the line
  exists); `/api/v1/congress-index` (`series=daily|monthly|none`, built by
  `congressIndexJson` from the page's own query, levels rounded, moves and
  gaps only as differences of stored levels) and the chat/MCP tool
  `get_congress_index` (monthly points, to fit a tool result); a share card
  (`app/cards/congress-index`, rendered at build and refreshed hourly like
  every card, so it shows the line within an hour of the first fill). The
  endpoint is not `/api/v1/index`: the API root is already the index of
  endpoints.

## Public X posts (`x`, `xpost.py`)

- The account is **@fatcatwatching**, a separate, automated account (not the
  operator's own). OAuth 1.0a user tokens, which never expire: the OAuth 2.0
  pair expires in 2 h and its refresh token rotates on every use, which a
  scheduled job cannot persist. Secrets `X_API_KEY`, `X_API_SECRET`,
  `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET` in sops and GitHub Actions.
- **An edited view of the alert log, not a delivery path.** `xpost.sync`
  runs after every message step, never raises into the run, and Telegram
  never waits on it. A dry run composes the posts and records nothing.
- **One thread per US-Eastern day** (asked for on 2026-12-15, when the
  account made 4–10 separate posts a day: "one post for all filings of that
  day, the rest comments on it"). The first run after the day ends
  (`due_days`) posts an **overview** (`compose_overview`: the members who
  filed and their trade count, congressional convergences one a line,
  insider convergences on one line, insider buys and sales counted by
  company, the largest insider value in the thread, and a link to
  `/alerts`), then **one reply per alert**, each to the thread's last post
  so it reads in order. Decided: the morning after, not a thread that grows
  through the day, because an X post cannot be edited through the API and
  an overview posted at the first run would undercount the day.
  **Only the overview carries a link** (decided 2026-12-15): X bills a post
  with a link $0.20, about 13× a plain one, and with a link on every post
  the prepaid credits (~$10) were gone in a week (37 posts, two scout runs:
  HTTP 402 "credits depleted"). Replies are composed with
  `compose(..., link=False)`: no link line, "+ N more" without "on the
  page". The single-post form (`compose` default, `--preview` of an alert,
  the weekly index) keeps its link. Telegram and the public channel stay
  real-time. The
  overview carries counts and names, never a congressional sum: the
  replies say what a range is made of. It drops the largest insider value,
  then the member names, then convergence lines to fit 280. The overview
  is not an alert: `sync_state.x_thread` holds the day worked on, its
  status (`start` / `empty` / `posted` / `failed`, retried next run /
  `rejected`, never resent), the overview's id and the thread's last id.
  Replies are `x_posts` rows (schema 18) as before: posted, failed (retried
  next run at the end of the thread, while the day is within
  `THREAD_MAX_AGE_DAYS` (1) of yesterday), rejected, or skipped (not for
  the feed). The first run of the step records yesterday as done and posts
  nothing, so threads start with its own day and nothing is replayed.
  Self-replies are allowed under X's 2026-02 reply limit (it covers replies
  to other accounts), unconfirmed by X in writing: a **refused first reply
  stops the thread for the run**, so a ban on them costs one refused
  request a run, not one per alert.
- **What it carries** (decided 2026-12-08, when every alert would have been
  ~11 posts a day, 3/4 of them single Form 4s): a congressional filing only
  if it holds a row with a ticker whose type is in
  `alerts.cluster_asset_types` (a T-bill roll or private fund is
  housekeeping, as for clusters); one run's insider filings for one issuer
  and direction as one post (`BURST_GAP`, 10 min, carried by the first);
  at most `x.max_insider_filings_per_day` (4) single-insider replies and
  `x.max_replies` (10) replies in all per day's thread; the overview counts
  the whole day and says "Highlights in the thread" when some are left out.
  The thread runs in `_priority` order — congressional cluster,
  congressional filing, insider cluster, insider filing, each with a big
  name first, then insider buys before sales, largest first — so a Form 4
  day never pushes a member down the thread. An insider filing
  with a row flagged `implausible` in the alert's direction, or whose rows
  in that direction disagree on the price by more than 20× at all
  (`stats.form4_prices_disagree`: LOOP's $203.00 beside $0.2030), is not
  posted: the Telegram message and the dashboard note the row, a post has
  no room to.
- Posts are **written from the stored rows**, not the Telegram text, and
  follow the same rules: summed brackets, `≥floor` for the open-ended top
  bracket, no amount on a transcribed row, insider values "shares × reported
  price", an unpriced trade never $0, direction in words, links to the
  dashboard with `utm_source=x`. Each says when the trades were made against
  the filing date (`Traded Nov 3 · filed Dec 2 (29 days later)`); a date
  that contradicts the filing date drops the line to "Filed Dec 2", never a
  negative delay. A post must fit X's weighted 280 (links 23, wide characters
  2): the largest lines are kept and the rest counted.
- **Small trades and big names** (asked for on 2026-12-19: "a lot of small
  amounts of unimportant companies; don't list amounts under 50K, make a big
  name more visible"). A filing's line (one asset and direction, its trades'
  brackets summed) whose range tops out at `SMALL_TRADE_MAX_CENTS` ($50,000)
  or less is small. It is never listed with its amount. A small line in a
  **big name** (`big_names.py`: the S&P 500 by symbol and by SEC CIK, read
  from Wikipedia's constituents table, `AS_OF` dated; refresh it there) is
  named by direction without amounts (`↘ Sold, up to $50k each: ADBE, TDY
  … and 19 more`, five names a line), and the rest is counted (`+ 28
  smaller trades, up to $50k each`). "Up to $50k" is the bracket's own
  bound, never a figure. Lines run big names first, then the small big
  names, then other large lines. A filing of small trades in small names
  only (`filing_is_minor`) is counted in the overview but is no reply. The
  overview's second line names the day's big names (`⭐ Big names: $NVDA,
  KO …`): those in convergences, insider filings and large trades first,
  then those only in small trades. A big name is a label on a row and never
  enters a figure. The open-ended top bracket is never small, and a
  transcribed line has no amount and so no size.
- **A linked post about one filing links that filing** (the thread's
  replies have no link; the fragment rule is for every post that does), not
  the top of the page:
  `#filing-<id>` (House/Senate document id, Form 4 accession number) on the
  member's, the stock's or the insider's page (`xpost._filing_fragment`,
  mirrored by `filingAnchor` in `web/lib/format.ts`). Every trade row
  carries `data-filing`; `web/app/filing-focus.tsx` marks the filing's rows
  and scrolls to the first. A fragment on purpose: a query parameter would
  be a second CDN key and canonical for the same page. Clusters and insider
  bursts are several filings and keep the page (`#insiders`). The lists
  show only the newest 300 / 200 rows, so a catch-up filing of old trades
  can fall outside them: then nothing is marked.
- Insider names: EDGAR files people surname first and in capitals. A
  person's name (an officer or director) is turned to first-last only in
  the unambiguous shapes (`Zapico David A`, `Yetimoglu John`, with Jr./III);
  `Sagati Aghili Naseem` cannot be told from `Fogarty Kevin Michael` and
  stays as filed, and one list never mixes the orders. Companies and funds
  stay as filed less EDGAR's `/DE/`-style tags; issuer case stays as filed
  (AMETEK, NVIDIA style themselves).
- **The voice** (`x.voice`, `src/whale/xvoice.py`; asked for on 2026-12-19:
  "more fun and sarcastic, less repetitive pure data"): rotating openers
  for the posts that repeat daily (the overview's title, a member's
  filing, a single insider's Form 4) and **one aside per post**, its last
  line before any link, picked from the banks that fit its facts (late,
  at the buzzer, filed within a week, a paper scan, an open-ended or wide
  bracket, a 10% owner buying more, a 10b5-1 plan …), most telling first.
  The joke is on the paperwork, the brackets and the deadlines, **never on
  a motive**: no line says or hints that anyone knew, timed or hid
  anything (`xvoice.FORBIDDEN`, tested on every line), and an aside adds
  no figure, cashtag, mention, hashtag or link. The facts are written
  exactly as without it. An aside may replace list lines past the first
  two (`VOICED_MIN_ITEMS`, counted as `+ N more`), never the dates or a
  late or scanned filing's note, and goes first when a post is full; in
  the weekly index post it goes before the since-start figures. Picks
  are deterministic (bank rotated by a hash of the alert id or day) and
  one `Voice` per thread skips lines already used, so a re-run builds the
  same thread and no joke repeats in it while a fitting bank has another.
- No hashtags and no @-mentions: X's automation rules forbid unsolicited
  automated mentions, and tagging a member on each trade reads as an
  accusation. The card X shows is the linked page's share card; robots.txt
  gives `Twitterbot` its own group (`CARD_FETCHERS` in `web/app/robots.ts`)
  because the `*` group's `/members/*?` would hide the card of every
  member-page link, all of which carry `?utm_source=x`.
- A watched member's filing and an option trade are logged per trade; the
  first such alert of a filing posts the filing once (unless the filing had
  its own `filing` message) and the rest, replays included, are skipped. A
  cluster names its members only when the message named exactly those it
  counted (a member below the floor is named but not counted).
- **The weekly index post** (`xpost.sync_index`, `x.weekly_index`): one post a
  week with how the Congress vs S&P 500 lines moved over the week's sessions
  (trade clock), the since-start figures when they fit, the caveat in words
  ("equal-weight indexes, by trade date; recent weeks still being filed. Not
  a portfolio.") and a link to `/rankings?view=index`. Due once the line
  reaches the week's Friday; recorded in `sync_state.x_index_week` (it is not
  an alert, so not in `alerts`/`x_posts`), so never twice; a week whose
  Sunday is more than `INDEX_MAX_AGE_DAYS` (8) back is never posted; a
  refused post is not retried, a failed one is; skipped when the run's alert
  posts stopped on 401/402/429. `whale x-post --preview N` shows it.
- **No automated replies to other accounts.** Since 2026-02 X's API refuses
  programmatic replies on self-serve tiers unless the post's author
  mentioned or quoted us, and its automation rules forbid keyword-triggered
  replies (AI-written ones need X's approval). Asked for on 2026-12-12;
  built instead as **reply drafts** on `/admin` (`web/lib/reply-drafts.ts`,
  `POST /api/admin/reply-drafts`, ADMIN_EMAILS only): paste a ticker, a
  member or a post (text and link), get two or three short drafts from the
  pages' own queries (`getTickerDetail`, `getPoliticianDetail`,
  `getInsiderIssuer`, `getMemberTrack`, `getBasket`), each with one link
  carrying `utm_source=x_reply` and an X compose link (`intent/post`, with
  `in_reply_to` when a post link was pasted). The operator posts by hand.
  The pasted text is read for cashtags, capitalised tickers members traded
  (not in text written in capitals, `shouting`: a wire headline's ON and
  BILL are words), surnames in the roster and the post id, then dropped: never stored or
  logged. Drafts follow the range, insider-value and wording rules and fit
  X's weighted 280 (`xLength` mirrors `xpost.weighted_length`).
- **The reply scout** (`.github/workflows/reply-scout.yml`,
  `web/lib/reply-scout*.ts`, `web/scripts/reply-scout.ts`; asked for on
  2026-12-12: "run in CI, explore interesting posts, present possible
  replies in the admin window, every other day, and permanently store
  interesting accounts to check again"; **daily, with the drafts in
  Telegram** since 2026-12-19: "I want the reply drafts on a daily basis to
  Telegram"). Scheduled daily, it runs only 12 hours after the last stored
  run (`MIN_HOURS_BETWEEN_RUNS`: a forced run and the scheduled one stay
  apart, a schedule GitHub runs late does not cost the next day's);
  dispatch with `force` to run now. A run whose
  searches failed before it read anything (`readNothing`: 402 credits
  spent, a bad key) is stored, so /admin says why, but is not the last
  run: neither the wait nor the next search window starts from it (on
  2026-12-17 one stored two hours before a top-up left the forced run
  after it two hours of posts). A run reads
  recent X posts (app-only bearer, recent search, one page per query, at
  most `--max-posts` (40 since 2026-12-17; 100 before) posts, since the
  last run and ≤ 48 h old): the
  **listed accounts first** (`from:` batches within X's 512 characters,
  filtered to the subject, since they post about everything and every
  returned post is billed), then topic searches built from the database
  (members whose filing came in within `FRESH_FILING_DAYS` (3) first —
  Pelosi's one-row condo filing of 2026-12-11 was news and matched no
  count-based rule — then the members with the most trades in recent
  filings, the tickers most members traded, `min_likes:`). Each candidate
  is a post by a **popular account** (`MIN_FOLLOWERS`, 10,000, or listed
  by hand on /admin; asked for on 2026-12-17: "reply on the posts of
  popular accounts"), unseen, open to replies, English, two per author,
  most engaged first, a listed account's posts ×1.5; it is
  grounded by `replyDrafts` on its text and link; **one Gemini call**
  (`reply-scout-model.ts`, REST like the chat, `gemini-3.8-flash` at high
  thinking with `SCOUT_MAX_OUTPUT_TOKENS` (65,536, the model's ceiling:
  thinking counts against it, and at 16,384 a 20-post batch stopped at
  MAX_TOKENS on 2026-12-17), JSON in a response schema, `QUOTING_RULES` embedded, strangers'
  text fenced as data) picks at most six posts, writes each reply and says
  which authors to keep checking. It uses the pipeline's `GEMINI_API_KEY`
  (already a repository secret; one call a day outside the poll
  job cannot eat the scans' rate limit, the reason the chat has its own
  key). The prompt also says the facts are what the site recorded, not
  everything that happened: never "correct" a poster from their absence.
  **The model writes the words, never the figures**: `checkReply` refuses a reply with a figure
  the post's drafts do not contain (so a range cannot be rounded or
  collapsed), a link that is not one of them, a link/mention/hashtag of its
  own, a second cashtag or one the facts do not name, a forbidden word
  (`FORBIDDEN`: profit/returns/alpha/outperform/beat the market, insider
  trading/corrupt/illegal/crime/scam/rigged, buy/sell advice), or past 280
  with the link; the data draft then stands in and the reason is shown.
  Without `GEMINI_API_KEY`, or when the call fails, the run still works:
  the most engaged posts that name something, each with a data draft not
  yet used that run, and no new accounts.
  **The list is permanent** (`reply-scout/accounts.json`): the scout adds
  an author the model would follow with ≥ 10,000 followers
  (`MIN_FOLLOWERS_TO_TRACK` = `MIN_FOLLOWERS`: an account whose posts can
  never be suggested is reads wasted) up to 60 accounts,
  /admin adds and removes by hand, and a removed handle (`removed`) is never
  added back by the scout. (The scout adds an author the model would
  follow.) A list update that fails is a note on the run, never the
  reason the run is lost (2026-12-15: it collided eight times and took the
  day's suggestions with it). Runs are `reply-scout/runs/<at>.json`, the last
  10 kept; /admin shows the newest (dismiss/restore). All in the private
  Blob store (`BLOB_READ_WRITE_TOKEN` in GitHub secrets, the one secret
  the scout added), never in the
  repository: it is public, and so is the CI log, which prints counts only
  (never a handle or a post; X's error detail can quote the query, so only
  its status and title are kept). Cost per run: X bills $0.005 a post and
  $0.01 an author returned (once per UTC day), so at most $0.20 for 40
  posts, plus $0.01 per author looked up and a few cents of Gemini; the run
  stores its estimate. **An author is looked up once in
  `AUTHOR_KEEP_DAYS` (30)**, since 2026-12-29: a search asks for no
  `expansions` (they returned every author every day, 63% of the X cost
  from 2026-12-17 to 27, $2.86 of $4.54), and `GET /2/users` is asked, in
  one request, only for authors not in `reply-scout/authors.json` whose
  post could be answered at all (`answerable`: unseen, open to replies,
  English, recent). Follower counts are therefore up to a month old. A
  refused lookup keeps the remembered authors' posts; if it leaves nothing
  to suggest, Telegram says so and the run is not the last run
  (`readNothing`). Insider drafts say they count Form 4 filings of
  `INSIDER_MIN_FILING_USD` ($50k, `insiders.min_trade_usd`, a test reads
  config.yaml) or more, so no draft reads as if smaller trades did not
  happen. Member matching in `replyDrafts` needs the full name or a title
  for a surname in `AMBIGUOUS_SURNAMES` ("Scott Bessent" is no member).
  **Each run's drafts go to the operator's Telegram chat**
  (`telegramMessages`, HTML): per suggestion the author, followers and
  likes, the post's link and first lines (escaped: a stranger's text), why,
  the reply in a `<pre>` block to copy and X's compose link
  (`intent/post` with `in_reply_to`), split between suggestions under
  4,096 characters. A run with none says so, and one X refused (spent
  credits) says that, so a quiet day never reads as a broken scout. The CI
  log still gets counts only. e2e shows a seeded run
  (`WHALE_TEST_FAKE_SCOUT=1` with the memory store, never on Vercel). It
  posts nothing, ever: that stays the operator's click.
- Bounded: one thread a day, a day older than `THREAD_MAX_AGE_DAYS` is
  left alone, and the first run replays nothing; a 401/402/429 stops the
  step for the run
  (402 is "credits depleted": X bills API calls against prepaid credits, and
  a post with a link costs $0.20, 13× a plain one). A post X refuses on its
  content (400/403) is `rejected` and never sent again. **One cashtag per
  post**: the API refuses a second (403), so only the first keeps its `$`.
  Off by default (`x.enabled`), like the digest.
- **Posting by hand** (`x.drafts_to_telegram`, decided 2026-12-17): X bills
  every API post and the operator's own post from the app costs nothing,
  so `x.enabled` is off and the credits go to the reply scout's reading.
  `xpost.sync_drafts` sends each finished day's thread to the operator's
  Telegram chat on the first run after the day ends: the text `sync`
  would have posted (`build_thread`, same caps and order), the overview
  with an X compose link (`intent/post`), each reply after it in its own
  `<pre>` block, split between posts under Telegram's 4,096 characters;
  and the weekly index post when it is due. It writes no `x_posts` row.
  State: `sync_state.x_thread_drafts` (the last day sent; the first run
  starts with yesterday and records that before it sends) and
  `x_index_drafts_week`. A failed send leaves the day to the next run,
  all of its messages again, while the day is within
  `THREAD_MAX_AGE_DAYS` of yesterday; a day or week the account posted
  itself is not sent. Independent of `x.enabled`, never raises into the
  run, a dry run prints and records nothing.

## Public Telegram channel (`telegram.public_channel`, `channel.py`)

- The no-account way to get alerts: the same bot re-sends the alert log to
  a public channel. Off unless `telegram.public_channel` names one
  (`@username` or `-100…` id; a t.me link is a `ConfigError`), and it
  refuses a channel equal to `TELEGRAM_CHAT_ID`.
- **A mirror of the alert log, like the X step.** `channel.sync` runs right
  after `xpost.sync`, after every message step, records each `alerts` row in
  `channel_posts` (schema 19: posted / failed / rejected / skipped) and never
  raises into the run. One attempt per send: the first failure (rate limit,
  bot not an admin, wrong channel, outage) ends the step and the alert is
  retried next run; a 400 about the message itself (bad HTML, too long) is
  `rejected` and never resent. Bounded by `public_max_age_hours` (24, which
  stops a first run replaying history) and `public_max_per_run` (10, paced
  to Telegram's ~20 a minute per chat). A dry run records nothing.
- **What it carries:** `filing`, `cluster`, `insider_filing` and
  `insider_cluster` as sent (`alerts.message`), plus a link to the page
  (`utm_source=telegram`). **Never the watchlist**: it is the operator's
  private configuration. A `watchlist` (or `options`) alert posts its filing
  once, as the routine message (`pipeline.routine_filing_message`, the same
  function `notify_pending` uses), only when the filing had no `filing`
  message of its own, and only when an unwatched filing of the same age
  would have been announced (`channel.announced_routinely`: within
  `ingest.max_filing_age_days` of `first_seen_at`), since only a watched
  member bypasses that cutoff. Not carried: an unreadable filing's note
  (`telegram.is_unparsed_message`; it quotes the pipeline's error), the
  `late_filing` marker, the weekly digest.
- The dashboard links to the channel (the /alerts header, the footer, the
  Alerts popover) only when `NEXT_PUBLIC_TELEGRAM_CHANNEL_URL` is a
  `https://t.me/<username>` link (`web/lib/telegram-channel.ts`), with the
  `telegram_channel_click` event. Inlined at build: changing it is a
  redeploy. It is a plain link, so no CSP or `/privacy` change.

## Insider alerts

- Alerts fire only from the user's rules in `insiders.alerts`. **No rules means
  no alerts**, and `insiders.ingest_status` then stores every filing as
  `backfilled` — nothing may enter the `parsed` queue that nothing can drain.
- Rules are tried **in order and the first match wins**, so a general rule
  placed above a specific one silently swallows it. Keep the specific ones
  first in `config.yaml`, and in any example.
- An unknown rule key or value raises `ConfigError` at load. That is
  deliberate: a typo'd condition that never matches is exactly the silent
  failure this project exists to avoid. Extend `RULE_KEYS` when adding one.
- A rule's value floor is compared against the summed value of **one
  direction** within **one filing**, and an unpriced direction can never clear
  it — an unknown value is not a large one.
- `roles`/`titles` are satisfied by any one reporting owner on the filing (a
  joint filing is one economic act), but a single owner must satisfy both when
  both are given. Cluster rules reject them: they describe one filer.
- Insider cluster dedupe lives in `alerts` with `kind='insider_cluster'`;
  `db.last_alert` **must** be called with a kind, or a congressional cluster on
  a ticker suppresses an insider one. `alerts.politician_count` holds whichever
  participant count the kind counts. It orders by `fired_at DESC, id DESC`:
  `fired_at` is second-resolution, and a tie read the wrong way re-sends a
  cluster already reported at its current size.
- **One convergence is one message.** `pipeline.notify_insiders` settles
  clusters *first* and then suppresses any pending filing whose
  `(issuer_cik, direction)` a reported cluster already covers — folding it to
  history rather than dropping it, so the dashboard still counts it. Without
  this a coordinated purchase reports itself twice over: Banco Bradesco's
  board sent 21 individual alerts plus 4 cluster alerts for one event. A
  cluster whose *delivery failed* must stay uncovered, or its members vanish
  into a message that was never sent.
- An insider cluster re-fires only when it is `cluster_refire_growth`× the
  size last reported (default 1.5), not on every extra insider. Form 4's
  two-business-day deadline makes one event arrive as a burst over a day or
  two, so +1 insider per poll is the normal shape of a single decision. The
  congressional side keeps the plain `> previous` rule — a 45-day deadline
  spreads those filings out, so there is no burst to damp.
- A `--dry-run` must not demote, notify or record anything: previewing the
  queue never consumes it. `whale insider-alerts` is the tuning tool and
  ignores notification state so rules can be tested against history.
- **Filing rules have a per-owner cooldown** keyed on (primary owner CIK,
  issuer CIK, direction) and stored in `insider_alert_cooldowns`, not in
  `alerts` (no owner column; its key must stay the cluster dedupe). A repeat
  inside `insiders.filing_refire_days` is folded to history, like a cluster
  member, and re-fires only when the run's cumulative value is
  `cluster_refire_growth`× what was last reported — Nippon Life / CRBG was 24
  alerts for one programme. Only a *delivered* alert writes the state, so a
  failed send is judged afresh next run. The congressional watchlist is a
  different mechanism and stays exempt from this and any other suppression.

## Alert log (`/alerts`)

- `alerts` is **one row per message sent**, of every kind (`stats.ALERT_KINDS`:
  `cluster`, `insider_cluster`, `filing`, `watchlist`, `insider_filing`,
  `options`), and still the dedupe store for the two cluster kinds. The
  `late_filing` row (#57) is **not** a message kind: it is a marker recorded
  beside the filing's own `filing` row, and `web/lib/alert-queries.ts` leaves
  it out so the page never lists one message twice. A new delivery path must
  log its messages or `audit.check_alert_recording` will name the filing. `db.last_alert` **must**
  keep being called with a kind. `politician_count` holds whatever the kind
  counts; a watched filing logs one row per transaction because each is its
  own message.
- Log **only on delivery, never on `--dry-run`**, in the same commit as
  `mark_notified`. A failed send leaves no row; a replayed watchlist filing
  logs its repeats, because the log describes what was sent, not what was
  meant.
- `ticker`/`direction` are NULL when the alert is not about one ticker in one
  direction (a filing spanning several, a Treasury roll with none). Volume is
  the disclosed range plus the midpoint estimate; insider values `min = max`;
  all NULL when nothing was priced or read. `message` is the Telegram text
  **as sent** — the dashboard strips its HTML and never re-renders one.
- Schema 13 rebuilt the table (SQLite cannot relax NOT NULL in place); rows
  before it carry only the dedupe fields and the page says so. The web
  queries in `web/lib/alert-queries.ts` **tolerate the pre-13 shape**: the
  dashboard reads the committed database, which migrates only when the
  pipeline next runs, so a query assuming the new columns would take the page
  down in between. `sync_state.alerts_recorded_since` marks the switch.
- Audit `check_alert_recording` keys on `status = 'notified'`, not
  `notified_at` — backfills set `notified_at` silently to mean "never
  announce".

## Agent/LLM access

- `/api/v1` (JSON, `web/lib/api-v1.ts`), `/llms.txt`, `/llms-full.txt`,
  `/openapi.json` and the human `/methodology` page all render from **one
  module**, `web/lib/methodology.ts`: the quoting rules, sources, known gaps,
  the data dictionary and the endpoint list. Never restate a rule in one
  surface; change it there. The rules restate the data rules above
  (brackets, open-ended `≥floor`, midpoints labelled estimates, transcription
  quarantine, delay = trade → filing date, Form 4 = shares × reported price,
  insider data never combined) — when a data rule changes, change the
  module in the same PR.
- Every amount leaves the API as `{ kind, min_usd, max_usd, exact_usd,
  disclosed, midpoint_estimate_usd }` (`api-format.ts`), every total as a
  `Volume` built from the query layer's own `volume_min/max/mid`. The API
  reuses `queries.ts` / `insider-queries.ts` and the feed's filter parser;
  it must not re-derive a definition. `lib/api.test.ts` checks API totals
  against the pages'.
- Parameters are whitelisted per endpoint (`PARAMS`): unknown keys and
  malformed values are 400s, `limit` clamps at 500 and says so in
  `meta.notices`. `/openapi.json` is generated from the same `PARAMS`.
- Absolute URLs come from `web/lib/site-url.ts` (`NEXT_PUBLIC_SITE_URL` →
  `VERCEL_PROJECT_PRODUCTION_URL` → request origin), never a deployment URL;
  page links in API objects come from `memberHref` / `tickerHref`.
- `/api/mcp` (`web/lib/mcp.ts`) is a Model Context Protocol server over the
  **same tools as the reader chat** (`lib/data-tools.ts`), so a reader's own
  assistant and Ask FatCat cannot answer differently; results are the
  `/api/v1` bodies with `meta.caveats`. Streamable HTTP, stateless JSON
  (POST only; GET is a 405 since there is no event stream), no auth, CORS
  open. It is JSON-RPC, not REST, so it is `MCP_SERVER` in methodology.ts,
  not an `API_ENDPOINTS` entry, and not in openapi.json. A new chat tool is
  an MCP tool automatically; add its title in `TITLES`.

## Reader accounts (`/signin`, `/api/auth/*`, `/api/account*`)

- Sign-in is Google (OAuth code flow + PKCE, scope `openid email` only) or an
  emailed link (`login` token, 15 min, stateless so a mail scanner's prefetch
  does not burn it). Both end in a verified address; no auth vendor, no
  password. Code: `web/lib/auth.ts` (pure), `web/lib/auth-routes.ts`.
- **The account is the subscription record**: `subscriptions/<hmac>.json` in
  the private Blob store (`lib/subscription-store.ts`). Same address via
  either method is one account; signing in verifies a pending double-opt-in.
  An unsubscribe link sets `emailAlerts: false` and keeps the follows; only
  "Delete account" removes the blob. Pre-account records read `emailAlerts`
  as true.
- **Following needs an account, but not an account step.** Signed out, the
  watchlist reads as empty and a Follow click is stored as a pending follow
  (`fatcat_pending_follow_v1`, 1 h) while the reader signs in, then applied
  by `account-store.ts`. The "Email me" box on member, stock and insider
  pages (`app/notify-me.tsx`, hidden when signed in) asks for an address
  only: `POST /api/auth/email` with `follow` sends a confirmation whose
  `login` token carries the follow, signed (`lib/notify.ts`, 1 h). Opening
  it signs in, adds the follow and sets `emailAlerts: true` (a previous
  unsubscribe included: being emailed is what was asked for and confirmed);
  `receivesDigest` then sends as for any account. **Double opt-in stays**:
  no record before the link is opened, and a follow link confirms on a
  `POST` from the page its `GET` serves (`lib/follow-confirm.ts`), so a mail
  gateway scanning the link subscribes nobody; a plain sign-in link still
  confirms on the GET. The email names the follow from the database
  (`lib/follow-label.ts`), never from the request. **Every emailed link**,
  sign-in or confirmation, first passes `lib/email-limits.ts`: 3 per
  address and `EMAIL_LINK_DAILY_LIMIT` (100) in all per UTC day, as keyed
  hashes in one blob that the dispatch cron prunes; a store it cannot read
  refuses. Email-link preference editing (`manage` tokens) is gone; the
  one-click unsubscribe link stays token-only, as the law needs, and still
  only stops emails.
- **The record says how it came to be.** `origin` (`google` / `email` /
  `notify_me` with its follow, and when) is written once, by
  `signInAccount` when it creates the record; `notifyMeLater` marks an
  existing account's first box confirmation, once, and is never set on an
  account the box created. No later write may change either, and
  `parseStoredSubscription` must keep parsing them, since every write starts
  from a parsed record. Records from before 2026-12-08 have neither and read
  as unknown. `/admin` shows it per account, a "Via Email me" tile (and how
  many of those `receivesDigest`) and a column in the weekly signups.
- **Measuring the box** (Web Analytics custom events): `notify_me_submit
  {kind, id, outcome}` in the browser; `notify_me_link_opened {kind,
  valid}` and `notify_me_confirmed {kind, account: new|existing}` sent by
  the server from the confirm POST (`lib/analytics-server.ts`), because the
  confirm page lives for a moment only and scanners make only the GET.
  Server events go out on the production deployment only, to the request's
  own origin, with the user-agent and forwarded IP and never the cookie
  header (the SDK forwards it unless given headers). The landing's
  `sign_in_complete {via: "notify_me", kind}` is the browser's view of the
  same moment; e2e checks the browser events reach the SDK queue.
- **Read the session in two pages only: `/account` and `/admin`.** Pages are
  CDN-cached by URL, so any other page reading `fcw_session` would serve one
  reader's account to the next. Both are excluded from `PAGE_SOURCE` and keep
  `private, no-store` (`cache-policy.test.ts` pins them); everywhere else the browser fetches `/api/account` (`no-store`), and
  the readable `fcw_signed_in` hint cookie spares signed-out visitors that.
  `/watchlist` 308s to `/account`.
- **A new account's first screen asks who to follow** (`Welcome` in
  `app/account/page.tsx`, asked for on 2026-12-23): it used to be four zeros
  and a "Bioguide ID" box. Shown while nothing is followed and
  `congressFeed` is off. Suggestions (`getFollowSuggestions`) rank by counts
  over 90 days, never by an amount or an outcome. Follows save as tapped but
  the page waits for the finish button (`WelcomeFinish`), so the first tap
  does not swap the screen away. With follows, the order is follows, latest
  filings, then settings; under four follows it keeps suggesting.
- The dashboard's figures come from the pages' own queries filtered to the
  follows (`lib/account-queries.ts`); congressional and Form 4 stay apart.
- The watchlist in localStorage is the account's mirror
  (`app/account-store.ts`): follows go up item by item, a pre-account list
  merges into the first account signed in on that browser
  (`fatcat_watchlist_owner_v1`), sign-out clears it. State-changing routes
  check `isSameOrigin`.
- e2e signs in for real with `WHALE_TEST_MEMORY_STORE=1` + `ALERTS_SECRET`
  (an in-memory account store, refused whenever `VERCEL` is set) and mints
  the login token itself (`e2e/account.spec.ts`); without them those tests
  skip.
- Follows are members (bioguide), tickers and **insiders (CIK)**. Insider
  follows live in the account and the watchlist but not in `?watch=` (the
  congressional feed cannot filter by them); the digest includes Form 4
  trades by followed insiders. Insider pages: `/insiders/<name>-<cik>`
  (`insiderHref`); `/insiders?cik=` and `/insiders?t=` 308 to the profile and
  to `/tickers/<SYM>#insiders`.
- **The digest email lists congressional trades by filing**
  (`digestFilings`, asked for on 2026-12-29): a line per filing with its
  trade count and its three largest trades by disclosed bracket, never a sum;
  "Among the largest" when an unnamed trade shares the bracket. Up to 20
  filings, the rest counted with a link. A line per trade let one 3,013-trade
  filing (McBath, 2026-12-22) fill the email. The match reads its whole
  window, with no row limit, for the same reason. For a reader without the
  Congress feed the counts are of followed trades only, and the email says so.
- Env: `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (redirect URI
  `<origin>/api/auth/google/callback`, registered per origin), plus the
  existing `ALERTS_SECRET`, Blob and `RESEND_API_KEY`. Missing pieces hide
  that method on `/signin` rather than failing.
- **`/admin`** is the operator's account list: every record (unconfirmed and
  unsubscribed included), signups per week, what each follows, the most
  followed. Same sign-in as readers, gated on `ADMIN_EMAILS` (`lib/admin.ts`;
  unset or blank means nobody). It reads the session like `/account`, so it
  is excluded from `PAGE_SOURCE` too and the test pins both. "Gets the
  digest" is `receivesDigest`, the digest sender's own predicate. No
  analytics events on it: every row is an address.

## Reader chat (`/chat`, `/api/chat`)

- "Ask FatCat": signed-in readers ask about the data in plain English; Google
  Gemini answers through **function calling over the site's own data**. The
  tools are `web/lib/data-tools.ts`: the `/api/v1` builders (same parameter
  whitelist, run in-process) plus the search page's queries. No SQL tool,
  ever: every amount reaches the model as the API's range object and every
  total as its `Volume`, transcribed rows already out, so the model can
  misquote a bracket but never compute one. A new question the chat should
  answer is a new tool built on a query the pages already use.
- The instructions (`web/lib/chat-prompt.ts`) embed `QUOTING_RULES` and
  `KNOWN_GAPS` from `methodology.ts` verbatim, and add only conversational
  conduct: look figures up, link only `url`/`source_url` values from tool
  results, never accuse or speculate about motives, never advise, stay on
  this data. Fixed text first, the day's facts last (Gemini's implicit cache
  reuses the prefix). `lib/data-tools.test.ts` checks the embedding.
- **Paid by the operator, so bounded everywhere.** `GEMINI_CHAT_API_KEY`
  (its own Google project, paid tier: free-tier prompts are used to improve Google's
  products and `/privacy` says they are not; not the pipeline's key, so chat
  cannot starve vision's rate limit). Per account `CHAT_DAILY_LIMIT`
  messages per UTC day (20); for everyone `CHAT_DAILY_TOKEN_BUDGET` tokens
  per UTC day (2,000,000, ~$1.50–2 at Gemini 3.8 Flash's list price), checked
  before a message and spent after it. Per message (`chat-config.ts`): 6 model
  calls, 8 tool calls, 4,096 output tokens per call, tool results cut to 24k
  characters with a `truncated` note. The first call of every message must
  call a tool (mode `ANY`): left to choose, Gemini answered "Should I buy
  NVDA?" with no lookup and every figure invented (2026-11-01). The last
  permitted call has function calling off, so a message always ends in an
  answer. Missing key or a limit
  of 0 turns chat off (the page says so; nothing runs unbounded).
- Counters live in the **existing private Blob store** (`lib/chat-usage.ts`):
  `chat-usage/<subscriberKey>.json` per account (same HMAC as its record, no
  address), `chat-usage/_total.json` for everyone; read-modify-write under
  the ETag, retried. Every read-modify-write reads through
  `readByPath`, which takes the ETag from `head()` (what `put`'s `ifMatch`
  compares, as Vercel's docs do it), not from the download response. Deleting the account deletes its counter. A message the
  model never answered (outage, no tokens spent) is refunded.
- **Nothing the reader writes is stored.** The browser keeps the
  conversation (React state + `sessionStorage` `fatcat_chat_v1`, cleared by
  New chat and sign-out) and sends it with each message; `parseChatBody`
  bounds it (16 turns, 1,500-character questions, 8,000-character answers).
  The server log line per message has counts only. `/privacy#chat` and
  `/terms#chat` describe this; change them with it.
- `/api/chat` reads the session (it is `no-store`); the `/chat` page does
  not and stays CDN-cached like any page. The answer streams as NDJSON
  (`start`, `tool` labels, `answer`, `error`, `done`). Gemini 3 needs a
  function-calling turn sent back **verbatim** (thought signatures):
  `chat-agent.ts` never rebuilds a model turn.
- Answers are Markdown rendered by `lib/chat-markdown.ts` into React
  elements, never HTML; links only to this site's pages (kept in-app, also
  on previews via `siteOrigin`) and the filing hosts (`FILING_HOSTS`).
- e2e: `WHALE_TEST_FAKE_CHAT=1` (refused when `VERCEL` is set) swaps Gemini
  for a scripted model that calls `search_site` and answers from it, so the
  route, tool loop, quota and page run in CI without a key; CI sets
  `CHAT_DAILY_LIMIT=3` to reach the limit.
- `/admin` shows today's totals (messages, tokens vs budget, refusals).
- **What the chat looked up** (`lib/chat-topics.ts`, `/admin`): per UTC day
  and for every reader together (`chat-topics/<day>.json`, no account key),
  messages that made lookups, calls per tool, and the bioguide ids and
  tickers those calls named (Form 4 issuers counted apart). Only arguments
  that are identifiers by construction are read, and only if they match
  `BIOGUIDE`/`SYMBOL`: `search_site`'s query and `list_trades`'s member name
  are the reader's words rephrased and are never written. Recorded after
  the answer is sent, best effort; deleted after `TOPICS_KEEP_DAYS` (400) by
  each day's first write. `/privacy#chat` describes it; change them
  together. Asked for on 2026-12-12 ("are we capturing what they are
  asking?" — no, by design; this is the agreed middle ground).

## Contact form (`/contact`, the inbox on `/admin`)

- `/contact` is a **server-action form that must work without JavaScript**:
  a plain POST whose result the server renders (typed values echoed back on
  an error). Anyone may send; it reads no session and creates no account.
  A filled honeypot (`website`) is answered as sent and stores nothing.
- Messages live in the **existing private Blob store** under `contact/`, one
  JSON file each: `contact/<ip-hash|anon>/<stamp>_<uuid>.json`
  (`web/lib/contact-store.ts` behind the `BlobBackend` interface; the
  `@vercel/blob` adapter is `contact-blob.ts`). Never in
  `data/trades.sqlite3`, which the dashboard only reads. Every call is
  `access: "private"`; triage edits are conditional writes on the ETag,
  read through the accounts' `readByPath` (the ETag from `head()`).
- **Rate limit: 5 an hour per sender**, counted by listing the sender's own
  prefix. The sender is an HMAC of the forwarded IP keyed with
  `ALERTS_SECRET` (`alertsSecret`, prefix `contact-ip:v1:`); the address
  itself is never stored. **No store or no secret means no form**: the page
  says "temporarily unavailable" rather than accept a message it would lose,
  and a store error at submit says the message was not saved.
- The inbox is a **section of `/admin`** (`app/admin/contact-inbox.tsx`),
  behind the same `ADMIN_EMAILS` gate (`app/admin/gate.ts`, shared by the
  page and its actions). Mark handled / Reopen / Delete are server actions
  (`app/admin/actions.ts`) that each check same-origin
  (`isSameOriginHeaders`) and the admin session again: a server action is
  its own POST entry point. The IP hash and blob URLs never reach a browser.
- **Retention is in code, and `/privacy#contact` quotes it**: a message is
  deleted `RETENTION_DAYS` (365) after it was handled, by the scan that
  lists the inbox (nothing in the web app runs on a schedule, so opening
  `/admin` is what enforces it); Delete removes one at once. Change the
  constant and the page together.
- `/contact` is outside `PAGE_SOURCE` like `/account` and `/admin` (a no-JS
  POST is answered on that URL with one sender's result) and
  `cache-policy.test.ts` pins it. The one analytics event is
  `contact_submit` with `outcome` only (`sent`, `invalid`, `rate_limited`,
  `unavailable`); nothing on the inbox is tracked, which is why its filter
  is plain links and not the tracked `Segmented`.
- e2e: `WHALE_TEST_MEMORY_STORE=1` keeps messages in process memory, as it
  does accounts (`e2e/contact.spec.ts`); each test sends from its own
  `x-forwarded-for` so a rerun does not find its rate-limit bucket full.

## Data-viz

Charts are pure CSS/SVG in `web/app/charts.tsx`; no chart library. Colour roles
live in `--viz-*` at the bottom of `web/app/globals.css`.

Buy/sell is **Apple blue / orange**: bought `#007aff` / sold `#f08a00` in light
mode, `#0a84ff` / `#ff9f0a` in dark (iOS systemBlue / systemOrange). The user
chose it on 2026-10-24 from a side-by-side render, after rejecting blue↔red
("not very Apple-like") and the graphite/silver pair of #107. This branch
(`design/blue-orange`) is an **alternative to #107** and keeps #107's
minimal-colour work everywhere else; only one of the two should be merged.
**Green/red is still out**: Apple's own green/red pair measures CVD ΔE 6.8
under deuteranopia on white, so red-green colourblind readers cannot rely on
it.

- **Blue means "bought", so interactive accents are never blue.** Buttons,
  links, the focus ring and the selected nav item / segment stay graphite
  (white in dark mode).
- **Direction is always double-encoded**: by **position** (diverging bars:
  bought left, sold right; the timeline and price lanes: buys above the axis,
  sells below; split cells: buys first) **and/or words and arrows** ("↗ Buy" /
  "↘ Sell" chips, "Bought" / "Sold" legends and captions, every tooltip). A
  chart that cannot give direction a position must label it in words.
- **Light orange is 2.5:1 on white**, so every orange mark has its value or
  label printed beside it in text ink. Chip and table text uses the darker
  `--viz-buy-text` / `--viz-sell-text` (`#0058c4` / `#9a4a00` light,
  `#5aa9ff` / `#ffb340` dark; ≥ 5.0:1 on their 15–20% tints), never the mark
  colour. Bars are capsules (both ends round).
- **Nothing but a direction has a hue.** Volume, counts, the bracket ladder
  and "exchange / other" take the mid grey `--viz-seq` (`#7c7c80` /
  `#909095`); the price line and the delay median take `--viz-price`
  (`#48484a` / `#c1c1c6`); the SPY benchmark is the mid grey, dashed. Buying
  vs selling cluster spans are a blue wash + solid bar vs an orange hatch +
  dashed bar; party inside a direction is hatching.
- Status (ok / attention / error) is a small mark beside ink text, each with
  its **own shape** so none reads as a buy or sell dot: ok a green dot,
  attention a **grey triangle** (not orange — orange is "sold"; Apple yellow
  was measured at ΔE 13.3 from the dark orange), error a red diamond (light
  `#d70015`: `#ff3b30` sat ΔE 14.8 from the light orange). Never a tinted
  pill, never a coloured sentence.
- Validator numbers (light / dark): buy·sell CVD ΔE 33.2 / 33.5, normal 40.2 /
  40.8; buy·sell·seq·price `--pairs all` worst CVD 16.5 / 15.7. Expected and
  accepted: the dark orange fails the lightness band (L 0.78; it is Apple's
  own value, 8.3:1 on the tile) and the light orange WARNs on contrast — both
  relieved by the printed labels. Re-run the validator in the `dataviz` skill
  before changing any palette value.

## Price overlay (ticker and insider-issuer pages)

- "Price and trading activity" (`web/app/price-overlay*.tsx`, logic in
  `web/lib/price-overlay.ts`) draws daily closes over the symbol's trades on
  one trade-date axis: congressional and Form 4 trades in **separate lanes**,
  never pooled, each population's cluster rule shaded on its own. The rules are
  mirrored from `config.yaml` (90 d / 3 members over the $15,001 floor / $500k
  est.; 30 d / 3 insiders) and a web test fails if they drift.
- Closes are **not stored**. `GET /api/prices/<SYMBOL>?from=<year>` fetches
  them from the pipeline's source (Yahoo chart endpoint, `close` =
  split-adjusted, same User-Agent, same 16:05 ET final-close rule as
  `prices.py`) for symbols we hold only; CDN `s-maxage` 12 h + 2 d SWR, Next
  data cache 12 h, a source failure cached 5 min. Stored `prices` rows are only
  the fallback. Years of closes for ~2,000 symbols do not belong in a database
  committed on every run.
- **Descriptive only**: no return, alpha, profit or causal wording, and no
  outcome computed outside `stats.alert_outcomes`. The caption must keep
  saying that trades sit on their trade date (disclosed up to 45 days later)
  and that a move after a cluster is not evidence of knowledge.

## Dashboard conventions

- Vercel builds a preview for every PR — point the user at it for UI review.
- Verify `cd web && npm run build` passes and render the pages headless before
  opening a PR (`npm run test:e2e` covers every main route); say what was
  checked.
- Summary stat tiles must aggregate over the whole dataset, not the rendered
  page slice (see `getPoliticianTotals`) — summing a truncated list understates
  the total it claims to report.
- **Entity URLs** are `/members/<name-slug>-<bioguide>` (name alone for an
  unmatched filer; the id makes the URL survive a respelling) and
  `/tickers/<SYMBOL>`. Build every link with `memberHref(name, bioguideId)` /
  `tickerHref` in `web/lib/format.ts` — pass the bioguide id, or the link costs
  a redirect — and keep `member_page_url` in `src/whale/telegram.py` in
  agreement (both slug functions are pinned by tests). The legacy
  `?m=`/`?member=`/`?t=` URLs get a real 308 from `app/api/legacy-redirect`
  via `next.config.ts` rewrites; a page cannot do it, because every page
  streams behind `app/loading.tsx` and a `redirect()`/`notFound()` there goes
  out as a 200 with a meta refresh / `noindex`.
- **Metadata**: every page sets title, description and canonical through
  `pageMetadata` (`web/lib/seo.ts`); sorted/filtered/paged variants
  canonicalise to the base page, `/search` and `/scans/<doc>` are `noindex,
  follow`. Absolute URLs come from `NEXT_PUBLIC_SITE_URL` (the public domain,
  never a deployment URL). Metadata, share cards and JSON-LD follow the range
  rules like any other surface: counts or disclosed ranges, never a midpoint.
- Caching must never key one page's data under another URL: rely on the
  CDN's full-URL key, never a cache that ignores `searchParams`. A new page
  gets the CDN header automatically (`PAGE_SOURCE` in `lib/cache-policy.ts`);
  a new route handler opts in by sending `PAGE_CDN_CACHE_CONTROL` itself.
- The page-in fade (`.site-header + main > *`) plays on client navigations,
  not on the document's first paint (`data-first-load`, `header-shell.tsx`):
  holding first-load content at opacity 0 delayed LCP by ~0.2 s real, ~1 s in
  Lighthouse's mobile model.
- **Security headers** (CSP, HSTS, framing, nosniff, referrer, permissions)
  are set on every path from `web/lib/security-headers.ts`. The CSP allows
  inline scripts on purpose: a nonce cannot survive the CDN page cache (a
  cached page replays one nonce), and the App Router's inline RSC payload
  cannot be hashed. Everything else is locked to `'self'`; the only
  third-party origins are the admin sign-in redirect in `form-action`, plus
  dev/preview-only allowances. A new third-party origin (script, embed,
  client-side fetch, font) is a deliberate CSP change in that file, with
  `/privacy` updated in the same PR — never a wildcard.
- **`/privacy` must describe what the code does.** Any change to what the site
  collects or who processes it (a new script, stored field, cookie or vendor)
  updates `web/app/privacy/page.tsx` and `PRIVACY_UPDATED` (`web/lib/legal.ts`)
  in the same PR. `/terms` restates the methodology's rules (not advice, not
  evidence of wrongdoing, as filed) and must never contradict
  `web/lib/methodology.ts`.
- **Embeds** (`/embed/*`, `web/lib/embed.ts`, `web/app/embed/`): views made
  for other sites' iframes, each with a visible "Source: FatCat Watch" link to
  its full page. Asked for on 2026-12-19 to earn links. Two so far: Congress
  vs S&P 500 (`/embed/congress-index`, caption = the `congress-index` quoting
  rule) and a member's newest trades (`/embed/members/<slug>`, the member
  page's slug resolution and query, the trade row's cells in two lines). An
  "Embed" button on the source page copies the snippet (`embed_copy {kind,
  theme}`). **Framing is opened for `/embed/*` only**: `frame-ancestors *` and
  no X-Frame-Options there, every other path `'none'` + `DENY`; the two
  `headers()` sources are exact complements (a later entry can replace a
  header but not remove one), pinned in `security-headers.test.ts` and
  `e2e/embed.spec.ts`. **The backlink is the snippet's plain link under the
  iframe**, not the one inside it: a link inside an iframe belongs to the
  framed document, so search engines count it as ours. Embeds are pages
  (CDN header via `PAGE_SOURCE`, `noindex`, canonical = the full page), read
  no cookie, render without the site header/footer (`app/site-chrome.tsx`,
  which is also where `?theme=light|dark` forces next-themes), open every
  link in a new tab and never prefetch. The frame is the iframe's height,
  title and source line pinned and only the middle scrolling, so the
  attribution shows at any height. A new embed is a spec in `lib/embed.ts`,
  a page under `app/embed/`, a button and a line in `e2e/routes.ts`.
- **`/api/health`** is for uptime monitors: 200 `ok` / 503 `degraded`, never
  cached, no error text. Freshness is judged on the last pipeline write
  (`MAX(sync_state.updated_at)`, written by every run) against
  `STALE_AFTER_HOURS` (12, shared with the header's sync pill;
  `HEALTH_STALE_AFTER_HOURS` overrides it), not on the last filing change,
  which is legitimately old on a quiet day; two failed runs in a row also
  degrade it. Error text shown to readers goes through `publicErrorMessage`
  (`web/lib/public-error.ts`): no paths, credentials or stacks.

## Late-filing compliance

- A filing is "late" for the prefix and the `late_filing` alert only when
  **every** trade is past `alerts.late_filing_days` (`stats.filing_late_by_days`).
  N is the longest delay minus the deadline — the report was due that many days
  after its earliest trade. A row with an unknown delay (contradictory dates,
  or any transcribed row) disqualifies the filing rather than being skipped;
  0 turns both off.
- The prefix is the first line of the existing filing message, never a second
  message, and survives every degradation step of `format_filing` and
  `format_filing_summary`. Watched filings are split per transaction and do not
  carry it.
- A `late_filing` row is keyed the way `filings` is unique: `ticker` =
  document id, `direction` = chamber, `window_days` = the deadline used,
  `politician_count` = late trades (the keying predates schema 13's
  `filing_id` and the dedupe still reads it). It is recorded only after
  delivery, once per filing (`stats.is_new_late_filing`, kind-scoped), never
  on a dry run, and is a marker rather than a message — see *Alert log*.
- The dashboard's `/rankings?view=late` queries (`LATE` in `web/lib/queries.ts`) must
  reconcile with `getPoliticianTotals` — `web/lib/late.test.ts` asserts it on
  the committed DB, and `transcribed-dates.test.ts` that measured +
  transcribed + self-contradictory rows account for every trade. Shares are
  late / `measured_trades`, never late / all trades. The monthly series is by
  month of *filing*: by trade month the recent months always look cleaner
  than they are.
- `audit.check_late_filings` (INFO) lists the week's filings with late trades;
  it reuses `stats.disclosure_delay_days` so it cannot drift from the prefix.
