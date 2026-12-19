"use client";

import { useEffect, useRef, useState } from "react";
import { Check, CodeXml, ExternalLink, X } from "lucide-react";
import { trackEvent } from "@/lib/analytics";
import { embedSnippet, embedSrc, type AbsoluteEmbed, type EmbedTheme } from "@/lib/embed";
import { cn } from "@/lib/utils";
import { BUTTON, BUTTON_PRIMARY } from "./ui";

/**
 * "Embed": the code a blog, newsletter or newsroom pastes to show this view
 * in an iframe (lib/embed.ts). The snippet is the iframe plus a plain link
 * to the full page under it — that link is what a search engine credits to
 * the publisher's page; the "Source" link inside the frame is ours. Copying
 * is counted as `embed_copy` with the kind and the theme picked, nothing else.
 *
 * `embed` carries absolute URLs built on the server, so the snippet always
 * names the public domain, never a preview deployment.
 */

const THEMES: { key: EmbedTheme | "auto"; label: string; title: string }[] = [
  { key: "auto", label: "Auto", title: "Follows the reader's light or dark setting" },
  { key: "light", label: "Light", title: "Always light" },
  { key: "dark", label: "Dark", title: "Always dark" },
];

/** For a browser without the async clipboard (or an insecure origin): the old selection copy. */
function legacyCopy(el: HTMLTextAreaElement | null): boolean {
  if (!el) return false;
  el.focus();
  el.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  }
}

export function EmbedButton({ embed, what = "chart", className }: { embed: AbsoluteEmbed; what?: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState<EmbedTheme | "auto">("auto");
  const [copied, setCopied] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const codeRef = useRef<HTMLTextAreaElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const forced = theme === "auto" ? undefined : theme;
  const snippet = embedSnippet(embed, forced);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  async function copy() {
    let ok = false;
    try {
      await navigator.clipboard.writeText(snippet);
      ok = true;
    } catch {
      ok = legacyCopy(codeRef.current);
    }
    if (!ok) {
      // The code is selected in the box: the reader can copy it by hand.
      codeRef.current?.select();
      return;
    }
    trackEvent("embed_copy", { kind: embed.kind, theme });
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2400);
  }

  return (
    <div ref={wrapRef} className={cn("relative inline-flex", className)} data-embed-button={embed.kind}>
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) trackEvent("embed_open", { kind: embed.kind });
        }}
        className={cn(BUTTON, "h-8 px-3.5 text-[13px]")}
      >
        <CodeXml className="size-3.5 shrink-0" strokeWidth={2.2} aria-hidden />
        <span>Embed</span>
      </button>

      {open ? (
        <div
          ref={(el) => {
            // Keep the panel inside the viewport on a phone.
            if (!el) return;
            el.style.marginLeft = "0px";
            const rect = el.getBoundingClientRect();
            const pad = 16;
            if (rect.left < pad) el.style.marginLeft = `${Math.round(pad - rect.left)}px`;
            else if (rect.right > window.innerWidth - pad) el.style.marginLeft = `${Math.round(window.innerWidth - pad - rect.right)}px`;
          }}
          role="dialog"
          aria-label={`Embed this ${what}`}
          className="absolute left-1/2 top-full z-50 mt-2.5 w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 rounded-[20px] border border-black/[0.08] bg-popover/95 p-4 text-left text-popover-foreground shadow-popover backdrop-blur-2xl dark:border-white/[0.12]"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-[14px] font-semibold tracking-[-0.015em] text-foreground">Embed this {what}</p>
              <p className="mt-0.5 text-[12px] leading-snug text-muted-foreground">
                Paste this into your page&rsquo;s HTML. It stays up to date and links back to the full page. Free to
                use with the source link kept, as the{" "}
                <a href="/terms#using-the-data" className="underline underline-offset-2 hover:text-foreground">
                  terms
                </a>{" "}
                ask.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close"
              className="flex size-6 shrink-0 items-center justify-center rounded-full bg-fill text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>

          <div role="radiogroup" aria-label="Theme" className="mt-3 inline-flex rounded-control p-0.5 ring-1 ring-inset ring-border">
            {THEMES.map((t) => (
              <button
                key={t.key}
                type="button"
                role="radio"
                aria-checked={theme === t.key}
                title={t.title}
                onClick={() => {
                  setTheme(t.key);
                  setCopied(false);
                }}
                className={cn(
                  "rounded-chip px-2.5 py-1 text-[12px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  theme === t.key ? "bg-foreground text-background" : "text-ink-2 hover:bg-secondary hover:text-foreground"
                )}
              >
                {t.label}
              </button>
            ))}
          </div>

          <label className="sr-only" htmlFor={`embed-code-${embed.kind}`}>
            Embed code
          </label>
          <textarea
            id={`embed-code-${embed.kind}`}
            ref={codeRef}
            readOnly
            value={snippet}
            rows={5}
            spellCheck={false}
            onFocus={(e) => e.currentTarget.select()}
            className="mt-3 block w-full resize-none rounded-[12px] bg-fill/70 p-2.5 font-mono text-[11.5px] leading-snug text-foreground ring-1 ring-inset ring-border outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />

          <div className="mt-3 flex items-center justify-between gap-2">
            <a
              href={embedSrc(embed, forced)}
              target="_blank"
              rel="noopener"
              className="inline-flex items-center gap-1 rounded-sm text-[12px] text-muted-foreground underline decoration-border-strong underline-offset-[3px] hover:text-foreground"
            >
              Preview
              <ExternalLink className="size-3" aria-hidden />
            </a>
            <button type="button" onClick={copy} className={cn(BUTTON_PRIMARY, "h-8 px-3.5 text-[12.5px]")}>
              {copied ? <Check className="size-3.5" aria-hidden /> : <CodeXml className="size-3.5" aria-hidden />}
              {copied ? "Copied" : "Copy code"}
            </button>
          </div>
          <p role="status" aria-live="polite" className="sr-only">
            {copied ? "Embed code copied" : ""}
          </p>
        </div>
      ) : null}
    </div>
  );
}
