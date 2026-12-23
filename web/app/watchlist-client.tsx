"use client";

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Bell, Bookmark, Check, ExternalLink, Mail, Sparkles, Star, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { trackEvent } from "@/lib/analytics";
import { BUTTON, BUTTON_PRIMARY, FOCUS_RING } from "./ui";
import {
  EMPTY_WATCHLIST,
  serializeWatchParam,
  toggleWatchItem,
  watchlistFeedHref,
  type WatchKind,
  type WatchlistState,
} from "@/lib/watchlist";
import {
  WATCHLIST_EVENT,
  getAccountState,
  getServerAccountState,
  followAfterSignIn,
  pushWatchChange,
  readWatchlist,
  saveAccountSettings,
  startAccount,
  subscribeAccount,
  writeWatchlist,
  type AccountState,
} from "./account-store";
import { TelegramChannelLink } from "./telegram-channel-link";
import { telegramChannelUrl } from "@/lib/telegram-channel";

/** The signed-in account, or `loading` / `signed_out` (see `account-store.ts`). */
export function useAccount(): AccountState {
  const snapshot = useSyncExternalStore(subscribeAccount, getAccountState, getServerAccountState);
  useEffect(() => startAccount(), []);
  return snapshot;
}

/**
 * The reader's follows. Following needs an account, so signed out the list
 * reads as empty and `toggle` sends the reader to sign in, keeping the
 * follow to apply on return (`followAfterSignIn`).
 */
export function useWatchlist() {
  const account = useAccount();
  const [stored, setStored] = useState<WatchlistState>(EMPTY_WATCHLIST);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    setStored(readWatchlist());
    const sync = () => setStored(readWatchlist());
    window.addEventListener(WATCHLIST_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(WATCHLIST_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const signedIn = account.status === "signed_in";
  const state = signedIn ? stored : EMPTY_WATCHLIST;

  const toggle = useCallback((item: { kind: WatchKind; id: string; label?: string; from?: string }) => {
    const id = item.id.trim().toUpperCase();
    const ids = item.kind === "member" ? { members: [id] } : item.kind === "ticker" ? { tickers: [id] } : { insiders: [id] };
    // Loading means a session cookie is there and being checked: the change
    // is queued and sent once it is. Signed out, it waits for a sign-in.
    if (getAccountState().status === "signed_out") {
      followAfterSignIn(ids, `follow_${item.kind}`);
      return false;
    }
    const current = readWatchlist();
    const { next, followed } = toggleWatchItem(current, item);
    writeWatchlist(next);
    setStored(next);
    pushWatchChange(followed ? { add: ids } : { remove: ids });
    trackEvent("watchlist_toggle", {
      kind: item.kind,
      id,
      followed,
      total: next.members.length + next.tickers.length,
      ...(item.from ? { from: item.from } : {}),
    });
    return followed;
  }, []);

  const clear = useCallback(() => {
    if (getAccountState().status !== "signed_in") return;
    const current = readWatchlist();
    pushWatchChange({ remove: { members: current.members, tickers: current.tickers } });
    writeWatchlist(EMPTY_WATCHLIST);
    setStored(EMPTY_WATCHLIST);
    trackEvent("watchlist_clear");
  }, []);

  return { state, mounted, signedIn, toggle, clear };
}

/**
 * Tactile Apple capsule button (`★ Follow` / `✓ Following`) mounted on
 * MemberHero, SymbolHero, and Insider issuer headers.
 */
export function FollowButton({
  kind,
  id,
  label,
  from,
  className,
}: {
  kind: WatchKind;
  id: string;
  label?: string;
  /** Where the button sits, for the `watchlist_toggle` event. */
  from?: string;
  className?: string;
}) {
  const { state, mounted, toggle } = useWatchlist();
  const normId = id.trim().toUpperCase();
  const list = kind === "member" ? state.members : kind === "ticker" ? state.tickers : state.insiders;
  const isFollowed = mounted && list.includes(normId);

  return (
    <button
      type="button"
      data-follow-kind={kind}
      data-follow-id={normId}
      aria-pressed={isFollowed}
      onClick={() => toggle({ kind, id: normId, label, from })}
      className={cn(
        isFollowed ? BUTTON_PRIMARY : BUTTON,
        "h-8 px-3.5 text-[13px]",
        className
      )}
      title={
        isFollowed
          ? `Following ${label ?? normId} in your watchlist — click to unfollow`
          : `Follow ${label ?? normId} to filter your feed and alerts`
      }
    >
      {isFollowed ? (
        <>
          <Check className="size-3.5 shrink-0" strokeWidth={2.5} aria-hidden />
          <span>Following</span>
        </>
      ) : (
        <>
          <Star className="size-3.5 shrink-0" strokeWidth={2.2} aria-hidden />
          <span>Follow</span>
        </>
      )}
    </button>
  );
}

/**
 * Apple popover button (`Get Alerts`) for subscribing to a politician,
 * ticker, or high-signal cluster alerts via Watchlist, Telegram, or Markdown/Atom feed.
 */
export function GetAlertsPopover({
  subject,
  className,
}: {
  subject?: { kind: "member" | "ticker"; id: string; label: string };
  className?: string;
}) {
  const { state, mounted, toggle } = useWatchlist();
  const account = useAccount();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const normId = subject?.id.trim().toUpperCase();
  const isFollowed =
    mounted &&
    normId != null &&
    (subject?.kind === "member" ? state.members.includes(normId) : state.tickers.includes(normId));

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
    };
  }, [open]);

  const totalWatched = state.members.length + state.tickers.length;
  const feedUrl = watchlistFeedHref(state);
  const what = subject ? `${subject.label} or your watchlist` : "your watchlist";

  const turnOnEmails = async () => {
    setSaving(true);
    const ok = await saveAccountSettings({ emailAlerts: true });
    setSaving(false);
    trackEvent("email_alerts_toggle", { on: true, from: "alerts_popover", ok });
  };

  return (
    <div ref={wrapRef} className={cn("relative inline-flex", className)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) {
            trackEvent("alerts_popover_open", {
              subject_kind: subject?.kind ?? "global",
              subject_id: normId ?? "all",
            });
          }
        }}
        className={cn(BUTTON, "h-8 px-3.5 text-[13px]")}
      >
        <Bell className="size-3.5 shrink-0" strokeWidth={2.2} aria-hidden />
        <span>Alerts</span>
      </button>

      {open ? (
        <div
          ref={(el) => {
            if (!el) return;
            el.style.marginLeft = "0px";
            const rect = el.getBoundingClientRect();
            const pad = 16;
            const vw = window.innerWidth;
            if (rect.left < pad) {
              el.style.marginLeft = `${Math.round(pad - rect.left)}px`;
            } else if (rect.right > vw - pad) {
              el.style.marginLeft = `${Math.round(vw - pad - rect.right)}px`;
            }
          }}
          role="dialog"
          aria-label="Alert and watchlist options"
          className={cn(
            "absolute top-full z-50 mt-2.5 w-[min(22rem,calc(100vw-2rem))] rounded-[20px] border border-black/[0.08] bg-popover/95 p-4 text-left text-popover-foreground shadow-popover backdrop-blur-2xl dark:border-white/[0.12]",
            subject ? "left-1/2 -translate-x-1/2" : "right-0",
          )}
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                Watchlist &amp; Alerts
              </p>
              <p className="mt-0.5 text-[14px] font-semibold tracking-[-0.015em] text-foreground">
                {subject ? `Track ${subject.label}` : "Track politicians & stocks"}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close alerts menu"
              className="flex size-6 items-center justify-center rounded-full bg-fill text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>

          <div className="mt-3 space-y-2.5 text-[13px]">
            {account.status === "signed_out" ? (
              // Following needs an account: one invitation, which follows the
              // subject on the way back from signing in.
              <div className="rounded-[14px] bg-fill/65 p-3 ring-1 ring-black/[0.04] dark:ring-white/[0.07]">
                <p className="font-medium text-foreground">
                  {subject ? `Follow ${subject.label}` : "Follow members & tickers"}
                </p>
                <p className="mt-0.5 text-[12px] leading-snug text-muted-foreground">
                  Sign in to follow{subject ? ` ${subject.label}` : ""} and get one email a day when
                  anything you follow files new trades. Your follows are kept on your account, on every device.
                </p>
                <button
                  type="button"
                  onClick={() =>
                    followAfterSignIn(
                      subject && normId
                        ? subject.kind === "member"
                          ? { members: [normId] }
                          : { tickers: [normId] }
                        : {},
                      "alerts_popover"
                    )
                  }
                  className={cn(BUTTON_PRIMARY, "mt-2 h-8 px-3 text-[12px]")}
                >
                  <Mail className="size-3" aria-hidden />
                  {subject ? "Sign in & follow" : "Sign in"}
                </button>
              </div>
            ) : (
              <>
                {subject && normId ? (
                  <div className="rounded-[14px] bg-fill/65 p-3 ring-1 ring-black/[0.04] dark:ring-white/[0.07]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">
                        {isFollowed ? `Following ${subject.label}` : `Follow ${subject.label}`}
                      </span>
                      <button
                        type="button"
                        onClick={() => toggle({ kind: subject.kind, id: normId, label: subject.label })}
                        className={cn(isFollowed ? BUTTON : BUTTON_PRIMARY, "h-7 px-3 text-[12px]")}
                      >
                        {isFollowed ? "Unfollow" : "Follow"}
                      </button>
                    </div>
                    <p className="mt-1 text-[12px] leading-snug text-muted-foreground">
                      Adds {subject.label} to your Following feed and your daily digest.
                    </p>
                  </div>
                ) : null}

                {account.status === "signed_in" ? (
                  <div className="rounded-[14px] bg-fill/65 p-3 ring-1 ring-black/[0.04] dark:ring-white/[0.07]">
                    <p className="font-medium text-foreground">Daily email digest</p>
                    {account.account.emailAlerts ? (
                      <p className="mt-0.5 text-[12px] leading-snug text-muted-foreground">
                        On. At most one email a day to{" "}
                        <span className="font-medium text-foreground">{account.account.email}</span> when {what}{" "}
                        files new trades.
                      </p>
                    ) : (
                      <div className="mt-0.5 flex items-center justify-between gap-2">
                        <p className="text-[12px] leading-snug text-muted-foreground">
                          Off for {account.account.email}.
                        </p>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={turnOnEmails}
                          className={cn(BUTTON_PRIMARY, "h-7 shrink-0 px-3 text-[12px]")}
                        >
                          <Mail className="size-3" aria-hidden />
                          {saving ? "…" : "Turn on"}
                        </button>
                      </div>
                    )}
                  </div>
                ) : null}
              </>
            )}

            {telegramChannelUrl() ? (
              // The no-account way in: the public channel mirrors the alert log.
              <p className="flex items-center justify-between gap-3 px-1 text-[12px] leading-snug text-muted-foreground">
                <span>Every alert as it goes out, no account needed.</span>
                <TelegramChannelLink from="alerts_popover" variant="inline" className="shrink-0">
                  Telegram
                </TelegramChannelLink>
              </p>
            ) : null}

            <div className="flex items-center justify-between border-t border-border/60 pt-2.5 text-[12px]">
              {account.status === "signed_in" ? (
                <a
                  href="/account"
                  onClick={() => setOpen(false)}
                  className="font-semibold text-foreground underline decoration-border-strong underline-offset-[3px]"
                >
                  Your dashboard {totalWatched > 0 ? `(${totalWatched})` : ""}
                </a>
              ) : (
                <span />
              )}
              <a
                href={totalWatched > 0 ? feedUrl : "/alerts"}
                onClick={() => {
                  trackEvent("alerts_log_click", { from: normId ?? "global" });
                  setOpen(false);
                }}
                className="inline-flex items-center gap-1 font-medium text-ink-2 hover:text-foreground"
              >
                {totalWatched > 0 ? "Following feed →" : "Alert log"}
                {totalWatched === 0 ? <ExternalLink className="size-3" aria-hidden /> : null}
              </a>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Header Watchlist badge (`★ N`) shown in the masthead toolbar once the
 * visitor follows at least one politician or stock.
 */
export function HeaderWatchlistPill() {
  const { state, mounted } = useWatchlist();
  if (!mounted) return null;
  const count = state.members.length + state.tickers.length;
  if (count === 0) return null;

  const href = watchlistFeedHref(state);
  return (
    <a
      href={href}
      onClick={() => trackEvent("header_watchlist_click", { count })}
      className={cn(
        "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-fill/85 px-3 text-[12.5px] font-semibold text-foreground ring-1 ring-black/[0.05] transition-colors hover:bg-foreground/[0.1] dark:ring-white/[0.08]",
        FOCUS_RING
      )}
      title={`View feed for your ${count} followed item${count === 1 ? "" : "s"}`}
      aria-label={`Watchlist (${count} followed)`}
    >
      <Star className="size-3.5 fill-current" aria-hidden />
      <span className="tabular">{count}</span>
    </a>
  );
}

/**
 * Toolbar toggle on the homepage feed (`★ Following (N)`) + active watchlist
 * management banner when `?watch=...` is present in the URL.
 */
export function FeedWatchlistToggle({
  activeWatch,
  allHref,
}: {
  activeWatch?: { members: string[]; tickers: string[] };
  allHref: string;
}) {
  const { state, mounted } = useWatchlist();
  const isFiltered = Boolean(activeWatch && (activeWatch.members.length > 0 || activeWatch.tickers.length > 0));
  const localCount = mounted ? state.members.length + state.tickers.length : 0;

  if (!isFiltered && localCount === 0) {
    return null;
  }

  const targetHref = isFiltered ? allHref : watchlistFeedHref(state);
  const count = isFiltered
    ? (activeWatch?.members.length ?? 0) + (activeWatch?.tickers.length ?? 0)
    : localCount;

  return (
    <a
      href={targetHref}
      aria-current={isFiltered ? "page" : undefined}
      onClick={() =>
        trackEvent("feed_watchlist_filter", {
          active: !isFiltered,
          count,
        })
      }
      className={cn(
        isFiltered ? BUTTON_PRIMARY : BUTTON,
        "h-8 px-3.5 text-[13px]"
      )}
      title={isFiltered ? "Showing only your watchlist — click to show all trades" : "Filter feed to your followed politicians and tickers"}
    >
      <Star className={cn("size-3.5 shrink-0", isFiltered && "fill-current")} strokeWidth={2.2} aria-hidden />
      <span>Following</span>
      <span className="tabular opacity-80">({count})</span>
    </a>
  );
}

/**
 * Active watchlist banner shown above the feed when `?watch=...` is active,
 * allowing one-click removal of items or saving a shared watchlist URL to localStorage.
 */
export function ActiveWatchlistBanner({
  activeWatch,
  clearHref,
}: {
  activeWatch?: { members: string[]; tickers: string[] };
  clearHref: string;
}) {
  const { state, mounted, signedIn, toggle } = useWatchlist();
  if (!activeWatch || (activeWatch.members.length === 0 && activeWatch.tickers.length === 0)) {
    return null;
  }

  const tokens = [...activeWatch.members, ...activeWatch.tickers];
  const localParam = mounted ? serializeWatchParam(state) : "";
  const urlParam = serializeWatchParam(activeWatch);
  const isUnsavedShared = mounted && urlParam !== localParam;

  const saveSharedToLocal = () => {
    if (!signedIn) {
      followAfterSignIn({ members: activeWatch.members, tickers: activeWatch.tickers }, "shared_watchlist");
      return;
    }
    const mergedMembers = Array.from(new Set([...state.members, ...activeWatch.members]));
    const mergedTickers = Array.from(new Set([...state.tickers, ...activeWatch.tickers]));
    writeWatchlist({
      members: mergedMembers,
      tickers: mergedTickers,
      insiders: state.insiders,
      labels: state.labels,
    });
    pushWatchChange({ add: { members: activeWatch.members, tickers: activeWatch.tickers } });
    trackEvent("watchlist_import_shared", { count: tokens.length });
  };

  return (
    <div
      data-watchlist-banner
      className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[18px] bg-fill/65 px-4 py-3 text-[13px] ring-1 ring-black/[0.05] dark:ring-white/[0.08]"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 inline-flex items-center gap-1.5 font-semibold text-foreground">
          <Bookmark className="size-3.5" aria-hidden />
          Following filter:
        </span>
        {activeWatch.members.map((m) => (
          <a
            key={m}
            href={`/politicians`}
            onClick={(e) => {
              if (mounted && state.members.includes(m)) {
                e.preventDefault();
                toggle({ kind: "member", id: m });
              }
            }}
            className="inline-flex items-center gap-1 rounded-full bg-card px-2.5 py-0.5 text-[12px] font-medium text-foreground shadow-segment ring-1 ring-black/[0.05] dark:ring-white/[0.08]"
            title={mounted && state.labels[m] ? `${state.labels[m]} (${m})` : `Member ${m}`}
          >
            <span>{mounted && state.labels[m] ? state.labels[m] : m}</span>
          </a>
        ))}
        {activeWatch.tickers.map((t) => (
          <a
            key={t}
            href={`/tickers/${encodeURIComponent(t)}`}
            className="inline-flex items-center gap-1 rounded-full bg-card px-2.5 py-0.5 font-mono text-[12px] font-semibold text-foreground shadow-segment ring-1 ring-black/[0.05] dark:ring-white/[0.08]"
          >
            {t}
          </a>
        ))}
      </div>
      <div className="flex items-center gap-2">
        {isUnsavedShared ? (
          <button
            type="button"
            onClick={saveSharedToLocal}
            className={cn(BUTTON_PRIMARY, "h-7 px-3 text-[12px]")}
          >
            <Sparkles className="size-3" aria-hidden />
            Save to my watchlist
          </button>
        ) : null}
        <a
          href={clearHref}
          className="text-[12px] font-medium text-muted-foreground underline decoration-border-strong underline-offset-[3px] hover:text-foreground"
        >
          Show all trades
        </a>
      </div>
    </div>
  );
}
