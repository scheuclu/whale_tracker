import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHAT_TOPICS_PREFIX,
  TOPICS_MAX_KEYS,
  addTopics,
  emptyDay,
  parseTopicsDay,
  pruneTopics,
  readChatTopics,
  recordChatTopics,
  summarizeTopics,
  topicsOf,
} from "./chat-topics.ts";
import { dataTools } from "./data-tools.ts";
import { createMemorySubscriptionBackend } from "./subscription-store.ts";

const KNOWN = new Set(dataTools({ defaultRows: 5, maxRows: 10 }).map((t) => t.name));

test("only public identifiers are kept: never a search string, a typed name or an unknown tool", () => {
  const t = topicsOf(
    [
      { name: "search_site", args: { q: "is my neighbour Jane Doe on here" } },
      { name: "list_trades", args: { member: "Jane Doe", ticker: "nvda", member_id: "p000197" } },
      { name: "get_member", args: { bioguide_id: "P000197" } },
      { name: "get_member", args: { bioguide_id: "Jane Doe" } },
      { name: "get_ticker", args: { symbol: "MSFT" } },
      { name: "get_ticker", args: { symbol: "not a ticker at all" } },
      { name: "get_insider_activity", args: { symbol: "LEN" } },
      { name: "made_up_tool", args: { bioguide_id: "P000197" } },
    ],
    KNOWN
  );
  assert.deepEqual(t.tools, ["search_site", "list_trades", "get_member", "get_member", "get_ticker", "get_ticker", "get_insider_activity"]);
  assert.deepEqual(t.members, ["P000197", "P000197"]);
  assert.deepEqual(t.tickers, ["NVDA", "MSFT"]);
  assert.deepEqual(t.issuers, ["LEN"]);
  // Not a character of the reader's words survives.
  assert.doesNotMatch(JSON.stringify(t), /Jane|Doe|neighbour|not a ticker/);
});

test("a day adds up messages and lookups, and stays bounded", () => {
  let day = emptyDay("2026-12-12");
  day = addTopics(day, { tools: ["get_member"], members: ["P000197"], tickers: [], issuers: [] });
  day = addTopics(day, { tools: ["get_member", "get_ticker"], members: ["P000197"], tickers: ["MSFT"], issuers: [] });
  day = addTopics(day, { tools: [], members: [], tickers: [], issuers: [] }); // no lookup: not counted
  assert.equal(day.messages, 2);
  assert.deepEqual(day.tools, { get_member: 2, get_ticker: 1 });
  assert.deepEqual(day.members, { P000197: 2 });
  const many = Array.from({ length: TOPICS_MAX_KEYS + 50 }, (_, i) => `T${i}`);
  const full = addTopics(emptyDay("2026-12-12"), { tools: ["get_ticker"], members: [], tickers: many, issuers: [] });
  assert.equal(Object.keys(full.tickers).length, TOPICS_MAX_KEYS);
  // A file from another day, or a broken one, starts the day afresh.
  assert.deepEqual(parseTopicsDay(JSON.stringify({ ...day, day: "2026-12-11" }), "2026-12-12"), emptyDay("2026-12-12"));
  assert.deepEqual(parseTopicsDay("{not json", "2026-12-12"), emptyDay("2026-12-12"));
});

test("recorded per day for everyone, summed over the window, and pruned after about a year", async () => {
  const backend = createMemorySubscriptionBackend();
  const now = new Date("2026-12-12T15:00:00Z");
  await recordChatTopics(backend, { tools: ["get_member"], members: ["P000197"], tickers: [], issuers: [] }, now);
  await recordChatTopics(backend, { tools: ["get_ticker"], members: [], tickers: ["MSFT"], issuers: [] }, now);
  await recordChatTopics(backend, { tools: [], members: [], tickers: [], issuers: [] }, now);
  const yesterday = new Date("2026-12-11T15:00:00Z");
  await recordChatTopics(backend, { tools: ["get_ticker"], members: [], tickers: ["MSFT"], issuers: [] }, yesterday);
  const files = (await backend.list(CHAT_TOPICS_PREFIX)).map((b) => b.pathname).sort();
  assert.deepEqual(files, ["chat-topics/2026-12-11.json", "chat-topics/2026-12-12.json"]);
  // No account key anywhere: one file per day.
  const s = await readChatTopics(backend, 30, now);
  assert.equal(s.messages, 3);
  assert.deepEqual(s.tickers, [["MSFT", 2]]);
  assert.deepEqual(s.tools, [["get_ticker", 2], ["get_member", 1]]);
  assert.equal((await readChatTopics(backend, 1, now)).messages, 2);

  await backend.write("chat-topics/2025-10-01.json", JSON.stringify({ ...emptyDay("2025-10-01"), messages: 1 }));
  assert.equal(await pruneTopics(backend, now), 1);
  assert.equal((await backend.list(CHAT_TOPICS_PREFIX)).length, 2);
});

test("the summary is ordered by count, then name", () => {
  const files = [
    { ...emptyDay("2026-12-12"), messages: 2, tickers: { B: 2, A: 2, C: 1 } },
    { ...emptyDay("2026-11-01"), messages: 9, tickers: { Z: 9 } }, // outside a 30-day window
  ];
  const s = summarizeTopics(files, 30, new Date("2026-12-12T12:00:00Z"));
  assert.equal(s.messages, 2);
  assert.deepEqual(s.tickers, [["A", 2], ["B", 2], ["C", 1]]);
  assert.equal(s.from, "2026-11-13");
});
