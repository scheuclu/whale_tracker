/**
 * Keeps automated browsers out of Vercel Web Analytics, and only out of the
 * analytics: the page is served exactly as before, its page view (and any
 * custom event) is just never sent. Wired in as `<Analytics beforeSend>` in
 * `app/site-analytics.tsx`.
 *
 * Why: from 2026-11-20 the dashboard went from ~10 page views a day to
 * 100–400, nearly all scrapers. Vercel already drops verified crawlers
 * (Meta's crawlers alone sent ~10,600 beacons from 2026-11-23 to 12-07, none
 * counted) and its own script skips `navigator.webdriver` and a "Headless"
 * user agent. The ~3,800 that were counted got past both: rotating Chrome
 * 118–154 and Firefox 120/121 user agents, nearly all claiming Windows, one
 * page view per IP address, no referrer, deep entity pages, from Chinese
 * mobile networks and Tencent, Alibaba, Byteplus and Leaseweb hosts. About
 * 70% of their beacons came over a TLS handshake no browser with that user
 * agent makes (a Chrome handshake under a Firefox user agent, or no ALPN at
 * all), so the user agent is being rewritten. This file looks for the same
 * rewrite from inside the page.
 *
 * Every rule is a contradiction an unmodified browser cannot produce, never
 * a guess from behaviour. "No referrer, one page view, a deep page" also
 * describes a reader opening a Telegram or X alert, and the country says
 * nothing about a person, so none of those is a signal here. A real reader
 * can be dropped only by running automation or a user-agent spoofing
 * extension; nothing is blocked either way.
 *
 * It cannot catch a scraper that keeps its story straight (a real Chrome on
 * a residential address, user agent untouched or rewritten consistently with
 * `navigator.userAgentData` and `navigator.platform`). What the edge can add
 * (the TLS fingerprint, Vercel Firewall rules) is in the PR that added this
 * file.
 */

export type AutomationReason =
  /** `navigator.webdriver`: the WebDriver spec's own flag. Vercel's script checks it too. */
  | "webdriver"
  /** A "HeadlessChrome" brand in `navigator.userAgentData`, under a user agent that hides it. */
  | "headless-brand"
  /** The user agent's `Chrome/N` is not the engine's Chromium version in `userAgentData`. */
  | "ua-ch-version"
  /** Claims Firefox or Safari, which have no `userAgentData`, yet has it: a Chromium engine. */
  | "ua-ch-unexpected"
  /** Claims desktop Chrome 90+, which always has `userAgentData` on HTTPS, yet has none. */
  | "ua-ch-missing"
  /** Claims Windows or macOS while `navigator.platform` / `userAgentData.platform` says otherwise. */
  | "ua-platform";

export type BrowserSignals = {
  userAgent: string;
  /** `navigator.platform` ("Win32", "MacIntel", "Linux x86_64", "iPhone", ...); "" if unset. */
  platform: string;
  webdriver: boolean;
  /** `navigator.userAgentData`, or null where the browser has none (Firefox, Safari, all of iOS). */
  uaData: { brands: readonly { brand: string; version: string }[]; platform: string } | null;
  /** `userAgentData` exists only in secure contexts; production is always HTTPS. */
  secureContext: boolean;
};

const CHROME_VERSION = /\bChrome\/(\d+)\./;

/** The first contradiction found, or null for a browser that tells one consistent story. */
export function automationReason(s: BrowserSignals): AutomationReason | null {
  if (s.webdriver) return "webdriver";
  const ua = s.userAgent;
  const brands = s.uaData?.brands ?? [];
  if (brands.some((b) => /headless/i.test(b.brand))) return "headless-brand";

  const chrome = CHROME_VERSION.exec(ua);
  if (chrome && s.uaData) {
    // Brave, Edge, Opera, Samsung Internet, Android WebView and the rest all
    // list the engine as "Chromium" with the major version the user agent
    // carries; a fork that omits the brand is not judged.
    const engine = brands.find((b) => b.brand === "Chromium");
    if (engine && Number.parseInt(engine.version, 10) !== Number.parseInt(chrome[1], 10)) {
      return "ua-ch-version";
    }
  }

  // Firefox, and WebKit (Safari, and every iOS browser: CriOS, FxiOS, EdgiOS),
  // never expose userAgentData; a Chrome user agent always contains "Safari/" too.
  const claimsNonChromium = /\bFirefox\//.test(ua) || (/\bSafari\//.test(ua) && !/\bChrom(e|ium)\//.test(ua));
  if (claimsNonChromium && s.uaData) return "ua-ch-unexpected";

  // Desktop only: Android WebViews ("; wv)") are left out rather than
  // reasoned about, since in-app browsers are how alert readers arrive.
  const desktop = /\((Windows NT|Macintosh|X11|CrOS)\b/.test(ua) && !/; wv\)/.test(ua);
  if (chrome && Number(chrome[1]) >= 90 && desktop && !s.uaData && s.secureContext) return "ua-ch-missing";

  const platform = s.platform;
  const chPlatform = s.uaData?.platform ?? "";
  if (/\(Windows NT\b/.test(ua)) {
    if (platform && !platform.startsWith("Win")) return "ua-platform";
    if (chPlatform && chPlatform !== "Windows") return "ua-platform";
  } else if (/\(Macintosh\b/.test(ua)) {
    // iPadOS asks for desktop pages as "Macintosh" with platform "MacIntel";
    // an iPhone's desktop mode keeps "iPhone". Only Windows/Linux contradict.
    if (/^(Win|Linux)/.test(platform)) return "ua-platform";
    if (chPlatform && chPlatform !== "macOS") return "ua-platform";
  }
  return null;
}

type NavigatorLike = {
  userAgent?: string;
  platform?: string;
  webdriver?: boolean;
  userAgentData?: { brands?: readonly { brand: string; version: string }[]; platform?: string };
};

/** Reads the signals from a window-like global; null outside a browser. */
export function readBrowserSignals(g: { navigator?: NavigatorLike; isSecureContext?: boolean } | undefined): BrowserSignals | null {
  const nav = g?.navigator;
  if (!nav || typeof nav.userAgent !== "string") return null;
  const uad = nav.userAgentData;
  return {
    userAgent: nav.userAgent,
    platform: typeof nav.platform === "string" ? nav.platform : "",
    webdriver: nav.webdriver === true,
    uaData: uad ? { brands: Array.isArray(uad.brands) ? uad.brands : [], platform: uad.platform ?? "" } : null,
    secureContext: g?.isSecureContext !== false,
  };
}

/**
 * A `beforeSend` for `<Analytics />`: the event unchanged, or null (not
 * sent) for an automated browser. Judged once per page load: none of the
 * signals change while the page is open.
 */
export function createBeforeSend(read: () => BrowserSignals | null) {
  let verdict: AutomationReason | null | undefined;
  return function beforeSend<E>(event: E): E | null {
    if (verdict === undefined) {
      const signals = read();
      // No browser to judge (server render, tests): never drop on a guess.
      verdict = signals ? automationReason(signals) : null;
    }
    return verdict ? null : event;
  };
}

export const analyticsBeforeSend = createBeforeSend(() =>
  typeof window === "undefined" ? null : readBrowserSignals(window as unknown as Parameters<typeof readBrowserSignals>[0]),
);
