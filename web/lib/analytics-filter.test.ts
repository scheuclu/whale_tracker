import test from "node:test";
import assert from "node:assert/strict";
import { automationReason, createBeforeSend, readBrowserSignals, type BrowserSignals } from "./analytics-filter";

const brands = (...pairs: [string, string][]) => pairs.map(([brand, version]) => ({ brand, version }));

function browser(over: Partial<BrowserSignals> & Pick<BrowserSignals, "userAgent">): BrowserSignals {
  return { platform: "", webdriver: false, uaData: null, secureContext: true, ...over };
}

const WIN_CHROME_145 =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

/** Browsers readers use, as they describe themselves. None may be dropped. */
const READERS: Record<string, BrowserSignals> = {
  "Chrome on macOS": browser({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
    platform: "MacIntel",
    uaData: { brands: brands(["Chromium", "158"], ["Not.A/Brand", "24"], ["Google Chrome", "158"]), platform: "macOS" },
  }),
  "Edge on Windows": browser({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0",
    platform: "Win32",
    uaData: { brands: brands(["Microsoft Edge", "157"], ["Chromium", "157"], ["Not_A Brand", "99"]), platform: "Windows" },
  }),
  "Opera on Windows": browser({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 OPR/141.0.0.0",
    platform: "Win32",
    uaData: { brands: brands(["Opera", "141"], ["Chromium", "156"], ["Not)A;Brand", "8"]), platform: "Windows" },
  }),
  "Vivaldi (no own brand) on Linux": browser({
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
    platform: "Linux x86_64",
    uaData: { brands: brands(["Chromium", "157"], ["Not A(Brand", "24"]), platform: "Linux" },
  }),
  "Chrome on Android": browser({
    userAgent:
      "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv81",
    uaData: { brands: brands(["Chromium", "158"], ["Google Chrome", "158"]), platform: "Android" },
  }),
  "Chrome on Android, desktop site": browser({
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
    platform: "Linux armv81",
    uaData: { brands: brands(["Chromium", "158"], ["Google Chrome", "158"]), platform: "Android" },
  }),
  "Samsung Internet": browser({
    userAgent:
      "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv81",
    uaData: { brands: brands(["Samsung Internet", "29.0"], ["Chromium", "136"]), platform: "Android" },
  }),
  "Telegram's in-app browser (Android WebView), with userAgentData": browser({
    userAgent:
      "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.7000.95 Mobile Safari/537.36 Telegram-Android/12.2.10",
    platform: "Linux aarch64",
    uaData: { brands: brands(["Android WebView", "157"], ["Chromium", "157"]), platform: "Android" },
  }),
  "an Android WebView without userAgentData": browser({
    userAgent:
      "Mozilla/5.0 (Linux; Android 11; SM-A515F; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.6099.230 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/444.0.0.0;]",
    platform: "Linux armv8l",
  }),
  "Firefox on Windows": browser({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0",
    platform: "Win32",
  }),
  "Firefox on macOS": browser({
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0",
    platform: "MacIntel",
  }),
  "Safari on iPhone": browser({
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
  }),
  "Safari on iPad (asks for desktop pages)": browser({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15",
    platform: "MacIntel",
  }),
  "Chrome on iPhone (WebKit, no userAgentData)": browser({
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/157.0.7000.0 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
  }),
  "X's in-app browser on iPhone": browser({
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone/11.20",
    platform: "iPhone",
  }),
  "an old Chrome (before userAgentData)": browser({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36",
    platform: "Win32",
  }),
  "desktop Chrome on plain http (no userAgentData there)": browser({
    userAgent: WIN_CHROME_145,
    platform: "Win32",
    secureContext: false,
  }),
};

for (const [name, signals] of Object.entries(READERS)) {
  test(`a reader's browser is counted: ${name}`, () => {
    assert.equal(automationReason(signals), null);
  });
}

test("automation that tells a contradictory story is not counted", () => {
  // Measured with Playwright 1.64 on 2026-12-07 (~/.cache/whale-pw/ja4-probe.mjs),
  // user agent overridden to Windows Chrome 145 the way the scrapers rotate it.
  const cases: [string, BrowserSignals, string][] = [
    ["webdriver left on", browser({ userAgent: WIN_CHROME_145, platform: "Win32", webdriver: true }), "webdriver"],
    [
      "headless shell, brand list untouched",
      browser({
        userAgent: WIN_CHROME_145,
        platform: "MacIntel",
        uaData: { brands: brands(["Not:A-Brand", "8"], ["Chromium", "156"], ["HeadlessChrome", "156"]), platform: "Windows" },
      }),
      "headless-brand",
    ],
    [
      "Chromium 156 calling itself Chrome 145",
      browser({
        userAgent: WIN_CHROME_145,
        platform: "Win32",
        uaData: { brands: brands(["Not:A-Brand", "8"], ["Chromium", "156"]), platform: "Windows" },
      }),
      "ua-ch-version",
    ],
    [
      "a Chromium engine behind a Firefox user agent",
      browser({
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0",
        platform: "Win32",
        uaData: { brands: brands(["Chromium", "121"]), platform: "Windows" },
      }),
      "ua-ch-unexpected",
    ],
    [
      "a Gecko or WebKit engine behind a desktop Chrome user agent",
      browser({ userAgent: WIN_CHROME_145, platform: "Win32" }),
      "ua-ch-missing",
    ],
    [
      "Linux server claiming Windows (navigator.platform)",
      browser({
        userAgent: WIN_CHROME_145,
        platform: "Linux x86_64",
        uaData: { brands: brands(["Chromium", "145"]), platform: "Windows" },
      }),
      "ua-platform",
    ],
    [
      "Linux server claiming Windows (userAgentData.platform)",
      browser({
        userAgent: WIN_CHROME_145,
        platform: "Win32",
        uaData: { brands: brands(["Chromium", "145"]), platform: "Linux" },
      }),
      "ua-platform",
    ],
    [
      "Windows host claiming macOS",
      browser({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
        platform: "Win32",
        uaData: { brands: brands(["Chromium", "145"]), platform: "macOS" },
      }),
      "ua-platform",
    ],
  ];
  for (const [name, signals, reason] of cases) {
    assert.equal(automationReason(signals), reason, name);
  }
});

test("readBrowserSignals reads a window and tolerates a missing one", () => {
  assert.equal(readBrowserSignals(undefined), null);
  assert.equal(readBrowserSignals({}), null);
  assert.deepEqual(
    readBrowserSignals({
      navigator: { userAgent: "UA", platform: "Win32", webdriver: false, userAgentData: { brands: brands(["Chromium", "1"]), platform: "Windows" } },
      isSecureContext: true,
    }),
    { userAgent: "UA", platform: "Win32", webdriver: false, uaData: { brands: brands(["Chromium", "1"]), platform: "Windows" }, secureContext: true },
  );
  // Firefox: no userAgentData at all.
  assert.equal(readBrowserSignals({ navigator: { userAgent: "UA", platform: "Win32" } })?.uaData, null);
});

test("beforeSend passes a reader's events through and drops an automated browser's", () => {
  const event = { type: "pageview" as const, url: "https://www.fatcatwatch.com/tickers/NVDA" };
  const reader = createBeforeSend(() => READERS["Edge on Windows"]);
  assert.equal(reader(event), event);
  assert.equal(reader({ type: "event" as const, url: event.url }).type, "event");

  let reads = 0;
  const bot = createBeforeSend(() => {
    reads++;
    return browser({ userAgent: WIN_CHROME_145, platform: "Linux x86_64" });
  });
  assert.equal(bot(event), null);
  assert.equal(bot({ type: "event" as const, url: event.url }), null);
  assert.equal(reads, 1, "judged once per page load");
});

test("outside a browser nothing is dropped", () => {
  const ssr = createBeforeSend(() => null);
  const event = { type: "pageview" as const, url: "/" };
  assert.equal(ssr(event), event);
});
