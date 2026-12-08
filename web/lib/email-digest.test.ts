import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  digestWatermark,
  matchSubscriberDigest,
  renderDigestEmail,
  renderSignInEmail,
  subscriptionActionUrls,
} from "./email-digest.ts";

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

  it("the watermark is the newest stamp the data holds", async () => {
    const w = await digestWatermark();
    assert.match(w ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok((w ?? "") >= "2026-12-04T22:35:24Z");
  });
});
