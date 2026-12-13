import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { assemble, wordsFor } from "../assemble.mjs";
import { sourcesText } from "../write.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
export const sid6 = (id) => id.slice(0, 6);

// Episode stories carry no id; the meta does. They are joined by headline, which must be unique and present on both sides.
export function storyIndex(episode, meta) {
  const byHead = new Map();
  for (const m of meta.stories) {
    const h = m.lines?.find((l) => l.id === "H")?.text;
    if (!h) throw new Error(`meta story ${m.id} has no headline line`);
    if (byHead.has(h)) throw new Error(`duplicate headline "${h}"`);
    byHead.set(h, m);
  }
  const out = episode.stories.map((s) => {
    const m = byHead.get(s.headline);
    if (!m) throw new Error(`episode story "${s.headline}" has no meta entry`);
    return { id: m.id, sid6: sid6(m.id), ep: s, meta: m };
  });
  if (out.length !== meta.stories.length) throw new Error("episode and meta disagree on the number of stories");
  if (new Set(out.map((x) => x.sid6)).size !== out.length) throw new Error("story id prefixes collide");
  return out;
}

// sources.txt back into {headline -> [{outlet,url}]}
export function parseSources(txt) {
  const map = new Map();
  let cur = null;
  for (const line of txt.split("\n")) {
    const h = /^\d+\. (.+)$/.exec(line);
    if (h) { cur = []; map.set(h[1], cur); continue; }
    const l = /^ {3}(.+?): (\S+)$/.exec(line);
    if (l && cur) cur.push({ outlet: l[1], url: l[2] });
  }
  return map;
}

// Pure and deterministic: the approved subset of a draft as a new episode. No LLM. 4 -> 3 works, < minStories is refused.
// The caption, intro rundown, bridge (dropped if one region is left) and sources.txt are regenerated from the existing templates.
export function buildCut({ episode, meta, sourcesTxt, approvedIds, templates, minStories = 3 }) {
  const idx = storyIndex(episode, meta);
  const keep = idx.filter((x) => approvedIds.includes(x.id));
  if (keep.length !== approvedIds.length) throw new Error("approved id not found in the draft");
  if (keep.length < minStories) throw new Error(`only ${keep.length} stories approved, need ${minStories}`);
  const { episode: cutEp, caption, words, warnings } = assemble({ date: episode.date, lang: episode.lang, stories: keep.map((x) => x.ep), templates, band: episode.stories.length >= 6 ? { ...wordsFor(episode.stories.length), hardMin: 150 } : null });
  const links = parseSources(sourcesTxt);
  const order = cutEp.stories.map((s) => s.headline);
  const src = sourcesText({ date: episode.date, items: order.map((h) => { if (!links.has(h)) throw new Error(`no sources for "${h}"`); return { headline: h, links: links.get(h) }; }) });
  const episodeJson = JSON.stringify(cutEp, null, 2);
  const cutMeta = { date: episode.date, lang: episode.lang, run_id: meta.run_id, draft_episode_sha: null, story_ids: order.map((h) => idx.find((x) => x.ep.headline === h).id), dropped_ids: idx.filter((x) => !approvedIds.includes(x.id)).map((x) => x.id), words, warnings };
  return { files: { "episode.json": episodeJson, "caption.txt": caption, "sources.txt": src }, cutMeta, cutSha: cutShaOf({ "episode.json": episodeJson, "caption.txt": caption, "sources.txt": src }), captionSha: sha(caption), episode: cutEp, caption, words };
}

// One hash over everything the approver saw in message C and everything the renderer consumes.
export const cutShaOf = (f) => sha([f["episode.json"], f["caption.txt"], f["sources.txt"]].join("\0"));

export function hashCutDir(dir) {
  const f = Object.fromEntries(["episode.json", "caption.txt", "sources.txt"].map((n) => [n, readFileSync(join(dir, n), "utf8")]));
  return { cutSha: cutShaOf(f), captionSha: sha(f["caption.txt"]), episodeSha: sha(f["episode.json"]) };
}

// Writes out/<date>/cut/ and never touches the draft files next to it. tmp then rename per file; meta.json goes last.
export function writeCut(cutDir, cut, draftEpisodeSha) {
  mkdirSync(cutDir, { recursive: true });
  const meta = JSON.stringify({ ...cut.cutMeta, draft_episode_sha: draftEpisodeSha, cut_sha: cut.cutSha }, null, 2);
  for (const [name, data] of [...Object.entries(cut.files), ["meta.json", meta]]) { const p = join(cutDir, name); writeFileSync(`${p}.tmp`, data); renameSync(`${p}.tmp`, p); }
}

export const sha256 = sha;
