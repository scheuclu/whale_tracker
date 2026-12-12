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

test("the index has its own share card, its API and, once computed, a door on the home page", async ({ page, request }) => {
  await visit(page, "/rankings?view=index");
  const og = await page.locator('meta[property="og:image"]').getAttribute("content");
  expect(og).toMatch(/\/cards\/congress-index\/opengraph-image/);
  const card = await request.get(new URL(og!).pathname);
  expect(card.status()).toBe(200);
  expect(card.headers()["content-type"]).toContain("image/png");

  const api = await request.get("/api/v1/congress-index?series=none");
  expect(api.status()).toBe(200);
  const body = (await api.json()) as { data: { available: boolean; latest?: { bought: { after_trade: { move_pct: number } } } } };

  await visit(page, "/");
  const tile = page.locator("[data-index-glimpse]");
  if (!body.data.available) {
    await expect(tile).toHaveCount(0);
    return;
  }
  await expect(tile).toHaveAttribute("href", "/rankings?view=index");
  await expect(tile).toContainText("Stocks bought");
  await expect(tile).toContainText("not anyone’s portfolio");
});

test("Insiders vs S&P 500 is its own page, one switch away, never on Congress's chart", async ({ page, request }) => {
  await visit(page, "/rankings?view=index");
  await page.getByRole("link", { name: "Corporate insiders" }).click();
  await expect(page).toHaveURL(/\/rankings\?view=insider-index$/);
  await expect(page.getByRole("heading", { level: 1, name: "Insiders vs S&P 500" })).toBeVisible();
  // The Rankings nav still marks the index.
  await expect(page.getByRole("navigation", { name: "Rankings" }).getByRole("link", { name: "vs S&P 500" })).toHaveAttribute(
    "aria-current",
    "page"
  );
  const og = await page.locator('meta[property="og:image"]').getAttribute("content");
  expect(og).toMatch(/\/cards\/insider-index\/opengraph-image/);
  const api = await request.get("/api/v1/insider-index?series=none");
  expect(api.status()).toBe(200);
  const body = (await api.json()) as { data: { dataset: string; available: boolean } };
  expect(body.data.dataset).toBe("insiders");
  if (!body.data.available) {
    await expect(page.getByText("The insider index is being computed")).toBeVisible();
    return;
  }
  await expect(page.locator("[data-index-population]")).toHaveAttribute("data-index-population", "insiders");
  await expect(page.getByText("Never mixed with Congress.")).toBeAttached();
  await expect(page.locator("main")).not.toContainText(/members of Congress bought/);
});

test("the weekly recap carries the week on the index once the line covers it", async ({ page, request }) => {
  const api = await request.get("/api/v1/congress-index?series=none");
  const body = (await api.json()) as { data: { available: boolean; latest?: { date: string } } };
  await visit(page, "/weekly");
  const latest = page.locator('a[href^="/weekly/20"]').first();
  await latest.click();
  await page.waitForLoadState("networkidle");
  const section = page.locator("[data-index-week]");
  if (!body.data.available) {
    await expect(section).toHaveCount(0);
    return;
  }
  // Present only for a week the line covers; when it is, it names every line in words.
  if (await section.count()) {
    for (const name of ["Stocks members bought", "Stocks they sold", "S&P 500"]) await expect(section).toContainText(name);
    await expect(section).toContainText(/[+−]?\d+\.\d%/);
    await expect(page.getByText(/not anyone’s portfolio/)).toBeVisible();
  }
});
