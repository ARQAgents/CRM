import { openSync, writeSync, fsyncSync, closeSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { manilaParts } from "./time.mjs";

// Append-only, hash-chained approver log: the only record of who approved what. Each line carries sha256(previous raw line).
// The chain detects edits and mid-file deletions; it does not stop someone with disk access from recomputing it, so the head
// is also sent off-box (Telegram) with every final result message.
export const GENESIS = "0".repeat(64);
export const EVENTS = ["request_sent", "card_sent", "approve", "reject", "undo", "red_confirm_requested", "red_confirm_typed", "cut_proposed", "cut_approved", "timeout", "expired", "skipped", "render_start", "scheduled", "hold", "published", "publish_failed", "takedown", "unauthorized"];
const sha = (s) => createHash("sha256").update(s).digest("hex");
export const sha256 = sha;

export const approvalsPath = (root, channel, date) => join(root, "approvals", channel, `${date}.jsonl`);

// Fixed key order; draft_episode_sha (what the cards showed) and cut_sha (what gets rendered) are separate on purpose.
const FIELDS = ["story_id", "text_sha256", "archive_sha256", "draft_episode_sha", "cut_sha", "typed_text", "editor_notes_sha256", "message_id", "result", "reason"];

function lastRaw(path) {
  if (!existsSync(path)) return null;
  const lines = readFileSync(path, "utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.length ? lines.at(-1) : null;
}

export function appendApproval(path, { event, now, approver, gateVersion, ...fields }) {
  if (!EVENTS.includes(event)) throw new Error(`unknown approval event "${event}"`);
  const prev = lastRaw(path);
  const seq = prev ? JSON.parse(prev).seq + 1 : 1;
  const p = manilaParts(now);
  const rec = { seq, ts_utc: new Date(now).toISOString(), ts_pht: `${p.date}T${p.hhmmss}+08:00`, approver_telegram_id: approver?.id ?? null, approver_name_at_time: approver?.name ?? null, event };
  for (const k of FIELDS) rec[k] = k === "typed_text" && fields[k] != null ? String(fields[k]).slice(0, 200) : fields[k] ?? null;
  rec.gate_version = gateVersion;
  rec.prev_hash = prev ? sha(prev) : GENESIS;
  const raw = JSON.stringify(rec);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a");
  try { writeSync(fd, `${raw}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  return { seq, head: sha(raw) };
}

// {ok, lines, head} or {ok:false, line, reason}. head = hash of the last raw line (GENESIS for an empty log).
export function verifyLog(path) {
  if (!existsSync(path)) return { ok: false, line: 0, reason: "no log file" };
  const raws = readFileSync(path, "utf8").split("\n");
  if (raws.at(-1) === "") raws.pop();
  let prev = null;
  for (const [i, raw] of raws.entries()) {
    let r;
    try { r = JSON.parse(raw); } catch { return { ok: false, line: i + 1, reason: "not valid JSON" }; }
    if (r.seq !== i + 1) return { ok: false, line: i + 1, reason: `seq ${r.seq}, expected ${i + 1}` };
    if (r.prev_hash !== (prev === null ? GENESIS : sha(prev))) return { ok: false, line: i + 1, reason: "prev_hash does not match the previous line" };
    prev = raw;
  }
  return { ok: true, lines: raws.length, head: prev === null ? GENESIS : sha(prev) };
}
