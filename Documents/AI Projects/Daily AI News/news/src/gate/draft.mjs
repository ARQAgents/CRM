import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { storyIndex, parseSources, sha256 } from "./subset.mjs";
import { storyHash, isPrivate, isRed } from "./cards.mjs";
import { newNonce } from "./handlers.mjs";

// The draft the pipeline left in out/<date>/, as the gate sees it. Everything is hashed as read; nothing is rewritten.
export function loadDraft(outDir) {
  const rd = (n) => readFileSync(join(outDir, n), "utf8");
  const episodeTxt = rd("episode.json"), metaTxt = rd("episode.meta.json"), sourcesTxt = rd("sources.txt");
  const episode = JSON.parse(episodeTxt), meta = JSON.parse(metaTxt);
  if (episode.sample === true) throw new Error("episode.json is a sample");
  const links = parseSources(sourcesTxt);
  const svs = storyIndex(episode, meta).map((x) => {
    const ap = join(outDir, meta.stories.find((m) => m.id === x.id).source_archive ?? `sources/${x.id}.json`);
    if (!existsSync(ap)) throw new Error(`source archive missing for ${x.id}`);
    return { ...x, links: links.get(x.ep.headline) ?? [], story_sha: storyHash(x.ep), archive_sha: JSON.parse(readFileSync(ap, "utf8")).sha256 };
  });
  if (svs.some((s) => !s.links.length)) throw new Error("a story has no source links in sources.txt");
  return { episode, meta, sourcesTxt, svs, draftEpisodeSha: sha256(episodeTxt), metaSha: sha256(metaTxt) };
}

export const initialStories = (draft) => draft.svs.map((s) => ({ id: s.id, sid6: s.sid6, status: "PENDING", story_sha: s.story_sha, archive_sha: s.archive_sha, is_red: isRed(s.meta), is_private: isPrivate(s.meta), card_msg_ids: { a: [], b: null }, nonce: newNonce(), red_wait: null, decided_at: null }));
