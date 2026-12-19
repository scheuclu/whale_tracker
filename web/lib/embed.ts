import { memberHref } from "./format";
import { absoluteUrl, SITE_NAME } from "./site";

/**
 * Embeds: a few dashboard views served under `/embed/*` (app/embed/) for
 * other sites to put in an iframe, each with a visible "Source: FatCat
 * Watch" link to its full page.
 *
 * - Framing: `/embed/*` is the one path set any site may frame
 *   (lib/security-headers.ts, EMBED_SOURCE); every other path stays
 *   `frame-ancestors 'none'` + `X-Frame-Options: DENY`.
 * - Caching: an embed is a page like any other, so it gets the CDN header
 *   through PAGE_SOURCE (lib/cache-policy.ts). `?theme=` is part of the key.
 * - Never the session: an embed is held on the CDN and shown on other
 *   sites, so nothing under app/embed/ reads a cookie, and the site chrome
 *   that loads the reader's account (header, footer) is not rendered there
 *   (app/site-chrome.tsx).
 * - Search: `noindex`, with the full page as canonical, so an embed never
 *   competes with the page it shows.
 * - The backlink: a link inside an iframe belongs to the framed document
 *   (this site), so search engines count it as an internal link, not as the
 *   publisher linking here. The snippet the Embed button copies therefore
 *   carries a plain link to the full page under the iframe too
 *   (`embedSnippet`), and that one is the backlink.
 */

export type EmbedKind = "congress_index" | "member";

export const EMBED_THEMES = ["light", "dark"] as const;
export type EmbedTheme = (typeof EMBED_THEMES)[number];

/** `?theme=light|dark` forces the embed's scheme; anything else follows the reader's system setting. */
export function embedTheme(value: string | null | undefined): EmbedTheme | undefined {
  return EMBED_THEMES.find((t) => t === value);
}

/** The path set that is framable and renders without the site's header and footer. */
export function isEmbedPath(pathname: string | null | undefined): boolean {
  return pathname === "/embed" || (pathname ?? "").startsWith("/embed/");
}

/**
 * What one embed is: where it is served, the full page it stands for, and
 * how it is named in the snippet. Paths are site-relative; `absoluteEmbed`
 * turns them into the production URLs a snippet must carry.
 */
export type EmbedSpec = {
  kind: EmbedKind;
  /** The iframe's own path, under `/embed/`. */
  path: string;
  /** The full page: the embed's canonical and its "Source" link. */
  page: string;
  /** The iframe's accessible title, and the snippet link's text. */
  title: string;
  /**
   * Height in CSS pixels that fits the content at a typical article width
   * (~600–760 px). Narrower, the content between the title and the source
   * line scrolls; the source line always shows (app/embed/embed-frame.tsx).
   */
  height: number;
};

/** Congress vs S&P 500 (`/rankings?view=index`). */
export const CONGRESS_INDEX_EMBED: EmbedSpec = {
  kind: "congress_index",
  path: "/embed/congress-index",
  page: "/rankings?view=index",
  title: "Congress vs S&P 500",
  height: 600,
};

/** How many of a member's trades the member embed lists, newest first. */
export const MEMBER_EMBED_ROWS = 8;

/** One member's recent trades (`/members/<slug>`). */
export function memberEmbed(name: string, bioguideId: string | null | undefined): EmbedSpec {
  const page = memberHref(name, bioguideId);
  return {
    kind: "member",
    path: `/embed${page}`,
    page,
    title: `${name}'s stock trades`,
    height: 720,
  };
}

/** The spec with absolute URLs, built on the server (`siteUrl` needs the server's env). */
export type AbsoluteEmbed = Omit<EmbedSpec, "path" | "page"> & { src: string; page: string };

export function absoluteEmbed(spec: EmbedSpec, env?: Record<string, string | undefined>): AbsoluteEmbed {
  return { kind: spec.kind, title: spec.title, height: spec.height, src: absoluteUrl(spec.path, env), page: absoluteUrl(spec.page, env) };
}

/** HTML-escape a value for an attribute or text node. */
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** The iframe URL, with the theme when one is forced. */
export function embedSrc(embed: Pick<AbsoluteEmbed, "src">, theme?: EmbedTheme): string {
  return theme ? `${embed.src}?theme=${theme}` : embed.src;
}

/**
 * What the Embed button copies: the iframe, then a plain link to the full
 * page. The iframe is as wide as its column up to 760 px and as tall as the
 * spec says; nothing in it needs a script on the publisher's page. The
 * link outside the frame is the one a search engine credits to the
 * publisher's page (see the note at the top), so it names the page in words.
 */
export function embedSnippet(embed: AbsoluteEmbed, theme?: EmbedTheme): string {
  const title = `${embed.title} · ${SITE_NAME}`;
  return [
    `<iframe src="${esc(embedSrc(embed, theme))}" title="${esc(title)}" width="100%" height="${embed.height}" style="border:0;max-width:760px" loading="lazy"></iframe>`,
    `<p style="margin:4px 0 0;font-size:13px">Source: <a href="${esc(embed.page)}">${esc(title)}</a></p>`,
  ].join("\n");
}
