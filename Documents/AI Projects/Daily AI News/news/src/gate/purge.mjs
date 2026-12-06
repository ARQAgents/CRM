import { lstatSync, readdirSync, readFileSync, rmSync, rmdirSync, existsSync } from "node:fs";
import { join, resolve, sep, basename } from "node:path";
import { addDays, manilaDate } from "./time.mjs";

// Retention (SPEC-phase2, docs/retention.md). Pure planning first, deletion second, and only ever of names this file lists:
// anything else in a folder is left alone. Symlinks are never followed or deleted. dry-run is the default everywhere.
export const RETENTION = { long_days: 730, short_days: 90 };
const DATE_DIR = /^(\d{4}-\d{2}-\d{2})(-dry)?$/;
const OUT_LONG = ["episode.json", "episode.meta.json", "caption.txt", "sources.txt", "sources", "takedown.json", "editor-notes.json", "editor-notes.md", "editor-notes.txt"];
const OUT_SHORT = ["candidates.json", "gather.json", "run.log.json"];
const CUT_LONG = ["episode.json", "caption.txt", "sources.txt", "meta.json"];

const kind = (p) => { try { const s = lstatSync(p); return s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : "file"; } catch { return null; } };
const bytesOf = (p) => { const k = kind(p); if (k === "file") return lstatSync(p).size; if (k !== "dir") return 0; return readdirSync(p).reduce((n, f) => n + bytesOf(join(p, f)), 0); };

export function planPurge({ root, outRoot, channel, now, retention = {}, uploadsDir = null }) {
  const { long_days, short_days } = { ...RETENTION, ...retention };
  const today = manilaDate(now);
  const longCut = addDays(today, -long_days), shortCut = addDays(today, -short_days);
  const items = [], skipped = [];
  const add = (path, cls, date) => {
    const k = kind(path);
    if (!k) return;
    if (k === "link") { skipped.push({ path, why: "symlink" }); return; }
    items.push({ path, cls, date, bytes: bytesOf(path) });
  };
  const oldLong = (date) => date < longCut, oldShort = (date) => date < shortCut;
  const hold = (outDir) => { // a takedown keeps its day's evidence for the full long period counted from the takedown, not from the day
    try { const rs = JSON.parse(readFileSync(join(outDir, "takedown.json"), "utf8")).requests ?? []; const last = Math.max(...rs.map((r) => Date.parse(r.requested_at)).filter(Number.isFinite)); return Number.isFinite(last) && manilaDate(last) >= longCut; } catch { return false; }
  };

  if (existsSync(outRoot)) for (const d of readdirSync(outRoot)) {
    const m = DATE_DIR.exec(d); if (!m || kind(join(outRoot, d)) !== "dir") continue;
    const date = m[1], dir = join(outRoot, d), held = hold(dir);
    if (oldShort(date)) {
      for (const f of OUT_SHORT) add(join(dir, f), "short", date);
      for (const f of readdirSync(dir)) if (/\.mp4$/i.test(f)) add(join(dir, f), "short", date);
      const cut = join(dir, "cut");
      if (kind(cut) === "dir") { for (const f of readdirSync(cut)) if (/\.mp4(\.tmp)?$/i.test(f)) add(join(cut, f), "short", date); add(join(cut, "render"), "short", date); }
    }
    if (oldLong(date) && !held) {
      for (const f of OUT_LONG) add(join(dir, f), "long", date);
      for (const f of CUT_LONG) add(join(dir, "cut", f), "long", date);
    }
  }
  const dated = (dir, re, cls, isOld) => { if (!existsSync(dir)) return; for (const f of readdirSync(dir)) { const m = re.exec(f); if (m && isOld(m[1])) add(join(dir, f), cls, m[1]); } };
  const heldDate = (date) => hold(join(outRoot, date));
  dated(join(root, "approvals", channel), /^(\d{4}-\d{2}-\d{2})\.jsonl$/, "long", (d) => oldLong(d) && !heldDate(d));
  dated(join(root, "gate", channel), /^(\d{4}-\d{2}-\d{2})\.json(\.bak)?$/, "long", (d) => oldLong(d) && !heldDate(d));
  dated(join(root, "editor"), /^(\d{4}-\d{2}-\d{2})$/, "long", (d) => oldLong(d) && !heldDate(d));
  dated(join(root, "logs"), /^(?:pipeline|render)-(\d{4}-\d{2}-\d{2})\.log$/, "short", oldShort);
  dated(join(root, "run"), /^(\d{4}-\d{2}-\d{2})-(?:pipeline|render)\.json$/, "short", oldShort);
  // the poster's own copy of an uploaded video: only the exact file a gate day recorded, never anything else in its folder
  if (uploadsDir && existsSync(join(root, "gate", channel))) for (const f of readdirSync(join(root, "gate", channel))) {
    const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(f); if (!m || !oldShort(m[1])) continue;
    try { const file = JSON.parse(readFileSync(join(root, "gate", channel, f), "utf8")).publish?.upload_file; if (file && /^[\w.-]+$/.test(file)) add(join(uploadsDir, basename(file)), "short", m[1]); } catch { /* unreadable day file: leave it */ }
  }
  return { today, items, skipped, totalBytes: items.reduce((n, i) => n + i.bytes, 0) };
}

// Deletes only inside the folders it was given (root, outRoot, uploadsDir); a path that resolves elsewhere is refused.
export function runPurge({ apply = false, allowedRoots, log = () => {}, ...plan }) {
  const p = planPurge(plan);
  const inside = (path) => allowedRoots.some((r) => resolve(path).startsWith(resolve(r) + sep));
  let deleted = 0, freed = 0; const errors = [];
  for (const it of p.items) {
    log({ evt: apply ? "purge_delete" : "purge_would_delete", path: it.path, cls: it.cls, date: it.date, bytes: it.bytes });
    if (!apply) continue;
    if (!inside(it.path)) { errors.push({ path: it.path, error: "outside the allowed folders" }); continue; }
    try { rmSync(it.path, { recursive: true, force: true }); deleted++; freed += it.bytes; } catch (e) { errors.push({ path: it.path, error: e.message }); }
  }
  if (apply && existsSync(plan.outRoot)) for (const d of readdirSync(plan.outRoot)) { // a date folder left empty goes too
    const dir = join(plan.outRoot, d); if (!DATE_DIR.test(d) || kind(dir) !== "dir") continue;
    const cut = join(dir, "cut"); try { if (kind(cut) === "dir" && !readdirSync(cut).length) rmdirSync(cut); if (!readdirSync(dir).length) rmdirSync(dir); } catch { /* not empty / busy */ }
  }
  const summary = { evt: "purge_summary", apply, candidates: p.items.length, bytes: p.totalBytes, deleted, freed, skipped: p.skipped.length, errors: errors.length };
  log(summary);
  return { ...p, deleted, freed, errors, summary };
}
