import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCut, writeCut, hashCutDir, storyIndex, parseSources } from "../src/gate/subset.mjs";
import { validateEpisode } from "../../video/validate.mjs";
import { loadConfig } from "../src/config.mjs";
import { makeDraft, sha } from "./helpers/gate-draft.mjs";

const templates = loadConfig().templates;
const load = (d) => ({ episode: JSON.parse(readFileSync(join(d.outDir, "episode.json"), "utf8")), meta: JSON.parse(readFileSync(join(d.outDir, "episode.meta.json"), "utf8")), sourcesTxt: readFileSync(join(d.outDir, "sources.txt"), "utf8"), templates });
const tmp = () => mkdtempSync(join(tmpdir(), "gate-"));

test("acc6: 4 stories, 3 approved -> valid cut with matching caption and sources, draft files untouched", () => {
  const d = makeDraft(tmp()); const inp = load(d);
  const cut = buildCut({ ...inp, approvedIds: d.ids.slice(0, 3) });
  validateEpisode(cut.episode);
  assert.equal(cut.episode.stories.length, 3);
  assert.ok(cut.words.total >= 300);
  for (const s of cut.episode.stories) assert.ok(cut.caption.includes(s.headline) || cut.caption.includes(s.tag));
  assert.ok(!cut.caption.includes(inp.episode.stories[3].headline));
  assert.ok(!cut.files["sources.txt"].includes(inp.episode.stories[3].headline));
  assert.ok(cut.files["sources.txt"].includes("https://wire2.example/b/"));
  assert.ok(cut.caption.length <= 600);
  assert.ok(cut.caption.includes("Corrections: ryan@arqagents.com") && !/https?:/.test(cut.caption)); // acc16
  const before = readdirSync(d.outDir).sort();
  const draftSha = sha(readFileSync(join(d.outDir, "episode.json"), "utf8"));
  writeCut(join(d.outDir, "cut"), cut, draftSha);
  assert.deepEqual(readdirSync(d.outDir).sort(), [...before, "cut"].sort());
  assert.equal(sha(readFileSync(join(d.outDir, "episode.json"), "utf8")), draftSha);
  assert.deepEqual(readdirSync(join(d.outDir, "cut")).sort(), ["caption.txt", "episode.json", "meta.json", "sources.txt"]);
  const m = JSON.parse(readFileSync(join(d.outDir, "cut", "meta.json"), "utf8"));
  assert.equal(m.draft_episode_sha, draftSha); assert.equal(m.cut_sha, cut.cutSha); assert.notEqual(m.cut_sha, draftSha);
  assert.equal(hashCutDir(join(d.outDir, "cut")).cutSha, cut.cutSha);
});

test("acc6: deterministic recompute; 4 -> 2 refused; unknown id refused", () => {
  const d = makeDraft(tmp()); const inp = load(d);
  const a = buildCut({ ...inp, approvedIds: d.ids.slice(0, 3) }), b = buildCut({ ...inp, approvedIds: d.ids.slice(0, 3) });
  assert.equal(a.cutSha, b.cutSha);
  assert.notEqual(a.cutSha, buildCut({ ...inp, approvedIds: d.ids.slice(1) }).cutSha);
  assert.throws(() => buildCut({ ...inp, approvedIds: d.ids.slice(0, 2) }), /only 2 stories approved/);
  assert.throws(() => buildCut({ ...inp, approvedIds: [...d.ids.slice(0, 2), "ffffffffff"] }), /not found/);
});

test("subset: the bridge is dropped when only one region is left, kept when both remain", () => {
  const d = makeDraft(tmp(), { specs: [{ region: "global" }, { region: "global" }, { region: "global" }, { region: "ph" }] }); const inp = load(d);
  assert.ok(inp.episode.bridge);
  const globalOnly = buildCut({ ...inp, approvedIds: d.ids.slice(0, 3) });
  assert.equal(globalOnly.episode.bridge, undefined);
  assert.equal(globalOnly.episode.stories.length, 3);
  const mixed = buildCut({ ...inp, approvedIds: d.ids.slice(1) });
  assert.ok(mixed.episode.bridge);
});

test("subset: storyIndex fails loudly on a headline mismatch; parseSources round trips", () => {
  const d = makeDraft(tmp()); const inp = load(d);
  inp.episode.stories[0].headline = "Changed";
  assert.throws(() => storyIndex(inp.episode, inp.meta), /no meta entry/);
  const m = parseSources(load(d).sourcesTxt);
  assert.equal(m.size, 4);
  assert.equal([...m.values()][0].length, 2);
});
