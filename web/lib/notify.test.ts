import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  confirmedEvent,
  eventHeaders,
  linkOpenedEvent,
  serverEventsEnabled,
  setServerEventSink,
  trackServerEvent,
} from "./analytics-server.ts";
import { readLogin, readLoginToken, signLoginToken, withSignedInFlag } from "./auth.ts";
import {
  EMAIL_LIMITS_PATH,
  PER_ADDRESS_DAILY,
  emailLimitKey,
  emailLinkDailyLimit,
  pruneEmailLimits,
  reserveEmailLink,
} from "./email-limits.ts";
import { requestEmailLink, type EmailLinkDeps } from "./email-link.ts";
import { followConfirmPage } from "./follow-confirm.ts";
import { decodeFollow, encodeFollow, followLists, parseFollowTarget, type FollowTarget } from "./notify.ts";
import {
  createMemorySubscriptionBackend,
  deleteSubscription,
  getSubscription,
  markDigestSent,
  parseStoredSubscription,
  receivesDigest,
  signInAccount,
  stopEmails,
  updateAccountWatch,
  upsertSubscription,
} from "./subscription-store.ts";
import { emailSubscriberKey } from "./subscription-token.ts";

/**
 * "Email me" on entity pages (lib/notify.ts): one follow, carried inside the
 * signed sign-in link, applied when it is opened; every emailed link counted
 * against the address's and the site's daily limits first.
 */

const SECRET = "test-alerts-secret-at-least-16-bytes";
const NOW = 1_800_000_000;
const PELOSI: FollowTarget = { kind: "member", id: "P000197" };

describe("follow targets", () => {
  it("accepts a member, a ticker or an insider, normalised", () => {
    assert.deepEqual(parseFollowTarget({ kind: "member", id: "p000197" }), PELOSI);
    assert.deepEqual(parseFollowTarget({ kind: "ticker", id: " brk.b " }), { kind: "ticker", id: "BRK.B" });
    assert.deepEqual(parseFollowTarget({ kind: "insider", id: "0001106578" }), { kind: "insider", id: "0001106578" });
  });

  it("refuses anything else", () => {
    for (const raw of [
      null,
      "member:P000197",
      ["member", "P000197"],
      { kind: "member", id: "NVDA" },
      { kind: "ticker", id: "P000197" }, // a bioguide id is not a ticker
      { kind: "insider", id: "1106578" }, // CIKs are stored zero-padded
      { kind: "cluster", id: "NVDA" },
      { kind: "ticker", id: "X".repeat(40) },
      { kind: "ticker", id: "<script>" },
    ]) {
      assert.equal(parseFollowTarget(raw), null, JSON.stringify(raw));
    }
  });

  it("round-trips through the token's form", () => {
    assert.equal(encodeFollow(PELOSI), "member:P000197");
    assert.deepEqual(decodeFollow("member:P000197"), PELOSI);
    assert.equal(decodeFollow("member"), null);
    assert.equal(decodeFollow(undefined), null);
    assert.deepEqual(followLists({ kind: "ticker", id: "NVDA" }), { members: [], tickers: ["NVDA"], insiders: [] });
    assert.deepEqual(followLists(null), { members: [], tickers: [], insiders: [] });
  });
});

describe("the sign-in link carries the follow", () => {
  it("signed, so it cannot be edited, and an hour long", () => {
    const token = signLoginToken("reader@example.com", SECRET, NOW, PELOSI);
    assert.deepEqual(readLogin(token, SECRET, NOW + 59 * 60), { email: "reader@example.com", follow: PELOSI });
    assert.equal(readLogin(token, SECRET, NOW + 61 * 60), null);
    assert.equal(readLoginToken(token, SECRET, NOW), "reader@example.com");

    // Swap the follow in the payload: the signature no longer matches.
    const [body, sig] = token.split(".");
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    payload.follow = "ticker:NVDA";
    const forged = `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`;
    assert.equal(readLogin(forged, SECRET, NOW), null);
  });

  it("a plain sign-in link has no follow and keeps its 15 minutes", () => {
    const token = signLoginToken("reader@example.com", SECRET, NOW);
    assert.deepEqual(readLogin(token, SECRET, NOW), { email: "reader@example.com", follow: null });
    assert.equal(readLogin(token, SECRET, NOW + 16 * 60), null);
  });

  it("the landing URL says it was a confirmation, for analytics", () => {
    assert.equal(withSignedInFlag("/members/nancy-pelosi-p000197", "email", PELOSI),
      "/members/nancy-pelosi-p000197?signed_in=email&notify=member");
    assert.equal(withSignedInFlag("/account", "email"), "/account?signed_in=email");
  });
});

describe("confirming", () => {
  it("adds the follow and switches email alerts on, even after an unsubscribe", async () => {
    const backend = createMemorySubscriptionBackend();
    await signInAccount(backend, SECRET, "reader@example.com", { tickers: ["MSFT"] });
    await stopEmails(backend, SECRET, "reader@example.com");
    // A plain sign-in keeps the unsubscribe.
    let sub = await signInAccount(backend, SECRET, "reader@example.com");
    assert.equal(sub.emailAlerts, false);
    // Confirming an "Email me" box was a request to be emailed.
    sub = await signInAccount(backend, SECRET, "reader@example.com", followLists(PELOSI), new Date(), {
      method: "email",
      notifyMe: PELOSI,
    });
    assert.equal(sub.emailAlerts, true);
    assert.deepEqual(sub.members, ["P000197"]);
    assert.deepEqual(sub.tickers, ["MSFT"]);
    assert.ok(receivesDigest(sub));
    // ...and the unsubscribe link still works afterwards.
    await stopEmails(backend, SECRET, "reader@example.com");
    assert.equal((await getSubscription(backend, SECRET, "reader@example.com"))?.emailAlerts, false);
  });

  it("a new address becomes a verified account that gets the digest", async () => {
    const backend = createMemorySubscriptionBackend();
    const sub = await signInAccount(backend, SECRET, "new@example.com", followLists(PELOSI), new Date(), {
      method: "email",
      notifyMe: PELOSI,
    });
    assert.equal(sub.verified, true);
    assert.ok(receivesDigest(sub));
  });
});

describe("how an account came to be", () => {
  const T1 = new Date("2026-12-08T10:00:00.000Z");
  const T2 = new Date("2026-12-09T10:00:00.000Z");
  const T3 = new Date("2026-12-10T10:00:00.000Z");
  const NVDA: FollowTarget = { kind: "ticker", id: "NVDA" };
  const box = (follow: FollowTarget) => ({ method: "email" as const, notifyMe: follow });

  it("the box's account says so, once, whatever happens to it later", async () => {
    const backend = createMemorySubscriptionBackend();
    const created = await signInAccount(backend, SECRET, "r@example.com", followLists(PELOSI), T1, box(PELOSI));
    const origin = { via: "notify_me", at: T1.toISOString(), follow: "member:P000197" };
    assert.deepEqual(created.origin, origin);
    assert.equal(created.notifyMeLater, undefined);
    assert.deepEqual(confirmedEvent(PELOSI, created), ["notify_me_confirmed", { kind: "member", account: "new" }]);

    // Later sign-ins, another box, every other kind of write: the record keeps it.
    await signInAccount(backend, SECRET, "r@example.com", {}, T2, { method: "google" });
    const again = await signInAccount(backend, SECRET, "r@example.com", followLists(NVDA), T3, box(NVDA));
    assert.deepEqual(confirmedEvent(NVDA, again), ["notify_me_confirmed", { kind: "ticker", account: "existing" }]);
    await updateAccountWatch(backend, SECRET, "r@example.com", { remove: { members: ["P000197"] } });
    await stopEmails(backend, SECRET, "r@example.com");
    await markDigestSent(backend, SECRET, "r@example.com", "2026-12-10");
    await upsertSubscription(backend, SECRET, { email: "r@example.com", clusters: true });
    const stored = await getSubscription(backend, SECRET, "r@example.com");
    assert.deepEqual(stored?.origin, origin);
    assert.equal(stored?.notifyMeLater, undefined);
  });

  it("an existing account's first use of the box is noted apart, once", async () => {
    const backend = createMemorySubscriptionBackend();
    const google = await signInAccount(backend, SECRET, "g@example.com", {}, T1, { method: "google" });
    assert.deepEqual(google.origin, { via: "google", at: T1.toISOString() });
    await signInAccount(backend, SECRET, "g@example.com", followLists(PELOSI), T2, box(PELOSI));
    await signInAccount(backend, SECRET, "g@example.com", followLists(NVDA), T3, box(NVDA));
    const stored = await getSubscription(backend, SECRET, "g@example.com");
    assert.deepEqual(stored?.origin, { via: "google", at: T1.toISOString() });
    assert.deepEqual(stored?.notifyMeLater, { at: T2.toISOString(), follow: "member:P000197" });
  });

  it("a record from before the field stays unknown, and gains only the later note", async () => {
    const backend = createMemorySubscriptionBackend();
    const old = await upsertSubscription(backend, SECRET, { email: "old@example.com", tickers: ["MSFT"] });
    assert.equal(old.origin, undefined);
    const sub = await signInAccount(backend, SECRET, "old@example.com", followLists(PELOSI), T2, box(PELOSI));
    assert.equal(sub.origin, undefined);
    assert.deepEqual(sub.notifyMeLater, { at: T2.toISOString(), follow: "member:P000197" });
  });

  it("garbage in the stored fields is dropped rather than shown", () => {
    const base = { v: 1, id: "a".repeat(32), email: "x@example.com", verified: true, createdAt: "2026-12-08T10:00:00Z", updatedAt: "2026-12-08T10:00:00Z" };
    const parsed = parseStoredSubscription(JSON.stringify({
      ...base,
      origin: { via: "notify_me", at: "2026-12-08T10:00:00Z", follow: "member:<script>" },
      notifyMeLater: { at: "yesterday", follow: "ticker:NVDA" },
    }));
    assert.deepEqual(parsed?.origin, { via: "notify_me", at: "2026-12-08T10:00:00Z" });
    assert.equal(parsed?.notifyMeLater, undefined);
    assert.equal(parseStoredSubscription(JSON.stringify({ ...base, origin: { via: "spam", at: "2026-12-08T10:00:00Z" } }))?.origin, undefined);
  });

  it("deleting the account removes it all", async () => {
    const backend = createMemorySubscriptionBackend();
    await signInAccount(backend, SECRET, "d@example.com", followLists(PELOSI), T1, box(PELOSI));
    await deleteSubscription(backend, SECRET, "d@example.com");
    assert.equal(await getSubscription(backend, SECRET, "d@example.com"), null);
    assert.deepEqual(await backend.list("subscriptions/"), []);
  });
});

describe("server-side events", () => {
  const req = new Request("https://www.fatcatwatch.com/api/auth/email/callback", {
    method: "POST",
    headers: { "user-agent": "UA/1", "x-forwarded-for": "203.0.113.9", cookie: "fcw_session=secret-session" },
  });

  it("carry the browser and place, never the session cookie", () => {
    assert.deepEqual(eventHeaders(req), { "user-agent": "UA/1", "x-forwarded-for": "203.0.113.9" });
  });

  it("name the step and the kind, and an expired link as such", () => {
    assert.deepEqual(linkOpenedEvent(PELOSI, true), ["notify_me_link_opened", { kind: "member", valid: true }]);
    assert.deepEqual(linkOpenedEvent(null, false), ["notify_me_link_opened", { kind: "unknown", valid: false }]);
  });

  it("go to the sink in tests, nowhere off production, and never throw", async () => {
    const seen: unknown[] = [];
    setServerEventSink(async (name, props, headers) => {
      seen.push([name, props, headers]);
    });
    try {
      await trackServerEvent(...linkOpenedEvent(PELOSI, true), req);
      assert.deepEqual(seen, [["notify_me_link_opened", { kind: "member", valid: true }, eventHeaders(req)]]);
      setServerEventSink(async () => {
        throw new Error("analytics down");
      });
      await trackServerEvent("notify_me_confirmed", { kind: "member" }, req); // resolves
    } finally {
      setServerEventSink(null);
    }
    assert.equal(serverEventsEnabled({}), false);
    assert.equal(serverEventsEnabled({ VERCEL_ENV: "preview" }), false);
    assert.equal(serverEventsEnabled({ VERCEL_ENV: "production" }), true);
    // Off production nothing is sent and nothing is set.
    const before = process.env.VERCEL_WEB_ANALYTICS_ENDPOINT;
    await trackServerEvent("notify_me_confirmed", { kind: "member" }, req, {});
    assert.equal(process.env.VERCEL_WEB_ANALYTICS_ENDPOINT, before);
  });

  it("the confirm page posts the token back rather than confirming on the GET", () => {
    const html = followConfirmPage({ token: "abc.def", next: "/members/x-p000197", follow: PELOSI, label: "Nancy <Pelosi>" });
    assert.match(html, /<form id="confirm" method="post" action="\/api\/auth\/email\/callback">/);
    assert.match(html, /name="token" value="abc\.def"/);
    assert.match(html, /name="next" value="\/members\/x-p000197"/);
    assert.match(html, /document\.getElementById\("confirm"\)\.submit\(\)/);
    assert.ok(html.includes("Follow Nancy &lt;Pelosi&gt;") && !html.includes("<Pelosi>"));
    assert.match(html, /<meta name="robots" content="noindex">/);
  });
});

describe("email limits", () => {
  const day = new Date("2026-12-08T10:00:00Z");

  it("allows a few links per address a day, then refuses", async () => {
    const backend = createMemorySubscriptionBackend();
    for (let i = 0; i < PER_ADDRESS_DAILY; i++) {
      assert.deepEqual(await reserveEmailLink(backend, SECRET, "a@example.com", day, {}), { ok: true });
    }
    assert.deepEqual(await reserveEmailLink(backend, SECRET, "A@Example.com ", day, {}), { ok: false, reason: "address" });
    // Another address is unaffected, and the next day starts afresh.
    assert.deepEqual(await reserveEmailLink(backend, SECRET, "b@example.com", day, {}), { ok: true });
    const tomorrow = new Date("2026-12-09T00:00:01Z");
    assert.deepEqual(await reserveEmailLink(backend, SECRET, "a@example.com", tomorrow, {}), { ok: true });
  });

  it("caps the site's total, configurable, defaulting to 100", async () => {
    assert.equal(emailLinkDailyLimit({}), 100);
    assert.equal(emailLinkDailyLimit({ EMAIL_LINK_DAILY_LIMIT: "2" }), 2);
    assert.equal(emailLinkDailyLimit({ EMAIL_LINK_DAILY_LIMIT: "lots" }), 100);
    const backend = createMemorySubscriptionBackend();
    const env = { EMAIL_LINK_DAILY_LIMIT: "2" };
    assert.equal((await reserveEmailLink(backend, SECRET, "a@example.com", day, env)).ok, true);
    assert.equal((await reserveEmailLink(backend, SECRET, "b@example.com", day, env)).ok, true);
    assert.deepEqual(await reserveEmailLink(backend, SECRET, "c@example.com", day, env), { ok: false, reason: "daily" });
  });

  it("keeps a keyed hash, not the address, and not the account key", async () => {
    const backend = createMemorySubscriptionBackend();
    await reserveEmailLink(backend, SECRET, "reader@example.com", day, {});
    const stored = (await backend.readByPath(EMAIL_LIMITS_PATH))!.body;
    assert.ok(!stored.includes("reader"));
    const key = emailLimitKey("reader@example.com", SECRET);
    assert.ok(stored.includes(key));
    assert.notEqual(key, emailSubscriberKey("reader@example.com", SECRET));
  });

  it("the daily cron deletes an earlier day's record and leaves today's", async () => {
    const backend = createMemorySubscriptionBackend();
    await reserveEmailLink(backend, SECRET, "reader@example.com", day, {});
    assert.equal(await pruneEmailLimits(backend, new Date("2026-12-08T13:00:00Z")), false);
    assert.ok(await backend.readByPath(EMAIL_LIMITS_PATH));
    assert.equal(await pruneEmailLimits(backend, new Date("2026-12-09T13:00:00Z")), true);
    assert.equal(await backend.readByPath(EMAIL_LIMITS_PATH), null);
  });
});

describe("requesting a link", () => {
  function deps(overrides: Partial<EmailLinkDeps> = {}) {
    const sent: { to: string; subject: string; html: string; text: string }[] = [];
    const d: EmailLinkDeps = {
      secret: SECRET,
      backend: createMemorySubscriptionBackend(),
      send: async (mail) => {
        sent.push(mail);
        return { ok: true };
      },
      label: async (t) => (t.kind === "member" && t.id === "P000197" ? "Nancy Pelosi" : null),
      now: new Date("2026-12-08T10:00:00Z"),
      env: {},
      ...overrides,
    };
    return { d, sent };
  }
  const origin = "https://www.fatcatwatch.com";

  it("an 'Email me' request sends a confirmation naming the follow, from the database", async () => {
    const { d, sent } = deps();
    const res = await requestEmailLink(
      { email: " Reader@Example.com ", next: "/members/nancy-pelosi-p000197", follow: PELOSI, origin },
      d
    );
    assert.deepEqual(res, { status: 200, body: { status: "sent" } });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "reader@example.com");
    assert.equal(sent[0].subject, "Confirm: email me when Nancy Pelosi discloses new trades");
    assert.match(sent[0].text, /unsubscribe/);
    const link = new URL(/https:\/\/\S+callback\S+/.exec(sent[0].text)![0]);
    assert.equal(link.origin, origin);
    assert.equal(link.searchParams.get("next"), "/members/nancy-pelosi-p000197");
    assert.deepEqual(readLogin(link.searchParams.get("token"), SECRET, Math.floor(d.now!.getTime() / 1000)), {
      email: "reader@example.com",
      follow: PELOSI,
    });
    // Nothing about the account is stored before the link is opened.
    assert.equal(await getSubscription(d.backend, SECRET, "reader@example.com"), null);
  });

  it("a follow the site has no page for sends nothing", async () => {
    const { d, sent } = deps();
    const res = await requestEmailLink({ email: "r@example.com", follow: { kind: "member", id: "Z999999" }, origin }, d);
    assert.equal(res.status, 404);
    assert.equal(sent.length, 0);
  });

  it("a plain request is the sign-in email, and an off-site next is dropped", async () => {
    const { d, sent } = deps();
    const res = await requestEmailLink({ email: "r@example.com", next: "//evil.example", follow: null, origin }, d);
    assert.equal(res.status, 200);
    assert.match(sent[0].subject, /sign-in link/);
    assert.equal(new URL(/https:\/\/\S+callback\S+/.exec(sent[0].text)![0]).searchParams.get("next"), null);
  });

  it("is bounded per address, and says so without sending", async () => {
    const { d, sent } = deps();
    for (let i = 0; i < PER_ADDRESS_DAILY; i++) {
      assert.equal((await requestEmailLink({ email: "r@example.com", follow: PELOSI, origin }, d)).status, 200);
    }
    const res = await requestEmailLink({ email: "r@example.com", follow: null, origin }, d);
    assert.equal(res.status, 429);
    assert.equal(res.body.code, "address_limit");
    assert.equal(sent.length, PER_ADDRESS_DAILY);
  });

  it("refuses rather than sends when the limits cannot be read", async () => {
    const backend = createMemorySubscriptionBackend();
    backend.readByPath = async () => {
      throw new Error("store down");
    };
    const { d, sent } = deps({ backend });
    const res = await requestEmailLink({ email: "r@example.com", follow: PELOSI, origin }, d);
    assert.equal(res.status, 503);
    assert.equal(sent.length, 0);
  });

  it("reports a failed send and a bad address", async () => {
    const { d } = deps({ send: async () => ({ ok: false }) });
    assert.equal((await requestEmailLink({ email: "r@example.com", follow: PELOSI, origin }, d)).status, 502);
    assert.equal((await requestEmailLink({ email: "not-an-address", follow: PELOSI, origin }, d)).status, 400);
  });
});

describe("the front page's box: the Congress feed", () => {
  const FEED: FollowTarget = { kind: "feed", id: "congress" };
  const origin = "https://www.fatcatwatch.com";

  it("is one fixed request, carried by the token like a follow", () => {
    assert.deepEqual(parseFollowTarget({ kind: "feed", id: "congress" }), FEED);
    assert.equal(parseFollowTarget({ kind: "feed", id: "senate" }), null);
    assert.equal(parseFollowTarget({ kind: "feed", id: "CONGRESS" }), null);
    assert.equal(encodeFollow(FEED), "feed:congress");
    assert.deepEqual(decodeFollow("feed:congress"), FEED);
    assert.deepEqual(followLists(FEED), { members: [], tickers: [], insiders: [] });
    const token = signLoginToken("reader@example.com", SECRET, NOW, FEED);
    assert.deepEqual(readLogin(token, SECRET, NOW), { email: "reader@example.com", follow: FEED });
  });

  it("confirming turns on every congressional filing and the cluster alerts, and adds no follow", async () => {
    const backend = createMemorySubscriptionBackend();
    await signInAccount(backend, SECRET, "reader@example.com", { members: ["P000197"] });
    await stopEmails(backend, SECRET, "reader@example.com");
    const sub = await signInAccount(backend, SECRET, "reader@example.com", followLists(FEED), new Date(), {
      method: "email",
      notifyMe: FEED,
    });
    assert.equal(sub.congressFeed, true);
    assert.equal(sub.clusters, true);
    assert.equal(sub.emailAlerts, true);
    assert.deepEqual(sub.members, ["P000197"]);
    assert.equal(sub.notifyMeLater?.follow, "feed:congress");
    assert.ok(receivesDigest(sub));
    // A later plain sign-in keeps it; the stored record says so.
    const again = await signInAccount(backend, SECRET, "reader@example.com");
    assert.equal(again.congressFeed, true);
    assert.equal(parseStoredSubscription(JSON.stringify(again))?.congressFeed, true);
  });

  it("a new address becomes an account the box made, getting the digest for the feed alone", async () => {
    const backend = createMemorySubscriptionBackend();
    const sub = await signInAccount(backend, SECRET, "new@example.com", followLists(FEED), new Date(), {
      method: "email",
      notifyMe: FEED,
    });
    assert.equal(sub.origin?.via, "notify_me");
    assert.equal(sub.origin?.follow, "feed:congress");
    assert.ok(receivesDigest(sub));
  });

  it("the email and the confirm page say what will be sent, and how often", async () => {
    const sent: { subject: string; text: string }[] = [];
    const d: EmailLinkDeps = {
      secret: SECRET,
      backend: createMemorySubscriptionBackend(),
      send: async (mail) => {
        sent.push(mail);
        return { ok: true };
      },
      label: async (t) => (t.kind === "feed" ? "Congress's stock trades" : null),
      now: new Date("2026-12-08T10:00:00Z"),
      env: {},
    };
    const res = await requestEmailLink({ email: "reader@example.com", next: "/", follow: FEED, origin }, d);
    assert.equal(res.status, 200);
    assert.equal(sent[0].subject, "Confirm: email me when Congress trades stocks");
    assert.match(sent[0].text, /every new stock trade a member of Congress discloses/);
    assert.match(sent[0].text, /At most one email a day/);
    const html = followConfirmPage({ token: "abc.def", next: "/", follow: FEED, label: "Congress's stock trades" });
    assert.match(html, /every new stock trade a member of Congress discloses/);
    assert.match(html, /at most once a day/);
  });

  it("the digest remembers what its data covered, through sign-ins", async () => {
    const backend = createMemorySubscriptionBackend();
    await signInAccount(backend, SECRET, "reader@example.com", followLists(FEED), new Date(), { notifyMe: FEED });
    await markDigestSent(backend, SECRET, "reader@example.com", "2026-12-08", new Date(), "2026-12-08T12:47:40Z");
    assert.equal((await getSubscription(backend, SECRET, "reader@example.com"))?.lastSentThrough, "2026-12-08T12:47:40Z");
    await signInAccount(backend, SECRET, "reader@example.com");
    assert.equal((await getSubscription(backend, SECRET, "reader@example.com"))?.lastSentThrough, "2026-12-08T12:47:40Z");
    // Garbage is dropped rather than trusted.
    await markDigestSent(backend, SECRET, "reader@example.com", "2026-12-09", new Date(), "yesterday");
    assert.equal((await getSubscription(backend, SECRET, "reader@example.com"))?.lastSentThrough, "2026-12-08T12:47:40Z");
  });
});
