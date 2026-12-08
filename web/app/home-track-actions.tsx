"use client";

import { useEffect, useRef, useState } from "react";
import { Bell, MailCheck, X } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import { cn } from "@/lib/utils";
import { useEmailMe } from "./notify-me";
import { BUTTON, BUTTON_PRIMARY, FIELD } from "./ui";
import { FollowButton, useAccount } from "./watchlist-client";

/**
 * A track-record row's way to an alert, so the ranking leads somewhere:
 * signed in, the ordinary Follow button; signed out, "Email me", which opens
 * the "Email me" box (`app/notify-me.tsx`, the same request and double
 * opt-in) for that member in a small panel under the button. Rendered on
 * the server as "Email me" for everyone (the page is CDN-cached and never
 * reads the session) and swapped in the browser for a signed-in reader.
 *
 * Events: `home_ranking_follow` when a reader acts on a row (`via` says
 * how), and the box's own `notify_me_submit` with `from: home_ranking`.
 * The member's public id and rank only; never an address.
 */
export function RankFollow({ bioguideId, name, rank }: { bioguideId: string; name: string; rank: number }) {
  const account = useAccount();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  if (account.status === "signed_in") {
    return (
      <span onClickCapture={() => trackEvent("home_ranking_follow", { rank, via: "account" })}>
        <FollowButton kind="member" id={bioguideId} label={name} className="h-7.5 px-3 text-[12.5px]" />
      </span>
    );
  }

  return (
    <div ref={box} className="relative" data-rank-follow={bioguideId}>
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Email me when ${name} trades`}
        onClick={() => {
          setOpen((v) => !v);
          if (!open) trackEvent("home_ranking_follow", { rank, via: "email_open" });
        }}
        className={cn(BUTTON, "h-7.5 gap-1 px-3 text-[12.5px]")}
      >
        <Bell className="size-3.5 shrink-0" strokeWidth={2.2} aria-hidden />
        <span>Email me</span>
      </button>
      {open ? <EmailPanel bioguideId={bioguideId} name={name} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

function EmailPanel({ bioguideId, name, onClose }: { bioguideId: string; name: string; onClose: () => void }) {
  const { email, setEmail, sending, sentTo, error, submit } = useEmailMe({ kind: "member", id: bioguideId }, "home_ranking");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  return (
    <div
      role="dialog"
      aria-label={`Email me when ${name} trades`}
      className="absolute right-0 top-full z-30 mt-2 w-[min(19rem,calc(100vw-2.5rem))] rounded-[18px] bg-[var(--card-solid)] p-3.5 text-left shadow-[0_12px_32px_rgba(0,0,0,0.16)] ring-1 ring-border"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="text-[13.5px] font-semibold leading-snug text-foreground">
          {sentTo ? "Check your inbox" : `Email me when ${name} trades`}
        </p>
        <button type="button" onClick={onClose} aria-label="Close" className="-m-1 rounded-full p-1 text-muted-foreground hover:text-foreground">
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
      {sentTo ? (
        <p role="status" className="mt-1.5 flex items-start gap-2 text-[12.5px] leading-snug text-ink-2">
          <MailCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>
            We sent a link to <span className="font-medium text-foreground">{sentTo}</span>. Open it within an hour to
            confirm.
          </span>
        </p>
      ) : (
        <form onSubmit={submit} className="mt-2.5">
          <div className="flex gap-1.5">
            <input
              ref={input}
              type="email"
              required
              autoComplete="email"
              inputMode="email"
              aria-label="Email address"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={cn(FIELD, "h-8.5 min-w-0 flex-1 rounded-full px-3 text-[13px]")}
            />
            <button type="submit" disabled={sending} className={cn(BUTTON_PRIMARY, "h-8.5 px-3.5 text-[12.5px]")}>
              {sending ? "…" : "Email me"}
            </button>
          </div>
          <p className="mt-2 text-[11.5px] leading-snug text-muted-foreground" role={error ? "alert" : undefined}>
            {error ?? "One email on any day they disclose new trades. We email a link to confirm first."}
          </p>
        </form>
      )}
    </div>
  );
}
