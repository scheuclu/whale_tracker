import { isBioguideId, isInsiderCik, isWatchTicker, type WatchKind } from "./watchlist";

/**
 * "Email me" on an entity page: one follow, carried inside the emailed
 * sign-in link (the signed `login` token, `lib/auth.ts`), so opening the
 * link creates or signs in the account and applies the follow in one step,
 * on whichever device the email is opened. Nothing is stored before that.
 */

export type FollowTarget = { kind: WatchKind; id: string };

/**
 * How long an "Email me" confirmation link works. Longer than a plain
 * sign-in link's 15 minutes because the reader may read the email later
 * than they typed the address; still short, since opening it signs in.
 */
export const FOLLOW_LINK_TTL_SECONDS = 60 * 60;

/** A follow as the box sends it, `{ kind, id }`, validated; null otherwise. */
export function parseFollowTarget(raw: unknown): FollowTarget | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { kind, id } = raw as Record<string, unknown>;
  if (typeof id !== "string" || id.length > 32) return null;
  const upper = id.trim().toUpperCase();
  if (kind === "member" && isBioguideId(upper)) return { kind, id: upper };
  if (kind === "ticker" && isWatchTicker(upper)) return { kind, id: upper };
  if (kind === "insider" && isInsiderCik(id)) return { kind, id: id.trim() };
  return null;
}

/** `member:P000197`, the form the token carries. */
export function encodeFollow(t: FollowTarget): string {
  return `${t.kind}:${t.id}`;
}

export function decodeFollow(raw: unknown): FollowTarget | null {
  if (typeof raw !== "string") return null;
  const i = raw.indexOf(":");
  if (i < 0) return null;
  return parseFollowTarget({ kind: raw.slice(0, i), id: raw.slice(i + 1) });
}

/** "when Nancy Pelosi discloses new trades": what the emails will be about, for the box, the email and the confirm page. */
export function followWhen(kind: WatchKind, label: string): string {
  if (kind === "member") return `when ${label} discloses new trades`;
  if (kind === "ticker") return `when members of Congress or company insiders disclose trades in ${label}`;
  return `when ${label} files new insider trades`;
}

/** The follow as `signInAccount`'s and the watch route's `add` shape. */
export function followLists(t: FollowTarget | null): { members: string[]; tickers: string[]; insiders: string[] } {
  return {
    members: t?.kind === "member" ? [t.id] : [],
    tickers: t?.kind === "ticker" ? [t.id] : [],
    insiders: t?.kind === "insider" ? [t.id] : [],
  };
}
