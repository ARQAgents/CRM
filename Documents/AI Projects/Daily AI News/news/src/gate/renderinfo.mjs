import { readFileSync, existsSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { redactErr, shortPaths } from "./text.mjs";
import { CHECK_EXIT, TIMEOUT_EXIT } from "./decide.mjs";

// What the founder is told when a render fails or was healed. Everything here is bound for Telegram: one line, paths cut to file
// names, secrets masked (redactErr), no stack traces.
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
// The runner writes this line into the render log at every start: only what follows the last one belongs to the run being reported.
export const RUN_MARKER = "##ARQ-RENDER-RUN";
const CLEAN = /\b(0|no|zero) (errors?|failures?|failed|warnings?)\b/i; // "0 errors" is a success line, not a failure
const GOOD = /error|fatal|crash|fail|exception|cannot|can't|not found|enoent|invalid|refused|timed? ?out|exited|killed|memory/i;
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

// The last meaningful line of the render log: the last one that reads like an error, else the last non-empty line.
export function lastLogLine(logPath, tail = 16384) {
  if (!existsSync(logPath)) return null;
  const size = statSync(logPath).size, len = Math.min(size, tail), buf = Buffer.alloc(len);
  const fd = openSync(logPath, "r");
  try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
  const text = buf.toString("utf8").replace(ANSI, ""), at = text.lastIndexOf(RUN_MARKER);
  const lines = (at >= 0 ? text.slice(at) : text).split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !l.startsWith(RUN_MARKER));
  const line = [...lines].reverse().find((l) => GOOD.test(l) && !CLEAN.test(l)) ?? lines.at(-1);
  return line ? redactErr(shortPaths(line), 200) : null;
}

// Why a render exited: the check finding (exit 3), the time limit (124), or the log's last error line.
export function renderDetail({ exit, stageDir, logPath, timeoutMin }) {
  if (exit === TIMEOUT_EXIT) return `timed out after ${timeoutMin} min`;
  if (exit === CHECK_EXIT) {
    const cf = readJson(join(stageDir, "check-failed.json"));
    if (cf?.summary) return redactErr(`check failed: ${shortPaths(cf.summary)}`, 240);
  }
  return lastLogLine(logPath) ?? "no error line in the render log";
}

// "auto-fixed text size: #s2-fv 241->218px" when the build had to shrink something, else null.
export function healNote(stageDir) {
  const h = readJson(join(stageDir, "heal.json"));
  if (!h?.fixes?.length) return null;
  return redactErr(`auto-fixed text size: ${h.fixes.map((x) => `${x.selector} ${x.from ? `${x.from}->${x.to}px` : `zoom ${x.zoom}`}`).join(", ")}`, 160);
}
