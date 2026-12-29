import type { Page } from "@playwright/test";
import { expect, test, visit } from "./fixtures";

test.describe.configure({ mode: "parallel" });

/** The numbers in the column a sorted header sits over, top to bottom. */
async function sortedColumn(page: Page, table: string) {
  return page.locator(table).evaluate((t) => {
    const ths = [...t.querySelectorAll("thead th")];
    const idx = ths.findIndex((th) => th.hasAttribute("aria-sort"));
    const dir = idx >= 0 ? ths[idx].getAttribute("aria-sort") : null;
    const values = [...t.querySelectorAll("tbody tr")]
      .map((tr) => tr.children[idx]?.textContent ?? "")
      .map((s) => Number(s.replace(/[^\d.]/g, "")));
    return { idx, dir, values };
  });
}

function expectOrdered(values: number[], dir: string | null) {
  expect(values.length).toBeGreaterThan(5);
  const sorted = [...values].sort((a, b) => (dir === "ascending" ? a - b : b - a));
  expect(values).toEqual(sorted);
}

/** /politicians' member table, sorted by the Trades header. */
async function sortByTrades(page: Page) {
  await visit(page, "/politicians");
  const table = "table:has(thead a[href*='sort=trades'])";
  const header = page.locator("thead a[href*='sort=trades']").first();
  await header.click();
  await expect(page).toHaveURL(/[?&]sort=trades\b/);
  await expect(page.locator("th[aria-sort] a[href*='sort=trades']")).toHaveCount(1);
  const first = await sortedColumn(page, table);
  expect(first.dir).toBe("descending");
  expectOrdered(first.values, first.dir);

  // Clicking the active header again reverses it.
  await page.locator("thead a[href*='sort=trades']").first().click();
  await expect(page).toHaveURL(/[?&]dir=asc\b/);
  await expect(page.locator("th[aria-sort='ascending']")).toHaveCount(1);
  const second = await sortedColumn(page, table);
  expectOrdered(second.values, second.dir);
}

test("sorting a table header (JavaScript on)", async ({ page }) => {
  await sortByTrades(page);
});

/**
 * Without JavaScript the streamed page content is revealed by the
 * <noscript> stylesheet in app/no-script.tsx (React's swap script never
 * runs). These fail if a React/Next upgrade changes the streaming markup
 * that stylesheet keys on.
 */
test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("sorting a table header still works", async ({ page }) => {
    await page.goto("/politicians");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 3_000 });
    await sortByTrades(page);
  });
  test("the Buys/Sells filter still works", async ({ page }) => {
    await page.goto("/feed");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 3_000 });
    await page.getByRole("navigation", { name: "Trade direction" }).getByRole("link", { name: "Sells" }).click();
    await expect(page).toHaveURL(/[?&]action=sell\b/);
    const labels = await page.locator("li.feed-row > span:first-child").allTextContents();
    expect(labels.length).toBeGreaterThan(5);
    for (const l of labels) expect(l).toMatch(/^Sell/);
  });
});

test("the feed's Buys/Sells filter", async ({ page }) => {
  await visit(page, "/feed");
  const direction = page.getByRole("navigation", { name: "Trade direction" });
  for (const [name, param, label] of [
    ["Buys", "buy", /^Buy$/],
    ["Sells", "sell", /^Sell/],
  ] as const) {
    await direction.getByRole("link", { name }).click();
    await expect(page).toHaveURL(new RegExp(`[?&]action=${param}\\b`));
    await expect(direction.getByRole("link", { name })).toHaveAttribute("aria-current", "page");
    const labels = await page.locator("li.feed-row > span:first-child").allTextContents();
    expect(labels.length, `${name}: rows shown`).toBeGreaterThan(5);
    for (const l of labels) expect(l.trim(), `${name} shows only ${param} rows`).toMatch(label);
  }
  await direction.getByRole("link", { name: "All" }).click();
  await expect(page).not.toHaveURL(/action=/);
});

test("theme toggle switches and persists", async ({ page }) => {
  await visit(page, "/");
  const html = page.locator("html");
  await expect(html).not.toHaveClass(/\bdark\b/);
  const toggle = page.getByRole("button", { name: /switch to dark theme/i });
  await toggle.click();
  await expect(html).toHaveClass(/\bdark\b/);
  await expect(page.getByRole("button", { name: /switch to light theme/i })).toBeVisible();
  await page.reload();
  await expect(html).toHaveClass(/\bdark\b/);
  await page.getByRole("button", { name: /switch to light theme/i }).click();
  await expect(html).not.toHaveClass(/\bdark\b/);
});

test("sign-in entry point keeps the page to return to; account routes refuse other sites", async ({ page }) => {
  await visit(page, "/tickers/MSFT");
  const signIn = page.getByRole("link", { name: "Sign in", exact: true });
  // No per-page URL in the page itself (a crawler would queue one for every page).
  await expect(signIn).toHaveAttribute("href", "/signin");
  // A right or middle click gets the return path too, before the menu or the new tab.
  await signIn.dispatchEvent("pointerdown");
  await expect(signIn).toHaveAttribute("href", "/signin?next=%2Ftickers%2FMSFT");
  await visit(page, "/tickers/MSFT");
  await signIn.click();
  await expect(page).toHaveURL(/\/signin\?next=%2Ftickers%2FMSFT$/);
  await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();

  // Signed out, the account is a 401 (or 503 where accounts are unconfigured), never cached.
  const account = await page.request.get("/api/account");
  expect([401, 503]).toContain(account.status());
  expect(account.headers()["cache-control"]).toContain("no-store");

  const crossSite = await page.request.post("/api/account/watch", {
    headers: { origin: "https://evil.example" },
    data: { add: { tickers: ["NVDA"] } },
  });
  expect(crossSite.status()).toBe(403);
});

/**
 * KNOWN BUG (expected to fail until fixed): on a member page a trade row's
 * tag group (option badge · sector · owner, app/trade-row.tsx) is
 * `shrink-0 whitespace-nowrap`, so an option row pushes the page 18px past
 * a 390px screen on /members/nancy-pelosi-p000197.
 */
const KNOWN_OVERFLOW: Record<string, string> = {};

/**
 * A trade row's cells never run into each other or out of the row
 * (app/trade-row.tsx). At 640-768px the one-line grid had no room for the
 * asset cell, so its tags sat under the delay and filing link; at 390px the
 * date beside "Sell (partial)" was cut to "D...". Text boxes are compared, not
 * cell boxes: a collapsed cell's own box hides the overlap.
 */
test.describe("trade rows fit", () => {
  for (const path of ["/members/nancy-pelosi-p000197", "/tickers/NVDA"]) {
    test(`no overlapping cells or cut dates on ${path}`, async ({ page }) => {
      await visit(page, path);
      await expect(page.locator("li[data-filing]").first()).toBeVisible();
      for (const width of [390, 640, 768, 1023, 1024]) {
        await page.setViewportSize({ width, height: 900 });
        const bad = await page.locator("li[data-filing]").evaluateAll((rows) => {
          const boxes = (cell: Element) =>
            [cell, ...cell.querySelectorAll("*")]
              .filter((e) => !e.closest(".sr-only") && e.getClientRects().length > 0)
              .filter((e) => [...e.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()))
              .map((e) => e.getBoundingClientRect());
          return rows
            .filter((row) => {
              const edge = row.getBoundingClientRect().right + 1;
              const cells = [...row.children].map(boxes);
              const outside = cells.flat().some((b) => b.right > edge);
              const overlap = cells.some((as, i) =>
                as.some((a) =>
                  cells.slice(i + 1).flat().some(
                    (b) =>
                      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
                      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
                  )
                )
              );
              const cutDate = [...row.querySelectorAll(".tabular")].some(
                (e) => /^[A-Z][a-z]{2} \d/.test(e.textContent ?? "") && e.scrollWidth > e.clientWidth + 1
              );
              return outside || overlap || cutDate;
            })
            .map((row) => (row as HTMLElement).innerText.replace(/\s+/g, " ").slice(0, 90));
        });
        expect(bad, `rows that do not fit at ${width}px`).toEqual([]);
      }
    });
  }
});

test.describe("phone width (390px)", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  for (const path of ["/", "/feed", "/politicians", "/members/nancy-pelosi-p000197", "/tickers/MSFT", "/insiders", "/rankings?view=trends", "/methodology"]) {
    test(`no horizontal overflow on ${path}`, async ({ page }) => {
      test.fail(path in KNOWN_OVERFLOW, KNOWN_OVERFLOW[path]);
      await visit(page, path);
      const { scroll, client } = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }));
      expect(scroll, "page wider than the viewport").toBeLessThanOrEqual(client);
      const nav = page.getByRole("navigation", { name: "Sections" });
      await expect(nav).toBeVisible();
      const box = await nav.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(client + 0.5);
    });
  }
});

/**
 * The smallest phone in use (iPhone SE 1st gen, many Androids at 320 CSS px):
 * all four sections must fit on one line with nothing pushed off screen.
 */
test.describe("phone width (320px)", () => {
  test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });
  // Its day headers carry a date, a flag and two counts on one line; a future date with its year is the widest.
  test("no horizontal overflow on /feed", async ({ page }) => {
    await visit(page, "/feed");
    const [scroll, client] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
    expect(scroll, "page wider than the viewport").toBeLessThanOrEqual(client);
  });

  test("no horizontal overflow on / and every section tab is on screen", async ({ page }) => {
    await visit(page, "/");
    const { scroll, client } = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    }));
    expect(scroll, "page wider than the viewport").toBeLessThanOrEqual(client);
    const tabs = page.getByRole("navigation", { name: "Sections" }).getByRole("link");
    expect(await tabs.count()).toBe(4);
    for (const box of await tabs.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()))) {
      expect(box.left, "a tab starts off screen").toBeGreaterThanOrEqual(0);
      expect(box.right, "a tab ends off screen").toBeLessThanOrEqual(client + 0.5);
    }
  });
});
