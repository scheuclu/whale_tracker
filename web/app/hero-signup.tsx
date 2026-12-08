"use client";

import { useState } from "react";
import { ArrowRight, Check, MailCheck } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import { CONGRESS_FEED } from "@/lib/notify";
import { cn } from "@/lib/utils";
import { saveAccountSettings } from "./account-store";
import { useEmailMe } from "./notify-me";
import { BUTTON_PRIMARY, FIELD } from "./ui";
import { useAccount } from "./watchlist-client";

/**
 * The front page's alert sign-up: an address, and nothing else. It is the
 * "Email me" box of `app/notify-me.tsx` asking for the Congress feed
 * (`feed:congress`, lib/notify.ts) instead of one follow: the same
 * `POST /api/auth/email`, the same double opt-in (a signed link, a confirm
 * page that posts itself, so a mail scanner subscribes nobody), the same
 * per-address and daily limits. Confirming switches on every new
 * congressional filing and the cluster alerts in the daily digest.
 *
 * Rendered on the server for everyone, since the page is CDN-cached and
 * never reads the session; a signed-in reader gets a one-click switch
 * instead, or a line saying it is already on. No address reaches
 * analytics: the events carry the outcome only.
 */
export function HeroSignup({ className }: { className?: string }) {
  const account = useAccount();
  const { email, setEmail, sending, sentTo, error, submit } = useEmailMe(CONGRESS_FEED, "home_hero");

  if (account.status === "signed_in") return <SignedIn on={Boolean(account.account.congressFeed && account.account.emailAlerts)} className={className} />;

  if (sentTo) {
    return (
      <div role="status" data-hero-signup="sent" className={cn("flex items-start gap-3 text-left", className)}>
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-fill text-foreground" aria-hidden>
          <MailCheck className="size-[18px]" strokeWidth={2.1} />
        </span>
        <p className="text-[15px] leading-snug text-ink-2">
          <span className="block font-semibold text-foreground">Check your inbox</span>
          We sent a link to <span className="font-medium text-foreground">{sentTo}</span>. Open it within an hour to
          confirm; nothing is sent until you do.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={submit} data-hero-signup="form" className={cn("w-full max-w-[30rem]", className)} aria-label="Get alerts by email">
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
          className={cn(FIELD, "h-11 min-w-0 flex-1 rounded-full px-4 text-[15px]")}
        />
        <button type="submit" disabled={sending} className={cn(BUTTON_PRIMARY, "h-11 px-5 text-[15px]")}>
          {sending ? "Sending…" : "Get alerts"}
        </button>
      </div>
      {error ? (
        <p className="mt-2 text-[13px] leading-snug text-foreground" role="alert">
          {error}
        </p>
      ) : (
        <p className="mt-2.5 text-[12.5px] leading-snug text-muted-foreground">
          We email a link to confirm first. At most one email a day, only when something was filed; unsubscribe in
          one click.{" "}
          <a href="/privacy#account" className="underline decoration-border-strong underline-offset-[3px] hover:text-foreground">
            Privacy
          </a>
        </p>
      )}
    </form>
  );
}

/** Signed in: the same alerts in one click, or a note that they are on. */
function SignedIn({ on, className }: { on: boolean; className?: string }) {
  const [state, setState] = useState<"idle" | "saving" | "error">("idle");
  if (on) {
    return (
      <p data-hero-signup="on" className={cn("flex items-center gap-2 text-[15px] text-ink-2", className)}>
        <Check className="size-4 shrink-0 text-foreground" strokeWidth={2.4} aria-hidden />
        You get every congressional filing by email.
        <a href="/account" className="inline-flex items-center gap-1 font-medium text-foreground hover:underline">
          Settings <ArrowRight className="size-3.5" aria-hidden />
        </a>
      </p>
    );
  }
  return (
    <div data-hero-signup="account" className={className}>
      <button
        type="button"
        disabled={state === "saving"}
        onClick={async () => {
          setState("saving");
          const ok = await saveAccountSettings({ congressFeed: true, clusters: true, emailAlerts: true });
          setState(ok ? "idle" : "error");
          trackEvent("notify_me_submit", { kind: CONGRESS_FEED.kind, id: CONGRESS_FEED.id, outcome: ok ? "saved" : "error", from: "home_hero" });
        }}
        className={cn(BUTTON_PRIMARY, "h-11 px-5 text-[15px]")}
      >
        {state === "saving" ? "Saving…" : "Email me every congressional filing"}
      </button>
      <p className="mt-2.5 text-[12.5px] text-muted-foreground" role={state === "error" ? "alert" : undefined}>
        {state === "error" ? "Could not save that. Please try again." : "Added to your daily digest, with the cluster alerts."}
      </p>
    </div>
  );
}
