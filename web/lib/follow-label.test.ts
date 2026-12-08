import { test } from "node:test";
import assert from "node:assert/strict";

import { followLabel } from "./follow-label.ts";

// Against the committed database: the confirmation email names what the
// site has a page for, and nothing else.
test("a follow is named from the database, or refused", async () => {
  assert.equal(await followLabel({ kind: "member", id: "P000197" }), "Nancy Pelosi");
  assert.equal(await followLabel({ kind: "ticker", id: "MSFT" }), "MSFT");
  assert.equal(await followLabel({ kind: "insider", id: "0001106578" }), "ROTHBLATT MARTINE A");
  assert.equal(await followLabel({ kind: "member", id: "Z999999" }), null);
  assert.equal(await followLabel({ kind: "ticker", id: "NOSUCHSYM" }), null);
  assert.equal(await followLabel({ kind: "insider", id: "0000000000" }), null);
});
