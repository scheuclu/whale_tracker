import type { Page } from "@playwright/test";

import { expect, test, visit } from "./fixtures";
import { signLoginToken } from "../lib/auth";

/**
 * The contact form and its inbox on /admin. The form's half that stores
 * something runs only where the server keeps the store in memory
 * (`WHALE_TEST_MEMORY_STORE=1` plus an `ALERTS_SECRET`, as in CI); without
 * them the page must say it is unavailable and offer no form.
 *
 * The rate limit is per sender (a keyed hash of the forwarded address), so
 * each test writes from an address of its own: a rerun against a reused
 * server, or a CI retry, must not find its bucket already full.
 */
const SECRET = process.env.ALERTS_SECRET?.trim();
const MEMORY = process.env.WHALE_TEST_MEMORY_STORE === "1" && !!SECRET && SECRET.length >= 16;

const unique = () => `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
/** A documentation-range address (RFC 3849) no other test or run uses. */
const hextet = () => Math.floor(Math.random() * 0x10000).toString(16);
const senderIp = () => `2001:db8:${hextet()}:${hextet()}:${hextet()}:${hextet()}:${hextet()}:${hextet()}`;

async function fill(page: Page, { topic = "Data correction", email, message }: { topic?: string; email: string; message: string }) {
  await page.getByRole("radio", { name: new RegExp(topic) }).check();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Message").fill(message);
}

test("without a store the page says the form is unavailable and offers none", async ({ page }) => {
  test.skip(MEMORY, "the server has a store");
  await visit(page, "/contact");
  await expect(page.getByRole("heading", { level: 1, name: "Get in touch" })).toBeVisible();
  await expect(page.getByText("The contact form is temporarily unavailable.")).toBeVisible();
  await expect(page.locator("form[action]").filter({ has: page.getByLabel("Message") })).toHaveCount(0);
});

test("the page is never cached and is reachable from the footer", async ({ page }) => {
  await visit(page, "/");
  await page.getByRole("navigation", { name: "About the data" }).getByRole("link", { name: "Contact" }).click();
  await expect(page).toHaveURL(/\/contact$/);
  const res = await page.request.get("/contact");
  expect(res.headers()["cache-control"]).toContain("no-store");
  expect(res.headers()["cdn-cache-control"]).toBeUndefined();
});

test.describe("with a store", () => {
  test.skip(!MEMORY, "needs WHALE_TEST_MEMORY_STORE=1 and ALERTS_SECRET on the server");

  test("a rejected attempt names each problem and keeps what was typed; a good one is sent", async ({ page }) => {
    await page.setExtraHTTPHeaders({ "x-forwarded-for": senderIp() });
    await visit(page, "/contact?topic=press");
    await expect(page.getByRole("radio", { name: /Press inquiry/ })).toBeChecked();

    await page.getByLabel("Email").fill("not-an-address");
    await page.getByLabel("Message").fill("too short");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("That does not look like an email address.")).toBeVisible();
    await expect(page.getByText("Write at least 10 characters.")).toBeVisible();
    await expect(page.getByLabel("Email")).toHaveValue("not-an-address");
    await expect(page.getByLabel("Message")).toHaveValue("too short");
    await expect(page.getByLabel("Email")).toBeFocused();

    await fill(page, { topic: "Press inquiry", email: `e2e-${unique()}@example.com`, message: "A question about the methodology page." });
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Message sent. Thank you.")).toBeVisible();
    await expect(page.getByLabel("Message")).toHaveCount(0);
  });

  test("the form works with JavaScript off", async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL, extraHTTPHeaders: { "x-forwarded-for": senderIp() } });
    const page = await context.newPage();
    try {
      await page.goto("/contact");
      await page.getByLabel("Message").fill("short");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(page.getByText("Choose what your message is about.")).toBeVisible();
      await expect(page.getByLabel("Message")).toHaveValue("short");

      await fill(page, { email: `e2e-nojs-${unique()}@example.com`, message: "Sent from a browser with scripting off." });
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(page.getByText("Message sent. Thank you.")).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test("a filled honeypot is answered as sent and stores nothing; the sixth message in an hour is refused", async ({ page }) => {
    const admin = process.env.ADMIN_EMAILS?.split(/[\s,]+/).find((e) => e.includes("@"));
    await page.setExtraHTTPHeaders({ "x-forwarded-for": senderIp() });
    const tag = unique();

    await visit(page, "/contact");
    await fill(page, { email: `e2e-bot-${tag}@example.com`, message: "Buy cheap followers today, friend." });
    await page.locator("input[name='website']").fill("https://spam.example", { force: true });
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Message sent. Thank you.")).toBeVisible();

    for (let i = 1; i <= 5; i++) {
      await visit(page, "/contact");
      await fill(page, { email: `e2e-limit-${tag}@example.com`, message: `Message number ${i} of five allowed.` });
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(page.getByText("Message sent. Thank you.")).toBeVisible();
    }
    await visit(page, "/contact");
    await fill(page, { email: `e2e-limit-${tag}@example.com`, message: "One more than the hour allows." });
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.locator("form [role='alert']")).toContainText("You have sent several messages in the last hour");
    await expect(page.getByLabel("Message")).toHaveValue("One more than the hour allows.");

    test.skip(!admin, "the inbox half needs ADMIN_EMAILS on the server");
    await visit(page, `/api/auth/email/callback?token=${encodeURIComponent(signLoginToken(admin!, SECRET!))}&next=%2Fadmin`);
    await visit(page, `/admin?inbox=all&q=${encodeURIComponent(`e2e-bot-${tag}`)}`);
    await expect(page.locator("[data-contact-message]")).toHaveCount(0);
    await visit(page, `/admin?inbox=all&q=${encodeURIComponent(`e2e-limit-${tag}`)}`);
    await expect(page.locator("[data-contact-message]")).toHaveCount(5);
  });

  test("the operator reads a message on /admin, marks it handled, reopens and deletes it; a reader sees none of it", async ({ page }) => {
    const admin = process.env.ADMIN_EMAILS?.split(/[\s,]+/).find((e) => e.includes("@"));
    test.skip(!admin, "needs ADMIN_EMAILS on the server");
    await page.setExtraHTTPHeaders({ "x-forwarded-for": senderIp() });
    const sender = `e2e-inbox-${unique()}@example.com`;
    const text = "The MSFT row dated 2026-03-02 shows a sale; the filing says purchase.";

    await visit(page, "/contact");
    await fill(page, { email: sender, message: text });
    await page.getByRole("textbox", { name: /Name/ }).fill("Ada Example");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Message sent. Thank you.")).toBeVisible();

    // A signed-in reader who is not the operator gets the refusal, and no inbox.
    const reader = `e2e-reader-${unique()}@example.com`;
    await visit(page, `/api/auth/email/callback?token=${encodeURIComponent(signLoginToken(reader, SECRET!))}&next=%2Fadmin`);
    await expect(page.getByText("which is not an admin address")).toBeVisible();
    await expect(page.locator("[data-contact-inbox]")).toHaveCount(0);
    await expect(page.getByText(sender)).toHaveCount(0);

    // The operator: the message is open, with a reply link and no trace of the sender's address hash.
    await visit(page, `/api/auth/email/callback?token=${encodeURIComponent(signLoginToken(admin!, SECRET!))}&next=%2Fadmin`);
    await expect(page).toHaveURL(/\/admin$/);
    const q = encodeURIComponent(sender);
    await visit(page, `/admin?inbox=open&q=${q}`);
    const row = page.locator("[data-contact-message]");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Ada Example");
    await expect(row).toContainText(text);
    await expect(row).toContainText("Data correction");
    await expect(row).toContainText("Open");
    await expect(row.getByRole("link", { name: "Reply" })).toHaveAttribute("href", new RegExp(`^mailto:${sender.replace(/[.+]/g, "\\$&")}\\?subject=`));
    const html = await page.content();
    expect(html).not.toContain("memory://");
    expect(html).not.toMatch(/contact\/[0-9a-f]{32}\//);

    await row.getByRole("button", { name: "Mark handled" }).click();
    await expect(page.locator("[data-contact-message]")).toHaveCount(0);
    await visit(page, `/admin?inbox=handled&q=${q}`);
    await expect(row).toContainText(/Handled \d{4}-\d{2}-\d{2}/);

    await row.getByRole("button", { name: "Reopen" }).click();
    await expect(page.locator("[data-contact-message]")).toHaveCount(0);
    await visit(page, `/admin?inbox=open&q=${q}`);
    await expect(row).toHaveCount(1);

    await row.getByText("Delete…").click();
    await row.getByRole("button", { name: "Delete this message" }).click();
    await expect(page.locator("[data-contact-message]")).toHaveCount(0);
    await visit(page, `/admin?inbox=all&q=${q}`);
    await expect(page.locator("[data-contact-message]")).toHaveCount(0);

    const res = await page.request.get("/admin");
    expect(res.headers()["cache-control"]).toContain("no-store");
    expect(res.headers()["cdn-cache-control"]).toBeUndefined();
  });

  test("an inbox action from someone who is not the operator changes nothing", async ({ page, browser, baseURL }) => {
    const admin = process.env.ADMIN_EMAILS?.split(/[\s,]+/).find((e) => e.includes("@"));
    test.skip(!admin, "needs ADMIN_EMAILS on the server");
    await page.setExtraHTTPHeaders({ "x-forwarded-for": senderIp() });
    const sender = `e2e-forged-${unique()}@example.com`;
    await visit(page, "/contact");
    await fill(page, { email: sender, message: "A message nobody but the operator may triage." });
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Message sent. Thank you.")).toBeVisible();

    // The operator marks it handled (the POST is kept), then reopens it.
    await visit(page, `/api/auth/email/callback?token=${encodeURIComponent(signLoginToken(admin!, SECRET!))}&next=%2Fadmin`);
    const q = encodeURIComponent(sender);
    await visit(page, `/admin?inbox=open&q=${q}`);
    const requestPromise = page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname === "/admin");
    await page.locator("[data-contact-message]").getByRole("button", { name: "Mark handled" }).click();
    const captured = await requestPromise;
    await expect(page.locator("[data-contact-message]")).toHaveCount(0);
    await visit(page, `/admin?inbox=handled&q=${q}`);
    await page.locator("[data-contact-message]").getByRole("button", { name: "Reopen" }).click();
    await expect(page.locator("[data-contact-message]")).toHaveCount(0);

    // That exact "mark handled" POST again, from a browser with no session.

    // Every header the browser sent (Origin included, so it is same-origin), minus the cookie;
    // then with the cookie but from another origin.
    const sent = await captured.allHeaders();
    const body = captured.postDataBuffer() ?? undefined;
    const { cookie, ...withoutCookie } = sent;
    expect(cookie, "the operator's request carried the session").toContain("fcw_session=");
    expect(withoutCookie.origin).toBe(new URL(baseURL!).origin);
    const anonymous = await browser.newContext({ baseURL });
    try {
      const noSession = await anonymous.request.post(captured.url(), { headers: withoutCookie, data: body });
      expect(noSession.status(), "an action without the operator's session fails").toBeGreaterThanOrEqual(400);
      const crossSite = await anonymous.request.post(captured.url(), { headers: { ...sent, origin: "https://evil.example" }, data: body });
      expect(crossSite.status(), "an action from another origin fails, session or not").toBeGreaterThanOrEqual(400);
    } finally {
      await anonymous.close();
    }

    await visit(page, `/admin?inbox=open&q=${q}`);
    await expect(page.locator("[data-contact-message]")).toHaveCount(1);
    await expect(page.locator("[data-contact-message]")).toContainText("Open");
  });
});
