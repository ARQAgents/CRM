import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { clean } from "./text.mjs";

// Editor pass file contract. The producer (Claude Desktop task or a no-tools API call) is swappable; this is the only thing the gate trusts.
// Notes are untrusted text: validated by hand, stripped, shown as plain text, never fed to an LLM and never able to change state.
export const MAX_BYTES = 64 * 1024, MAX_NOTES = 5, MAX_NOTE_CHARS = 300;
const SEV = ["none", "note", "concern"], TYPES = ["unsupported", "distorted", "private_person", "allegation", "tone", "clarity", "other"];
const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);

export const editorDir = (root, date) => join(root, "editor", date);

// Copy only the review inputs to editor/<date>/in/ and drop READY, so the producer never sees (or writes) anything else.
export function stageInputs(outDir, dir) {
  const inDir = join(dir, "in");
  mkdirSync(join(inDir, "sources"), { recursive: true });
  for (const f of ["episode.json", "episode.meta.json", "caption.txt", "sources.txt"]) copyFileSync(join(outDir, f), join(inDir, f));
  const sd = join(outDir, "sources");
  if (existsSync(sd)) for (const f of readdirSync(sd)) copyFileSync(join(sd, f), join(inDir, "sources", f));
  writeFileSync(join(dir, "READY"), "");
}

// -> {status:"missing"|"invalid"|"stale"|"ok", reason?, sha?, byStory?: Map(id -> {severity, notes}), overall?}
export function readNotes(dir, { episodeSha, storyIds }) {
  const p = join(dir, "notes.json");
  if (!existsSync(p)) return { status: "missing" };
  try {
    if (statSync(p).size > MAX_BYTES) return { status: "invalid", reason: "file too large" };
    const raw = readFileSync(p, "utf8");
    const j = JSON.parse(raw);
    const sha = createHash("sha256").update(raw).digest("hex");
    if (!isObj(j) || !Array.isArray(j.stories)) return { status: "invalid", reason: "shape", sha };
    if (j.episode_sha256 !== episodeSha) return { status: "stale", sha };
    const byStory = new Map();
    for (const s of j.stories) {
      if (!isObj(s) || typeof s.id !== "string" || !SEV.includes(s.severity) || !Array.isArray(s.notes) || s.notes.length > MAX_NOTES) return { status: "invalid", reason: "story entry", sha };
      if (!storyIds.includes(s.id)) return { status: "invalid", reason: "unknown story id", sha };
      const notes = [];
      for (const n of s.notes) {
        if (!isObj(n) || typeof n.text !== "string" || n.text.length > MAX_NOTE_CHARS) return { status: "invalid", reason: "note", sha };
        if (n.type !== undefined && !TYPES.includes(n.type)) return { status: "invalid", reason: "note type", sha };
        notes.push({ line: typeof n.line === "string" ? clean(n.line).slice(0, 8) : null, type: n.type ?? "other", text: clean(n.text) });
      }
      byStory.set(s.id, { severity: s.severity, notes });
    }
    return { status: "ok", sha, byStory, overall: j.overall === "concerns" ? "concerns" : "ok" };
  } catch { return { status: "invalid", reason: "not JSON" }; }
}
