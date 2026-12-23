"use client";

import React, { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Check } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import { cn } from "@/lib/utils";
import { saveAccountSettings } from "../account-store";
import { BUTTON, BUTTON_PRIMARY } from "../ui";
import { useAccount } from "../watchlist-client";

/**
 * The interactive parts of a new account's first screen (app/account/page.tsx).
 *
 * Follows are saved as they are tapped, but the page does not turn into the
 * dashboard under the reader's finger on the first one: it waits for the
 * finish button, so they can pick a few. A follow that arrives any other way
 * (made before sign-in, or in another tab) does open the dashboard at once.
 */
export function WelcomeFinish() {
  const account = useAccount();
  const router = useRouter();
  const [opening, start] = useTransition();
  const touched = useRef(false);
  const a = account.status === "signed_in" ? account.account : null;
  const total = a ? a.members.length + a.tickers.length + (a.insiders?.length ?? 0) : 0;
  const ready = total > 0 || Boolean(a?.congressFeed && a.emailAlerts);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if ((e.target as Element | null)?.closest?.("[data-welcome-pick]")) touched.current = true;
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  useEffect(() => {
    if (ready && !touched.current) router.refresh();
  }, [ready, router]);

  return (
    <div
      data-welcome-finish
      className={cn(
        "flex items-center justify-between gap-x-4 rounded-tile border border-black/[0.05] bg-card px-5 py-3 sm:py-4 shadow-card dark:border-white/[0.09] sm:px-6",
        ready && "sticky bottom-4 z-30"
      )}
    >
      <p role="status" className="text-[15px] text-ink-2">
        {total > 0 ? (
          <>
            <span className="font-semibold text-foreground">Following {total}.</span>{" "}
            <span className="max-sm:hidden">{total < 3 ? "Add a few more, or carry on." : "That’s a good start."}</span>
          </>
        ) : ready ? (
          <span className="font-semibold text-foreground">You get every congressional filing.</span>
        ) : (
          "Tap Follow on a few of these."
        )}
      </p>
      <button
        type="button"
        disabled={!ready || opening}
        onClick={() => {
          trackEvent("welcome_finish", { total, congress_feed: Boolean(a?.congressFeed) });
          window.scrollTo({ top: 0 });
          start(() => router.refresh());
        }}
        className={cn(BUTTON_PRIMARY, "h-11 px-5 text-[15px] disabled:opacity-40 sm:px-6")}
      >
        {opening ? "Opening…" : "See what they filed"}
        <ArrowRight className="size-4" aria-hidden />
      </button>
    </div>
  );
}

/** One click for a reader who would rather not choose: every congressional filing, in the daily email. */
export function EveryFilingButton() {
  const account = useAccount();
  const [state, setState] = useState<"idle" | "saving" | "error">("idle");
  const on = account.status === "signed_in" && Boolean(account.account.congressFeed && account.account.emailAlerts);
  return (
    <div className="flex shrink-0 flex-col items-start gap-1.5 sm:items-end">
      <button
        type="button"
        data-welcome-pick
        aria-pressed={on}
        disabled={state === "saving" || account.status !== "signed_in"}
        onClick={async () => {
          setState("saving");
          const ok = await saveAccountSettings(on ? { congressFeed: false } : { congressFeed: true, emailAlerts: true });
          setState(ok ? "idle" : "error");
          trackEvent("account_setting_toggle", { setting: "congressFeed", on: !on, from: "welcome", ok });
        }}
        className={cn(on ? BUTTON_PRIMARY : BUTTON, "h-10 px-5 text-[14px]")}
      >
        {on ? <Check className="size-4" strokeWidth={2.5} aria-hidden /> : null}
        {on ? "On" : "Email me everything"}
      </button>
      {state === "error" ? (
        <p role="alert" className="text-[12.5px] text-foreground">
          Could not save that. Please try again.
        </p>
      ) : null}
    </div>
  );
}
