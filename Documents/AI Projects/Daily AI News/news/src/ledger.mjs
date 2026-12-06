import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const SEEN_DAYS = 30;
// rejected = free again. blocked = a human rejected it at the approval gate; taken_down = removed after a complaint. Both stay "seen" for 30 days.
export const STATES = ["drafted", "published", "rejected", "blocked", "taken_down"];
const SEEN_STATES = ["drafted", "published", "blocked", "taken_down"];

const strs = (a) => Array.isArray(a) && a.every((x) => typeof x === "string");
const realDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

// A usable row: right fields, right types, known state. Anything else is kept in the file but ignored.
export function validRow(r) {
  return !!r && typeof r === "object" && typeof r.id === "string" && r.id !== "" && typeof r.date === "string" && realDate(r.date) &&
    STATES.includes(r.state) && typeof r.region === "string" && typeof r.title_norm === "string" &&
    strs(r.canonical_urls) && strs(r.entities) && strs(r.numbers) && strs(r.outlets);
}

// [{raw, row|null}] in file order. Unparseable and invalid lines have row=null but are never lost.
function readLines(path) {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((raw) => {
    let row = null;
    try { const r = JSON.parse(raw); if (validRow(r)) row = r; } catch { /* corrupt line */ }
    return { raw, row };
  });
}

function writeAtomic(path, lines) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, lines.map((l) => `${l}\n`).join(""));
  renameSync(tmp, path);
}

export function readLedger(path, log) {
  const rows = [];
  readLines(path).forEach((l, i) => { if (l.row) rows.push(l.row); else if (l.raw.trim()) log?.warn(`ledger: skipped corrupt or invalid line ${i + 1}`); });
  return rows;
}

const dayNum = (d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86400e3);

// Rows that make a story "seen": drafted, published, blocked or taken_down within 30 days (inclusive) of the run date, before or after it. rejected = free again.
export function seenRows(rows, date, { excludeDate = null } = {}) {
  return rows.filter((r) => SEEN_STATES.includes(r.state) && r.date !== excludeDate && Math.abs(dayNum(date) - dayNum(r.date)) <= SEEN_DAYS);
}

export const hasEpisodeRows = (rows, date) => rows.some((r) => r.date === date && SEEN_STATES.includes(r.state));
export const hasPublishedRows = (rows, date) => rows.some((r) => r.date === date && r.state === "published");

// One atomic rewrite: drop this date's drafted rows (and published ones with forcePublished), drop any older row sharing a
// new id (so ids stay unique), append the new rows. Corrupt/unknown lines are carried over verbatim.
export function commitEpisode(path, date, newRows, { forcePublished = false, force = false } = {}) {
  const ids = new Set(newRows.map((r) => r.id));
  const kept = readLines(path).filter(({ row }) => {
    if (!row) return true;
    if (ids.has(row.id)) return false;
    if (force && row.date === date && (row.state === "drafted" || (forcePublished && row.state === "published"))) return false;
    return true;
  }).map((l) => l.raw);
  writeAtomic(path, [...kept, ...newRows.map((r) => JSON.stringify(r))]);
}

// Remove this date's drafted rows (used when a --force re-run ends with no episode).
export function dropDrafted(path, date) {
  const lines = readLines(path);
  const kept = lines.filter(({ row }) => !(row && row.date === date && row.state === "drafted"));
  if (kept.length !== lines.length) writeAtomic(path, kept.map((l) => l.raw));
  return lines.length - kept.length;
}

// `ledger mark <date> published|rejected`: drafted rows move to either; published rows can be corrected to rejected.
export function markDate(path, date, state) {
  if (!["published", "rejected"].includes(state)) throw new Error("state must be published or rejected");
  const lines = readLines(path);
  let n = 0;
  const out = lines.map((l) => {
    const r = l.row;
    if (r && r.date === date && (r.state === "drafted" || (r.state === "published" && state === "rejected"))) { n++; return JSON.stringify({ ...r, state }); }
    return l.raw;
  });
  if (n) writeAtomic(path, out);
  return n;
}

// Gate: set one story (by id) to a state. Only drafted rows move to blocked|published|rejected, and only
// published/drafted/blocked rows move to taken_down; a taken_down row never moves again. Returns rows changed.
const FROM = { blocked: ["drafted"], published: ["drafted"], rejected: ["drafted"], taken_down: ["drafted", "published", "blocked"] };
export function markStory(path, id, state) {
  if (!FROM[state]) throw new Error("state must be blocked, published, rejected or taken_down");
  const lines = readLines(path);
  let n = 0;
  const out = lines.map((l) => {
    const r = l.row;
    if (r && r.id === id && FROM[state].includes(r.state)) { n++; return JSON.stringify({ ...r, state }); }
    return l.raw;
  });
  if (n) writeAtomic(path, out);
  return n;
}
