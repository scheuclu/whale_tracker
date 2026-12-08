import { createHmac } from "node:crypto";
import type { SubscriptionBlobBackend } from "./subscription-store";
import { normalizeEmail } from "./subscription-token";

/**
 * The bound on emailed links (`POST /api/auth/email`: sign-in links and
 * "Email me" confirmations). Every one is a mail the operator pays for, and
 * the form sits on CDN-cached public pages, so anyone can script it: the
 * same-origin check stops a cross-site form, not a script. Server-only.
 *
 * One blob in the private store, `email-limits/today.json`:
 * `{ day, total, addresses: { <hash>: count } }` for the current UTC day.
 * - At most `PER_ADDRESS_DAILY` links to one address a day, so the form
 *   cannot be used to flood someone's inbox.
 * - At most `emailLinkDailyLimit()` links in all (`EMAIL_LINK_DAILY_LIMIT`,
 *   default 100), so the bill has a ceiling whatever a script does. Past it,
 *   sign-in by Google still works.
 *
 * An address is kept only as a keyed hash (its own label, so it is not the
 * account key) and only for the day: the first request of a new day
 * overwrites the record, and the daily digest cron deletes a stale one
 * (`pruneEmailLimits`). Read-modify-write under the blob's ETag, retried;
 * like the chat counters, only the very first write of the blob is
 * unguarded. A store that cannot be read refuses rather than sends.
 */

export const EMAIL_LIMITS_PATH = "email-limits/today.json";
export const PER_ADDRESS_DAILY = 3;
export const DEFAULT_EMAIL_LINK_DAILY_LIMIT = 100;
const ATTEMPTS = 8;
const KEY_RE = /^[0-9a-f]{32}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

type Env = Record<string, string | undefined>;

export function emailLinkDailyLimit(env: Env = process.env): number {
  const raw = env.EMAIL_LINK_DAILY_LIMIT?.trim();
  if (!raw) return DEFAULT_EMAIL_LINK_DAILY_LIMIT;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_EMAIL_LINK_DAILY_LIMIT;
}

/** The address's hash in the limits record: not the account key, and meaningless without the secret. */
export function emailLimitKey(email: string, secret: string): string {
  const norm = normalizeEmail(email);
  if (!norm) throw new Error("Invalid email");
  return createHmac("sha256", secret).update(`email-limit:v1:${norm}`).digest("hex").slice(0, 32);
}

type LimitsRecord = { v: 1; day: string; total: number; addresses: Record<string, number> };

function count(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

export function parseLimits(body: string | undefined, day: string): LimitsRecord {
  const fresh: LimitsRecord = { v: 1, day, total: 0, addresses: {} };
  if (!body) return fresh;
  try {
    const r = JSON.parse(body) as Record<string, unknown>;
    if (r.day !== day) return fresh;
    const addresses: Record<string, number> = {};
    if (r.addresses && typeof r.addresses === "object") {
      for (const [k, v] of Object.entries(r.addresses as Record<string, unknown>)) {
        if (KEY_RE.test(k)) addresses[k] = count(v);
      }
    }
    return { v: 1, day, total: count(r.total), addresses };
  } catch {
    return fresh;
  }
}

export type EmailReservation = { ok: true } | { ok: false; reason: "address" | "daily" };

/**
 * Counts one emailed link to `email` against today's limits, or says which
 * limit it would break. Call before sending; a failed send is still counted
 * (it is what a script hammering the form would cause too). Throws when the
 * store cannot be read or keeps colliding: the caller refuses to send.
 */
export async function reserveEmailLink(
  backend: SubscriptionBlobBackend,
  secret: string,
  email: string,
  now = new Date(),
  env: Env = process.env
): Promise<EmailReservation> {
  const key = emailLimitKey(email, secret);
  const day = now.toISOString().slice(0, 10);
  const dailyLimit = emailLinkDailyLimit(env);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const current = await backend.readByPath(EMAIL_LIMITS_PATH);
    const record = parseLimits(current?.body, day);
    if ((record.addresses[key] ?? 0) >= PER_ADDRESS_DAILY) return { ok: false, reason: "address" };
    if (record.total >= dailyLimit) return { ok: false, reason: "daily" };
    const next: LimitsRecord = {
      ...record,
      total: record.total + 1,
      addresses: { ...record.addresses, [key]: (record.addresses[key] ?? 0) + 1 },
    };
    if ((await backend.write(EMAIL_LIMITS_PATH, JSON.stringify(next), current?.etag)) === "ok") return { ok: true };
  }
  throw new Error("Email limits collided on update");
}

/** Deletes a limits record left from an earlier day, so no address hash outlives its day by long. */
export async function pruneEmailLimits(backend: SubscriptionBlobBackend, now = new Date()): Promise<boolean> {
  const current = await backend.readByPath(EMAIL_LIMITS_PATH);
  if (!current) return false;
  let day: unknown;
  try {
    day = (JSON.parse(current.body) as Record<string, unknown>).day;
  } catch {
    day = null;
  }
  if (typeof day === "string" && DAY_RE.test(day) && day >= now.toISOString().slice(0, 10)) return false;
  await backend.del(EMAIL_LIMITS_PATH);
  return true;
}
