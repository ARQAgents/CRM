import test from "node:test";
import assert from "node:assert/strict";
import { rssTitleOverlap } from "../src/legal.mjs";

test("rss title overlap: real PH story whose RSS text names no script entity still matches its page", () => {
  const r = rssTitleOverlap("AI readiness held back by gaps in PHL employer guidance, access to training",
    "Filipino workers' AI readiness is held back by weak employer guidance and limited access to training, an expert said.");
  assert.equal(r.ok, true);
});
test("rss title overlap: an unrelated page does not match", () => {
  const r = rssTitleOverlap("AI readiness held back by gaps in PHL employer guidance, access to training",
    "The city council approved a new budget for road repairs and drainage this week.");
  assert.equal(r.ok, false);
});
