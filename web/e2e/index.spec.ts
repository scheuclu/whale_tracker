import { expect, test, visit } from "./fixtures";

/**
 * Congress vs S&P 500 (`/rankings?view=index`). The committed database has
 * the line only once the pipeline's basket step has finished its first fill,
 * so the page is tested in whichever state the data is in: "being computed",
 * or the chart with its readout, clock switch and table.
 */
test("Congress vs S&P 500: an index of stocks, named as one, with every line labelled", async ({ page }) => {
  await visit(page, "/rankings?view=index");
  await expect(page.getByRole("heading", { level: 1, name: "Congress vs S&P 500" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Rankings" }).getByRole("link", { name: "vs S&P 500" })).toHaveAttribute(
    "aria-current",
    "page"
  );
  const chart = page.locator("[data-index-chart]");
  if (!(await chart.count())) {
    await expect(page.getByText("The index is being computed")).toBeVisible();
    return;
  }
  // Framing: an index of stocks, never a portfolio, a return or a profit.
  await expect(page.getByText("It is not anyone's portfolio, and not advice.")).toBeVisible();
  await expect(page.getByText("never a member's portfolio, return or profit")).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/\b(returned|alpha|outperform\w*|beat the market)\b/i);

  // Each line is named in words beside its value (direction is never hue alone).
  for (const [key, name] of [
    ["bought", "Stocks bought"],
    ["sold", "Stocks sold"],
    ["spy", "S&P 500 (SPY)"],
  ]) {
    const line = chart.locator(`[data-index-line="${key}"]`);
    await expect(line).toContainText(name);
    await expect(line).toContainText(/[+−]?\d+(\.\d)?%/);
  }

  // The clock switch swaps the baskets; the S&P 500 does not move.
  const value = (key: string) => chart.locator(`[data-index-line="${key}"] .tabular`).first().innerText();
  const [boughtTrade, spy] = [await value("bought"), await value("spy")];
  await chart.getByRole("button", { name: "From the disclosure" }).click();
  await expect(chart).toHaveAttribute("data-clock", "disclosure");
  expect(await value("spy")).toBe(spy);
  await chart.getByRole("button", { name: "From the trade date" }).click();
  expect(await value("bought")).toBe(boughtTrade);

  // Arrow keys walk the sessions; the readout follows.
  const date = chart.locator("[data-index-date]");
  const latest = await date.innerText();
  const svg = chart.locator("svg[role=img]").first();
  await svg.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(date).not.toHaveText(latest);
  await page.keyboard.press("Escape");
  await expect(date).toHaveText(latest);

  // The table says the same as the tiles.
  await expect(page.locator("[data-index-table]")).toContainText(boughtTrade);
});
