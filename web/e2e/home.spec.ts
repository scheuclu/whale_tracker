import { expect, test, visit } from "./fixtures";

test("the landing page leads with alerts: the sign-up, what it would have sent, then whom to follow", async ({ page }) => {
  await visit(page, "/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("When Congress trades, you’ll know.");
  // The primary action is an address and nothing else, above the fold; X is the quieter alternative.
  const signup = page.locator("[data-hero-signup='form']");
  await expect(signup.getByLabel("Email address")).toBeInViewport();
  await expect(signup.getByRole("button", { name: "Get alerts" })).toBeInViewport();
  await expect(page.locator("[data-x-follow]")).toHaveAttribute("href", "https://x.com/fatcatwatching");

  // The proof: the latest alerts from the log, each a link to its page, never a midpoint.
  const alerts = page.locator("[data-home-alerts]");
  await expect(alerts.getByRole("heading", { level: 2 })).toHaveText(/^What you’d have been told (this week|lately)$/);
  const links = await alerts.locator("ol > li > a").evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""));
  expect(links.length).toBeGreaterThan(0);
  for (const href of links) expect(href).toMatch(/^\/(members|tickers|alerts)/);
  expect(await alerts.innerText()).not.toMatch(/\best\./);

  // The ranking is the live ranking's top rows, in rank order, with both clocks on every row,
  // and every row leads to an alert.
  const glimpse = page.locator("[data-track-glimpse]");
  await expect(glimpse.getByRole("heading", { name: "Pick who to follow" })).toBeVisible();
  const ranks = await glimpse.locator("[data-track-glimpse-row]").evaluateAll((rows) => rows.map((r) => Number(r.getAttribute("data-track-glimpse-row"))));
  expect(ranks.length).toBeGreaterThan(0);
  expect(ranks).toEqual(ranks.map((_, i) => i + 1));
  for (const label of await glimpse.locator("[data-track-glimpse-row] [role=img]").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""))) {
    expect(label).toMatch(/after the trade .* after disclosure/);
  }
  await expect(glimpse.getByRole("button", { name: /^Email me when .+ trades$/ })).toHaveCount(ranks.length);
  // Its words follow the track-record rules: a stock's move, never anyone's profit.
  const words = (await glimpse.innerText()).toLowerCase();
  for (const banned of ["best trader", "returns", "alpha"]) expect(words, banned).not.toContain(banned);
  // The art is the hero's eye-catcher: once, above the fold, eager, and through the optimizer (never the source PNG).
  const art = page.getByRole("img", { name: /^Satirical illustration/ });
  await expect(art).toHaveCount(1);
  await expect(art).toBeInViewport();
  await expect(art).toHaveAttribute("loading", "eager");
  await expect(art).toHaveAttribute("src", /^\/_next\/image\?/);
  await expect.poll(() => art.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  // The rest of the site is still one click away: alerts and the feed.
  await expect(page.getByRole("link", { name: "Get free alerts" }).first()).toHaveAttribute("href", "/signin?next=%2Faccount");
  await expect(page.getByRole("link", { name: "Browse the live feed" })).toHaveAttribute("href", "/feed");
  // Both sources, side by side and apart.
  await expect(page.getByRole("heading", { name: "Congress", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Corporate insiders", exact: true })).toBeVisible();
  // No section tab is active on the landing page; the brand is its link.
  await expect(page.getByRole("navigation", { name: "Sections" }).locator("[aria-current=page]")).toHaveCount(0);
});

test("a feed link from before the landing page still opens the feed", async ({ page }) => {
  for (const q of ["action=sell", "watch=NVDA", "offset=120"]) {
    const res = await page.request.get(`/?${q}`, { maxRedirects: 0 });
    expect(res.status(), q).toBe(308);
    expect(res.headers()["location"], q).toBe(`/feed?${q}`);
  }
  // `?member=` keeps going to the member's own page.
  const member = await page.request.get("/?member=Nancy%20Pelosi", { maxRedirects: 0 });
  expect(member.status()).toBe(308);
  expect(member.headers()["location"]).toContain("/members/");
});

test("People is one section: members and insiders, switched on the page", async ({ page }) => {
  const people = (p: typeof page) => p.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "People" });
  for (const path of ["/politicians", "/members/nancy-pelosi-p000197", "/insiders", "/insiders/rothblatt-martine-a-0001106578"]) {
    await visit(page, path);
    await expect(people(page), path).toHaveAttribute("aria-current", "page");
  }
  await visit(page, "/politicians");
  const sw = page.getByRole("navigation", { name: "People" });
  await expect(sw.getByRole("link", { name: "Congress", exact: true })).toHaveAttribute("aria-current", "page");
  await sw.getByRole("link", { name: "Insiders", exact: true }).click();
  await expect(page).toHaveURL(/\/insiders$/);
  await expect(
    page.getByRole("navigation", { name: "People" }).getByRole("link", { name: "Insiders", exact: true })
  ).toHaveAttribute("aria-current", "page");
});
