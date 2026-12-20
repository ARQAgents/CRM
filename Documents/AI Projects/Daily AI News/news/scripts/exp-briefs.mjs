// Experiment harness: re-writes the brief stories of a past run with the current prompts, using the real writer/checker/verifier.
// node --env-file=<secrets .env> scripts/exp-briefs.mjs <out/DATE dir> <llm-spend.json> <result.json> [runCapUsd]
// Books spend in the given ledger under run_id "exp-briefs"; per-run hard cap (default $0.08). Writes nothing else. Prints no secrets.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { createAnthropicClient } from "../src/llm/anthropic.mjs";
import { createSpend } from "../src/spend.mjs";
import { processStoryHaiku } from "../src/haiku.mjs";
import { createLog } from "../src/log.mjs";

const [outDir, spendPath, resultPath, capArg] = process.argv.slice(2);
const cfg = loadConfig({ env: process.env, provider: "anthropic" });
const a = cfg.llm.anthropic;
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const spend = createSpend({ path: spendPath, capUsd: a.cap_php / a.php_per_usd, runCapUsd: Number(capArg ?? 0.08), phpPerUsd: a.php_per_usd, date: today, runId: "exp-briefs", capPeriod: a.cap_period });
const llm = createAnthropicClient({ cfg: cfg.llm, env: process.env, spend });
const log = createLog({ quiet: true });
const g = JSON.parse(readFileSync(join(outDir, "gather.json"), "utf8"));
const rl = JSON.parse(readFileSync(join(outDir, "run.log.json"), "utf8"));
const byId = new Map([...g.shortlist, ...g.reserves, ...(g.release_pool ?? [])].map((c) => [c.id, c]));
const args = { date: g.date, now: Date.now(), lang: "en", n: 6 };
const out = [];
for (const s of rl.write.stories.filter((x) => x.role === "brief")) {
  const c = byId.get(s.id);
  if (!c) { out.push({ id: s.id, title: s.title, error: "not in gather.json" }); continue; }
  const before = spend.count;
  let r;
  try { r = await processStoryHaiku(c, { llm, cfg, args, log, bandTarget: 62, shape: "brief" }); }
  catch (e) { out.push({ id: s.id, title: s.title, error: String(e.message).slice(0, 160), calls: spend.count - before }); if (/spend cap/.test(e.message)) break; continue; }
  const kinds = [...new Set(r.review.flags.map((f) => f.kind))];
  out.push({
    id: s.id, title: s.title, baseline: { outcome: s.outcome, calls: s.calls }, ok: r.ok, reason: r.ok ? null : r.reason, calls: spend.count - before, flag_kinds: kinds,
    final_flags: r.ok ? [] : r.review.flags.filter((f) => f.attempt === Math.max(...r.review.flags.map((x) => x.attempt))).map((f) => `${f.id} ${f.kind}: ${String(f.reason).slice(0, 140)}`),
    script: r.ok ? r.story.lines.filter((l) => l.field === "script").map((l) => l.text) : null,
  });
  process.stdout.write(`${s.id} ${r.ok ? "KEPT" : "DROPPED " + r.reason} calls=${spend.count - before}\n`);
}
const sum = spend.summary();
writeFileSync(resultPath, JSON.stringify({ run_usd: sum.run_usd, stories: out }, null, 1));
process.stdout.write(`kept ${out.filter((x) => x.ok).length}/${out.length}, calls ${out.reduce((t, x) => t + (x.calls ?? 0), 0)}, spend $${sum.run_usd.toFixed(4)}\n`);
