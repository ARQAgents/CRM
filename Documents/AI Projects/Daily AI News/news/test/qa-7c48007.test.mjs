// QA repro tests for commit 7c48007. Each test asserts the spec'd behavior; a failing test is a proven gap in src.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { detectWire } from "../src/wire.mjs";
import { createSpend } from "../src/spend.mjs";
import { createAnthropicClient } from "../src/llm/anthropic.mjs";
import { loadConfig } from "../src/config.mjs";
import { writeSchema } from "../src/llm/haiku-prompts.mjs";

const newLedger = () => { const d = mkdtempSync(join(tmpdir(), "qa-spend-")); mkdirSync(d, { recursive: true }); return join(d, "llm-spend.json"); };
const handle = (path, run = "r1") => createSpend({ path, capUsd: 50 / 58, runCapUsd: 0.1, phpPerUsd: 58, date: "2026-12-06", runId: run });

test("QA wire: AP byline on Rappler (spec's own example outlet) is detected as AP", () => {
  // outlet "Rappler" contains the substring "ap"; detectWire's outlet-is-the-wire check is a substring match
  assert.equal(detectWire("MANILA (AP) - Chip demand rose sharply this quarter. Analysts said demand grew.", "Rappler"), "AP");
});

test("QA wire: a non-byline 'developed by Reuters Events' is not a wire reprint", () => {
  // pattern 3 accepts any "by <wire>" in the first/last 350 chars, not only bylines
  assert.equal(detectWire("Google launched a chatbot developed by Reuters Events for its partners in Manila this week. The tool is free to use.", "Inquirer"), null);
});

test("QA spend: a shape-corrupt ledger ({entries:{}}) must not reset to zero and bypass the cap", () => {
  const path = newLedger();
  writeFileSync(path, JSON.stringify({ entries: { oops: 1 } }));
  assert.throws(() => handle(path).reserve(0.01), (e) => e.code === 5);
});

test("QA spend: a timed-out call (possibly billed, no usage returned) is still recorded at worst case", async () => {
  const path = newLedger();
  writeFileSync(path, JSON.stringify({ entries: [] }));
  const timeout = Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" });
  const sdk = { messages: { async parse() { throw timeout; } } };
  const cfg = loadConfig({ env: { ANTHROPIC_API_KEY: "sk-test-qa" } }).llm;
  const llm = createAnthropicClient({ cfg, env: { ANTHROPIC_API_KEY: "sk-test-qa" }, spend: handle(path), sdk });
  await assert.rejects(llm.parse({ system: "s", user: "u", schema: writeSchema(["AI TOOLS"]), effort: "medium", kind: "write" }), (e) => e.kind === "timeout");
  const n = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).entries.length : 0;
  assert.ok(n >= 1, `expected the failed call to be recorded at worst-case cost, ledger has ${n} entries`);
});
