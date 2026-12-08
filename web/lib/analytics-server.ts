import { track } from "@vercel/analytics/server";
import type { FollowTarget } from "./notify";
import type { StoredSubscription } from "./subscription-store";

/**
 * Custom Web Analytics events sent by our server, for the steps a browser
 * cannot report: the "Email me" confirmation is a page that submits itself
 * and then redirects, so nothing on it lives long enough to send an event.
 * Server-only; never throws and never holds a request up for long.
 *
 * Sent only on the production deployment (`VERCEL_ENV`), to the request's
 * own origin (`/_vercel/insights/event`, where the browser script sends
 * too): the deployment URL the SDK would pick by default may sit behind
 * Vercel's deployment protection, and previews must not count. Only the
 * user-agent, the forwarded IP (for the same approximate location a page
 * view records) and nothing else go with it: never the cookie header, which
 * the SDK would otherwise forward and which holds the session.
 */

export type EventProps = Record<string, string | number | boolean | null>;
type Sink = (name: string, props: EventProps, headers: Record<string, string>) => Promise<void>;
type Env = Record<string, string | undefined>;

const TIMEOUT_MS = 2000;
let testSink: Sink | null = null;

/** Unit tests capture events here instead of sending them. */
export function setServerEventSink(sink: Sink | null): void {
  testSink = sink;
}

export function serverEventsEnabled(env: Env = process.env): boolean {
  return env.VERCEL_ENV === "production";
}

/** The headers sent with an event: what places it, nothing that identifies a session. */
export function eventHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["user-agent", "x-forwarded-for"]) {
    const v = req.headers.get(key);
    if (v) out[key] = v;
  }
  return out;
}

export async function trackServerEvent(name: string, props: EventProps, req: Request, env: Env = process.env): Promise<void> {
  const headers = eventHeaders(req);
  try {
    if (testSink) {
      await testSink(name, props, headers);
      return;
    }
    if (!serverEventsEnabled(env)) return;
    // Read synchronously at the start of `track`, so setting it just before
    // the call cannot race another request.
    process.env.VERCEL_WEB_ANALYTICS_ENDPOINT = new URL("/_vercel/insights/event", req.url).toString();
    await Promise.race([track(name, props, { headers }), new Promise((r) => setTimeout(r, TIMEOUT_MS))]);
  } catch {
    // Analytics must never cost a reader their confirmation.
  }
}

/**
 * `notify_me_link_opened`: a browser opened a confirmation link and its page
 * posted back (mail scanners fetch the link but never post). `valid: false`
 * is an expired or broken link, whose follow cannot be read.
 */
export function linkOpenedEvent(follow: FollowTarget | null, valid: boolean): [string, EventProps] {
  return ["notify_me_link_opened", { kind: follow?.kind ?? "unknown", valid }];
}

/** `notify_me_confirmed`: the follow is on the account; `account` says whether the box created it. */
export function confirmedEvent(follow: FollowTarget, sub: StoredSubscription): [string, EventProps] {
  const created = sub.origin?.via === "notify_me" && sub.createdAt === sub.updatedAt;
  return ["notify_me_confirmed", { kind: follow.kind, account: created ? "new" : "existing" }];
}
