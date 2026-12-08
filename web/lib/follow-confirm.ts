import { followWhen, type FollowTarget } from "./notify";
import { SITE_NAME } from "./site";

/**
 * The page an "Email me" confirmation link opens (`GET
 * /api/auth/email/callback` with a follow token). It does not confirm
 * anything itself: it posts the token back (`POST`), at once in a browser
 * and by a button without scripts. Mail security gateways fetch links in
 * incoming mail with a GET to scan them, and a follow confirmed by that
 * fetch would subscribe whoever an address was typed in for: exactly what
 * double opt-in exists to stop. A plain sign-in link carries no follow, so it
 * keeps confirming on the GET.
 */

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function followConfirmPage(o: { token: string; next: string; follow: FollowTarget; label: string | null }): string {
  const who = o.label ?? "this";
  const when = o.label ? followWhen(o.follow.kind, o.label) : "about it";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Confirm: follow ${esc(who)} · ${esc(SITE_NAME)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f5f7; color: #1d1d1f;
         font: 15px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 420px; margin: 24px; padding: 28px; background: #fff; border-radius: 20px; border: 1px solid rgba(0,0,0,.08); }
  p.k { margin: 0; font-size: 12px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: #6e6e73; }
  h1 { margin: 8px 0 10px; font-size: 22px; line-height: 1.25; letter-spacing: -.02em; }
  p { margin: 0 0 18px; color: #424245; }
  button { font: inherit; font-weight: 600; font-size: 14px; color: #fff; background: #1d1d1f; border: 0; border-radius: 999px; padding: 10px 20px; cursor: pointer; }
  @media (prefers-color-scheme: dark) {
    body { background: #000; color: #f5f5f7; } main { background: #1c1c1e; border-color: rgba(255,255,255,.12); }
    p { color: #c7c7cc; } button { background: #f5f5f7; color: #1d1d1f; }
  }
</style>
</head>
<body>
<main>
  <p class="k">${esc(SITE_NAME)}</p>
  <h1>Follow ${esc(who)}</h1>
  <p>Confirming: we will email you ${esc(when)}, at most once a day.</p>
  <form id="confirm" method="post" action="/api/auth/email/callback">
    <input type="hidden" name="token" value="${esc(o.token)}">
    <input type="hidden" name="next" value="${esc(o.next)}">
    <button type="submit">Confirm and follow</button>
  </form>
</main>
<script>document.getElementById("confirm").submit();</script>
</body>
</html>`;
}
