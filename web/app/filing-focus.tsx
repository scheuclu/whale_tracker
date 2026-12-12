"use client";

import { useEffect, useRef, useState } from "react";
import { trackEvent } from "@/lib/analytics";
import { FILING_ANCHOR_PREFIX } from "@/lib/format";

/** An EDGAR accession number: what a Form 4 row's `data-filing` holds. */
const ACCESSION_RE = /^\d{10}-\d{2}-\d{6}$/;

function linkedFiling(): string | null {
  let hash = window.location.hash.slice(1);
  try {
    hash = decodeURIComponent(hash);
  } catch {
    // A malformed escape is not a filing link.
  }
  return hash.startsWith(FILING_ANCHOR_PREFIX) ? hash.slice(FILING_ANCHOR_PREFIX.length) : null;
}

/**
 * Makes one filing addressable inside a trade list: `#filing-<id>` (a House
 * or Senate document id, or a Form 4 accession number; `filingHref` in
 * lib/format.ts) marks every row of that filing and brings the first into
 * view. It is how a post on X lands on the filing it describes and not at the
 * top of a member's or a stock's page.
 *
 * A fragment, not a query parameter: the page is the same page, so the CDN
 * key, the canonical URL and the server render are untouched. A list is
 * ordered by trade date, so one filing's rows need not be adjacent; each is
 * marked. The first row of a filing also carries the fragment as its `id`,
 * so without JavaScript the browser still scrolls there and `:target` marks
 * that row.
 *
 * The lists show the newest rows only (300 on a member page, 200 on a stock
 * page). A filing whose rows are all older than that is not in the list:
 * nothing is marked, and a Form 4 link falls back to the section named by
 * `fallbackId`.
 */
export function FilingFocus({
  page,
  fallbackId,
  children,
}: {
  /** Which page the list is on, for the analytics event only. */
  page: "member" | "ticker" | "insider";
  /** Where a Form 4 link goes when its filing is not among the rows shown. */
  fallbackId?: string;
  children: React.ReactNode;
}) {
  const scope = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(0);

  useEffect(() => {
    const apply = () => {
      const root = scope.current;
      if (!root) return;
      for (const el of root.querySelectorAll("[data-filing-focus]")) el.removeAttribute("data-filing-focus");
      const id = linkedFiling();
      if (!id) return setCount(0);
      const rows = root.querySelectorAll<HTMLElement>(`[data-filing="${CSS.escape(id)}"]`);
      for (const el of rows) el.setAttribute("data-filing-focus", "");
      setCount(rows.length);
      const form4 = ACCESSION_RE.test(id);
      if (rows.length) {
        rows[0].scrollIntoView({ block: "center" });
        trackEvent("filing_link_open", { page, source: form4 ? "form4" : "congress", rows: rows.length });
      } else if (fallbackId && form4 && !document.querySelector(`[data-filing="${CSS.escape(id)}"]`)) {
        document.getElementById(fallbackId)?.scrollIntoView();
        trackEvent("filing_link_open", { page, source: "form4", rows: 0 });
      }
    };
    apply();
    window.addEventListener("hashchange", apply);
    return () => window.removeEventListener("hashchange", apply);
  }, [page, fallbackId]);

  return (
    <div ref={scope}>
      {count ? (
        <p role="status" className="mb-3 pl-1 text-[13px] font-medium text-foreground">
          Highlighted: the {count === 1 ? "trade" : `${count} trades`} from the filing you followed a link to.
        </p>
      ) : null}
      {children}
    </div>
  );
}
