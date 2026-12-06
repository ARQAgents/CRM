// Persistent LLM spend ledger (data/llm-spend.json). Every paid call is recorded; the cap is checked BEFORE each call.
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ExitError, EXIT } from "./exit-codes.mjs";

const round6 = (x) => Math.round(x * 1e6) / 1e6;

export function readSpend(path) {
  if (!existsSync(path)) return { entries: [] };
  const j = JSON.parse(readFileSync(path, "utf8"));
  return { entries: Array.isArray(j.entries) ? j.entries : [] };
}

export const totalUsd = (entries) => round6(entries.reduce((a, e) => a + (Number(e.usd) || 0), 0));

export function createSpend({ path, capUsd, runCapUsd, phpPerUsd, date, runId = "unassigned" }) {
  let run = runId;
  const fmt = (usd) => `$${usd.toFixed(4)} (PHP ${(usd * phpPerUsd).toFixed(2)})`;
  const refuse = (why) => new ExitError(EXIT.SPEND_CAP, `spend cap reached: ${why}`);
  return {
    setRun(id) { run = id; },
    // Throws ExitError(SPEND_CAP) if this call, at its conservative worst-case cost, could pass either cap.
    reserve(estUsd) {
      const entries = readSpend(path).entries;
      const total = totalUsd(entries), runTotal = totalUsd(entries.filter((e) => e.run_id === run));
      if (total + estUsd > capUsd) throw refuse(`total ${fmt(total)} + next call up to ${fmt(estUsd)} exceeds cap ${fmt(capUsd)}`);
      if (runTotal + estUsd > runCapUsd) throw refuse(`this run ${fmt(runTotal)} + next call up to ${fmt(estUsd)} exceeds per-run cap ${fmt(runCapUsd)}`);
    },
    record({ kind, model, tokensIn, tokensOut, usd }) {
      const { entries } = readSpend(path);
      entries.push({ ts: new Date().toISOString(), date, run_id: run, kind, model, tokens_in: tokensIn, tokens_out: tokensOut, usd: round6(usd) });
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ entries }, null, 1));
      renameSync(tmp, path);
    },
    summary() {
      const entries = readSpend(path).entries;
      const total = totalUsd(entries), runTotal = totalUsd(entries.filter((e) => e.run_id === run));
      return { run_id: run, run_usd: runTotal, total_usd: total, cap_usd: round6(capUsd), calls: entries.length, total_php: round6(total * phpPerUsd), cap_php: round6(capUsd * phpPerUsd) };
    },
    format() { const s = this.summary(); return `spend: this run ${fmt(s.run_usd)}, total ${fmt(s.total_usd)} of cap ${fmt(s.cap_usd)}`; },
  };
}
