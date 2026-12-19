"use client";

import { useEffect } from "react";
import { trackEvent } from "@/lib/analytics";
import type { EmbedKind } from "@/lib/embed";

/**
 * Every link in an embed opens in a new tab, so a reader on the
 * publisher's page stays on it, and nothing navigates inside the iframe.
 * Set at click time, in the capture phase: Next's <Link> leaves a click to
 * the browser when its anchor has a `target` other than `_self`, and plain
 * anchors follow `target` anyway, so the rows keep their shared components.
 *
 * A click on the "Source" link is counted (`embed_source_click`, the kind
 * only): it is the reader leaving the publisher's page for the full one.
 */
export function EmbedLinks({ kind }: { kind: EmbedKind }) {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!(a instanceof HTMLAnchorElement)) return;
      if (!a.target || a.target === "_self") a.target = "_blank";
      a.relList.add("noopener");
      if (a.dataset.embedSource != null) trackEvent("embed_source_click", { kind });
    };
    window.addEventListener("click", onClick, true);
    return () => window.removeEventListener("click", onClick, true);
  }, [kind]);
  return null;
}
