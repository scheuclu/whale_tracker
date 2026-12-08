"use client";

import { trackEvent, type EventProperties } from "@/lib/analytics";

/**
 * A plain link that records one Web Analytics event when it is followed
 * (primary click or middle click): for links a server component renders
 * whose use is worth counting, such as the landing page's calls to action.
 * The properties must never carry personal data.
 */
export function TrackedLink({
  event,
  props,
  onClick,
  onAuxClick,
  ...rest
}: { event: string; props?: EventProperties } & React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a
      {...rest}
      onClick={(e) => {
        trackEvent(event, props);
        onClick?.(e);
      }}
      onAuxClick={(e) => {
        if (e.button === 1) trackEvent(event, props);
        onAuxClick?.(e);
      }}
    />
  );
}
