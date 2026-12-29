import { topicLabel } from "@/lib/contact";
import { contactBackend } from "@/lib/contact-blob";
import {
  ADMIN_PAGE_SIZE,
  listMessages,
  RETENTION_DAYS,
  SCAN_LIMIT,
  type AdminMessage,
  type MessageFilter,
} from "@/lib/contact-store";
import { plural } from "@/lib/site";
import { cn } from "@/lib/utils";
import { Card, SectionTitle } from "../charts";
import { Quiet } from "../page-header";
import { BUTTON, BUTTON_PRIMARY, FIELD, FOCUS_RING, SEGMENT_TRACK, segmentClass, StatusNote, Tag } from "../ui";
import { deleteContactMessage, setContactHandled } from "./actions";

/**
 * The contact inbox on /admin: what readers sent through /contact, newest
 * first, with the triage (`handled_at`). Rendered only inside the admin
 * gate. Neither the IP hash nor a blob URL is in what `listMessages`
 * returns, so neither can reach the browser.
 *
 * Its state is the URL (`?inbox=open|handled|all`, `?q=`), every control is
 * a link or a plain form, and no analytics event fires here: every row is
 * an address (which is why the filter is not the tracked `Segmented`).
 */

function when(d: Date): string {
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function replyHref(m: AdminMessage): string {
  const subject = `Re: your message to FatCat Watch (${topicLabel(m.topic).toLowerCase()})`;
  return `mailto:${encodeURIComponent(m.email).replace(/%40/g, "@")}?subject=${encodeURIComponent(subject)}`;
}

function inboxHref(filter: MessageFilter, query: string): string {
  const sp = new URLSearchParams({ inbox: filter });
  if (query) sp.set("q", query);
  return `/admin?${sp}#inbox`;
}

function MessageItem({ m }: { m: AdminMessage }) {
  const handled = m.handledAt !== null;
  return (
    <li data-contact-message={m.id} className="space-y-2 rounded-[10px] px-2 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px]">
        <Tag variant="outline">{topicLabel(m.topic)}</Tag>
        <span className="min-w-0 break-all text-[15px] font-semibold text-foreground">
          {m.name ? `${m.name} · ` : null}
          {m.email}
        </span>
        <time dateTime={m.createdAt.toISOString()} className="tabular text-muted-foreground">
          {when(m.createdAt)}
        </time>
        {handled ? (
          <StatusNote tone="ok" className="text-ink-2">
            Handled {when(m.handledAt!)}
          </StatusNote>
        ) : (
          <StatusNote tone="attention" className="text-ink-2">
            Open
          </StatusNote>
        )}
      </div>
      <p className="max-w-[80ch] whitespace-pre-wrap break-words text-[14px] leading-relaxed text-foreground">{m.message}</p>
      <div className="flex flex-wrap items-start gap-2">
        <a href={replyHref(m)} className={BUTTON}>
          Reply
        </a>
        {/* Forms, so triage works before hydration and without JS. */}
        <form action={setContactHandled.bind(null, m.id, !handled)}>
          <button type="submit" className={handled ? BUTTON : BUTTON_PRIMARY}>
            {handled ? "Reopen" : "Mark handled"}
          </button>
        </form>
        {/* Two steps without a script: the real button is inside the disclosure. */}
        <details className="group">
          <summary className={cn(BUTTON, "cursor-pointer list-none [&::-webkit-details-marker]:hidden")}>Delete…</summary>
          <form action={deleteContactMessage.bind(null, m.id)} className="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
            <span>Gone for good, with no copy kept.</span>
            <button type="submit" className={BUTTON}>
              Delete this message
            </button>
          </form>
        </details>
      </div>
    </li>
  );
}

export async function ContactInbox({ filter, query }: { filter: MessageFilter; query: string }) {
  const title = <SectionTitle right={<span>newest first</span>}>Contact messages</SectionTitle>;
  const backend = contactBackend();
  if (!backend) {
    return (
      <section id="inbox" className="scroll-mt-24">
        {title}
        <Quiet>No Blob store is connected to this deployment, so /contact is closed and there is nothing to read.</Quiet>
      </section>
    );
  }

  let data: Awaited<ReturnType<typeof listMessages>>;
  try {
    data = await listMessages(backend, { filter, query });
  } catch (err) {
    console.error("[admin] could not list contact messages", err);
    return (
      <section id="inbox" className="scroll-mt-24">
        {title}
        <StatusNote tone="error" as="p" className="text-[14px] text-foreground">
          Contact messages could not be loaded from the Blob store. Check the function logs.
        </StatusNote>
      </section>
    );
  }

  const tabs: { key: MessageFilter; label: string }[] = [
    { key: "open", label: `Open · ${data.open}` },
    { key: "handled", label: `Handled · ${data.handled}` },
    { key: "all", label: `All · ${data.open + data.handled}` },
  ];

  return (
    <section id="inbox" className="scroll-mt-24 space-y-3" data-contact-inbox>
      {title}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav aria-label="Message state" className={SEGMENT_TRACK}>
          {tabs.map((t) => (
            <a key={t.key} href={inboxHref(t.key, query)} aria-current={filter === t.key ? "page" : undefined} className={segmentClass(filter === t.key)}>
              {t.label}
            </a>
          ))}
        </nav>
        {/* A GET form: the search is in the URL, survives a reload, needs no JS. */}
        <form method="get" action="/admin#inbox" role="search" className="flex w-full gap-2 sm:w-auto">
          <input type="hidden" name="inbox" value={filter} />
          <label htmlFor="admin-q" className="sr-only">
            Search messages by email
          </label>
          <input id="admin-q" type="search" name="q" defaultValue={query} placeholder="Search by email" className={cn(FIELD, FOCUS_RING, "sm:w-64")} />
          <button type="submit" className={BUTTON}>
            Search
          </button>
        </form>
      </div>
      <p className="text-[13px] text-muted-foreground">
        {data.matched === 0
          ? "No messages match."
          : data.matched > ADMIN_PAGE_SIZE
            ? `Newest ${ADMIN_PAGE_SIZE} of ${data.matched} matching messages.`
            : `${plural(data.matched, "matching message")}.`}{" "}
        A handled message is deleted {RETENTION_DAYS} days after it was handled, when this page is next opened
        {data.purged ? ` (${plural(data.purged, "message")} just now)` : ""}.
        {data.truncated ? ` Only the newest ${SCAN_LIMIT} were read; ${data.truncated} older are not shown.` : null}
        {query ? (
          <>
            {" "}
            <a href={inboxHref(filter, "")} className="underline underline-offset-2 hover:text-foreground">
              Clear search
            </a>
          </>
        ) : null}
      </p>
      {data.unreadable ? (
        <StatusNote tone="error" as="p" className="text-[14px] text-foreground">
          {plural(data.unreadable, "stored file")} could not be read as a message.
        </StatusNote>
      ) : null}
      {data.rows.length ? (
        <Card className="p-0 sm:p-0">
          <ul className="inset-rows px-2 py-1.5 [--sep-inset:0.5rem] sm:px-3">
            {data.rows.map((m) => (
              <MessageItem key={m.id} m={m} />
            ))}
          </ul>
        </Card>
      ) : (
        <Quiet>{filter === "open" && !query ? "Nothing open. Every message has been handled." : "Nothing here."}</Quiet>
      )}
    </section>
  );
}
