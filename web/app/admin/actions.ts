"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";

import { isSameOriginHeaders } from "@/lib/auth";
import { contactBackend } from "@/lib/contact-blob";
import { deleteMessage, setMessageHandled } from "@/lib/contact-store";
import { adminGate } from "./gate";

/**
 * The contact inbox's triage. Every action re-checks the caller: a server
 * action is its own POST entry point, and the page having rendered a button
 * proves nothing about who is calling. Same origin first (as the account
 * routes do, on top of Next's own Origin check for actions), then the same
 * gate the page uses: a session whose address is in `ADMIN_EMAILS`.
 */
async function requireAdminBackend() {
  const requestHeaders = await headers();
  if (!isSameOriginHeaders((name) => requestHeaders.get(name))) throw new Error("Cross-site request refused");
  if ((await adminGate()).state !== "admin") throw new Error("Unauthorized");
  const backend = contactBackend();
  if (!backend) throw new Error("No contact store is connected");
  return backend;
}

/** Mark a message dealt with, or reopen it. Bound to (id, handled) by the page. */
export async function setContactHandled(id: string, handled: boolean) {
  await setMessageHandled(await requireAdminBackend(), id, handled);
  revalidatePath("/admin");
}

/** Delete a message for good. Bound to its id by the page. */
export async function deleteContactMessage(id: string) {
  await deleteMessage(await requireAdminBackend(), id);
  revalidatePath("/admin");
}
