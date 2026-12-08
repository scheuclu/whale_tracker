import { isSameOrigin } from "@/lib/auth";
import { authBackend, json } from "@/lib/auth-routes";
import { resendConfigured, sendResendEmail } from "@/lib/email-digest";
import { requestEmailLink } from "@/lib/email-link";
import { followLabel } from "@/lib/follow-label";
import { parseFollowTarget } from "@/lib/notify";
import { normalizeEmail } from "@/lib/subscription-token";

/**
 * `POST /api/auth/email` `{ email, next?, follow? }` — emails a one-time
 * sign-in link. With `follow` (`{ kind, id }`, the "Email me" box on a
 * member, stock or insider page) the email is a confirmation instead, and
 * its link signs in with that follow and email alerts on (`lib/notify.ts`).
 *
 * Answers the same whether or not the address has an account. No record is
 * written until the link is opened; every link counts against the address's
 * and the site's daily limits first (`lib/email-limits.ts`), since each is a
 * mail the operator pays for and the form is open to scripts.
 */
export async function POST(req: Request) {
  if (!isSameOrigin(req)) return json({ error: "Cross-site request refused." }, 403);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid JSON body." }, 400);
  }
  if (!body || typeof body !== "object") return json({ error: "Invalid JSON body." }, 400);
  if (!normalizeEmail(body.email)) return json({ error: "Please enter a valid email address.", code: "invalid_email" }, 400);
  const follow = body.follow == null ? null : parseFollowTarget(body.follow);
  if (body.follow != null && !follow) return json({ error: "That is not something to follow.", code: "invalid_follow" }, 400);

  const auth = authBackend();
  if (!auth || !resendConfigured()) {
    return json({ error: "Email sign-in is not configured on this deployment.", code: "unavailable" }, 503);
  }

  const result = await requestEmailLink(
    { email: body.email, next: body.next, follow, origin: new URL(req.url).origin },
    {
      secret: auth.secret,
      backend: auth.backend,
      label: followLabel,
      send: (mail) => sendResendEmail(mail),
    }
  );
  return json(result.body, result.status);
}
