"use client";

import { useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import type { ReplyDraftResult } from "@/lib/reply-drafts";
import { cn } from "@/lib/utils";
import { Card } from "../charts";
import { BUTTON, BUTTON_PRIMARY, FIELD } from "../ui";

/**
 * /admin's reply drafts for the X account (lib/reply-drafts.ts): paste a
 * ticker, a member, or a post (its text and/or its link), get short replies
 * from the site's own figures, copy one or open it in X's compose box, and
 * post it yourself. Nothing is posted or stored; no analytics on /admin.
 */

const KIND: Record<string, string> = {
  activity: "Activity",
  latest: "Latest trade",
  insiders: "Insiders (Form 4)",
  timing: "Filing delay",
  track: "Track record",
  index: "Congress vs S&P 500",
};

export function ReplyDrafts() {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ReplyDraftResult | null>(null);
  const [copied, setCopied] = useState<number | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/reply-drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const body = (await res.json().catch(() => null)) as
        (ReplyDraftResult & { error?: string }) | null;
      if (!res.ok || !body || body.error)
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      setResult(body);
      setCopied(null);
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  async function copy(i: number, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(i);
    } catch {
      setCopied(null);
    }
  }

  return (
    <div className="space-y-4" data-reply-drafts>
      <form onSubmit={submit} className="space-y-2">
        <label
          htmlFor="reply-input"
          className="block text-[13px] text-muted-foreground"
        >
          A ticker (<code>$NVDA</code>), a member (<code>Pelosi</code>), or a
          post you want to answer: paste its text and its link.
        </label>
        <textarea
          id="reply-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={3}
          maxLength={2000}
          className={cn(FIELD, "min-h-[5.5rem] w-full resize-y py-2")}
          placeholder="https://x.com/someone/status/… Pelosi just loaded up on $NVDA again"
        />
        <button
          type="submit"
          className={BUTTON_PRIMARY}
          disabled={busy || !text.trim()}
        >
          {busy ? "Writing…" : "Draft replies"}
        </button>
      </form>

      {error ? <p className="text-[14px] text-foreground">{error}</p> : null}

      {result ? (
        <div className="space-y-3">
          <p className="text-[13px] text-muted-foreground" data-reply-found>
            {result.found.length
              ? `Found ${result.found.join(", ")}.`
              : "No ticker or member found in it; a general draft instead."}
            {result.postId
              ? " Each “Reply on X” answers the post you linked."
              : " Paste the post’s link too to reply to it directly."}
          </p>
          {result.drafts.length === 0 ? (
            <p className="text-[14px] text-foreground">
              Nothing to say about it from the data yet.
            </p>
          ) : (
            result.drafts.map((d, i) => (
              // Card takes no data attributes: the wrapper carries the draft's kind.
              <div key={i} data-reply-draft={d.kind}>
                <Card className="space-y-3">
                  <p className="text-[12px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
                    {d.subject} · {KIND[d.kind] ?? d.kind}
                  </p>
                  <p className="whitespace-pre-wrap break-words text-[15px] leading-snug text-foreground">
                    {d.text}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className={BUTTON}
                      onClick={() => copy(i, d.text)}
                    >
                      {copied === i ? (
                        <Check aria-hidden className="size-4" />
                      ) : (
                        <Copy aria-hidden className="size-4" />
                      )}
                      {copied === i ? "Copied" : "Copy"}
                    </button>
                    <a
                      href={d.intent}
                      target="_blank"
                      rel="noreferrer"
                      className={BUTTON}
                    >
                      <ExternalLink aria-hidden className="size-4" />
                      {result.postId ? "Reply on X" : "Post on X"}
                    </a>
                    <span className="tabular ml-auto text-[12px] text-muted-foreground">
                      {d.length}/280
                    </span>
                  </div>
                </Card>
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
