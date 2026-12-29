import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { extractTargets, INSIDER_MIN_FILING_USD, REPLY_UTM, replyDrafts, replyIntent, shouting, X_LIMIT, xLength } from "./reply-drafts.ts";

/** What no reply may say (CLAUDE.md: a stock's move is never a profit; never accuse). */
const FORBIDDEN = /\b(profit|profits|returns?|returned|alpha|beat the market|insider trading|corrupt|illegal|crime)\b/i;

test("X counts a link as 23 and a wide character as 2, as the posting step does", () => {
  assert.equal(xLength("abc"), 3);
  assert.equal(xLength("see https://www.fatcatwatch.com/tickers/NVDA?utm_source=x_reply"), 4 + 23);
  assert.equal(xLength("–—×"), 3); // light punctuation
  assert.equal(xLength("−≥📊"), 2 + 2 + 2); // minus sign, ≥ and an emoji count double
});

test("a pasted post is read for cashtags, tickers in capitals, surnames and its link", () => {
  const t = extractTargets("https://x.com/SomeAccount/status/1867000000000000001 Pelosi just loaded up on $nvda and AAPL again. CEO says AI is BIG");
  assert.deepEqual(t.tickers, ["NVDA", "AAPL"]); // CEO, AI, BIG are words, not tickers
  assert.ok(t.lastNames.includes("Pelosi"));
  assert.ok(!t.lastNames.includes("SomeAccount"), "the link's handle is not a name");
  assert.equal(t.postId, "1867000000000000001");
  assert.deepEqual(extractTargets("msft").tickers, ["MSFT"]);
  assert.deepEqual(extractTargets("pelosi").lastNames, ["Pelosi"]);
  // Inner capitals and two-word surnames: none of these was read before.
  const names = extractTargets("Sen. McConnell, Rep. DelBene, O'Rourke and Rep. Van Epps; CEO says AI").lastNames;
  for (const n of ["McConnell", "DelBene", "O'Rourke", "Van Epps"]) assert.ok(names.includes(n), n);
  assert.ok(!names.includes("CEO") && !names.includes("AI"));
  assert.deepEqual(extractTargets("P000197").bioguides, ["P000197"]);
  assert.equal(extractTargets("no link here").postId, null);
});

test("a headline in capitals names stocks only by cashtag", () => {
  // @DeItaone, 2026-12-17: ON and BILL are stocks members traded, but not here.
  const wire = "US SENATE TO VOTE NO LATER THAN FRIDAY ON VETO OVERRIDE OF EPSTEIN FILES BILL-REPUBLICAN SENATOR BARRASSO";
  assert.ok(shouting(wire));
  assert.deepEqual(extractTargets(wire).tickers, []);
  assert.deepEqual(extractTargets("$NVDA - NVIDIA PROPOSES NEW REVENUE-SHARING TERMS TO CLOUD PROVIDERS: BLOOMBERG").tickers, ["NVDA"]);
  assert.ok(!shouting("BREAKING: Pelosi bought NVDA and MSFT again, per her latest filing"), "a few capitals are not shouting");
  assert.deepEqual(extractTargets("BREAKING: Pelosi bought NVDA and MSFT again, per her latest filing").tickers, ["NVDA", "MSFT"]);
  assert.deepEqual(extractTargets("NVDA").tickers, ["NVDA"], "one word is not a headline");
});

test("the compose link carries the draft, and replies only when a post was linked", () => {
  const plain = new URL(replyIntent("hello & bye", null));
  assert.equal(plain.origin + plain.pathname, "https://x.com/intent/post");
  assert.equal(plain.searchParams.get("text"), "hello & bye");
  assert.equal(plain.searchParams.get("in_reply_to"), null);
  assert.equal(new URL(replyIntent("hi", "123456789")).searchParams.get("in_reply_to"), "123456789");
});

test("a ticker gets short, linked drafts from the ticker page's own figures", async () => {
  const r = await replyDrafts("$MSFT");
  assert.deepEqual(r.found, ["$MSFT"]);
  assert.ok(r.drafts.length >= 2, `${r.drafts.length} drafts`);
  for (const d of r.drafts) {
    assert.ok(d.length <= X_LIMIT, `${d.kind} is ${d.length}`);
    assert.equal(d.length, xLength(d.text));
    assert.ok(d.text.endsWith(d.url));
    assert.ok(d.url.includes("/tickers/MSFT") && d.url.includes(REPLY_UTM), d.url);
    assert.doesNotMatch(d.text, FORBIDDEN);
    assert.ok((d.text.match(/\$[A-Z]/g) ?? []).length <= 1, "at most one cashtag");
  }
  const activity = r.drafts.find((d) => d.kind === "activity");
  assert.ok(activity);
  // Amounts are ranges, never one invented figure.
  assert.match(activity.text, /\$[\d,.]+[kMB]?–\$[\d,.]+[kMB]?|≥\$|No member/);
});

test("a member gets drafts about their record, and a late filing reads as paperwork", async () => {
  const r = await replyDrafts("Pelosi");
  assert.ok(r.found.some((f) => /Pelosi/.test(f)));
  assert.ok(r.drafts.length >= 2);
  for (const d of r.drafts) {
    assert.ok(d.length <= X_LIMIT);
    assert.ok(d.url.includes("/members/nancy-pelosi-p000197") && d.url.includes(REPLY_UTM), d.url);
    assert.doesNotMatch(d.text, FORBIDDEN);
  }
  const timing = r.drafts.find((d) => d.kind === "timing");
  if (timing) assert.match(timing.text, /paperwork|deadline/);
});

test("nothing recognisable falls back to the index, or to nothing before it exists", async () => {
  const r = await replyDrafts("what a week for markets");
  assert.deepEqual(r.found, []);
  for (const d of r.drafts) {
    assert.equal(d.kind, "index");
    assert.ok(d.url.includes("/rankings?view=index&" + REPLY_UTM));
    assert.match(d.text, /not (anyone's )?a? ?portfolio/);
  }
});

test("a surname that is also a first name or a word needs the full name or a title", async () => {
  const bessent = await replyDrafts("Scott Bessent says export controls on $NVDA stay");
  assert.ok(!bessent.found.some((f) => /Scott/.test(f)), bessent.found.join(", "));
  const rick = await replyDrafts("Rick Scott and Austin Scott both talked chips today");
  assert.deepEqual(rick.found.filter((f) => /Scott/.test(f)).sort(), ["Austin Scott", "Rick Scott"]);
  const titled = await replyDrafts("Sen. Rick Scott disclosed more stock this week");
  assert.deepEqual(titled.found.filter((f) => /Scott/.test(f)), ["Rick Scott"], "the full name wins over the other Scott");
  const typed = await replyDrafts("Scott");
  assert.ok(typed.found.includes("Rick Scott"), "a surname typed alone into the box still finds members");
  const distinct = await replyDrafts("What is Pelosi buying now");
  assert.ok(distinct.found.some((f) => /Pelosi/.test(f)), "a distinctive surname alone is enough");
});

test("surnames with inner capitals or two words find their member", async () => {
  // Against the committed database: until 2026-12-16 none of these matched.
  const mitch = await replyDrafts("Mitch McConnell disclosed a new stock trade");
  assert.ok(mitch.found.includes("Mitch McConnell"), mitch.found.join(", "));
  assert.ok(mitch.drafts.some((d) => d.text.includes("McConnell")));
  const titled = await replyDrafts("Sen. McConnell sold Wells Fargo");
  assert.ok(titled.found.includes("Mitch McConnell"), titled.found.join(", "));
  const two = await replyDrafts("Debbie Wasserman Schultz and Rep. McCaul both filed again");
  assert.ok(two.found.some((f) => /Wasserman Schultz/.test(f)), two.found.join(", "));
  assert.ok(two.found.some((f) => /McCaul/.test(f)), two.found.join(", "));
});

test("a member whose rows are all scanned paper says so, never \"0 tickers\"", async () => {
  const r = await replyDrafts("Ro Khanna");
  const activity = r.drafts.find((d) => d.kind === "activity");
  assert.ok(activity, r.drafts.map((d) => d.kind).join(", "));
  assert.doesNotMatch(activity.text, /\b0 tickers?\b/);
  assert.match(activity.text, /scanned paper filings/);
});

test("an insider draft says it counts filings from the ingestion floor up, and the floor matches config.yaml", async () => {
  const config = readFileSync(new URL("../../config.yaml", import.meta.url), "utf8");
  const floor = /^\s*min_trade_usd:\s*(\d+)/m.exec(config);
  assert.ok(floor, "insiders.min_trade_usd in config.yaml");
  assert.equal(INSIDER_MIN_FILING_USD, Number(floor[1]));
  const r = await replyDrafts("$MSFT");
  const insiders = r.drafts.find((d) => d.kind === "insiders");
  if (insiders) assert.match(insiders.text, /counting filings of \$50k or more/);
});
