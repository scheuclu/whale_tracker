import { safeNextPath, signLoginToken } from "./auth";
import { renderFollowConfirmEmail, renderSignInEmail } from "./email-digest";
import { reserveEmailLink } from "./email-limits";
import type { FollowTarget } from "./notify";
import type { SubscriptionBlobBackend } from "./subscription-store";
import { normalizeEmail } from "./subscription-token";

/**
 * `POST /api/auth/email` without the HTTP: one emailed link, either a plain
 * sign-in or an "Email me" confirmation carrying a follow. Server-only; the
 * route adds the same-origin check and the configuration check.
 *
 * Answers the same whether or not the address has an account, so the form
 * cannot be used to learn who reads the site. No account record is written
 * here: an address someone else typed in gets one email and nothing stored
 * but the day's count against it (`lib/email-limits.ts`).
 */

type Env = Record<string, string | undefined>;
type Mail = { to: string; subject: string; html: string; text: string };

export type EmailLinkDeps = {
  secret: string;
  backend: SubscriptionBlobBackend;
  send: (mail: Mail) => Promise<{ ok: boolean }>;
  /** The name to put in the email for a follow, from the database; null when there is no such page. */
  label: (follow: FollowTarget) => Promise<string | null>;
  now?: Date;
  env?: Env;
};

export type EmailLinkRequest = {
  email: unknown;
  next?: unknown;
  /** Already validated (`parseFollowTarget`); null for a plain sign-in. */
  follow: FollowTarget | null;
  /** The origin the reader asked from: the link opens there, so a preview signs in on the preview. */
  origin: string;
};

export type EmailLinkResult = { status: number; body: { status?: "sent"; error?: string; code?: string } };

export async function requestEmailLink(req: EmailLinkRequest, deps: EmailLinkDeps): Promise<EmailLinkResult> {
  const email = normalizeEmail(req.email);
  if (!email) return { status: 400, body: { error: "Please enter a valid email address.", code: "invalid_email" } };

  let label: string | null = null;
  if (req.follow) {
    label = await deps.label(req.follow);
    if (!label) return { status: 404, body: { error: "There is nothing to follow at this address.", code: "unknown_follow" } };
  }

  let reserved;
  try {
    reserved = await reserveEmailLink(deps.backend, deps.secret, email, deps.now, deps.env);
  } catch {
    return { status: 503, body: { error: "Could not send an email right now. Please try again shortly.", code: "unavailable" } };
  }
  if (!reserved.ok) {
    return reserved.reason === "address"
      ? {
          status: 429,
          body: {
            error: "We have already sent several links to this address today. Check your inbox and spam folder, or try again tomorrow.",
            code: "address_limit",
          },
        }
      : {
          status: 429,
          body: {
            error: "We have sent as many emails as we can today. Please try again tomorrow, or sign in with Google.",
            code: "daily_limit",
          },
        };
  }

  const nowSeconds = Math.floor((deps.now ?? new Date()).getTime() / 1000);
  const url = new URL("/api/auth/email/callback", req.origin);
  url.searchParams.set("token", signLoginToken(email, deps.secret, nowSeconds, req.follow));
  const next = safeNextPath(req.next);
  if (next !== "/account") url.searchParams.set("next", next);

  const mail = req.follow && label ? renderFollowConfirmEmail(url.toString(), req.follow, label) : renderSignInEmail(url.toString());
  const sent = await deps.send({ to: email, subject: mail.subject, html: mail.html, text: mail.text });
  if (!sent.ok) {
    return { status: 502, body: { error: "Could not send the email right now. Please try again shortly.", code: "send_failed" } };
  }
  return { status: 200, body: { status: "sent" } };
}
