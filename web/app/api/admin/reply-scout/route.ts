import type { NextRequest } from "next/server";
import { isAdminEmail } from "@/lib/admin";
import { isSameOrigin } from "@/lib/auth";
import { json, sessionEmail } from "@/lib/auth-routes";
import { addAccount, normUsername, removeAccount, setDismissed, updateAccounts } from "@/lib/reply-scout";
import { subscriptionBackend } from "@/lib/subscription-blob";
import { alertsSecret } from "@/lib/subscription-token";

export const dynamic = "force-dynamic";

/**
 * /admin's edits to the reply scout (lib/reply-scout.ts): add or remove an
 * account on the scout's list, dismiss or restore a suggestion. An
 * ADMIN_EMAILS session, same origin, never cached. The scout itself runs in
 * CI and posts nothing.
 *
 * Body: `{ action: "add" | "remove", username }` or
 * `{ action: "dismiss" | "restore", run, postId }`.
 */
export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return json({ error: "Cross-site request refused." }, 403);
  const secret = alertsSecret();
  const email = secret ? sessionEmail(req, secret) : null;
  if (!isAdminEmail(email)) return json({ error: "Admins only." }, 403);
  const backend = subscriptionBackend();
  if (!backend) return json({ error: "The store is not configured." }, 503);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid JSON body." }, 400);
  }
  const action = body.action;
  try {
    if (action === "add" || action === "remove") {
      const username = normUsername(typeof body.username === "string" ? body.username : "");
      if (!username) return json({ error: "That is not an X handle." }, 400);
      const store = await updateAccounts(backend, (s) =>
        action === "add" ? addAccount(s, username, new Date(), "admin", "Added by hand.") : removeAccount(s, username)
      );
      return json({ ok: true, accounts: store.accounts.length });
    }
    if (action === "dismiss" || action === "restore") {
      const run = typeof body.run === "string" ? body.run : "";
      const postId = typeof body.postId === "string" ? body.postId : "";
      const found = await setDismissed(backend, run, postId, action === "dismiss");
      return found ? json({ ok: true }) : json({ error: "No such suggestion." }, 404);
    }
    return json({ error: "Unknown action." }, 400);
  } catch {
    return json({ error: "The store could not be updated." }, 503);
  }
}
