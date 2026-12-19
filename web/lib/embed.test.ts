import assert from "node:assert/strict";
import { test } from "node:test";

import {
  absoluteEmbed,
  CONGRESS_INDEX_EMBED,
  embedSnippet,
  embedSrc,
  embedTheme,
  isEmbedPath,
  memberEmbed,
} from "./embed.ts";
import { memberHref } from "./format.ts";

const ENV = { NEXT_PUBLIC_SITE_URL: "https://www.fatcatwatch.com" };

test("only light and dark force a theme; anything else follows the reader", () => {
  assert.equal(embedTheme("light"), "light");
  assert.equal(embedTheme("dark"), "dark");
  for (const v of [null, undefined, "", "Dark", "system", "auto", "<script>"]) assert.equal(embedTheme(v), undefined, String(v));
});

test("isEmbedPath is /embed and below, nothing that merely starts with the word", () => {
  for (const p of ["/embed", "/embed/", "/embed/congress-index", "/embed/members/nancy-pelosi-p000197"]) assert.ok(isEmbedPath(p), p);
  for (const p of ["/", "/embedded", "/members/embed", "/rankings", null, undefined]) assert.ok(!isEmbedPath(p), String(p));
});

test("every embed lives under /embed/ and stands for a page outside it", () => {
  const member = memberEmbed("Nancy Pelosi", "P000197");
  for (const spec of [CONGRESS_INDEX_EMBED, member]) {
    assert.ok(spec.path.startsWith("/embed/"), spec.path);
    assert.ok(!isEmbedPath(spec.page.split("?")[0]), spec.page);
    assert.ok(spec.height >= 300 && spec.height <= 900, `${spec.kind} height`);
  }
  // The member embed mirrors the member page's own URL, bioguide id included.
  assert.equal(member.page, memberHref("Nancy Pelosi", "P000197"));
  assert.equal(member.path, `/embed${member.page}`);
  assert.equal(CONGRESS_INDEX_EMBED.page, "/rankings?view=index");
});

test("absolute URLs are built on the public origin", () => {
  const abs = absoluteEmbed(CONGRESS_INDEX_EMBED, ENV);
  assert.equal(abs.src, "https://www.fatcatwatch.com/embed/congress-index");
  assert.equal(abs.page, "https://www.fatcatwatch.com/rankings?view=index");
  assert.equal(embedSrc(abs), abs.src);
  assert.equal(embedSrc(abs, "dark"), `${abs.src}?theme=dark`);
});

test("the snippet is an iframe plus a plain link to the full page (the backlink)", () => {
  const abs = absoluteEmbed(CONGRESS_INDEX_EMBED, ENV);
  const html = embedSnippet(abs, "light");
  const [frame, link] = html.split("\n");
  assert.match(frame, /^<iframe src="https:\/\/www\.fatcatwatch\.com\/embed\/congress-index\?theme=light" /);
  assert.match(frame, / title="Congress vs S&amp;P 500 · FatCat Watch"/);
  assert.match(frame, / height="600" /);
  assert.match(frame, / loading="lazy"><\/iframe>$/);
  // A followed link: no rel=nofollow/ugc/sponsored, no target, the page's own URL.
  assert.match(link, /<a href="https:\/\/www\.fatcatwatch\.com\/rankings\?view=index">Congress vs S&amp;P 500 · FatCat Watch<\/a>/);
  assert.doesNotMatch(html, /nofollow|ugc|sponsored|<script/);
});

test("a name with quotes or markup cannot break out of the snippet", () => {
  const abs = absoluteEmbed(memberEmbed(`Beto O'Rourke "<b>"`, "O000170"), ENV);
  const html = embedSnippet(abs);
  assert.doesNotMatch(html, /<b>/);
  assert.match(html, /O&#39;Rourke &quot;&lt;b&gt;&quot;&#39;s stock trades/);
  // Exactly the two tags the snippet means to write.
  assert.deepEqual(html.match(/<[a-z]+/g), ["<iframe", "<p", "<a"]);
});
