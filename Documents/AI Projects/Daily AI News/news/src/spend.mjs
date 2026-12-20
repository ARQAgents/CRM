// Persistent LLM spend ledger (data/llm-spend.json). Fails CLOSED: anything odd about the ledger is exit 5, never "$0 spent".
// reserve() books the worst-case cost of a call under a lock BEFORE the request; record() settles it with the real cost.
// A call that threw, or returned no usage, stays booked at its worst case. A crashed process leaves its reservation booked.
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, openSync, writeSync, closeSync, unlinkSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { ExitError, EXIT } from "./exit-codes.mjs";

const round6 = (x) => Math.round(x * 1e6) / 1e6;
const LOCK_STALE_MS = 30_000, LOCK_WAIT_MS = 10_000;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const closed = (why) => new ExitError(EXIT.SPEND_CAP, `spend ledger unusable, refusing to spend (fail closed): ${why}`);
// data/llm-spend.json -> data/llm-spend.init: written with the first ledger, so a ledger deleted later is detected
const sentinelOf = (path) => `${path.replace(/\.json$/, "")}.init`;

export function readSpend(path) {
  if (!existsSync(path)) {
    if (existsSync(sentinelOf(path))) throw closed(`${path} is missing although it was created before. Restore it from backup (deleting ${sentinelOf(path)} too resets the cap on purpose)`);
    return { entries: [] }; // first-ever run
  }
  let j;
  try { j = JSON.parse(readFileSync(path, "utf8")); } catch { throw closed(`${path} is not valid JSON`); }
  if (!j || typeof j !== "object" || !Array.isArray(j.entries)) throw closed(`${path} must be {"entries": [...]}`);
  for (const e of j.entries) {
    if (!e || typeof e !== "object" || !Number.isFinite(e.usd) || e.usd < 0) throw closed(`${path} has an entry with a missing, negative or non-finite usd`);
  }
  return { entries: j.entries };
}

// Cap window: "month" counts only entries whose date is in the same YYYY-MM as `date` (PHT run date); anything else = lifetime.
// An entry with no usable date always counts (fail closed: unknown spend is never free).
export const periodEntries = (entries, date, period) => {
  if (period !== "month" || !/^\d{4}-\d{2}/.test(String(date ?? ""))) return entries;
  const m = String(date).slice(0, 7);
  return entries.filter((e) => !/^\d{4}-\d{2}/.test(String(e.date ?? "")) || String(e.date).slice(0, 7) === m);
};
export const totalUsd = (entries) => round6(entries.reduce((a, e) => a + (Number(e.usd) || 0), 0));

function withLock(path, fn) {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`, deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { const fd = openSync(lock, "wx"); writeSync(fd, `${process.pid} ${Date.now()}`); closeSync(fd); break; }
    catch (e) {
      // Windows: while the holder deletes the lock file, another process's open() answers EPERM/EACCES/EBUSY instead of EEXIST. That is
      // contention, not a fault: wait and retry (before this, a worker crashed with EPERM under load and the call was refused for no reason).
      if (["EPERM", "EACCES", "EBUSY"].includes(e.code)) { if (Date.now() > deadline) throw closed(`${lock} is held by another run`); sleep(10); continue; }
      if (e.code !== "EEXIST") throw e;
      let age;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; } // vanished: retry
      if (age > LOCK_STALE_MS) { try { unlinkSync(lock); } catch { /* another process got it */ } continue; }
      if (Date.now() > deadline) throw closed(`${lock} is held by another run`);
      sleep(25);
    }
  }
  try { return fn(); } finally { try { unlinkSync(lock); } catch { /* already gone */ } }
}

export function createSpend({ path, capUsd, runCapUsd, phpPerUsd, date, runId = "unassigned", capPeriod = null }) {
  let run = runId;
  const proc = randomBytes(6).toString("hex"); // one process = one run for the per-run cap; gather.json's run_id is only a label
  const open = []; // tickets reserved by this process and not yet settled
  const fmt = (usd) => `$${usd.toFixed(4)} (PHP ${(usd * phpPerUsd).toFixed(2)})`;
  const refuse = (why) => new ExitError(EXIT.SPEND_CAP, `spend cap reached: ${why}`);
  const save = (entries) => {
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify({ entries }, null, 1));
    for (let i = 0; ; i++) { // Windows: a scanner/indexer holding the target briefly makes the rename fail with EPERM/EBUSY
      try { renameSync(tmp, path); break; } catch (e) { if (!["EPERM", "EBUSY", "EACCES"].includes(e.code) || i >= 60) throw e; sleep(20); }
    }
    if (!existsSync(sentinelOf(path))) writeFileSync(sentinelOf(path), `ledger created ${new Date().toISOString()}\n`);
  };
  const mine = (entries) => entries.filter((e) => e.proc === proc);

  let reserved = 0; // in-memory count of calls reserved by this process (failed ones are booked too); the per-story call counts read it
  return {
    get count() { return reserved; },
    setRun(id) { run = id; },
    // Books `estUsd` (the call's worst case) or throws ExitError(SPEND_CAP). Returns the ticket to settle with record().
    reserve(estUsd) {
      if (!Number.isFinite(estUsd) || estUsd < 0) throw closed("bad cost estimate");
      return withLock(path, () => {
        const { entries } = readSpend(path);
        const total = totalUsd(periodEntries(entries, date, capPeriod)), runTotal = totalUsd(mine(entries));
        if (total + estUsd > capUsd) throw refuse(`total ${fmt(total)} + next call up to ${fmt(estUsd)} exceeds cap ${fmt(capUsd)}`);
        if (runTotal + estUsd > runCapUsd) throw refuse(`this run ${fmt(runTotal)} + next call up to ${fmt(estUsd)} exceeds per-run cap ${fmt(runCapUsd)}`);
        const ticket = randomBytes(5).toString("hex");
        entries.push({ ts: new Date().toISOString(), date, run_id: run, proc, ticket, pending: true, kind: "reserved", usd: round6(estUsd) });
        save(entries);
        open.push(ticket);
        reserved++;
        return ticket;
      });
    },
    // Settle a reservation. usd null/non-finite/negative (call threw, no usage) keeps the reserved worst case.
    record({ ticket, kind, model, tokensIn = null, tokensOut = null, usd = null }) {
      const t = ticket ?? open[open.length - 1];
      withLock(path, () => {
        const { entries } = readSpend(path);
        const i = t ? entries.findIndex((e) => e.ticket === t) : -1;
        const known = Number.isFinite(usd) && usd >= 0;
        const row = { ts: new Date().toISOString(), date, run_id: run, proc, kind, model, tokens_in: tokensIn, tokens_out: tokensOut, usd: round6(known ? usd : i >= 0 ? entries[i].usd : 0), ...(known ? {} : { worst_case: true }) };
        if (i >= 0) entries[i] = row; else entries.push(row);
        save(entries);
      });
      const k = open.indexOf(t);
      if (k >= 0) open.splice(k, 1);
    },
    summary() {
      const entries = readSpend(path).entries;
      const total = totalUsd(periodEntries(entries, date, capPeriod)), runTotal = totalUsd(mine(entries));
      return { run_id: run, run_usd: runTotal, total_usd: total, cap_usd: round6(capUsd), calls: entries.length, total_php: round6(total * phpPerUsd), cap_php: round6(capUsd * phpPerUsd) };
    },
    format() { const s = this.summary(); return `spend: this run ${fmt(s.run_usd)}, total ${fmt(s.total_usd)} of cap ${fmt(s.cap_usd)}`; },
  };
}
