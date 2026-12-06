import assert from "node:assert/strict";
import { test } from "node:test";
import { KITAPLUS_API_ORIGIN } from "kitaplus-client";

test("the built package exposes the parent app backend origin", () => {
  assert.equal(KITAPLUS_API_ORIGIN, "https://eappbroker.kitaplus.de");
});
