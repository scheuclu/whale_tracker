/**
 * Which disclosures belong to a span of days: one definition for the weekly
 * recap (`/weekly`, one ISO week) and for the email digest's first send
 * (`lib/email-digest.ts`), so the page and the email cannot disagree about
 * what became public when. After its first send the digest goes by the
 * pipeline's own clock instead (what it found after the last digest's data,
 * `lastSentThrough`): filings reach the index days after the date on them,
 * and a window on that date missed those indexed after a digest went out.
 *
 * - A trade, congressional or Form 4, belongs to the day its filing is
 *   dated, not its trade date: a late filing carries an old trade, and it
 *   became public the day it was filed.
 * - A cluster alert belongs to the UTC day it was sent (`fired_at`).
 * - Of the alert log, both carry the two cluster kinds only; the per-filing
 *   kinds announce filings the lists already show.
 * - A Form 4 row whose as-filed value is implausible is left out of the
 *   lists (it is shown on the issuer's page, and worth nothing to any total).
 *
 * The SQL twins (`f.filing_date` and `substr(a.fired_at, 1, 10)` compared as
 * dates, in lib/weekly-queries.ts and `getAlerts`) read the same first ten
 * characters these functions do.
 */

export const CLUSTER_ALERT_KINDS = ["cluster", "insider_cluster"] as const;

/** The calendar day of a stored date or timestamp: its first ten characters. */
export function dayOf(stamp: string | null | undefined): string | null {
  return stamp ? stamp.slice(0, 10) : null;
}

/** Disclosed strictly after `sinceDate` (YYYY-MM-DD): the digest's window. */
export function filedAfter(stamp: string | null | undefined, sinceDate: string): boolean {
  const d = dayOf(stamp);
  return d != null && d > sinceDate;
}

/** Disclosed on a day from `from` to `to`, inclusive: the recap's week. */
export function filedWithin(stamp: string | null | undefined, from: string, to: string): boolean {
  const d = dayOf(stamp);
  return d != null && d >= from && d <= to;
}

export function isClusterAlert(a: { kind: string }): boolean {
  return (CLUSTER_ALERT_KINDS as readonly string[]).includes(a.kind);
}

/** A Form 4 row a list may show: not flagged implausible at ingest. */
export function isListedInsiderTrade(r: { implausible: number | null }): boolean {
  return r.implausible !== 1;
}
