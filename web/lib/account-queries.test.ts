import assert from "node:assert/strict";
import { test } from "node:test";
import { getFollowSuggestions, SUGGESTION_DAYS } from "./account-queries";
import { getConsensusTickers, getPoliticians } from "./queries";

test("suggestions are the busiest members and most widely traded stocks, in the pages' own order", async () => {
  const s = await getFollowSuggestions({ members: [], tickers: [] }, 6);
  assert.equal(s.members.length, 6);
  assert.equal(s.tickers.length, 6);
  const members = (await getPoliticians(SUGGESTION_DAYS, 100, { key: "trades", dir: "desc" })).filter((m) => m.bioguide_id);
  assert.deepEqual(s.members.map((m) => [m.bioguide_id, m.trades]), members.slice(0, 6).map((m) => [m.bioguide_id, m.trades]));
  assert.deepEqual(s.tickers.map((t) => t.ticker), (await getConsensusTickers(SUGGESTION_DAYS, 6)).map((t) => t.ticker));
});

test("what is already followed is not suggested, and the next in line takes its place", async () => {
  const all = await getFollowSuggestions({ members: [], tickers: [] }, 6);
  const follows = { members: [all.members[0].bioguide_id], tickers: [all.tickers[0].ticker, all.tickers[1].ticker] };
  const s = await getFollowSuggestions(follows, 4);
  assert.deepEqual(s.members.map((m) => m.bioguide_id), all.members.slice(1, 5).map((m) => m.bioguide_id));
  assert.deepEqual(s.tickers.map((t) => t.ticker), all.tickers.slice(2, 6).map((t) => t.ticker));
});
