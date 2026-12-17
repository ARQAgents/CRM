import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { assemble } from "../../src/assemble.mjs";
import { sourcesText } from "../../src/write.mjs";
import { loadConfig } from "../../src/config.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const words = (n, seed) => Array.from({ length: n }, (_, i) => `${seed}${i}`).join(" ");

// A realistic Haiku-path draft on disk: episode.json, episode.meta.json, caption.txt, sources.txt, sources/<id>.json.
// specs: [{region, red?, privateName?, wire?}]. Returns {outDir, episode, meta, ids}.
export function makeDraft(outRoot, { date = "2026-12-07", specs = [{ region: "global" }, { region: "global" }, { region: "ph" }, { region: "ph" }], lang = "en" } = {}) {
  const templates = loadConfig().templates;
  const stories = specs.map((sp, i) => ({
    id: `${(0xa1b2c3d400 + i * 0x1111111).toString(16).slice(0, 10)}`, region: sp.region, tag: "AI TOOLS", headline: `Story ${i + 1} headline for ${sp.region}`,
    script: `Story ${i + 1} opens here. ${words(sp.words ?? 100, `w${i}x`)}.`, why: `Why story ${i + 1} matters to a small business.`, sources: [`Outlet${i}`],
  }));
  const { episode, caption } = assemble({ date, lang, stories, templates });
  const byH = Object.fromEntries(stories.map((s) => [s.headline, s]));
  const ordered = episode.stories.map((e) => ({ ...byH[e.headline], spec: specs[stories.findIndex((s) => s.headline === e.headline)] }));
  const links = (s, i) => [{ outlet: `Outlet${i}`, url: `https://outlet${i}.example/a/${s.id}` }, { outlet: "Wire Two", url: `https://wire2.example/b/${s.id}` }];
  const sourcesTxt = sourcesText({ date, items: ordered.map((s, i) => ({ headline: s.headline, links: links(s, i) })) });
  const meta = {
    run_id: `${date}-r1`, date, lang, model: "fake", provider: "anthropic", words: {}, warnings: [],
    stories: stories.map((s, i) => ({
      id: s.id, region: s.region, outlet: `Outlet${i}`, url: `https://outlet${i}.example/a/${s.id}`, source_urls: [], ledger_id: s.id,
      lines: [
        { id: "H", field: "headline", text: s.headline, asserter: "reporter", support: `Support for the headline of ${i + 1}.`, support_ids: ["S1"], copy_max_run: 3 },
        { id: "S1", field: "script", text: s.script.split(". ")[0] + ".", asserter: "quoted:Vince Yamat", support: `Verbatim sentence for line one of story ${i + 1}.`, support_ids: ["S2"], copy_max_run: 5 },
        { id: "W", field: "why", text: s.why, template: false },
      ],
      named: [{ name: "Globe Telecom", kind: "entity", public: null }, specs[i].privateName ? { name: "Juan Dela Cruz", kind: "person", public: false } : { name: "Vince Yamat", kind: "person", public: true }],
      copy_overlap: { max_run: 5, limit: 8 }, wire: specs[i].wire ? "AP" : null, wire_evidence: specs[i].wire ? "dateline: (AP) --" : null,
      ...(specs[i].red ? { allegation: true, red: true, allegation_detail: { allegation: true, words: ["fraud"], lines: ["S1"], independent_sources: ["outlet.example", "wire2.example"], corroborated: true } } : { allegation: false, red: false }),
      source_archive: `sources/${s.id}.json`,
    })),
    dropped: [{ id: "dead000001", title: "A dropped story", reason: "allegation_uncorroborated", flags: [{ code: "x" }], actions: [{ action: "drop_story" }] }],
  };
  const outDir = join(outRoot, date);
  mkdirSync(join(outDir, "sources"), { recursive: true });
  const epJson = JSON.stringify(episode, null, 2);
  writeFileSync(join(outDir, "episode.json"), epJson);
  writeFileSync(join(outDir, "episode.meta.json"), JSON.stringify(meta, null, 2));
  writeFileSync(join(outDir, "caption.txt"), caption);
  writeFileSync(join(outDir, "sources.txt"), sourcesTxt);
  for (const s of stories) writeFileSync(join(outDir, "sources", `${s.id}.json`), JSON.stringify({ id: s.id, sha256: sha(s.id), window_text: "..." }));
  return { outDir, episode, meta, ids: episode.stories.map((e) => byH[e.headline].id), allIds: stories.map((s) => s.id) };
}
export { sha };
