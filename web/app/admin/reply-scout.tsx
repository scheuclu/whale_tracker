"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Copy, ExternalLink, X as XIcon } from "lucide-react";
import type { ScoutDraft, ScoutSuggestion, ScoutView } from "@/lib/reply-scout";
import { cn } from "@/lib/utils";
import { Card } from "../charts";
import { BUTTON, BUTTON_PRIMARY, FIELD } from "../ui";

/**
 * /admin's reply scout (lib/reply-scout.ts): the newest run's suggestions,
 * each a post worth answering with a reply written from the site's data,
 * and the accounts the scout checks on every run. The operator opens X's
 * compose box from here and posts by hand; nothing here posts. No analytics
 * on /admin.
 */

const KIND: Record<string, string> = {
  activity: "Activity",
  latest: "Latest trade",
  insiders: "Insiders (Form 4)",
  timing: "Filing delay",
  track: "Track record",
  index: "Congress vs S&P 500",
};

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

function when(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}, ${d
    .toISOString()
    .slice(11, 16)} UTC`;
}

function hoursBefore(post: string, run: string): string {
  const h = Math.round((Date.parse(run) - Date.parse(post)) / 3_600_000);
  return Number.isFinite(h) ? `posted ${h < 1 ? "under an hour" : `${h} h`} before the run` : "";
}

async function post(body: Record<string, unknown>): Promise<string | null> {
  try {
    const res = await fetch("/api/admin/reply-scout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    const b = (await res.json().catch(() => null)) as { error?: string } | null;
    return b?.error ?? `HTTP ${res.status}`;
  } catch {
    return "The request failed.";
  }
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={BUTTON}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? <Check aria-hidden className="size-4" /> : <Copy aria-hidden className="size-4" />}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function DraftActions({ d }: { d: ScoutDraft }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <CopyButton value={d.text} />
      <a href={d.intent} target="_blank" rel="noreferrer" className={BUTTON}>
        <ExternalLink aria-hidden className="size-4" />
        Reply on X
      </a>
      <span className="tabular ml-auto text-[12px] text-muted-foreground">{d.length}/280</span>
    </div>
  );
}

function SuggestionCard({
  s,
  runAt,
  onDismiss,
}: {
  s: ScoutSuggestion;
  runAt: string;
  onDismiss: () => void;
}) {
  const m = s.metrics;
  return (
    <div data-scout-suggestion={s.postId}>
      <Card className="space-y-3">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px] text-muted-foreground">
          <a
            href={`https://x.com/${s.author.username}`}
            target="_blank"
            rel="noreferrer"
            className="font-semibold text-foreground hover:underline"
          >
            @{s.author.username}
          </a>
          <span className="truncate">{s.author.name}</span>
          <span>· {compact(s.author.followers)} followers</span>
          <span>· {hoursBefore(s.postedAt, runAt)}</span>
        </div>
        <blockquote className="border-l-2 border-border pl-3 text-[14px] leading-snug text-muted-foreground">
          <p className="line-clamp-6 whitespace-pre-wrap break-words">{s.postText}</p>
          <p className="tabular mt-1.5 text-[12px]">
            {m.likes.toLocaleString()} likes · {m.reposts.toLocaleString()} reposts · {m.replies.toLocaleString()} replies
            {m.impressions != null ? ` · ${compact(m.impressions)} views` : ""} ·{" "}
            <a href={s.postUrl} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">
              open the post
            </a>
          </p>
        </blockquote>
        {s.why ? <p className="text-[13px] text-muted-foreground">{s.why}</p> : null}
        <div className="space-y-2 rounded-xl bg-fill/60 p-3">
          <p className="text-[12px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
            {s.reply.by === "claude" ? "Reply by Claude" : "Reply from the data"}
            {s.reply.subject ? ` · ${s.reply.subject}` : ""}
            {KIND[s.reply.kind] ? ` · ${KIND[s.reply.kind]}` : ""}
          </p>
          <p className="whitespace-pre-wrap break-words text-[15px] leading-snug text-foreground" data-scout-reply>
            {s.reply.text}
          </p>
          {s.note ? <p className="text-[12px] text-muted-foreground">{s.note}</p> : null}
          <DraftActions d={s.reply} />
        </div>
        <div className="flex flex-wrap items-start justify-between gap-2">
          {s.alternatives.length ? (
            <details className="min-w-0 flex-1 text-[14px]">
              <summary className="cursor-pointer text-[13px] text-muted-foreground">
                {s.alternatives.length} other {s.alternatives.length === 1 ? "draft" : "drafts"} from the data
              </summary>
              <div className="mt-2 space-y-3">
                {s.alternatives.map((d, i) => (
                  <div key={i} className="space-y-2 border-t border-border pt-2">
                    <p className="text-[12px] text-muted-foreground">
                      {d.subject} · {KIND[d.kind] ?? d.kind}
                    </p>
                    <p className="whitespace-pre-wrap break-words text-foreground">{d.text}</p>
                    <DraftActions d={d} />
                  </div>
                ))}
              </div>
            </details>
          ) : (
            <span />
          )}
          <button type="button" className={BUTTON} onClick={onDismiss}>
            <XIcon aria-hidden className="size-4" />
            Dismiss
          </button>
        </div>
      </Card>
    </div>
  );
}

export function ReplyScout({ view }: { view: ScoutView }) {
  const router = useRouter();
  const run = view.latest?.run ?? null;
  // The server's data, with this page's own edits on top until the refresh brings them back.
  const [dismissedHere, setDismissedHere] = useState<Record<string, boolean>>({});
  const [removedHere, setRemovedHere] = useState<Set<string>>(() => new Set());
  const isDismissed = (s: ScoutSuggestion) => dismissedHere[s.postId] ?? s.dismissed;
  const accounts = view.accounts.filter((a) => !removedHere.has(a.username.toLowerCase()));
  const [handle, setHandle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function dismiss(postId: string, on: boolean) {
    setDismissedHere((d) => ({ ...d, [postId]: on }));
    const err = await post({ action: on ? "dismiss" : "restore", run: view.latest?.pathname, postId });
    setError(err);
    if (!err) router.refresh();
  }

  async function editAccount(action: "add" | "remove", username: string) {
    setBusy(true);
    const err = await post({ action, username });
    setBusy(false);
    setError(err);
    if (err) return;
    if (action === "remove") setRemovedHere((r) => new Set(r).add(username.toLowerCase()));
    else {
      setHandle("");
      setRemovedHere((r) => {
        const next = new Set(r);
        next.delete(username.replace(/^@/, "").toLowerCase());
        return next;
      });
    }
    router.refresh();
  }

  const open = run?.suggestions.filter((s) => !isDismissed(s)) ?? [];
  const closed = run?.suggestions.filter(isDismissed) ?? [];

  return (
    <div className="space-y-5" data-reply-scout>
      {!run ? (
        <p className="text-[14px] text-muted-foreground">
          The scout has not run yet. It runs every other day in CI (the <code>reply-scout</code> workflow); start it by
          hand from GitHub Actions.
        </p>
      ) : (
        <div className="space-y-1 text-[13px] text-muted-foreground" data-scout-run>
          <p>
            Last run {when(run.at)}: {run.postsRead} posts read, {run.candidates} with something in the data,{" "}
            {run.suggestions.length} suggested · about ${run.estCostUsd.toFixed(2)} (X reads
            {run.model ? ` and ${run.model}` : ""}).
            {run.model ? "" : " No model key: the most engaged posts with their data drafts."}
          </p>
          {run.notes.map((n, i) => (
            <p key={i}>{n}</p>
          ))}
        </div>
      )}

      {error ? <p className="text-[14px] text-foreground">{error}</p> : null}

      {run && open.length === 0 ? (
        <p className="text-[14px] text-foreground">
          {run.suggestions.length ? "All of this run's suggestions are dismissed." : "Nothing worth a reply this run."}
        </p>
      ) : null}
      {run
        ? open.map((s) => <SuggestionCard key={s.postId} s={s} runAt={run.at} onDismiss={() => dismiss(s.postId, true)} />)
        : null}
      {closed.length ? (
        <details className="text-[14px]">
          <summary className="cursor-pointer text-[13px] text-muted-foreground">{closed.length} dismissed</summary>
          <ul className="mt-2 space-y-1">
            {closed.map((s) => (
              <li key={s.postId} className="flex items-center justify-between gap-3">
                <span className="truncate text-muted-foreground">
                  @{s.author.username}: {s.postText.slice(0, 80)}
                </span>
                <button type="button" className={BUTTON} onClick={() => dismiss(s.postId, false)}>
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <div className="space-y-2">
        <p className="text-[14px] font-semibold text-foreground">
          Accounts it checks every run{" "}
          <span className="font-normal text-muted-foreground">
            · {accounts.length} · it adds the ones Claude would follow; a removed one stays out
          </span>
        </p>
        {accounts.length ? (
          <Card className="p-0 sm:p-0">
            <ul className="inset-rows px-2 py-1.5 [--sep-inset:0.5rem] sm:px-3">
              {accounts.map((a) => (
                <li
                  key={a.username}
                  data-scout-account={a.username.toLowerCase()}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-[14px]"
                >
                  <a
                    href={`https://x.com/${a.username}`}
                    target="_blank"
                    rel="noreferrer"
                    className="font-semibold text-foreground hover:underline"
                  >
                    @{a.username}
                  </a>
                  <span className="text-muted-foreground">
                    {a.followers != null ? `${compact(a.followers)} followers` : "not seen yet"}
                    {" · "}
                    {a.addedBy === "admin" ? "added by you" : "added by the scout"} {when(a.addedAt).split(",")[0]}
                    {a.suggestions ? ` · ${a.suggestions} suggested` : ""}
                  </span>
                  <button
                    type="button"
                    className={cn(BUTTON, "ml-auto")}
                    disabled={busy}
                    onClick={() => editAccount("remove", a.username)}
                    aria-label={`Remove @${a.username}`}
                  >
                    Remove
                  </button>
                  {a.reason && a.addedBy === "scout" ? (
                    <span className="basis-full text-[13px] text-muted-foreground">{a.reason}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </Card>
        ) : (
          <p className="text-[14px] text-muted-foreground">None yet: the scout adds accounts as it finds them.</p>
        )}
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (handle.trim()) editAccount("add", handle);
          }}
        >
          <label htmlFor="scout-handle" className="sr-only">
            X handle to add
          </label>
          <input
            id="scout-handle"
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
            placeholder="@handle"
            maxLength={40}
            className={cn(FIELD, "w-48")}
          />
          <button type="submit" className={BUTTON_PRIMARY} disabled={busy || !handle.trim()}>
            Add account
          </button>
        </form>
      </div>
    </div>
  );
}
