"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import { cn } from "@/lib/utils";
import { BUTTON } from "../ui";

/**
 * "Copy citation" on the year report: the finding's statement in quotation
 * marks, then the report's title, the date of the data and the canonical
 * URL with the finding's anchor, ready to paste into an article. Counted as
 * `report_citation_copied` with the year and the finding's anchor only (no
 * PII): whether these get copied is the measure of whether the report is
 * cited, and which finding is the one reporters want.
 */
export function CopyCitation({
  text,
  year,
  finding,
  label = "Copy citation",
  className,
}: {
  text: string;
  year: number;
  /** The finding's anchor, or "summary" for the quote at the top. */
  finding: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  async function copy() {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
    trackEvent("report_citation_copied", { year, finding, via: ok ? "clipboard" : "prompt" });
    if (!ok) {
      window.prompt("Copy this citation:", text);
      return;
    }
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2400);
  }

  return (
    <button type="button" onClick={copy} className={cn(BUTTON, className)} aria-live="polite" data-copy-citation={finding}>
      {copied ? <Check className="size-3.5 text-ok" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      {copied ? "Copied with link" : label}
    </button>
  );
}
