"use client";

import { useState } from "react";
import { Bell, MailCheck } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import type { FollowKind } from "@/lib/notify";
import type { WatchKind } from "@/lib/watchlist";
import { cn } from "@/lib/utils";
import { BUTTON_PRIMARY, FIELD } from "./ui";
import { useAccount } from "./watchlist-client";

const COPY: Record<WatchKind, (label: string) => { title: string; body: string }> = {
  member: (l) => ({
    title: `Email me when ${l} trades`,
    body: `One email on any day ${l} discloses new trades.`,
  }),
  ticker: (l) => ({
    title: `Email me when ${l} is traded`,
    body: `One email on any day a member of Congress or a company insider discloses a trade in ${l}.`,
  }),
  insider: (l) => ({
    title: `Email me when ${l} trades`,
    body: `One email on any day ${l} files new insider trades.`,
  }),
};

/**
 * "Email me" on a member, stock or insider page: the first alert without an
 * account step. The address gets a confirmation link (`POST /api/auth/email`
 * with `follow`); opening it creates or signs in the account with this
 * follow and email alerts on (`lib/notify.ts`). Nothing is stored until then.
 *
 * Signed in, it is not shown: the Follow button does the same in one click.
 * It renders on the server for everyone (pages are CDN-cached and never read
 * the session), so the common, signed-out case has no layout shift. No
 * address ever reaches analytics: the event carries the kind and the page's
 * public id only.
 */
/**
 * The box's form state and its one request, shared by every "Email me":
 * this box, the front page's (`app/hero-signup.tsx`) and the track-record
 * rows (`app/home-track-actions.tsx`). `POST /api/auth/email` with the
 * follow; the event carries the kind, the public id and the outcome (plus
 * where the box sits, when it is not an entity page's own), never the
 * address.
 */
export function useEmailMe(follow: { kind: FollowKind; id: string }, from?: string) {
  const [email, setEmail] = useState("");
  const [sending, setSending] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    setError(null);
    let outcome = "error";
    try {
      const res = await fetch("/api/auth/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, next: window.location.pathname, follow: { kind: follow.kind, id: follow.id } }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      if (res.ok) {
        outcome = "sent";
        setSentTo(email.trim());
      } else {
        outcome = data.code ?? `http_${res.status}`;
        setError(data.error ?? "Could not send the email. Please try again.");
      }
    } catch {
      outcome = "network";
      setError("Network error. Please try again.");
    } finally {
      setSending(false);
      trackEvent("notify_me_submit", { kind: follow.kind, id: follow.id, outcome, ...(from ? { from } : {}) });
    }
  };

  return { email, setEmail, sending, sentTo, error, submit };
}

export function NotifyMe({ kind, id, label, className }: { kind: WatchKind; id: string; label: string; className?: string }) {
  const account = useAccount();
  const { email, setEmail, sending, sentTo, error, submit } = useEmailMe({ kind, id });

  if (account.status === "signed_in") return null;
  const copy = COPY[kind](label);

  return (
    <section
      aria-label={copy.title}
      data-notify-me={kind}
      className={cn(
        "flex flex-col gap-4 rounded-[22px] bg-card p-4 shadow-2xs ring-1 ring-border sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:p-5",
        className
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-fill text-foreground" aria-hidden>
          {sentTo ? <MailCheck className="size-4" strokeWidth={2.2} /> : <Bell className="size-4" strokeWidth={2.2} />}
        </span>
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold leading-snug tracking-[-0.015em] text-foreground">
            {sentTo ? "Check your inbox" : copy.title}
          </h2>
          <p className="mt-0.5 text-[13px] leading-snug text-muted-foreground" role={sentTo ? "status" : undefined}>
            {sentTo ? (
              <>
                We sent a link to <span className="font-medium text-foreground">{sentTo}</span>. Open it within an hour to
                confirm; nothing is sent until you do.
              </>
            ) : (
              copy.body
            )}
          </p>
        </div>
      </div>

      {sentTo ? null : (
        <form onSubmit={submit} className="w-full shrink-0 sm:w-[min(24rem,48%)]">
          <div className="flex gap-2">
            <input
              type="email"
              required
              autoComplete="email"
              inputMode="email"
              aria-label="Email address"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={cn(FIELD, "h-9 flex-1 rounded-full px-4")}
            />
            <button type="submit" disabled={sending} className={cn(BUTTON_PRIMARY, "h-9 px-4 text-[13px]")}>
              {sending ? "Sending…" : "Email me"}
            </button>
          </div>
          {error ? (
            <p className="mt-2 text-[12px] leading-snug text-foreground" role="alert">
              {error}
            </p>
          ) : (
            <p className="mt-2 text-[11.5px] leading-snug text-muted-foreground">
              We email a link to confirm first. Free, no password; unsubscribe in one click.{" "}
              <a href="/privacy#account" className="underline decoration-border-strong underline-offset-[3px] hover:text-foreground">
                Privacy
              </a>
            </p>
          )}
        </form>
      )}
    </section>
  );
}
