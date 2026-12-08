"use client";

import { Send } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import { telegramChannelUrl } from "@/lib/telegram-channel";
import { cn } from "@/lib/utils";
import { BUTTON } from "./ui";

/**
 * "Get alerts on Telegram": the public channel that mirrors the alert log
 * (src/whale/channel.py). No account needed, which is the point. Renders
 * nothing unless `NEXT_PUBLIC_TELEGRAM_CHANNEL_URL` names a channel.
 *
 * `button` is a graphite capsule for a page header; `inline` a text link for
 * a list. Never blue: blue means "bought" (CLAUDE.md, Data-viz).
 */
export function TelegramChannelLink({
  from,
  variant = "button",
  className,
  children,
}: {
  /** Where the link sits, for the click event (no PII). */
  from: string;
  variant?: "button" | "inline";
  className?: string;
  children?: React.ReactNode;
}) {
  const href = telegramChannelUrl();
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-telegram-channel
      onClick={() => trackEvent("telegram_channel_click", { from })}
      className={cn(
        variant === "button"
          ? cn(BUTTON, "h-8 px-3.5 text-[13px]")
          : "inline-flex items-center gap-1 font-medium text-ink-2 hover:text-foreground",
        className
      )}
    >
      <Send className={variant === "button" ? "size-3.5 shrink-0" : "size-3 shrink-0"} strokeWidth={2.2} aria-hidden />
      <span>{children ?? "Get alerts on Telegram"}</span>
    </a>
  );
}
