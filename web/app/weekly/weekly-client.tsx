"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import { cn } from "@/lib/utils";
import { BUTTON } from "../ui";

/**
 * The weekly recap's two interactive bits. Both report to Vercel Web
 * Analytics through `trackEvent` with the week key only (no PII): whether
 * the quote gets copied is the measure of whether these pages are cited,
 * and how readers move between weeks says whether the archive is used.
 */

/**
 * "Copy quote": the summary sentence in quotation marks with the site and
 * the week's permanent URL, ready to paste into an article or a post.
 */
export function CopyQuote({ citation, week, className }: { citation: string; week: string; className?: string }) {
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
      await navigator.clipboard.writeText(citation);
      ok = true;
    } catch {
      ok = false;
    }
    if (!ok) {
      window.prompt("Copy this quote:", citation);
      return;
    }
    trackEvent("weekly_quote_copied", { week });
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2400);
  }

  return (
    <button type="button" onClick={copy} className={cn(BUTTON, className)} aria-live="polite">
      {copied ? <Check className="size-3.5 text-ok" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      {copied ? "Copied with link" : "Copy quote"}
    </button>
  );
}

/** A link to another week (or the archive), counted as `weekly_navigate`. */
export function WeekLink({
  href,
  from,
  to,
  via,
  className,
  children,
  ...rest
}: {
  href: string;
  /** The week the reader is on ("archive" on /weekly). */
  from: string;
  /** The week the link opens ("archive" for /weekly). */
  to: string;
  via: "previous" | "next" | "archive" | "latest" | "list";
  className?: string;
  children: React.ReactNode;
} & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "className" | "children">) {
  return (
    <Link
      href={href}
      className={className}
      onClick={() => trackEvent("weekly_navigate", { from, to, via })}
      {...rest}
    >
      {children}
    </Link>
  );
}
