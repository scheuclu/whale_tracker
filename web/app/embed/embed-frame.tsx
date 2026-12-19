import type { EmbedKind } from "@/lib/embed";
import { absoluteUrl, SITE_NAME } from "@/lib/site";
import { BrandMark } from "../brand";
import { EmbedLinks } from "./embed-links";

/**
 * The one piece of chrome an embed has (app/embed/, lib/embed.ts): a title,
 * the content, and a footer whose "Source: FatCat Watch" link goes to the
 * full page on the public domain (absolute, so a preview deployment's
 * embed still credits production). It is exactly the iframe's height: the
 * title and the source line stay in view and only the content between
 * them scrolls, so the attribution shows whatever height the publisher
 * gives the frame. It draws its own hairline edge so it reads as one object
 * on a white article page and on a dark one.
 *
 * Nothing here reads a cookie or the reader's account: an embed is held on
 * the CDN and shown on other sites.
 */
export function EmbedFrame({
  kind,
  title,
  subtitle,
  lead,
  page,
  note,
  children,
}: {
  kind: EmbedKind;
  title: string;
  subtitle?: React.ReactNode;
  /** Beside the title: a member's portrait. */
  lead?: React.ReactNode;
  /** The full page this embed stands for: the "Source" link. */
  page: string;
  /** The footer's right-hand line: as-of date, the one caveat that must travel with it. */
  note?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div
      data-embed={kind}
      className="flex h-dvh flex-col overflow-hidden rounded-[14px] bg-card pb-3 pt-4 text-foreground ring-1 ring-inset ring-border sm:pt-5"
    >
      <EmbedLinks kind={kind} />
      <header className="flex shrink-0 items-center gap-3 px-4 sm:px-5">
        {lead}
        <div className="min-w-0">
          <h1 className="text-balance text-[17px] font-semibold leading-snug tracking-[-0.015em] sm:text-[19px]">{title}</h1>
          {subtitle ? <p className="mt-0.5 text-[13px] leading-snug text-muted-foreground">{subtitle}</p> : null}
        </div>
      </header>
      <div className="mt-3 min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-5">{children}</div>
      <footer className="mx-4 mt-2 flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border pt-2.5 text-[12px] text-muted-foreground sm:mx-5">
        <a
          href={absoluteUrl(page)}
          target="_blank"
          rel="noopener"
          data-embed-source=""
          className="inline-flex items-center gap-1.5 rounded-sm font-medium outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <BrandMark className="size-4" />
          <span>
            Source: <span className="font-semibold text-foreground underline decoration-border-strong underline-offset-[3px]">{SITE_NAME}</span>
          </span>
          <span aria-hidden>↗</span>
          <span className="sr-only"> (opens the full page in a new tab)</span>
        </a>
        {note ? <span className="text-right">{note}</span> : null}
      </footer>
    </div>
  );
}

/** What an embed shows when its data is not there (being computed, or a failed read). */
export function EmbedMessage({ children }: { children: React.ReactNode }) {
  return <p className="py-10 text-center text-[14px] leading-relaxed text-muted-foreground">{children}</p>;
}
