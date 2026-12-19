/**
 * The response headers every path carries (next.config.ts `headers()`), and
 * the Content-Security-Policy among them.
 *
 * Why the CSP allows inline scripts rather than using a nonce
 * ----------------------------------------------------------
 * Next's strict option is a per-request nonce (node_modules/next/dist/docs/
 * 01-app/02-guides/content-security-policy.md). A nonce must be unique per
 * response, but every page here is held on Vercel's CDN for a minute
 * (lib/cache-policy.ts): a cached page would replay one nonce to every
 * reader, which is no nonce at all, and dropping the CDN layer to get one
 * would undo the staleness/cost budget that file sets. Hashes cannot stand in
 * either: the App Router streams the RSC payload as inline
 * `self.__next_f.push(…)` scripts whose content differs per page and per data
 * change, and next-themes injects its own inline script before paint.
 *
 * So `script-src` is `'self' 'unsafe-inline'` and everything else is locked to
 * this origin: no third-party script, style, font, image, frame or fetch
 * origin is allowed, objects are off, `<base>` cannot be repointed, forms
 * post only here, and no other site may frame a page — except an embed (below).
 * The residual risk is an
 * injected inline script — which needs an HTML-injection bug first; React
 * escapes every rendered string and nothing here sets raw HTML from data
 * (the JSON-LD blocks escape `<`, `>` and `&`: `serializeLd`,
 * lib/structured-data.ts).
 *
 * Every allowance below is deliberate. A new third-party origin (a script, an
 * embed, a client-side fetch) is a CSP change made here, on purpose, with the
 * privacy page updated in the same PR — never a wildcard.
 */

export type CspEnv = {
  /** `next dev`: React needs eval for its debug stacks, Analytics loads its debug script from Vercel's CDN. */
  dev?: boolean;
  /** A Vercel preview deployment: the Vercel Toolbar (comments, flags) is injected from vercel.live. */
  preview?: boolean;
};

/**
 * Embeds (`/embed/*`, app/embed/) are the one exception to "no site may
 * frame a page": they exist to be put in an iframe on a blog or a newsroom's
 * article, so they answer `frame-ancestors *` and send no X-Frame-Options.
 * Nothing else about the policy changes: an embed loads only from this
 * origin like any page, reads no session (lib/embed.ts) and has no form or
 * button that acts for a signed-in reader, so being framed lends a hostile
 * page nothing to click through. Every other path stays `'none'` / `DENY`,
 * which the tests pin path by path.
 */
export type Framing = { embed?: boolean };

type Directives = Record<string, string[]>;

export function cspDirectives({ dev = false, preview = false, embed = false }: CspEnv & Framing = {}): Directives {
  const d: Directives = {
    "default-src": ["'self'"],
    // 'unsafe-inline': see the note above. Vercel Web Analytics is served
    // from this origin (/_vercel/insights/… or its seeded first-party path),
    // so 'self' covers it in production.
    "script-src": ["'self'", "'unsafe-inline'"],
    // React `style` props, next/font's @font-face and the theme script's
    // colour-scheme all arrive inline.
    "style-src": ["'self'", "'unsafe-inline'"],
    // Portraits come through the optimizer (/_next/image, same origin), the
    // brand mark is a data: URI, the share card and scan pages are same-origin
    // routes. blob: for an image a client component builds locally.
    "img-src": ["'self'", "data:", "blob:"],
    // next/font self-hosts Geist at build time: no request reaches Google.
    "font-src": ["'self'"],
    // Analytics beacons and RSC navigations; nothing else is fetched client-side.
    "connect-src": ["'self'"],
    "manifest-src": ["'self'"],
    "worker-src": ["'self'", "blob:"],
    "frame-src": ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    // The operator's sign-in to /admin may post to our own auth route, which
    // answers with a redirect to the identity provider — and Chrome applies
    // form-action to that redirect. Google or Vercel, whichever the admin
    // uses; drop the other once that is settled. Reader sign-in
    // (/api/auth/google) is a link, not a form, so it needs nothing here;
    // Google is still listed for the admin.
    "form-action": ["'self'", "https://accounts.google.com", "https://vercel.com"],
    // No site may frame a page (clickjacking); X-Frame-Options says the same
    // for browsers that predate CSP 2. An embed may be framed by any site.
    "frame-ancestors": embed ? ["*"] : ["'none'"],
  };
  if (dev) {
    d["script-src"].push("'unsafe-eval'", "https://va.vercel-scripts.com");
    // HMR websocket on the dev server's own host.
    d["connect-src"].push("ws:", "wss:");
  }
  if (preview) {
    // The Vercel Toolbar's documented allowances (vercel.com/docs/vercel-toolbar/managing-toolbar).
    // Preview builds only: production never loads it.
    d["script-src"].push("https://vercel.live");
    d["style-src"].push("https://vercel.live");
    d["img-src"].push("https://vercel.live", "https://vercel.com");
    d["font-src"].push("https://vercel.live", "https://assets.vercel.com");
    d["connect-src"].push("https://vercel.live", "wss://ws-us3.pusher.com");
    d["frame-src"] = ["https://vercel.live"];
  }
  return d;
}

export function contentSecurityPolicy(env: CspEnv & Framing = {}): string {
  return Object.entries(cspDirectives(env))
    .map(([k, v]) => `${k} ${v.join(" ")}`)
    .join("; ");
}

/**
 * Two years, subdomains included, without `preload`: submitting the domain
 * to the browsers' preload list is a one-way decision for the owner, so it is
 * proposed rather than made here.
 */
export const HSTS = "max-age=63072000; includeSubDomains";

/**
 * Powerful features the site never uses, switched off for it and for anything
 * it could embed. Only features every current browser recognises — an
 * unknown token is logged as a console error on every page. `web-share` and
 * `clipboard-write` stay at their defaults: the share buttons use both.
 */
export const PERMISSIONS_POLICY = [
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "payment=()",
  "usb=()",
  "serial=()",
  "hid=()",
  "bluetooth=()",
  "magnetometer=()",
  "gyroscope=()",
  "accelerometer=()",
  "browsing-topics=()",
].join(", ");

/**
 * Every response, pages and API alike. An embed gets the same set with its
 * framing opened: `frame-ancestors *` and no X-Frame-Options (whose only
 * values are DENY and SAMEORIGIN; ALLOW-FROM was never widely supported and
 * is ignored now, so leaving it out is the only way to say "anyone").
 */
export function securityHeaders(env: CspEnv & Framing = {}): { key: string; value: string }[] {
  const headers = [
    { key: "Content-Security-Policy", value: contentSecurityPolicy(env) },
    { key: "Strict-Transport-Security", value: HSTS },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Permissions-Policy", value: PERMISSIONS_POLICY },
  ];
  return env.embed ? headers : [...headers, { key: "X-Frame-Options", value: "DENY" }];
}

/**
 * The two path sets, exact complements, as path-to-regexp sources for
 * `next.config.ts` `headers()` that are also plain regexes (which is how the
 * tests check them). Two sets rather than one with an override, because a
 * later `headers()` entry can replace a header but never remove one: an
 * embed matched by both would still carry X-Frame-Options: DENY.
 *
 * SECURITY_SOURCE: every path but `/embed` and below — the locked set.
 * EMBED_SOURCE: `/embed` and everything below it — the framable set.
 */
export const SECURITY_SOURCE = "/((?!embed(?:/|$)).*)";
export const EMBED_SOURCE = "/(embed(?:/.*)?)";
