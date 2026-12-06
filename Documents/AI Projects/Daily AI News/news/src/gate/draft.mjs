import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { storyIndex, parseSources, sha256 } from "./subset.mjs";
import { storyHash, isPrivate, isRed } from "./cards.mjs";
import { newNonce } from "./handlers.mjs";
import { clean, flat } from "./text.mjs";

// Thrown when the draft on disk is no longer the draft the cards were sent for.
export class DraftChanged extends Error { constructor(m) { super(m); this.name = "DraftChanged"; } }

const walk = (v, f) => (typeof v === "string" ? f(v) : Array.isArray(v) ? v.map((x) => walk(x, f)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, f)])) : v);
// Ingest normalisation: what the approver sees, what is hashed and what is posted are all this text. A script keeps its line
// breaks; every other story field is one line.
const normStory = (s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, k === "script" ? walk(v, clean) : walk(v, flat)]));
const normEpisode = (e) => ({ ...walk({ ...e, stories: undefined }, clean), stories: e.stories.map(normStory) });
const normMeta = (m) => { const n = walk(m, clean); for (const st of n.stories ?? []) for (const l of st.lines ?? []) if (typeof l.text === "string") l.text = flat(l.text); return n; };
const normSources = (t) => clean(t).split("\n").map((l) => (/^\d+\. /.test(l) ? flat(l) : l)).join("\n");

// The draft the pipeline left in out/<date>/, as the gate sees it. Hashes cover the files as read; the objects handed on are normalised.
export function loadDraft(outDir) {
  const rd = (n) => readFileSync(join(outDir, n), "utf8");
  const episodeTxt = rd("episode.json"), metaTxt = rd("episode.meta.json"), rawSources = rd("sources.txt");
  const rawEpisode = JSON.parse(episodeTxt);
  if (rawEpisode.sample === true) throw new Error("episode.json is a sample");
  const episode = normEpisode(rawEpisode), meta = normMeta(JSON.parse(metaTxt)), sourcesTxt = normSources(rawSources);
  const links = parseSources(sourcesTxt);
  const svs = storyIndex(episode, meta).map((x, i) => {
    const ap = join(outDir, meta.stories.find((m) => m.id === x.id).source_archive ?? `sources/${x.id}.json`);
    if (!existsSync(ap)) throw new Error(`source archive missing for ${x.id}`);
    return { ...x, links: links.get(x.ep.headline) ?? [], story_sha: storyHash(x.ep), archive_sha: sha256(readFileSync(ap)), normalized: JSON.stringify(normStory(rawEpisode.stories[i])) !== JSON.stringify(rawEpisode.stories[i]) };
  });
  if (svs.some((s) => !s.links.length)) throw new Error("a story has no source links in sources.txt");
  return { episode, meta, sourcesTxt, svs, draftEpisodeSha: sha256(episodeTxt), metaSha: sha256(metaTxt), sourcesSha: sha256(rawSources) };
}

export const initialStories = (draft) => draft.svs.map((s) => ({ id: s.id, sid6: s.sid6, status: "PENDING", story_sha: s.story_sha, archive_sha: s.archive_sha, is_red: isRed(s.meta), is_private: isPrivate(s.meta), card_msg_ids: { a: [], b: null }, nonce: newNonce(), red_wait: null, decided_at: null }));
