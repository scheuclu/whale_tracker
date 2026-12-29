import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  digestFilings,
  digestWatermark,
  matchSubscriberDigest,
  renderDigestEmail,
  renderSignInEmail,
  subscriptionActionUrls,
} from "./email-digest.ts";
import type { TransactionRow } from "./queries.ts";

const SECRET = "test-alerts-secret-at-least-16-bytes";

describe("email-digest", () => {
  it("renders the sign-in email around the one link it carries", () => {
    const url = "https://www.fatcatwatch.com/api/auth/email/callback?token=abc.def";
    const mail = renderSignInEmail(url);
    assert.ok(mail.subject.includes("sign-in link"));
    assert.ok(mail.text.includes(url));
    assert.ok(mail.html.includes(url));
    assert.ok(mail.text.includes("15 minutes"));
  });

  it("matches subscriber digest against database and preserves bracket-range and Form 4 separation", async () => {
    const matches = await matchSubscriberDigest(
      {
        members: ["P000197"],
        tickers: ["MSFT", "BBD"],
        clusters: true,
      },
      "2020-01-01"
    );
    assert.ok(matches.congressTrades.length > 0, "finds congressional trades for Pelosi / MSFT");

    const urls = subscriptionActionUrls("reader@example.com", SECRET, 1700000000);
    const digest = renderDigestEmail(matches, urls);
    assert.ok(digest.html.includes("disclosed"), "labels congressional amounts as disclosed bracket ranges");
    assert.ok(
      digest.html.includes("never summed with congressional trades"),
      "states congressional and insider separation"
    );
  });

  // Five House filings dated 2026-12-03 reached the index at 2026-12-04T15:00:58Z,
  // two hours after that day's 13:00 UTC digest.
  const FEED = { members: [], tickers: [], clusters: false, congressFeed: true };
  const DATED_DEC_3 = (rows: { filing_date: string | null }[]) => rows.filter((r) => r.filing_date === "2026-12-03").length;

  it("the Congress feed is every congressional filing, whoever filed it", async () => {
    const m = await matchSubscriberDigest(FEED, "2026-12-02");
    assert.ok(DATED_DEC_3(m.congressTrades) > 0);
    assert.ok(new Set(m.congressTrades.map((r) => r.member_name)).size > 1, "more than one member");
  });

  it("after a digest, new means found after it: a filing indexed later than the digest but dated before it still goes out", async () => {
    // The old window, by the filing's own date, skipped these for a reader
    // whose last digest went out on 2026-12-04 at 13:00 UTC.
    const byDate = await matchSubscriberDigest(FEED, "2026-12-04");
    assert.equal(DATED_DEC_3(byDate.congressTrades), 0);
    const byIngest = await matchSubscriberDigest(FEED, "2026-12-04", "2026-12-04T13:00:00Z");
    assert.ok(DATED_DEC_3(byIngest.congressTrades) > 0);
    // ...and a digest whose data already held them does not send them twice.
    const after = await matchSubscriberDigest(FEED, "2026-12-04", "2026-12-04T15:00:58Z");
    assert.equal(DATED_DEC_3(after.congressTrades), 0);
  });

  it("one enormous filing does not push the others out of the digest", async () => {
    // McBath's 3,013 rows and seven other filings, among them Boozman's three and
    // Hern's, were indexed in the day and a half after this stamp.
    const since = ["2026-12-22", "2026-12-22T13:00:00Z"] as const;
    const has = (rows: { member_name: string }[], surname: string) => rows.some((r) => r.member_name.endsWith(surname));
    const feed = await matchSubscriberDigest(FEED, ...since);
    const followed = await matchSubscriberDigest({ members: [], tickers: ["AAPL", "MSFT", "NVDA"], clusters: false }, ...since);
    const byDate = await matchSubscriberDigest(FEED, "2026-12-20");
    for (const [what, m] of Object.entries({ feed, followed, byDate })) {
      for (const surname of ["McBath", "Boozman", "Hern"]) assert.ok(has(m.congressTrades, surname), `${what}: ${surname}`);
    }
    assert.ok(feed.congressTrades.filter((r) => r.member_name.endsWith("McBath")).length > 3000, "every row is counted");
  });

  describe("congressional trades, a line per filing", () => {
    const URLS = { manageUrl: "https://x.test/account", unsubscribeUrl: "https://x.test/u" };
    let id = 0;
    const row = (over: Partial<TransactionRow>): TransactionRow =>
      ({
        id: ++id, doc_id: "A", member_name: "Ann Example", bioguide_id: "E000001", action: "purchase",
        ticker: "MSFT", asset_name: "Microsoft", tx_date: "2020-01-02", filing_date: "2020-02-03",
        amount_min_cents: 1_001_00, amount_max_cents: 15_000_00, amount_exact_cents: null, transcribed: 0, ...over,
      }) as TransactionRow;
    const mail = (rows: TransactionRow[], congressScope: "all" | "followed" = "all") =>
      renderDigestEmail({ sinceDate: "2020-01-01", congressScope, congressTrades: rows, insiderTrades: [], clusterAlerts: [] }, URLS);
    const lines = (text: string) => text.split("\n").filter((l) => l.startsWith("- "));

    it("keeps the filings' order and puts the largest disclosed bracket first, open-ended above a ceiling", () => {
      const rows = [
        row({ doc_id: "B", ticker: "LOW" }),
        row({ ticker: "NONE", amount_min_cents: null, amount_max_cents: null }),
        row({ ticker: "CAPPED", amount_min_cents: 1_000_000_00, amount_max_cents: 5_000_000_00 }),
        row({ ticker: "OPEN", amount_min_cents: 1_000_000_00, amount_max_cents: null }),
        row({ doc_id: "B", ticker: "HIGH", amount_min_cents: 50_001_00, amount_max_cents: 100_000_00 }),
      ];
      const f = digestFilings(rows);
      assert.deepEqual(f.map((x) => [x.docId, x.trades.map((t) => t.ticker)]), [
        ["B", ["HIGH", "LOW"]],
        ["A", ["OPEN", "CAPPED", "NONE"]],
      ]);
      const [, a] = lines(mail(rows).text);
      assert.ok(a.includes("OPEN ≥$1M") && a.includes("NONE no amount read"), a);
    });

    it("names three trades, says when others are as large, and links the filing on the member's page", () => {
      const big = { amount_min_cents: 50_001_00, amount_max_cents: 100_000_00 };
      const three = [row(big), row(big), row(big)];
      assert.match(lines(mail([...three, row({})]).text)[0], /^- Ann Example: 4 trades · filed Feb 3, 2020 · Largest: /);
      const tied = mail([...three, row(big)]);
      assert.match(lines(tied.text)[0], / · Among the largest: /);
      assert.equal(lines(tied.text)[0].split("; ").length, 3);
      assert.doesNotMatch(lines(mail(three).text)[0], /argest/, "every trade is named");
      assert.ok(tied.html.includes("/members/ann-example-e000001#filing-A"), "links the filing");
    });

    it("gives a scan's trades no date and escapes what was filed", () => {
      const m = mail([row({ transcribed: 1, ticker: null, asset_name: "<b>Fund</b>" })]);
      assert.match(lines(m.text)[0], /transcribed from scan/);
      assert.doesNotMatch(m.text, /traded/);
      assert.ok(m.html.includes("&lt;b&gt;Fund") && !m.html.includes("<b>Fund"));
    });

    it("lists 20 filings and counts the rest", () => {
      const rows = Array.from({ length: 23 }, (_, i) => [row({ doc_id: `D${i}` }), row({ doc_id: `D${i}` })]).flat();
      const m = mail(rows);
      assert.equal(lines(m.text).length, 20);
      assert.match(m.text, /\+ 3 more filings \(6 trades\): .*\/feed/);
      assert.match(mail(rows, "followed").text, /\+ 3 more filings \(6 trades\): .*\/account/);
    });

    it("says that a follower's counts are of followed trades only", () => {
      assert.match(mail([row({})], "followed").text, /Counts only the trades/);
      assert.doesNotMatch(mail([row({})]).text, /Counts only the trades/);
    });

    it("on the committed database, McBath's 3,013 trades are one line and every other filing is listed", async () => {
      const m = await matchSubscriberDigest(FEED, "2026-12-22", "2026-12-22T13:00:00Z");
      const listed = digestFilings(m.congressTrades);
      assert.equal(listed.reduce((n, f) => n + f.trades.length, 0), m.congressTrades.length, "no trade is lost");
      assert.equal(listed.filter((f) => f.trades[0].member_name.endsWith("McBath")).length, 1);
      assert.equal(listed.filter((f) => f.trades[0].member_name.endsWith("Boozman")).length, 3);
    });
  });

  it("the watermark is the newest stamp the data holds", async () => {
    const w = await digestWatermark();
    assert.match(w ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok((w ?? "") >= "2026-12-04T22:35:24Z");
  });
});
