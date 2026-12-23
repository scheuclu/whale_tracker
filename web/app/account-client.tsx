"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, LogOut, Mail, Trash2, UserRound, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { trackEvent } from "@/lib/analytics";
import { BUTTON, BUTTON_PRIMARY, FIELD, FOCUS_RING } from "./ui";
import { Card } from "./charts";
import { ICON_BUTTON } from "./nav";
import { useAccount } from "./watchlist-client";
import {
  changeFollows,
  deleteAccount,
  saveAccountSettings,
  signInHref,
  signOut,
  type Account,
} from "./account-store";

/**
 * Masthead account control: a person icon to /signin when signed out, the
 * account's initial to the dashboard (/account) when signed in. Rendered after hydration
 * only (pages are CDN-cached and identical for everyone); until then it holds
 * its place so the toolbar does not shift.
 */
export function HeaderAccountButton() {
  const account = useAccount();

  if (account.status === "signed_in") {
    const initial = account.account.email.charAt(0).toUpperCase();
    return (
      <a
        href="/account"
        className={ICON_BUTTON}
        aria-label={`Your account (${account.account.email})`}
        title={account.account.email}
        onClick={() => trackEvent("header_account_click", { signed_in: true })}
      >
        <span className="flex size-6.5 items-center justify-center rounded-full bg-primary text-[12px] font-semibold text-primary-foreground">
          {initial}
        </span>
      </a>
    );
  }
  // `next` is added only as the link is used. Written into the page, it gave a
  // crawler that runs scripts a new sign-in URL to queue on every page.
  const addReturnPath = (e: React.SyntheticEvent<HTMLAnchorElement>) => {
    e.currentTarget.href = signInHref();
  };
  return (
    <a
      href="/signin"
      className={cn(ICON_BUTTON, account.status === "loading" && "opacity-0")}
      aria-label="Sign in"
      title="Sign in"
      // Pointer down comes before a middle click or "open in new tab"; click covers the keyboard.
      onPointerDown={addReturnPath}
      onClick={(e) => {
        addReturnPath(e);
        trackEvent("header_account_click", { signed_in: false });
      }}
    >
      <UserRound className="size-4" aria-hidden />
    </a>
  );
}

const ERRORS: Record<string, string> = {
  expired: "That sign-in has expired. Please try again.",
  cancelled: "Google sign-in was cancelled.",
  failed: "Sign-in did not complete. Please try again.",
  unavailable: "Sign-in is not configured on this deployment.",
  google_unavailable: "Google sign-in is not configured on this deployment. Use the email link instead.",
};

/** The `/signin` form: Google, or a link by email. */
export function SignInPanel({
  next,
  error,
  googleEnabled,
  emailEnabled,
}: {
  next: string;
  error: string | null;
  googleEnabled: boolean;
  emailEnabled: boolean;
}) {
  const account = useAccount();
  const [email, setEmail] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "err"; text: string } | null>(
    error ? { tone: "err", text: ERRORS[error] ?? ERRORS.failed } : null
  );
  const [sentTo, setSentTo] = useState<string | null>(null);

  if (account.status === "signed_in") {
    return (
      <Card className="space-y-4">
        <p className="text-[15px] text-foreground">
          You are signed in as <strong className="font-semibold">{account.account.email}</strong>.
        </p>
        <div className="flex flex-wrap gap-2">
          <a href={next} className={BUTTON_PRIMARY}>
            Continue
          </a>
          <a href="/account" className={BUTTON}>
            Your dashboard
          </a>
        </div>
      </Card>
    );
  }

  const sendLink = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    setNotice(null);
    trackEvent("sign_in_start", { method: "email" });
    try {
      const res = await fetch("/api/auth/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, next }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.ok) {
        setSentTo(email.trim());
      } else {
        setNotice({ tone: "err", text: data.error ?? "Could not send the sign-in email." });
      }
    } catch {
      setNotice({ tone: "err", text: "Network error while sending the sign-in email." });
    } finally {
      setSending(false);
    }
  };

  if (sentTo) {
    return (
      <Card className="space-y-3">
        <p className="flex items-center gap-2 text-[17px] font-semibold tracking-[-0.015em] text-foreground">
          <Mail className="size-4.5" aria-hidden />
          Check your inbox
        </p>
        <p className="text-[14px] leading-relaxed text-ink-2">
          We sent a sign-in link to <strong className="font-semibold text-foreground">{sentTo}</strong>. It expires
          in 15 minutes. Open it on any device; you will be signed in there.
        </p>
        <button type="button" onClick={() => setSentTo(null)} className={cn(BUTTON, "h-8 text-[12.5px]")}>
          Use a different address
        </button>
      </Card>
    );
  }

  return (
    <Card className="space-y-5">
      {notice ? (
        <p role="status" className="rounded-[14px] bg-fill/65 px-3.5 py-2.5 text-[13.5px] font-medium text-foreground">
          {notice.text}
        </p>
      ) : null}

      {googleEnabled ? (
        <a
          href={`/api/auth/google${next !== "/account" ? `?next=${encodeURIComponent(next)}` : ""}`}
          onClick={() => trackEvent("sign_in_start", { method: "google" })}
          className={cn(BUTTON, "h-11 w-full text-[15px]")}
        >
          <GoogleG />
          Continue with Google
        </a>
      ) : null}

      {googleEnabled && emailEnabled ? (
        <div className="flex items-center gap-3 text-[12px] uppercase tracking-[0.06em] text-muted-foreground">
          <span className="h-px flex-1 bg-border" />
          or
          <span className="h-px flex-1 bg-border" />
        </div>
      ) : null}

      {emailEnabled ? (
        <form onSubmit={sendLink} className="space-y-3">
          <label className="block pl-1 text-[13px] font-medium text-muted-foreground">
            Email address
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className={cn(FIELD, "mt-1.5 h-11 text-[15px]")}
            />
          </label>
          <button type="submit" disabled={sending} className={cn(BUTTON_PRIMARY, "h-11 w-full text-[15px]")}>
            <Mail className="size-4" aria-hidden />
            {sending ? "Sending…" : "Email me a sign-in link"}
          </button>
        </form>
      ) : null}

      {!googleEnabled && !emailEnabled ? (
        <p className="text-[14px] text-ink-2">Sign-in is not configured on this deployment.</p>
      ) : null}

      <p className="border-t border-border/70 pt-4 text-[12.5px] leading-relaxed text-muted-foreground">
        No password. Your account is your email address: we keep what you follow and email you a daily digest
        when it files new trades (at most one a day; turn it off anytime). See{" "}
        <a href="/privacy" className="ink-link">
          privacy
        </a>
        .
      </p>
    </Card>
  );
}

/** Google's "G", in its own colours as its branding guidelines require. */
function GoogleG() {
  return (
    <svg viewBox="0 0 48 48" className="size-4.5" aria-hidden>
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

/**
 * The dashboard's settings card: who is signed in, the email settings (saved
 * as they change), sign out and delete. The page renders it with the account
 * it read on the server; once the browser has loaded its own copy (which
 * every save updates) that copy is shown.
 */
export function AccountSettings({ initial }: { initial: Account }) {
  const account = useAccount();
  return <SignedInPanel account={account.status === "signed_in" ? account.account : initial} />;
}

/**
 * Re-renders the server-drawn dashboard when the account's follows change
 * under it: a follow carried over from before sign-in, another tab, a Follow
 * button in the popover.
 */
export function DashboardSync({ follows }: { follows: string }) {
  const account = useAccount();
  const router = useRouter();
  const current =
    account.status === "signed_in"
      ? [...account.account.members, ...account.account.tickers, ...(account.account.insiders ?? [])].join(",")
      : null;
  useEffect(() => {
    if (current !== null && current !== follows) router.refresh();
  }, [current, follows, router]);
  return null;
}

/** An unfollow control on a dashboard card. */
export function UnfollowButton({ kind, id, label }: { kind: "member" | "ticker" | "insider"; id: string; label: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const ok = await changeFollows({
          remove: kind === "member" ? { members: [id] } : kind === "ticker" ? { tickers: [id] } : { insiders: [id] },
        });
        trackEvent("watchlist_toggle", { kind, id, followed: false, from: "dashboard", ok });
        setBusy(false);
      }}
      aria-label={`Unfollow ${label}`}
      title={`Unfollow ${label}`}
      className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-fill hover:text-foreground disabled:opacity-50"
    >
      <X className="size-3.5" aria-hidden />
    </button>
  );
}

/** One email setting: its name, what it sends, and an iOS-style switch (a checkbox underneath). */
function SettingRow({
  title,
  children,
  checked,
  disabled,
  dimmed,
  onChange,
}: {
  title: string;
  children: React.ReactNode;
  checked: boolean;
  disabled: boolean;
  dimmed?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className={cn("flex cursor-pointer items-center justify-between gap-5 py-3.5", dimmed && "opacity-50")}>
      <span className="min-w-0">
        <span className="block text-[15px] font-semibold text-foreground">{title}</span>
        <span className="mt-0.5 block text-[13px] leading-snug text-muted-foreground">{children}</span>
      </span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className={cn(
          "relative h-[28px] w-[46px] shrink-0 cursor-pointer appearance-none rounded-full bg-foreground/[0.16] transition-colors duration-(--dur) checked:bg-primary",
          "before:absolute before:left-[2px] before:top-[2px] before:size-[24px] before:rounded-full before:bg-white before:shadow-[0_1px_3px_rgba(0,0,0,0.25)] before:transition-transform before:duration-(--dur) checked:before:translate-x-[18px] dark:checked:before:bg-black",
          FOCUS_RING
        )}
      />
    </label>
  );
}

function SignedInPanel({ account }: { account: Account }) {
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const save = async (key: "emailAlerts" | "clusters" | "weeklyDigest" | "congressFeed", on: boolean) => {
    setSaving(true);
    setNotice(null);
    const ok = await saveAccountSettings({ [key]: on });
    setSaving(false);
    setNotice(ok ? "Saved." : "Could not save that change. Please try again.");
    trackEvent(key === "emailAlerts" ? "email_alerts_toggle" : "account_setting_toggle", {
      setting: key,
      on,
      from: "dashboard",
      ok,
    });
  };

  const onDelete = async () => {
    setSaving(true);
    const ok = await deleteAccount();
    setSaving(false);
    if (ok) window.location.assign("/");
    else setNotice("Could not delete the account. Please try again.");
  };

  const off = !account.emailAlerts;

  return (
    <div className="grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] lg:gap-5">
      <Card className="py-2 sm:py-2.5">
        <div className="divide-y divide-border/70">
          <SettingRow title="Daily email" checked={account.emailAlerts} disabled={saving} onChange={(on) => save("emailAlerts", on)}>
            New trades by anyone, or in any stock, you follow. At most one a day, and only when there is news.
          </SettingRow>
          <SettingRow
            title="Every congressional filing"
            checked={Boolean(account.congressFeed)}
            disabled={saving || off}
            dimmed={off}
            onChange={(on) => save("congressFeed", on)}
          >
            Adds every new stock trade a member of Congress discloses, whoever files it.
          </SettingRow>
          <SettingRow
            title="Cluster alerts"
            checked={account.clusters}
            disabled={saving || off}
            dimmed={off}
            onChange={(on) => save("clusters", on)}
          >
            Several members of Congress, or several insiders, trading the same stock the same way.
          </SettingRow>
          <SettingRow
            title="Weekly roundup"
            checked={account.weeklyDigest}
            disabled={saving || off}
            dimmed={off}
            onChange={(on) => save("weeklyDigest", on)}
          >
            A summary of the week&apos;s clusters.
          </SettingRow>
        </div>
        {notice ? (
          <p role="status" className="flex items-center gap-1.5 border-t border-border/70 py-3 text-[12.5px] text-muted-foreground">
            <Check className="size-3.5" aria-hidden />
            {notice}
          </p>
        ) : null}
      </Card>

      <Card className="space-y-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary text-[16px] font-semibold text-primary-foreground">
            {account.email.charAt(0).toUpperCase()}
          </span>
          <div className="min-w-0">
            <p className="truncate text-[15px] font-semibold text-foreground">{account.email}</p>
            <p className="text-[12.5px] text-muted-foreground">Your follows are kept on every device</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {confirmDelete ? (
            <>
              <span className="w-full text-[13px] text-ink-2">Delete the account and everything it follows?</span>
              <button type="button" disabled={saving} onClick={onDelete} className={BUTTON_PRIMARY}>
                Delete
              </button>
              <button type="button" onClick={() => setConfirmDelete(false)} className={BUTTON}>
                Keep it
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={async () => {
                  await signOut();
                  window.location.assign("/");
                }}
                className={BUTTON}
              >
                <LogOut className="size-3.5" aria-hidden />
                Sign out
              </button>
              <button type="button" onClick={() => setConfirmDelete(true)} className={cn(BUTTON, "text-ink-2")}>
                <Trash2 className="size-3.5" aria-hidden />
                Delete account
              </button>
            </>
          )}
        </div>
      </Card>
    </div>
  );
}

/**
 * The landing page's call to action: "Get free alerts" (to sign in, then the
 * dashboard) for a visitor, "Your dashboard" once signed in. Rendered in the
 * signed-out form on the server, like every account control (lib/auth.ts).
 */
export function AlertsCta({ from, className }: { from: string; className?: string }) {
  const account = useAccount();
  const signedIn = account.status === "signed_in";
  return (
    <a
      href={signedIn ? "/account" : "/signin?next=%2Faccount"}
      onClick={() => trackEvent(signedIn ? "dashboard_cta_click" : "sign_in_start", { from })}
      className={cn(BUTTON_PRIMARY, "h-11 px-6 text-[15px]", className)}
    >
      {signedIn ? <UserRound className="size-4" aria-hidden /> : <Mail className="size-4" aria-hidden />}
      {signedIn ? "Your dashboard" : "Get free alerts"}
    </a>
  );
}

/** The masthead's "Get alerts" capsule, beside the account icon, for a signed-out visitor on a wide screen. */
export function HeaderAlertsButton() {
  const account = useAccount();
  if (account.status !== "signed_out") return null;
  return (
    <a
      href="/signin?next=%2Faccount"
      onClick={() => trackEvent("sign_in_start", { from: "header_cta" })}
      className={cn(BUTTON_PRIMARY, "hidden h-8 px-3.5 text-[13px] lg:inline-flex")}
    >
      Get alerts
    </a>
  );
}
