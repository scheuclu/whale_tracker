import { expect, test, visit } from "./fixtures";
import { signLoginToken } from "../lib/auth";

/**
 * "Email me" on entity pages: the first alert without an account step. The
 * box asks for an address only; the emailed link (minted here, so no mail is
 * sent) signs in with the follow and email alerts on. The signed-in half
 * needs the in-memory account store (`WHALE_TEST_MEMORY_STORE=1` plus
 * `ALERTS_SECRET`, as in CI).
 */
const SECRET = process.env.ALERTS_SECRET?.trim();
const MEMORY = process.env.WHALE_TEST_MEMORY_STORE === "1" && !!SECRET && SECRET.length >= 16;
const PELOSI = "/members/nancy-pelosi-p000197";

/**
 * Custom events the page handed to Web Analytics. Off Vercel the analytics
 * script is a 404, so `window.va` stays the SDK's queue and every event the
 * page sent waits in `window.vaq`: the same queue the script drains on
 * Vercel (`lib/analytics.ts`).
 */
async function sentEvents(page: import("@playwright/test").Page) {
  return page.evaluate(() =>
    ((window as unknown as { vaq?: unknown[][] }).vaq ?? [])
      .filter((p) => p[0] === "event")
      .map((p) => p[1] as { name: string; data?: Record<string, unknown> })
  );
}

test("signed out, the box asks for an address and sends the follow with it", async ({ page }) => {
  let sent: unknown = null;
  // The real route would email; answer for it and keep what the box sent.
  await page.route("**/api/auth/email", async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "sent" }) });
  });
  await visit(page, PELOSI);
  const box = page.locator("[data-notify-me='member']");
  await expect(box.getByRole("heading", { name: "Email me when Nancy Pelosi trades" })).toBeVisible();
  await box.getByLabel("Email address").fill("reader@example.com");
  await box.getByRole("button", { name: "Email me" }).click();
  await expect(box.getByRole("heading", { name: "Check your inbox" })).toBeVisible();
  await expect(box.getByRole("status")).toContainText("reader@example.com");
  expect(sent).toEqual({ email: "reader@example.com", next: PELOSI, follow: { kind: "member", id: "P000197" } });
  // Counted, without the address.
  await expect
    .poll(() => sentEvents(page))
    .toContainEqual(expect.objectContaining({ name: "notify_me_submit", data: { kind: "member", id: "P000197", outcome: "sent" } }));
  expect(JSON.stringify(await sentEvents(page))).not.toContain("reader@example.com");
});

test("the box is on stock and insider pages too", async ({ page }) => {
  await visit(page, "/tickers/MSFT");
  await expect(page.locator("[data-notify-me='ticker']").getByRole("heading", { name: "Email me when MSFT is traded" })).toBeVisible();
  await visit(page, "/insiders/rothblatt-martine-a-0001106578");
  await expect(page.locator("[data-notify-me='insider']")).toBeVisible();
});

test("the endpoint refuses other sites and made-up follows", async ({ request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const cross = await request.post("/api/auth/email", {
    headers: { Origin: "https://evil.example" },
    data: { email: "r@example.com", follow: { kind: "member", id: "P000197" } },
  });
  expect(cross.status()).toBe(403);
  const bad = await request.post("/api/auth/email", {
    headers: { Origin: origin },
    data: { email: "r@example.com", follow: { kind: "member", id: "NVDA" } },
  });
  expect(bad.status()).toBe(400);
  expect((await bad.json()).code).toBe("invalid_follow");
});

test.describe("confirming", () => {
  test.skip(!MEMORY, "needs WHALE_TEST_MEMORY_STORE=1 and ALERTS_SECRET on the server");

  test("a mail scanner's fetch of the link confirms nothing", async ({ request }) => {
    const email = `e2e-scan-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.com`;
    const token = signLoginToken(email, SECRET!, undefined, { kind: "member", id: "P000197" });
    const res = await request.get(`/api/auth/email/callback?token=${encodeURIComponent(token)}&next=${encodeURIComponent(PELOSI)}`, {
      maxRedirects: 0,
    });
    expect(res.status()).toBe(200);
    expect(res.headers()["cache-control"]).toContain("no-store");
    expect(res.headers()["set-cookie"]).toBeUndefined();
    expect(await res.text()).toContain('action="/api/auth/email/callback"');
    expect((await request.get("/api/account")).status()).toBe(401);
    // Signing in later shows the scan followed nothing.
    await request.get(`/api/auth/email/callback?token=${encodeURIComponent(signLoginToken(email, SECRET!))}&next=%2Faccount`);
    const account = await (await request.get("/api/account")).json();
    expect(account.account).toMatchObject({ email, members: [] });
  });

  test("opening the link signs in, follows, and turns email alerts on", async ({ page }) => {
    const email = `e2e-notify-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.com`;
    const token = signLoginToken(email, SECRET!, undefined, { kind: "member", id: "P000197" });
    await visit(page, `/api/auth/email/callback?token=${encodeURIComponent(token)}&next=${encodeURIComponent(PELOSI)}`);
    // The confirm page posts itself; the reader lands back on the page they asked from.
    await expect(page).toHaveURL(new RegExp(`${PELOSI}$`));
    const follow = page.locator("button[data-follow-kind='member'][data-follow-id='P000197']");
    await expect(follow).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("[data-notify-me]")).toHaveCount(0);
    const account = await (await page.request.get("/api/account")).json();
    expect(account.account).toMatchObject({ email, members: ["P000197"], emailAlerts: true });
    // The landing counts the confirmation in the browser too, though it fires
    // while the page is still starting up (the server's own count is
    // `notify_me_confirmed`, unit-tested in lib/notify.test.ts).
    await expect
      .poll(() => sentEvents(page))
      .toContainEqual(
        expect.objectContaining({ name: "sign_in_complete", data: { method: "email", via: "notify_me", kind: "member" } })
      );
  });

  test("the admin page shows who came through the box", async ({ page }) => {
    const admin = process.env.ADMIN_EMAILS?.split(/[\s,]+/).find((e) => e.includes("@"));
    test.skip(!admin, "needs ADMIN_EMAILS on the server");
    const email = `e2e-box-${Date.now()}-${Math.round(Math.random() * 1e6)}@example.com`;
    const token = signLoginToken(email, SECRET!, undefined, { kind: "ticker", id: "MSFT" });
    await visit(page, `/api/auth/email/callback?token=${encodeURIComponent(token)}&next=%2Ftickers%2FMSFT`);
    await expect(page).toHaveURL(/\/tickers\/MSFT$/);

    await visit(page, `/api/auth/email/callback?token=${encodeURIComponent(signLoginToken(admin!, SECRET!))}&next=%2Fadmin`);
    await expect(page.getByRole("heading", { level: 1, name: "Accounts" })).toBeVisible();
    const row = page.locator(`[data-admin-account='${email}']`);
    await expect(row.locator("[data-admin-source='notify_me']")).toContainText("Came through “Email me” on MSFT’s page");
    await expect(row).toContainText("Gets the digest");
    // The admin, signed up by a plain sign-in link, says so.
    await expect(page.locator(`[data-admin-account='${admin}'] [data-admin-source]`)).toHaveAttribute("data-admin-source", /^(email|unknown)$/);
    const tile = page.locator("[data-admin-notify-me]");
    await expect(tile).toContainText("Via “Email me”");
    await expect(tile).toContainText(/\d+ get the digest · \d+ existing used it/);
  });
});
