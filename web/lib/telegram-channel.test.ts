import assert from "node:assert/strict";
import { test } from "node:test";

import { telegramChannelUrl } from "./telegram-channel.ts";

test("no channel configured means no link", () => {
  assert.equal(telegramChannelUrl(undefined), null);
  assert.equal(telegramChannelUrl(""), null);
  assert.equal(telegramChannelUrl("   "), null);
});

test("a t.me link to a public channel is the link, normalised", () => {
  assert.equal(telegramChannelUrl("https://t.me/fatcatwatch"), "https://t.me/fatcatwatch");
  assert.equal(telegramChannelUrl(" https://t.me/fatcatwatch/ "), "https://t.me/fatcatwatch");
  assert.equal(telegramChannelUrl("https://telegram.me/FatCat_Watch"), "https://t.me/FatCat_Watch");
});

test("anything else is refused rather than linked", () => {
  for (const raw of [
    "@fatcatwatch", // the pipeline's form, not a URL
    "http://t.me/fatcatwatch", // not https
    "https://t.me/+AbCdEfGhIjK", // a private invite link
    "https://t.me/abc", // too short to be a username
    "https://t.me/fatcatwatch/12", // one post, not the channel
    "https://evil.example/t.me/fatcatwatch",
    "javascript:alert(1)",
  ]) {
    assert.equal(telegramChannelUrl(raw), null, raw);
  }
});
