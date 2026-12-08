import { cookies } from "next/headers";

import { isAdminEmail } from "@/lib/admin";
import { readSession, SESSION_COOKIE } from "@/lib/auth";
import { subscriptionBackend } from "@/lib/subscription-blob";
import { alertsSecret } from "@/lib/subscription-token";

/**
 * Who is asking for /admin: the one check the page and every admin server
 * action share. The reader sign-in proves an address (lib/auth.ts) and
 * `ADMIN_EMAILS` says which addresses are the operator's (lib/admin.ts);
 * without a secret or a store nobody is anybody.
 *
 * Reads the session cookie, so it may be called only from /admin and its
 * actions — never from a CDN-cached page (CLAUDE.md, Reader accounts).
 */
export type AdminGate =
  | { state: "unconfigured" }
  | { state: "signed_out" }
  | { state: "refused"; email: string }
  | { state: "admin"; email: string };

export async function adminGate(): Promise<AdminGate> {
  const secret = alertsSecret();
  if (!secret || !subscriptionBackend()) return { state: "unconfigured" };
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, secret);
  if (!session) return { state: "signed_out" };
  return isAdminEmail(session.email) ? { state: "admin", email: session.email } : { state: "refused", email: session.email };
}
