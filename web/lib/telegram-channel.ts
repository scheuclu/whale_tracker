/**
 * The public Telegram channel that mirrors the alert log (the pipeline's
 * `telegram.public_channel`, src/whale/channel.py). The site links to it
 * only when `NEXT_PUBLIC_TELEGRAM_CHANNEL_URL` names one, so nothing points
 * at a channel that does not exist yet.
 *
 * The variable is read as a literal `process.env.NEXT_PUBLIC_…`, which Next
 * inlines at build time, so client components can call this too; changing
 * it takes a redeploy.
 */

// t.me/<username>: 5–32 letters, digits or underscores, starting with a letter.
const CHANNEL_RE = /^https:\/\/(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{4,31})\/?$/;

/** The channel's `https://t.me/<username>` link, or null when unset or not a t.me link. */
export function telegramChannelUrl(
  raw: string | undefined = process.env.NEXT_PUBLIC_TELEGRAM_CHANNEL_URL
): string | null {
  const m = CHANNEL_RE.exec(raw?.trim() ?? "");
  return m ? `https://t.me/${m[1]}` : null;
}
