import { readFileSync, writeFileSync, openSync, closeSync, fsyncSync, renameSync, copyFileSync, existsSync, mkdirSync, unlinkSync, linkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

// Day phases. The table is data; transition() throws on any move not in it.
const SKIP_OK = ["SKIPPED_BY_FOUNDER"];
export const DAY_TRANSITIONS = {
  IDLE: ["GATHERING", "SKIPPED_PREFLIGHT", "SKIPPED_MISSED_START", ...SKIP_OK],
  GATHERING: ["DRAFTED", "SKIPPED_PIPELINE", ...SKIP_OK],
  DRAFTED: ["AWAITING_APPROVAL", "EXPIRED", ...SKIP_OK],
  AWAITING_APPROVAL: ["CUT_PROPOSED", "CUT_APPROVED", "EXPIRED", ...SKIP_OK], // CUT_APPROVED: every story decided, the gate cuts and renders by itself (CUT_PROPOSED = skip day, or an approval gone stale)
  CUT_PROPOSED: ["AWAITING_APPROVAL", "CUT_APPROVED", "EXPIRED", ...SKIP_OK],
  // Undo (-> AWAITING_APPROVAL) is open until the upload starts. RENDERED straight from CUT_APPROVED = the full-draft video was already finished.
  CUT_APPROVED: ["RENDERING", "RENDERED", "CUT_PROPOSED", "AWAITING_APPROVAL", "RENDER_FAILED", ...SKIP_OK], // CUT_PROPOSED = the approval went stale (render.max_age_h): ask again
  RENDERING: ["RENDERED", "CUT_PROPOSED", "AWAITING_APPROVAL", "RENDER_FAILED", ...SKIP_OK],
  RENDERED: ["SCHEDULED", "AWAITING_APPROVAL", "PUBLISH_FAILED", "PUBLISH_UNKNOWN", ...SKIP_OK],
  SCHEDULED: ["PUBLISHED", "PUBLISH_FAILED", "PUBLISH_UNKNOWN", "HELD", "TAKEN_DOWN"],
  PUBLISH_UNKNOWN: ["PUBLISHED", "PUBLISH_FAILED", "SCHEDULED"], // the founder (/confirm-published, /confirm-not-published) or the poster's own post list resolves it
  PUBLISHED: ["TAKEN_DOWN"],
  PUBLISH_FAILED: ["RENDERED", "SCHEDULED", "PUBLISHED", "TAKEN_DOWN"], // RENDERED = /retry or an automatic retry (only when the outcome is known: never after PUBLISH_UNKNOWN); SCHEDULED/PUBLISHED = a live post for this cut was found on the poster and adopted
  HELD: ["TAKEN_DOWN"],
  SKIPPED_PREFLIGHT: [], SKIPPED_PIPELINE: [], SKIPPED_MISSED_START: [], EXPIRED: [], SKIPPED_BY_FOUNDER: [], TAKEN_DOWN: [],
  RENDER_FAILED: ["CUT_APPROVED"], // only /rerender (same cut, same day, 2 a day); terminal otherwise
};
export const TERMINAL = ["PUBLISHED", "PUBLISH_FAILED", "PUBLISH_UNKNOWN", "HELD", "TAKEN_DOWN", "SKIPPED_PREFLIGHT", "SKIPPED_PIPELINE", "SKIPPED_MISSED_START", "EXPIRED", "SKIPPED_BY_FOUNDER", "RENDER_FAILED"];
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
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`; // unique: two writers never share a tmp file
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

// One writer: an exclusive pid lock. The lock appears atomically with its pid inside (hard link of a finished unique file), so it
// is never seen empty. A lock whose pid is dead, missing or <= 0 is stale. Taking over a stale lock is rename-then-check: we move
// the file we read aside, and only proceed if what we moved is still that same stale lock; if a competitor had already replaced it,
// we put theirs back and give up. After taking the lock we read it back and confirm it is ours.
export function acquireLock(path, { pid = process.pid, alive = (p) => { try { process.kill(p, 0); return true; } catch (e) { return e.code === "EPERM"; } } } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const own = String(pid), uniq = `${path}.${pid}.${randomBytes(4).toString("hex")}`;
  const release = () => { try { if (readFileSync(path, "utf8") === own) unlinkSync(path); } catch { /* already gone */ } };
  writeFileSync(uniq, own);
  try {
    for (let i = 0; i < 5; i++) {
      try {
        linkSync(uniq, path);
        if (readFileSync(path, "utf8") !== own) throw new Error("gate lock was taken by another process right after it was acquired");
        return release;
      } catch (e) { if (e.code !== "EEXIST") throw e; }
      let seen;
      try { seen = readFileSync(path, "utf8"); } catch (e) { if (e.code === "ENOENT") continue; throw e; }
      const other = Number(seen);
      if (Number.isInteger(other) && other > 0 && other !== pid && alive(other)) throw new Error(`gate already running (pid ${other})`);
      const moved = `${uniq}.stale`;
      try { renameSync(path, moved); } catch (e) { if (e.code === "ENOENT") continue; throw e; }
      if (readFileSync(moved, "utf8") !== seen) { // we moved a lock somebody else had just taken: restore it and back off
        try { linkSync(moved, path); } catch { /* theirs is already replaced by a newer lock */ }
        unlinkSync(moved);
        throw new Error("gate lock is being taken by another process");
      }
      unlinkSync(moved);
    }
    throw new Error("could not acquire gate lock");
  } finally { try { unlinkSync(uniq); } catch { /* gone */ } }
}

export const dayPath = (root, channel, date) => join(root, "gate", channel, `${date}.json`);
export const lockPath = (root) => join(root, "gate", ".lock");
