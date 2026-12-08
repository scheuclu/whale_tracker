import type { Page } from "@playwright/test";
import { expect, test, visit } from "./fixtures";

/**
 * The analytics filter (lib/analytics-filter.ts) is wired into the page as
 * `<Analytics beforeSend>`. Off Vercel the analytics script never loads, so
 * the SDK's queue (`window.vaq`) still holds what the page registered: call
 * the registered `beforeSend` the way the script would.
 */
async function beforeSendResult(page: Page) {
  return page.evaluate(() => {
    const queue = (window as unknown as { vaq?: [string, unknown][] }).vaq ?? [];
    const entry = queue.filter(([kind]) => kind === "beforeSend").pop();
    if (!entry || typeof entry[1] !== "function") return "no beforeSend registered";
    const event = { type: "pageview", url: location.href };
    const out = (entry[1] as (e: typeof event) => unknown)(event);
    return out === null ? "dropped" : out === event ? "sent" : "changed";
  });
}

test("an automated browser's page view is not sent", async ({ page }) => {
  // Playwright's own browser: navigator.webdriver, a HeadlessChrome brand.
  await visit(page, "/");
  await expect.poll(() => beforeSendResult(page)).toBe("dropped");
});

test("a browser whose description is consistent is counted", async ({ browser, baseURL }) => {
  const major = browser.version().split(".")[0];
  const context = await browser.newContext({
    baseURL,
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
  });
  // What an unmodified Chrome on Windows reports; Playwright only changes the UA string.
  await context.addInitScript((v) => {
    const define = (key: string, value: unknown) => Object.defineProperty(Navigator.prototype, key, { get: () => value });
    define("webdriver", false);
    define("platform", "Win32");
    define("userAgentData", { brands: [{ brand: "Chromium", version: v }, { brand: "Google Chrome", version: v }], platform: "Windows" });
  }, major);
  const page = await context.newPage();
  try {
    await page.goto("/", { waitUntil: "load" });
    // The component registers beforeSend once it has hydrated.
    await expect.poll(() => beforeSendResult(page)).toBe("sent");
  } finally {
    await context.close();
  }
});
