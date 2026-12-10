import { test } from "node:test";
import assert from "node:assert/strict";
import { normalize } from "../tts.mjs";

test("PH press peso shorthand is read as pesos, not the letter P (2026-12-09 'P1-trillion')", () => {
  assert.equal(normalize("the BOI goal of P1-trillion in commitments"), "the BOI goal of 1 trillion pesos in commitments");
  assert.equal(normalize("logged P1.003 trillion in pledges"), "logged 1.003 trillion pesos in pledges");
  assert.equal(normalize("a Php500 fee"), "a 500 pesos fee");
  assert.equal(normalize("a ₱20 fee and $5 tip"), "a 20 pesos fee and 5 dollars tip"); // the space after the amount survives
  assert.equal(normalize("P2P lending"), "P2P lending");
});
