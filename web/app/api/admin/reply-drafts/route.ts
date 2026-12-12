import type { NextRequest } from "next/server";
import { isAdminEmail } from "@/lib/admin";
import { isSameOrigin } from "@/lib/auth";
import { json, sessionEmail } from "@/lib/auth-routes";
import { replyDrafts } from "@/lib/reply-drafts";
import { alertsSecret } from "@/lib/subscription-token";

export const dynamic = "force-dynamic";

/** The pasted text is read for names and symbols and dropped; this caps what is read. */
const MAX_TEXT = 2000;

/**
 * Reply drafts for the operator's X account (lib/reply-drafts.ts), for
 * `/admin` only: an ADMIN_EMAILS session, same origin, never cached. Nothing
 * is posted, stored or logged; the operator copies a draft and posts it.
 */
export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return json({ error: "Cross-site request refused." }, 403);
  const secret = alertsSecret();
  const email = secret ? sessionEmail(req, secret) : null;
  if (!isAdminEmail(email)) return json({ error: "Admins only." }, 403);
  let text = "";
  try {
    const body = (await req.json()) as { text?: unknown };
    text = typeof body.text === "string" ? body.text.slice(0, MAX_TEXT) : "";
  } catch {
    return json({ error: "Invalid JSON body." }, 400);
  }
  if (!text.trim()) return json({ error: "Paste a ticker, a member or a post." }, 400);
  try {
    return json(await replyDrafts(text));
  } catch {
    return json({ error: "The data could not be read." }, 503);
  }
}
