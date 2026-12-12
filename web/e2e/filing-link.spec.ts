import { expect, test, visit } from "./fixtures";

/**
 * `#filing-<id>` addresses one filing inside a trade list (app/filing-focus.tsx).
 * It is what a post on X links (src/whale/xpost.py), so each test takes a
 * filing id from the page as rendered and opens the link a post would carry.
 */

async function someFiling(page: import("@playwright/test").Page, list: string) {
  const row = page.locator(`${list} [data-filing]`).first();
  await expect(row).toBeVisible();
  return (await row.getAttribute("data-filing"))!;
}

test("a filing link marks that filing's trades on the member page and scrolls to them", async ({ page }) => {
  await visit(page, "/members/david-j-taylor-t000490");
  const id = await someFiling(page, "main");
  const rows = page.locator(`[data-filing="${id}"]`);
  const n = await rows.count();
  await expect(page.locator("[data-filing-focus]")).toHaveCount(0);

  await visit(page, `/members/david-j-taylor-t000490?utm_source=x#filing-${id}`);
  await expect(page.locator("[data-filing-focus]")).toHaveCount(n);
  await expect(page.locator(`[id="filing-${id}"]`)).toHaveCount(1);
  await expect(rows.first()).toBeInViewport();
  await expect(page.getByRole("status").filter({ hasText: "from the filing you followed a link to" })).toBeVisible();
  // Every marked row still offers the source document.
  await expect(rows.first().getByRole("link", { name: /filing/ })).toBeVisible();
});

test("a Form 4 link marks its rows in the stock page's insider section", async ({ page }) => {
  await visit(page, "/tickers/BBD");
  const id = await someFiling(page, "section#insiders");
  expect(id).toMatch(/^\d{10}-\d{2}-\d{6}$/);
  const n = await page.locator(`[data-filing="${id}"]`).count();

  await visit(page, `/tickers/BBD?utm_source=x#filing-${id}`);
  await expect(page.locator("section#insiders [data-filing-focus]")).toHaveCount(n);
  await expect(page.locator(`[data-filing="${id}"]`).first()).toBeInViewport();
});

test("a link to a filing the list does not show marks nothing and says nothing", async ({ page }) => {
  await visit(page, "/members/david-j-taylor-t000490#filing-not-a-filing");
  await expect(page.locator("[data-filing-focus]")).toHaveCount(0);
  await expect(page.getByText("from the filing you followed a link to")).toHaveCount(0);
});

test("a Form 4 link whose filing is not listed still opens the insider section", async ({ page }) => {
  await visit(page, "/tickers/BBD#filing-0000000000-00-000000");
  await expect(page.locator("[data-filing-focus]")).toHaveCount(0);
  await expect(page.locator("section#insiders")).toBeInViewport();
});
