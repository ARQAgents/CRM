import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { periodEntries, createSpend, totalUsd } from "../src/spend.mjs";
import { buildSummary } from "../src/gate/summary.mjs";

const cfg = JSON.parse(readFileSync(new URL("../config/llm.json", import.meta.url), "utf8")).anthropic;

test("v6.2 config: PHP 200 monthly cap, $0.10 preflight reserve, per-run cap unchanged", () => {
  assert.equal(cfg.cap_php, 200); assert.equal(cfg.cap_period, "month");
  assert.equal(cfg.preflight_reserve_usd, 0.10); assert.equal(cfg.run_cap_usd, 0.25);
});

test("periodEntries: month window by entry date; undated entries always count; lifetime when no period", () => {
  const e = [{ date: "2026-12-18", usd: 0.5 }, { date: "2027-01-02", usd: 0.1 }, { usd: 0.01 }, { date: "bad", usd: 0.02 }];
  assert.equal(totalUsd(periodEntries(e, "2027-01-05", "month")), 0.13);
  assert.equal(totalUsd(periodEntries(e, "2026-12-31", "month")), 0.53);
  assert.equal(totalUsd(periodEntries(e, "2027-01-05", null)), 0.63);
  assert.equal(totalUsd(periodEntries(e, undefined, "month")), 0.63, "no date: lifetime (fail closed)");
});

test("createSpend: last month's spend does not block this month; this month's still does", () => {
  const dir = mkdtempSync(join(tmpdir(), "cap-")), path = join(dir, "llm-spend.json");
  writeFileSync(path, JSON.stringify({ entries: [{ date: "2026-12-18", usd: 0.9 }] }));
  const jan = createSpend({ path, capUsd: 1, runCapUsd: 0.25, phpPerUsd: 58, date: "2027-01-01", capPeriod: "month" });
  assert.ok(jan.reserve(0.05));
  assert.equal(jan.summary().total_usd, 0.05);
  const dec = createSpend({ path, capUsd: 1, runCapUsd: 0.25, phpPerUsd: 58, date: "2026-12-20", capPeriod: "month" });
  assert.throws(() => dec.reserve(0.2), /spend cap reached/);
});

test("summary says 'this month' with the monthly window", () => {
  const dir = mkdtempSync(join(tmpdir(), "sum-")), spendPath = join(dir, "llm-spend.json");
  writeFileSync(spendPath, JSON.stringify({ entries: [{ date: "2026-11-30", usd: 1 }, { date: "2026-12-20", usd: 0.05 }] }));
  const s = buildSummary({ date: "2026-12-20", phase: "PUBLISHED", stories: [] }, { spendPath, llm: { anthropic: { cap_php: 200, php_per_usd: 58, cap_period: "month" } } });
  assert.match(s, /this month \$0\.0500 of cap \$3\.45/);
});
