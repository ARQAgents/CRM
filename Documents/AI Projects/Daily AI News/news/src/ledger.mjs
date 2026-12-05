import { readFileSync, writeFileSync, appendFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const SEEN_DAYS = 30;
export const STATES = ["drafted", "published", "rejected"];

export function readLedger(path, log) {
  if (!existsSync(path)) return [];
  const rows = [];
  readFileSync(path, "utf8").split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    try {
      const r = JSON.parse(line);
      if (!r.id || !STATES.includes(r.state) || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) throw new Error("bad row");
      rows.push(r);
    } catch { log?.warn(`ledger: skipped corrupt line ${i + 1}`); }
  });
  return rows;
}

const dayNum = (d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86400e3);

// Rows that make a story "seen": drafted or published within the last 30 days. rejected = free again.
export function seenRows(rows, date, { excludeDate = null } = {}) {
  return rows.filter((r) => (r.state === "drafted" || r.state === "published") && r.date !== excludeDate && dayNum(date) - dayNum(r.date) < SEEN_DAYS && dayNum(r.date) <= dayNum(date));
}

export function appendRows(path, rows) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, rows.map((r) => JSON.stringify(r) + "\n").join(""));
}

function rewrite(path, rows) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r) + "\n").join(""));
  renameSync(tmp, path);
}

// --force: drop the drafted rows of `date` so the re-run replaces them. Published rows are never dropped.
export function dropDrafted(path, date, log) {
  const rows = readLedger(path, log);
  const keep = rows.filter((r) => !(r.date === date && r.state === "drafted"));
  if (keep.length !== rows.length) rewrite(path, keep);
  return rows.length - keep.length;
}

// `ledger mark <date> published|rejected`: only drafted rows move.
export function markDate(path, date, state, log) {
  if (!["published", "rejected"].includes(state)) throw new Error(`state must be published or rejected`);
  const rows = readLedger(path, log);
  let n = 0;
  for (const r of rows) if (r.date === date && r.state === "drafted") { r.state = state; n++; }
  if (n) rewrite(path, rows);
  return n;
}

export const hasEpisodeRows = (rows, date) => rows.some((r) => r.date === date && (r.state === "drafted" || r.state === "published"));
