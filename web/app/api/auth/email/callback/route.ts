import { confirmedEvent, linkOpenedEvent, trackServerEvent } from "@/lib/analytics-server";
import { isSameOrigin, NO_STORE, readLogin, safeNextPath } from "@/lib/auth";
import { authBackend, completeSignIn, signInError } from "@/lib/auth-routes";
import { followConfirmPage } from "@/lib/follow-confirm";
import { followLabel } from "@/lib/follow-label";

/**
 * `GET /api/auth/email/callback?token=…&next=…` — the link in the sign-in
 * email. The token is stateless and lives 15 minutes, so a mail scanner that
 * fetches the link first does not use it up for the reader.
 *
 * A token from an "Email me" box also carries its follow (signed, so the
 * link cannot be edited to follow something else). That one is confirmed by
 * a POST, not by the GET: the GET answers with a page that posts the token
 * back at once (`lib/follow-confirm.ts`), so a mail gateway's scan of the
 * link subscribes nobody.
 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const next = safeNextPath(searchParams.get("next"));
  const auth = authBackend();
  if (!auth) return signInError(req, "unavailable", next);

  const token = searchParams.get("token");
  const login = readLogin(token, auth.secret);
  if (!login) return signInError(req, "expired", next);
  if (!login.follow) return completeSignIn(req, login.email, "email", next);

  const label = await followLabel(login.follow).catch(() => null);
  return new Response(followConfirmPage({ token: token!, next, follow: login.follow, label }), {
    status: 200,
    headers: { ...NO_STORE, "Content-Type": "text/html; charset=utf-8" },
  });
}

/** The confirm page's form: signs in, applies the follow, switches email alerts on. */
export async function POST(req: Request) {
  if (!isSameOrigin(req)) return new Response("Cross-site request refused.", { status: 403, headers: NO_STORE });
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return signInError(req, "expired");
  }
  const next = safeNextPath(form.get("next"));
  const auth = authBackend();
  if (!auth) return signInError(req, "unavailable", next);

  const token = form.get("token");
  const login = readLogin(typeof token === "string" ? token : null, auth.secret);
  // Counted here, on the post a browser makes, not on the GET a mail scanner
  // makes too; and from the server, since the page lives for a moment only
  // (lib/analytics-server.ts). The token stays out of the event: it is in the
  // form body, and this URL carries no query.
  await trackServerEvent(...linkOpenedEvent(login?.follow ?? null, login !== null), req);
  if (!login) return signInError(req, "expired", next);
  const follow = login.follow;
  return completeSignIn(req, login.email, "email", next, follow, async (sub) => {
    if (follow) await trackServerEvent(...confirmedEvent(follow, sub), req);
  });
}
