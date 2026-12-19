import http from "node:http";
import type { AddressInfo } from "node:net";
import { test as plain } from "@playwright/test";
import { expect, test, visit } from "./fixtures";
import { siteOrigin } from "./routes";

/**
 * Embeds (lib/embed.ts, app/embed/): framable by any site, and only they.
 * Every other path keeps `frame-ancestors 'none'` and X-Frame-Options: DENY
 * (lib/security-headers.ts). Checked twice: on the response headers, and by
 * a page on another origin that actually frames both kinds.
 */
test.describe.configure({ mode: "parallel" });

const EMBEDS = ["/embed/congress-index", "/embed/congress-index?theme=light", "/embed/members/nancy-pelosi-p000197"];
const LOCKED = ["/", "/rankings?view=index", "/members/nancy-pelosi-p000197", "/signin", "/api/v1"];

const frameAncestors = (csp: string | undefined) => csp?.match(/frame-ancestors ([^;]+)/)?.[1]?.trim();

for (const path of EMBEDS) {
  test(`${path} may be framed by any site`, async ({ request }) => {
    const res = await request.get(path);
    expect(res.status()).toBe(200);
    const h = res.headers();
    expect(frameAncestors(h["content-security-policy"])).toBe("*");
    expect(h["x-frame-options"], "no X-Frame-Options on an embed").toBeUndefined();
    // Held on the CDN like any page (PAGE_SOURCE).
    expect(h["cdn-cache-control"]).toMatch(/s-maxage=\d+/);
  });
}

for (const path of LOCKED) {
  test(`${path} still refuses to be framed`, async ({ request }) => {
    const h = (await request.get(path)).headers();
    expect(frameAncestors(h["content-security-policy"])).toBe("'none'");
    expect(h["x-frame-options"]).toBe("DENY");
  });
}

// The browser is the judge of framing: a page on another origin with an
// embed and an ordinary page in iframes. It is served by a server of the
// test's own on 127.0.0.1 (a different origin from the site's localhost):
// a page on a made-up public host would be stopped by Chrome's Private
// Network Access rules before framing is ever decided. The refused frame
// logs a CSP error in the parent, so this test does not use the fixture
// that fails on console errors.
plain("another site can show an embed, and cannot show any other page", async ({ page, baseURL }) => {
  const html = `<!doctype html><title>A blog</title><p>An article.</p>
    <iframe id="embed" src="${baseURL}/embed/congress-index" width="720" height="600" style="border:0"></iframe>
    <iframe id="page" src="${baseURL}/rankings?view=index" width="720" height="300"></iframe>`;
  const server = http.createServer((_, res) => res.writeHead(200, { "content-type": "text/html" }).end(html));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const publisher = `http://127.0.0.1:${port}`;
    expect(new URL(publisher).origin, "the publisher is another origin").not.toBe(new URL(baseURL!).origin);
    await page.goto(`${publisher}/article`);
    const embed = page.frameLocator("#embed");
    await expect(embed.locator('[data-embed="congress_index"] h1')).toHaveText("Congress vs S&P 500");
    await expect(embed.locator("[data-index-chart]")).toBeVisible();
    // The source link names the full page on the public origin.
    await expect(embed.locator("a[data-embed-source]").first()).toHaveAttribute("href", `${siteOrigin(baseURL)}/rankings?view=index`);
    // The ordinary page never renders inside the frame: the browser shows its own error page instead.
    const refused = await (await page.locator("#page").elementHandle())!.contentFrame();
    expect(refused, "the second iframe has a frame").not.toBeNull();
    expect(refused!.url(), "Chromium's error page stands in for the refused page").toMatch(/^chrome-error:/);
    const rendered = await refused!.locator(".site-header, [data-index-population]").count();
    expect(rendered, "the site's own page rendered inside another origin's frame").toBe(0);
  } finally {
    server.close();
  }
});

test("an embed has no site chrome and never asks for the reader's account", async ({ page, baseURL }) => {
  const accountCalls: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.startsWith("/api/account")) accountCalls.push(r.url());
  });
  // The hint cookie that makes every other page fetch the account (app/account-store.ts).
  await page.context().addCookies([{ name: "fcw_signed_in", value: "1", url: baseURL! }]);
  await visit(page, "/embed/members/nancy-pelosi-p000197");
  await expect(page.locator("[data-embed=member]")).toBeVisible();
  await expect(page.locator(".site-header")).toHaveCount(0);
  await expect(page.locator("footer")).toHaveCount(1); // the frame's own source line, not the site footer
  await expect(page.locator("[data-embed] li[data-filing]").first()).toBeVisible();
  expect(accountCalls).toEqual([]);
});

test("?theme= forces the scheme; without it the embed follows the reader", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, colorScheme: "dark" });
  const page = await context.newPage();
  try {
    await page.goto("/embed/congress-index?theme=light");
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
    await page.goto("/embed/congress-index");
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  } finally {
    await context.close();
  }
  const light = await browser.newContext({ baseURL, colorScheme: "light" });
  const p2 = await light.newPage();
  try {
    await p2.goto("/embed/congress-index?theme=dark");
    await expect(p2.locator("html")).toHaveClass(/\bdark\b/);
  } finally {
    await light.close();
  }
});

async function sentEvents(page: import("@playwright/test").Page) {
  return page.evaluate(() =>
    ((window as unknown as { vaq?: unknown[][] }).vaq ?? [])
      .filter((p) => p[0] === "event")
      .map((p) => p[1] as { name: string; data?: Record<string, unknown> })
  );
}

for (const c of [
  { page: "/rankings?view=index", kind: "congress_index", src: "/embed/congress-index", link: "/rankings?view=index" },
  { page: "/members/nancy-pelosi-p000197", kind: "member", src: "/embed/members/nancy-pelosi-p000197", link: "/members/nancy-pelosi-p000197" },
]) {
  test(`the Embed button on ${c.page} copies the iframe and the backlink`, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await visit(page, c.page);
    const wrap = page.locator(`[data-embed-button="${c.kind}"]`);
    await wrap.getByRole("button", { name: "Embed" }).click();
    const dialog = wrap.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("radio", { name: "Light" }).click();
    const code = await dialog.locator("textarea").inputValue();
    expect(code).toMatch(new RegExp(`<iframe src="https?://[^"]+${c.src.replace(/[.?]/g, "\\$&")}\\?theme=light"`));
    expect(code).toMatch(new RegExp(`<a href="https?://[^"]+${c.link.replace(/[.?]/g, "\\$&")}">`));
    await dialog.getByRole("button", { name: "Copy code" }).click();
    await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
    const events = await sentEvents(page);
    expect(events.find((e) => e.name === "embed_copy")?.data).toEqual({ kind: c.kind, theme: "light" });
  });
}
