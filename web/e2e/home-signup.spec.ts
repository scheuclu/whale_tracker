import { expect, test, visit } from "./fixtures";
import { signLoginToken } from "../lib/auth";

/**
 * The front page's sign-up: an address, and the "Email me" flow of
 * e2e/notify.spec.ts asking for the Congress feed (`feed:congress`: every
 * congressional filing plus the cluster alerts) instead of one follow. The
 * emailed link is minted here, so no mail is sent; the signed-in half needs
 * the in-memory account store (`WHALE_TEST_MEMORY_STORE=1` plus
 * `ALERTS_SECRET`, as in CI).
 */
const SECRET = process.env.ALERTS_SECRET?.trim();
const MEMORY = process.env.WHALE_TEST_MEMORY_STORE === "1" && !!SECRET && SECRET.length >= 16;
const FEED = { kind: "feed", id: "congress" } as const;

/** Custom events the page handed to Web Analytics (see e2e/notify.spec.ts). */
async function sentEvents(page: import("@playwright/test").Page) {
  return page.evaluate(() =>
    ((window as unknown as { vaq?: unknown[][] }).vaq ?? [])
      .filter((p) => p[0] === "event")
      .map((p) => p[1] as { name: string; data?: Record<string, unknown> })
  );
}

test("signed out, the hero asks for an address and sends the feed with it", async ({ page }) => {
  let sent: unknown = null;
  // The real route would email; answer for it and keep what the box sent.
  await page.route("**/api/auth/email", async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "sent" }) });
  });
  await visit(page, "/");
  const form = page.locator("[data-hero-signup='form']");
  await form.getByLabel("Email address").fill("reader@example.com");
  await form.getByRole("button", { name: "Get alerts" }).click();
  const done = page.locator("[data-hero-signup='sent']");
  await expect(done).toContainText("Check your inbox");
  await expect(done).toContainText("reader@example.com");
  expect(sent).toEqual({ email: "reader@example.com", next: "/", follow: FEED });
  // Counted with its outcome and where it sits, never the address.
  await expect
    .poll(() => sentEvents(page))
    .toContainEqual(
      expect.objectContaining({ name: "notify_me_submit", data: { kind: "feed", id: "congress", outcome: "sent", from: "home_hero" } })
    );
  expect(JSON.stringify(await sentEvents(page))).not.toContain("reader@example.com");
});

test("a ranked member's row opens the same box for that member", async ({ page }) => {
  let sent: { follow?: { kind: string; id: string } } | null = null;
  await page.route("**/api/auth/email", async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "sent" }) });
  });
  await visit(page, "/");
  const row = page.locator("[data-track-glimpse-row='1']");
  const id = await row.locator("[data-rank-follow]").getAttribute("data-rank-follow");
  await row.getByRole("button", { name: /^Email me when .+ trades$/ }).click();
  const panel = row.getByRole("dialog");
  await panel.getByLabel("Email address").fill("reader@example.com");
  await panel.getByRole("button", { name: "Email me" }).click();
  await expect(panel.getByRole("status")).toContainText("reader@example.com");
  expect((sent as { follow?: unknown } | null)?.follow).toEqual({ kind: "member", id });
  await expect
    .poll(() => sentEvents(page))
    .toContainEqual(expect.objectContaining({ name: "home_ranking_follow", data: { rank: 1, via: "email_open" } }));
  await expect
    .poll(() => sentEvents(page))
    .toContainEqual(
      expect.objectContaining({ name: "notify_me_submit", data: { kind: "member", id, outcome: "sent", from: "home_ranking" } })
    );
});

test("the endpoint takes the feed and nothing made up", async ({ request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const bad = await request.post("/api/auth/email", {
    headers: { Origin: origin },
    data: { email: "r@example.com", follow: { kind: "feed", id: "senate" } },
  });
  expect(bad.status()).toBe(400);
  expect((await bad.json()).code).toBe("invalid_follow");
});

test.describe("confirming the feed", () => {
  test.skip(!MEMORY, "needs WHALE_TEST_MEMORY_STORE=1 and ALERTS_SECRET on the server");

  test("a mail scanner's fetch of the link subscribes nobody", async ({ request }) => {
    const email = `e2e-feed-scan-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.com`;
    const token = signLoginToken(email, SECRET!, undefined, FEED);
    const res = await request.get(`/api/auth/email/callback?token=${encodeURIComponent(token)}&next=%2F`, { maxRedirects: 0 });
    expect(res.status()).toBe(200);
    expect(res.headers()["set-cookie"]).toBeUndefined();
    const html = await res.text();
    expect(html).toContain("every new stock trade a member of Congress discloses");
    expect(html).toContain('action="/api/auth/email/callback"');
    expect((await request.get("/api/account")).status()).toBe(401);
  });

  test("opening the link turns on every congressional filing and the cluster alerts", async ({ page }) => {
    const email = `e2e-feed-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.com`;
    const token = signLoginToken(email, SECRET!, undefined, FEED);
    await visit(page, `/api/auth/email/callback?token=${encodeURIComponent(token)}&next=%2F`);
    // The confirm page posts itself; the reader lands back on the front page.
    await expect(page).toHaveURL(/\/(\?.*)?$/);
    const account = await (await page.request.get("/api/account")).json();
    expect(account.account).toMatchObject({ email, congressFeed: true, clusters: true, emailAlerts: true, members: [] });
    await visit(page, "/");
    await expect(page.locator("[data-hero-signup='on']")).toContainText("You get every congressional filing by email");
  });

  test("a signed-in reader without it gets it in one click", async ({ page }) => {
    const email = `e2e-feed-account-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.com`;
    await visit(page, `/api/auth/email/callback?token=${encodeURIComponent(signLoginToken(email, SECRET!))}&next=%2F`);
    await visit(page, "/");
    const box = page.locator("[data-hero-signup='account']");
    await box.getByRole("button", { name: "Email me every congressional filing" }).click();
    await expect(page.locator("[data-hero-signup='on']")).toBeVisible();
    const account = await (await page.request.get("/api/account")).json();
    expect(account.account).toMatchObject({ email, congressFeed: true, clusters: true, emailAlerts: true });
  });
});
