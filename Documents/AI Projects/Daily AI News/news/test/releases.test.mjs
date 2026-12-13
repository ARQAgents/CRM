// Model-release slot: detection, backlog, planning, and a 6-story episode through the write stage (fake Ollama).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.mjs";
import { createLog } from "../src/log.mjs";
import { createClient } from "../src/llm/ollama.mjs";
import { writeStage } from "../src/write.mjs";
import { assemble, wordsFor } from "../src/assemble.mjs";
import { enrich } from "../src/cluster.mjs";
import { compileRelease, matchTitle, modelKey, detectReleases, planQueue, readBacklog, writeBacklog, removeFromBacklog } from "../src/releases.mjs";
import { startFakeOllama } from "./helpers/fake-ollama.mjs";
import { validateEpisode } from "../../video/validate.mjs";

const cfg0 = loadConfig({ env: { NEWS_PROVIDER: "ollama" } });
const rc = cfg0.releases, rx = compileRelease(rc, cfg0.scoring), stop = new Set(cfg0.stoplist.stop);
const DATE = "2026-12-10", T = Date.parse("2026-12-10T00:00:00Z");

let fake, dir;
before(async () => { fake = await startFakeOllama(); });
after(() => fake.close());
beforeEach(() => { fake.state.inject = {}; dir = mkdtempSync(join(tmpdir(), "rel-")); });

const mem = (title, o = {}) => ({ source: "techcrunch", outlet: "TechCrunch", url: `https://x.test/${encodeURIComponent(title)}`, title, summary: "", tier: 2, region: "global", published: T, gate: "ai", ...o });
const lab = (title, o = {}) => mem(title, { source: "openai", outlet: "OpenAI", tier: 1, url: `https://openai.test/${encodeURIComponent(title)}`, ...o });
const clus = (members, id = "c1") => ({ id, region: "global", members, score: 50, breakdown: {}, actionable: true, topic: null, newest: T, tier: 1 });

test("matchTitle: positives", () => {
  for (const t of ["OpenAI launches GPT-5.5 with a larger context window", "Introducing Claude Opus 5", "Google unveils Gemini 3 Flash", "Meta releases Llama 5 as open weights", "DeepSeek debuts V4 model", "xAI rolls out Grok 5 to all users", "Mistral announces Mixtral Large 3 - The Verge", "Nvidia introduces Nemotron 5 for agents", "Alibaba releases Qwen 4"])
    assert.ok(matchTitle(t, rx), t);
});
test("matchTitle: negatives (rumor, funding, benchmark, lawsuit, no family, no verb)", () => {
  for (const t of ["OpenAI could launch GPT-6 next month", "GPT-6 leak: what we know", "Anthropic raises $5 billion as Claude demand grows", "Claude Opus 5 tops benchmark leaderboard", "Authors sue OpenAI over GPT training data", "OpenAI reportedly introduces GPT-6", "Why Gemini still struggles with maps", "Nvidia launches a new data center in Texas", "Anthropic launches Claude Code on the web", "GPT-5 vs Claude Opus: which is better?", "Meta plans to release Llama 6 later this year"])
    assert.ok(!matchTitle(t, rx), t);
});
test("modelKey: same model, different wording", () => {
  assert.equal(modelKey("OpenAI launches GPT-5.5 today", rx), "gpt 55");
  assert.equal(modelKey("Introducing Claude Opus 5", rx), "claude opus 5");
  assert.equal(modelKey("Google unveils Gemini 3 Flash is now available", rx), "gemini 3 flash");
  assert.equal(modelKey("Anthropic launches Claude", rx), null);
});

test("detectReleases: lab feed qualifies alone; two outlets qualify; one outlet does not; ph ignored; ranked", () => {
  const cs = [
    clus([lab("Introducing GPT-5.5")], "lab"),
    clus([mem("Anthropic releases Claude Opus 5", { outlet: "TechCrunch" }), mem("Claude Opus 5 released by Anthropic", { outlet: "The Verge", source: "verge" })], "two"),
    clus([mem("Mistral launches Mistral Large 4")], "one"),
    { ...clus([lab("Introducing GPT-5.5")], "ph"), region: "ph" },
    clus([mem("Anthropic releases Claude Opus 5 benchmark results", { outlet: "A" }), mem("Claude Opus 5 benchmark launches", { outlet: "B", source: "ars" })], "bench"),
  ];
  cs[1].score = 70;
  const got = detectReleases(cs, { rx, rc, date: DATE });
  assert.deepEqual(got.map((g) => g.c.id), ["two", "lab"]);
  assert.equal(got[0].entry.queued, DATE);
});

const entry = (id, key, queued, title = `Launch ${id}`, o = {}) => ({ id, key, queued, topic: null, score: 1, breakdown: {}, actionable: true, members: [mem(`Acme launches ${title}`, { url: `https://x.test/${id}`, ...o })] });
const plan = (backlog, fresh = [], ledgerRows = [], date = DATE) =>
  planQueue({ backlog, fresh: fresh.map((entry) => ({ entry })), ledgerRows, ledgerItems: ledgerRows.map(() => null).filter(Boolean), date, rc, rx, stop });

test("planQueue: backlog oldest first, then fresh; expiry after 5 days; dedupe by id, url and model name", () => {
  const q = plan(
    [entry("b2", "gpt 6", "2026-12-08"), entry("b1", "claude 9", "2026-12-06"), entry("old", "x 1", "2026-12-04")],
    [entry("f1", "gemini 9", DATE), entry("f2", "gpt 6", DATE), entry("b1", "claude 9", DATE), entry("f3", "q", DATE, "u", { url: "https://x.test/b2" })],
  );
  assert.deepEqual(q.map((e) => e.id), ["b1", "b2", "f1"]); // old expired (6 days), f2 same model as b2, b1 repeated, f3 same url as b2
});
test("planQueue: anything already in the ledger is never re-queued", () => {
  const row = { id: "z", date: "2026-12-09", state: "drafted", region: "global", title_norm: "openai launches gpt-5.5 today", canonical_urls: [], entities: [], numbers: [], outlets: [] };
  const q = plan([entry("b1", "gpt 55", "2026-12-09")], [entry("f1", "gemini 9", DATE)], [row]);
  assert.deepEqual(q.map((e) => e.id), ["f1"]);
});

test("backlog file: atomic round trip, corrupt file renamed and logged, invalid entries skipped, never throws", () => {
  const p = join(dir, "release-backlog.json");
  assert.deepEqual(readBacklog(p), []);
  writeBacklog(p, [entry("a", "k 1", DATE)]);
  assert.equal(existsSync(`${p}.tmp`), false);
  assert.equal(readBacklog(p).length, 1);
  const warns = [];
  const log = { warn: (m) => warns.push(m), info() {} };
  writeFileSync(p, JSON.stringify({ version: 1, entries: [entry("a", "k 1", DATE), { id: "bad" }] }));
  assert.deepEqual(readBacklog(p, log).map((e) => e.id), ["a"]);
  writeFileSync(p, "{not json");
  assert.deepEqual(readBacklog(p, log), []);
  assert.ok(existsSync(`${p}.corrupt`) && !existsSync(p));
  assert.ok(warns.some((w) => /unreadable/.test(w)));
  removeFromBacklog(join(dir, "nope.json"), ["a"], log); // no file: no crash
});

// ---- 6-story episode through the write stage ----
const SENT = (w) => [`${w} Labs said the new system is available to all developers starting this week.`, `The company described the update as a major step for teams that build everyday tools and apps.`, `Customers will see faster responses and lower costs when they switch to the new version.`, `Engineers at ${w} wrote that the change was tested with many partners before the public launch.`, `Smaller businesses can try it through the standard dashboard without any special setup or contract.`, `The announcement also covers support for more languages and clearer documentation for beginners.`].join(" ");
const story = (id, region, outlet, topic, extra = {}) => ({
  id, region, score: 60, breakdown: {}, actionable: true, tier: 1, newest: T, topic, single_source: true,
  primary: { outlet, url: `https://${id}.test/a`, title: `${outlet} ships a thing ${id}`, summary: "", tier: 1, published: "2026-12-09T20:00:00.000Z", via: null },
  fetched_at: "2026-12-10T00:00:00Z", members: [{ outlet, url: `https://${id}.test/a`, title: `${outlet} ships a thing ${id}`, summary: "", tier: 1, published: "2026-12-09T20:00:00.000Z", wire: null }],
  text_status: "ok", window_text: SENT(outlet),
  ledger: { canonical_urls: [`https://${id}.test/a`], title_norm: `${outlet.toLowerCase()} ships a thing ${id}`, entities: [outlet.toLowerCase()], numbers: [], outlets: [outlet] }, ...extra,
});
const regular = () => [
  ...["Alpha", "Bravo", "Charlie", "Delta"].map((n, i) => story(`g${i}`, "global", `${n}Co`, n.toLowerCase())),
  ...["Echo", "Foxtrot", "Golf", "Hotel"].map((n, i) => story(`p${i}`, "ph", `${n}News`, n.toLowerCase())),
];
const run = async ({ pool, release = [], dry = false, backlog = [] }) => {
  const out = join(dir, "out"); mkdirSync(out, { recursive: true });
  const rg = regular();
  writeFileSync(join(out, "gather.json"), JSON.stringify({ run_id: "r1", date: DATE, now: "2026-12-10T00:00:00Z", shortlist: (pool ?? rg).slice(0, 5), reserves: (pool ?? rg).slice(5), release_pool: release.map((r) => ({ ...r, release: true })) }));
  const bl = join(dir, "release-backlog.json");
  if (backlog.length) writeBacklog(bl, backlog);
  const cfg = { ...cfg0, llm: { ...cfg0.llm, provider: "ollama", host: fake.host } };
  const paths = { outDir: out, ledger: join(dir, "ledger.jsonl"), releaseBacklog: bl };
  const r = await writeStage({ cfg, args: { date: DATE, lang: "taglish", n: 6, dryRun: dry, force: false, forcePublished: false }, log: createLog({ quiet: true }), paths, llm: createClient(cfg.llm) });
  return { ...r, bl, ledger: paths.ledger };
};
const rel = (id, outlet) => story(id, "global", outlet, outlet.toLowerCase());

test("6-story episode: release first, tagged, 5 regular, ledger rows, valid words/caption; written release leaves the backlog, the other stays", async () => {
  const r1 = rel("r1", "LabOne"), r2 = rel("r2", "LabTwo");
  const { episode, caption, meta, bl, ledger } = await run({ release: [r1, r2], backlog: [entry("r1", "a 1", "2026-12-09"), entry("r2", "b 1", "2026-12-09")] });
  validateEpisode(episode);
  assert.equal(episode.stories.length, 6);
  assert.equal(episode.stories[0].tag, "MODEL RELEASE");
  assert.equal(episode.stories.filter((s) => s.tag === "MODEL RELEASE").length, 1);
  assert.deepEqual(episode.stories.map((s) => s.region), ["global", "global", "global", "global", "ph", "ph"]);
  assert.equal(meta.stories[0].release, true);
  assert.ok(meta.words.total >= wordsFor(6).hardMin && meta.words.total <= wordsFor(6).hardMax, `words ${meta.words.total}`);
  assert.equal(caption.split("•").length - 1, 6);
  assert.ok(caption.length <= 600);
  const rows = readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 6);
  assert.ok(rows.some((x) => x.id === "r1") && !rows.some((x) => x.id === "r2"));
  assert.deepEqual(readBacklog(bl).map((e) => e.id), ["r2"]);
});

test("no release available: the 6th slot is the best regular reserve (3 global + 3 ph)", async () => {
  const { episode, meta } = await run({});
  assert.equal(episode.stories.length, 6);
  assert.ok(episode.stories.every((s) => s.tag !== "MODEL RELEASE"));
  assert.deepEqual(episode.stories.map((s) => s.region), ["global", "global", "global", "ph", "ph", "ph"]);
  assert.ok(!meta.stories.some((s) => s.release));
});

test("release fails verification: dropped from the backlog (logged), next candidate used; the story is not reused", async () => {
  fake.state.inject = { badNumber: "always", onlyOutlet: "LabOne" };
  const { episode, bl } = await run({ release: [rel("r1", "LabOne"), rel("r2", "LabTwo")], backlog: [entry("r1", "a 1", "2026-12-09"), entry("r2", "b 1", "2026-12-09"), entry("r3", "c 1", "2026-12-09")] });
  assert.equal(episode.stories.length, 6);
  assert.match(episode.stories[0].sources[0], /LabTwo/);
  assert.ok(!JSON.stringify(episode).includes("LabOne"));
  assert.deepEqual(readBacklog(bl).map((e) => e.id), ["r3"]); // r1 failed verification, r2 written; r3 untouched
});

test("dry run never touches the backlog", async () => {
  const { episode, bl } = await run({ dry: true, release: [rel("r1", "LabOne")], backlog: [entry("r1", "a 1", "2026-12-09")] });
  assert.equal(episode.stories[0].tag, "MODEL RELEASE");
  assert.deepEqual(readBacklog(bl).map((e) => e.id), ["r1"]);
});

test("n<=5 episodes keep the old word limits", () => {
  assert.equal(wordsFor(5).hardMax, 560);
  assert.equal(wordsFor(6).hardMax, 670);
});

test("gather --n 6 runs end to end on fixtures: release_pool present (n<=5: absent), backlog file saved", async () => {
  const { main } = await import("../src/cli.mjs");
  const go = async (n, sub) => { const o = join(dir, sub); assert.equal(await main(["gather", "--from-fixtures", "--now", "2026-12-05T21:00:00Z", "--date", "2026-12-06", "--n", n, "--out-dir", o, "--data-dir", join(dir, "data")], { quiet: true }), 0); return JSON.parse(readFileSync(join(o, "2026-12-06", "gather.json"), "utf8")); };
  const g5 = await go("5", "o5");
  assert.equal("release_pool" in g5, false);
  assert.equal(existsSync(join(dir, "data", "release-backlog.json")), false);
  const g6 = await go("6", "o6");
  assert.ok(Array.isArray(g6.release_pool));
  assert.equal(readBacklog(join(dir, "data", "release-backlog.json")).length, g6.release_pool.length);
});

test("gather --n 6 finds a release in two outlets, keeps it out of the regular lists, queues it; a second release waits in the backlog", async () => {
  const { main } = await import("../src/cli.mjs");
  const { cpSync } = await import("node:fs");
  const fx = join(dir, "fx");
  cpSync(join(import.meta.dirname, "fixtures"), fx, { recursive: true });
  const art = (t) => `<!doctype html><html><head><title>${t}</title></head><body><article><h1>${t}</h1><p>The company said the new model is available today through its API and apps for all paying customers. Pricing starts at a lower rate than the previous version and the free plan gets limited access. Developers can switch by changing one setting in their tools and agents.</p><p>Early customers said the model handled long documents better and cut costs for small business teams. The company added that documentation and support are available in several languages for startups and teams.</p></article></body></html>`;
  const item = (t, slug) => `<item><title>${t}</title><link>https://fixtures.test/articles/${slug}</link><pubDate>Sat, 05 Dec 2026 12:00:00 GMT</pubDate><description><![CDATA[<p>${t} for developers and customers.</p>]]></description></item>`;
  const add = (feed, ...items) => { const p = join(fx, "feeds", feed); writeFileSync(p, readFileSync(p, "utf8").replace("</channel>", `${items.join("")}</channel>`)); };
  add("lab.xml", item("Zeta AI launches Zeta Claude 9 model for everyone", "rel-a-lab"), item("Beta AI releases Qwen 7 model for developers", "rel-b-lab"));
  add("press1.xml", item("Zeta AI releases Claude 9 model, says it is available now", "rel-a-press"), item("Beta AI launches Qwen 7 model with lower pricing", "rel-b-press"));
  for (const s of ["rel-a-lab", "rel-a-press", "rel-b-lab", "rel-b-press"]) writeFileSync(join(fx, "articles", `${s}.html`), art(s));
  const o = join(dir, "o");
  assert.equal(await main(["gather", "--from-fixtures", "--fixtures-dir", fx, "--now", "2026-12-05T21:00:00Z", "--date", "2026-12-06", "--n", "6", "--out-dir", o, "--data-dir", join(dir, "data")], { quiet: true }), 0);
  const g = JSON.parse(readFileSync(join(o, "2026-12-06", "gather.json"), "utf8"));
  assert.ok(g.release_pool.length >= 1 && g.release_pool.every((s) => s.release));
  const relIds = new Set(g.release_pool.map((s) => s.id));
  assert.ok([...g.shortlist, ...g.reserves].every((s) => !relIds.has(s.id)), "release never doubles as a regular story");
  assert.equal(readBacklog(join(dir, "data", "release-backlog.json")).length, 2);
});
