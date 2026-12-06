import { readFileSync, writeFileSync, openSync, closeSync, fsyncSync, renameSync, copyFileSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

// Day phases. The table is data; transition() throws on any move not in it.
const SKIP_OK = ["SKIPPED_BY_FOUNDER"];
export const DAY_TRANSITIONS = {
  IDLE: ["GATHERING", "SKIPPED_PREFLIGHT", "SKIPPED_MISSED_START", ...SKIP_OK],
  GATHERING: ["DRAFTED", "SKIPPED_PIPELINE", ...SKIP_OK],
  DRAFTED: ["AWAITING_APPROVAL", "EXPIRED", ...SKIP_OK],
  AWAITING_APPROVAL: ["CUT_PROPOSED", "EXPIRED", ...SKIP_OK],
  CUT_PROPOSED: ["AWAITING_APPROVAL", "CUT_APPROVED", "EXPIRED", ...SKIP_OK],
  CUT_APPROVED: ["RENDERING", "RENDER_FAILED", ...SKIP_OK],
  RENDERING: ["RENDERED", "RENDER_FAILED", ...SKIP_OK],
  RENDERED: ["SCHEDULED", "PUBLISH_FAILED", ...SKIP_OK],
  SCHEDULED: ["PUBLISHED", "PUBLISH_FAILED", "HELD", "TAKEN_DOWN"],
  PUBLISHED: ["TAKEN_DOWN"],
  PUBLISH_FAILED: ["RENDERED", "TAKEN_DOWN"], // RENDERED = /retry
  HELD: ["TAKEN_DOWN"],
  SKIPPED_PREFLIGHT: [], SKIPPED_PIPELINE: [], SKIPPED_MISSED_START: [], EXPIRED: [], SKIPPED_BY_FOUNDER: [], RENDER_FAILED: [], TAKEN_DOWN: [],
};
export const TERMINAL = ["PUBLISHED", "PUBLISH_FAILED", "HELD", "TAKEN_DOWN", "SKIPPED_PREFLIGHT", "SKIPPED_PIPELINE", "SKIPPED_MISSED_START", "EXPIRED", "SKIPPED_BY_FOUNDER", "RENDER_FAILED"];
export const isTerminal = (day) => TERMINAL.includes(day.phase);

// Story statuses. Undo (APPROVED|REJECTED -> PENDING) is allowed until the cut is approved.
export const STORY_TRANSITIONS = {
  PENDING: ["APPROVED", "REJECTED", "REJECTED_TIMEOUT", "RED_CONFIRM_WAIT"],
  RED_CONFIRM_WAIT: ["APPROVED", "REJECTED", "REJECTED_TIMEOUT", "PENDING"],
  APPROVED: ["PENDING"], REJECTED: ["PENDING"], REJECTED_TIMEOUT: [],
};

export function newDay({ date, channel, lang }) {
  return { v: 1, date, channel, lang, phase: "IDLE", phase_started_at: null, preflight: null, pipeline: null, draft: null, stories: [], cut: null, render: null, publish: null, editor: { checked: false }, tg: { request_sent_at: null, digest_msg_id: null }, reminders_sent: [], finalized: false };
}

// Pure: returns a new day. `now` is epoch ms.
export function transition(day, to, now, patch = {}) {
  if (!(DAY_TRANSITIONS[day.phase] ?? []).includes(to)) throw new Error(`illegal day transition ${day.phase} -> ${to}`);
  return { ...day, ...patch, phase: to, phase_started_at: now };
}
export function setStory(day, sid, to, patch = {}) {
  const s = day.stories.find((x) => x.sid6 === sid);
  if (!s) throw new Error(`no story ${sid}`);
  if (!(STORY_TRANSITIONS[s.status] ?? []).includes(to)) throw new Error(`illegal story transition ${s.status} -> ${to}`);
  return { ...day, stories: day.stories.map((x) => (x === s ? { ...x, ...patch, status: to } : x)) };
}

// Windows (and antivirus scanners such as Avast) can briefly hold a file open: retry the rename a few times.
export function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return renameSync(from, to); } catch (e) {
      if (i >= 8 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1));
    }
  }
}

// Atomic save: tmp, fsync, keep the previous good file as .bak, rename. A crash at any point leaves main or .bak parseable.
export function saveDay(path, day) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w");
  try { writeFileSync(fd, JSON.stringify(day, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
  if (existsSync(path)) { try { JSON.parse(readFileSync(path, "utf8")); copyFileSync(path, `${path}.bak`); } catch { /* main is already damaged: keep the older .bak */ } }
  renameRetry(tmp, path);
}

const tryParse = (p) => { try { const d = JSON.parse(readFileSync(p, "utf8")); return d && typeof d === "object" && typeof d.phase === "string" ? d : null; } catch { return null; } };

// null = no day yet. {corrupt:true} = a file exists but neither it nor .bak parses: the gate alerts and does nothing.
export function loadDay(path) {
  if (!existsSync(path) && !existsSync(`${path}.bak`)) return null;
  const d = (existsSync(path) && tryParse(path)) || tryParse(`${path}.bak`);
  return d ?? { corrupt: true, phase: "CORRUPT", path };
}

// One writer: an exclusive pid lock. A lock whose pid is dead is stale and is taken over.
export function acquireLock(path, { pid = process.pid, alive = (p) => { try { process.kill(p, 0); return true; } catch (e) { return e.code === "EPERM"; } } } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, "wx"); writeFileSync(fd, String(pid)); closeSync(fd);
      return () => { try { if (readFileSync(path, "utf8") === String(pid)) unlinkSync(path); } catch { /* already gone */ } };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const other = Number(readFileSync(path, "utf8"));
      if (Number.isInteger(other) && other !== pid && alive(other)) throw new Error(`gate already running (pid ${other})`);
      unlinkSync(path);
    }
  }
  throw new Error("could not acquire gate lock");
}

export const dayPath = (root, channel, date) => join(root, "gate", channel, `${date}.json`);
export const lockPath = (root) => join(root, "gate", ".lock");
