import { openSync, writeSync, fsyncSync, closeSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { manilaParts } from "./time.mjs";

// Append-only, hash-chained approver log: the only record of who approved what. Each line carries sha256(previous raw line).
// The chain detects edits and mid-file deletions; it does not stop someone with disk access from recomputing it, so the head
// is also sent off-box (Telegram) with every decision message and the final result message.
export const GENESIS = "0".repeat(64);
export const EVENTS = ["request_sent", "card_sent", "approve", "reject", "undo", "red_confirm_requested", "red_confirm_typed", "red_wait_lapse", "cut_proposed", "cut_approved", "cut_auto", "timeout", "expired", "skipped", "render_start", "scheduled", "hold", "published", "publish_failed", "takedown", "retry", "auto_retry", "unknown_resolved", "rerender", "state", "confirm_published", "confirm_not_published"];
const sha = (s) => createHash("sha256").update(s).digest("hex");
export const sha256 = sha;

export const approvalsPath = (root, channel, date) => join(root, "approvals", channel, `${date}.jsonl`);

// Fixed key order; draft_episode_sha (what the cards showed) and cut_sha (what gets rendered) are separate on purpose.
const FIELDS = ["story_id", "text_sha256", "archive_sha256", "draft_episode_sha", "cut_sha", "mp4_sha256", "caption_sha256", "video_delivered_at", "last_decision_at", "scheduled_for", "typed_text", "editor_notes_sha256", "message_id", "result", "reason"];

// Raw lines of the log without the empty tail. tornTail = the file does not end in a newline (a crash mid-write).
function rawLines(path) {
  if (!existsSync(path)) return { lines: [], tornTail: false };
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return { lines, tornTail: text.length > 0 && !text.endsWith("\n") };
}
const parseLine = (raw) => { try { return { r: JSON.parse(raw) }; } catch { return { bad: "not valid JSON" }; } };
const asRecord = (raw) => { const { r } = parseLine(raw); return r && typeof r === "object" && !Array.isArray(r) ? r : null; };

export function appendApproval(path, { event, now, approver, gateVersion, ...fields }) {
  if (!EVENTS.includes(event)) throw new Error(`unknown approval event "${event}"`);
  // A damaged tail never stops logging: the next line goes on a fresh line, numbered by line count and chained to the damaged
  // line's bytes, so verifyLog still points at exactly the damaged line.
  const { lines, tornTail } = rawLines(path);
  const prev = lines.length ? lines.at(-1) : null;
  const seq = lines.length + 1;
  const p = manilaParts(now);
  const rec = { seq, ts_utc: new Date(now).toISOString(), ts_pht: `${p.date}T${p.hhmmss}+08:00`, approver_telegram_id: approver?.id ?? null, approver_name_at_time: approver?.name ?? null, event };
  for (const k of FIELDS) rec[k] = k === "typed_text" && fields[k] != null ? String(fields[k]).slice(0, 200) : fields[k] ?? null;
  rec.gate_version = gateVersion;
  rec.prev_hash = prev ? sha(prev) : GENESIS;
  const raw = JSON.stringify(rec);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a");
  try { writeSync(fd, `${tornTail ? "\n" : ""}${raw}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  return { seq, head: sha(raw) };
}

// {ok, lines, head} or {ok:false, line, reason}. head = hash of the last raw line (GENESIS for an empty log). Never throws on a damaged file.
export function verifyLog(path) {
  if (!existsSync(path)) return { ok: false, line: 0, reason: "no log file" };
  const { lines: raws, tornTail } = rawLines(path);
  let prev = null;
  for (const [i, raw] of raws.entries()) {
    const r = asRecord(raw);
    if (!r) return { ok: false, line: i + 1, reason: i === raws.length - 1 && tornTail ? "torn last line (crash during a write)" : parseLine(raw).bad ?? "not a JSON object" };
    if (r.seq !== i + 1) return { ok: false, line: i + 1, reason: `seq ${r.seq}, expected ${i + 1}` };
    if (r.prev_hash !== (prev === null ? GENESIS : sha(prev))) return { ok: false, line: i + 1, reason: "prev_hash does not match the previous line" };
    prev = raw;
  }
  return { ok: true, lines: raws.length, head: prev === null ? GENESIS : sha(prev) };
}

// Parsed records of a log (damaged lines skipped): what the gate re-reads before it publishes.
export const readApprovals = (path) => rawLines(path).lines.map(asRecord).filter(Boolean);
