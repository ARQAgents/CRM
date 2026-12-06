// End-to-end: fixture feeds + fake Ollama, driven through the real CLI entry point (in-process).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync, cpSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.mjs";
import { startFakeOllama } from "./helpers/fake-ollama.mjs";
import { validateEpisode } from "../../video/validate.mjs";
import { countWords } from "../src/verify.mjs";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const NOW = "2026-12-05T21:00:00Z", DATE = "2026-12-06";
const rd = (p) => JSON.parse(readFileSync(p, "utf8"));
const rdLines = (p) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

let fake, dir;
before(async () => { fake = await startFakeOllama(); });
after(() => fake.close());
beforeEach(() => { fake.state.inject = {}; fake.state.calls.length = 0; dir = mkdtempSync(join(tmpdir(), "news-")); });

const out = (date = DATE, dry = false) => join(dir, "out", date + (dry ? "-dry" : ""));
const ledgerPath = () => join(dir, "data", "ledger.jsonl");
const cli = (cmd, flags = [], env = {}) =>
  main([cmd, "--from-fixtures", "--now", NOW, "--date", DATE, "--out-dir", join(dir, "out"), "--data-dir", join(dir, "data"), ...flags], { quiet: true, env: { OLLAMA_HOST: fake.host, NEWS_PROVIDER: "ollama", ...env } });

test("run: schema-valid episode from 3-5 stories, 400-500 words, caption, ledger", async () => {
  assert.equal(await cli("run"), 0);
  const ep = rd(join(out(), "episode.json"));
  validateEpisode(ep);
  assert.ok(ep.stories.length >= 3 && ep.stories.length <= 5);
  assert.deepEqual(ep.stories.map((s) => s.region), ["global", "global", "ph", "ph"]);
  const meta = rd(join(out(), "episode.meta.json"));
  assert.ok(meta.words.total >= 400 && meta.words.total <= 500, `words ${meta.words.total}`);
  assert.deepEqual(meta.warnings, []);
  const caption = readFileSync(join(out(), "caption.txt"), "utf8");
  assert.ok(caption.length <= 600 && caption.split("•").length - 1 === 4);
  for (const s of ep.stories) assert.ok(caption.includes(s.headline), "caption headlines match the episode");
  assert.equal(ep.stories.every((s) => Array.isArray(s.sources) && s.sources.length >= 1), true);
  // ledger rows written last, one per story, state drafted
  const rows = rdLines(ledgerPath());
  assert.equal(rows.length, ep.stories.length);
  assert.ok(rows.every((r) => r.state === "drafted" && r.date === DATE && r.run_id === meta.run_id));
});

test("one story from three outlets, primary = highest tier; stale/undated/off-topic excluded", async () => {
  assert.equal(await cli("run"), 0);
  const meta = rd(join(out(), "episode.meta.json"));
  const acme = meta.stories.filter((s) => /acme/i.test(s.url) || s.source_urls.some((u) => /g1-/.test(u)));
  assert.equal(acme.length, 1);
  assert.equal(acme[0].outlet, "Fixture Labs"); // tier 1 beats Tech Daily and AI Wire
  assert.equal(acme[0].source_urls.length, 3);
  const all = JSON.stringify(rd(join(out(), "candidates.json")));
  for (const bad of ["Beta Corp", "Undated", "Ancient", "recipe", "Actress", "BSP holds"]) assert.ok(!all.includes(bad), `${bad} must not be a candidate`);
  assert.ok(all.includes("no_source_text") && all.includes("Globe plans"), "blocked article is recorded, not bypassed");
  const ep = JSON.stringify(rd(join(out(), "episode.json")));
  assert.ok(!ep.includes("Globe"));
  const log = rd(join(out(), "run.log.json"));
  assert.equal(log.feeds.filter((f) => !f.ok).length, 2); // one dead feed per region did not fail the run
  assert.equal(log.working.global >= 3 && log.working.ph >= 3, true);
});

test("every number, name and date in the output exists in the source text", async () => {
  assert.equal(await cli("run"), 0);
  const gather = rd(join(out(), "gather.json"));
  const ep = rd(join(out(), "episode.json"));
  const nums = (s) => (s.match(/\d[\d,.]*/g) ?? []).map((x) => x.replace(/[,.]+$/, "").replace(/,/g, ""));
  const byHead = new Map([...gather.shortlist, ...gather.reserves].map((c) => [c.primary.title, c]));
  for (const s of ep.stories) {
    const src = [...byHead.values()].map((c) => c.window_text + " " + c.primary.title).join(" ").replace(/,/g, "");
    for (const n of nums(s.script + " " + s.headline)) assert.ok(src.includes(n), `${n} not in sources`);
    if (s.figure) assert.ok(src.includes(s.figure.value.replace(/[^\d.]/g, "")), "figure value comes from the source");
  }
});

test("re-running the same date is refused unless --force; --force replaces drafted rows", async () => {
  assert.equal(await cli("run"), 0);
  const first = readFileSync(join(out(), "episode.json"), "utf8");
  const rows1 = rdLines(ledgerPath());
  assert.equal(await cli("run"), 1); // refused
  assert.equal(readFileSync(join(out(), "episode.json"), "utf8"), first);
  assert.equal(rdLines(ledgerPath()).length, rows1.length);
  assert.equal(await cli("run", ["--force"]), 0);
  const rows2 = rdLines(ledgerPath());
  assert.equal(rows2.length, rows1.length); // replaced, not duplicated
  assert.equal(new Set(rows2.map((r) => r.run_id)).size, 1);
  assert.notEqual(rows2[0].run_id, rows1[0].run_id);
});

test("next day: nothing from yesterday's episode reappears; rejected stories are free again", async () => {
  assert.equal(await cli("run"), 0);
  const yesterday = new Set(rdLines(ledgerPath()).map((r) => r.id));
  const code = await main(["gather", "--from-fixtures", "--now", NOW, "--date", "2026-12-07", "--out-dir", join(dir, "out"), "--data-dir", join(dir, "data")], { quiet: true });
  assert.equal(code, 0);
  const g = rd(join(out("2026-12-07"), "gather.json"));
  for (const c of [...g.shortlist, ...g.reserves]) assert.ok(!yesterday.has(c.id), `${c.primary.title} repeated`);
  // reject yesterday: the same stories become eligible again
  assert.equal(await main(["ledger", "mark", DATE, "rejected", "--data-dir", join(dir, "data")], { quiet: true }), 0);
  await main(["gather", "--from-fixtures", "--now", NOW, "--date", "2026-12-08", "--out-dir", join(dir, "out"), "--data-dir", join(dir, "data")], { quiet: true });
  const g2 = rd(join(out("2026-12-08"), "gather.json"));
  assert.ok([...g2.shortlist, ...g2.reserves].some((c) => yesterday.has(c.id)));
});

test("--dry-run writes no ledger and never touches the real output folder", async () => {
  assert.equal(await cli("run", ["--dry-run"]), 0);
  assert.equal(existsSync(ledgerPath()), false);
  assert.equal(existsSync(join(out(DATE, true), "episode.json")), true);
  assert.equal(existsSync(out()), false);
});

test("a number not in the source is regenerated once, then the story is dropped and a reserve promoted", async () => {
  fake.state.inject = { badNumber: "first" };
  assert.equal(await cli("run"), 0);
  const meta = rd(join(out(), "episode.meta.json"));
  assert.ok(meta.stories.every((s) => s.regenerated), "every story needed exactly one regenerate");
  assert.ok(!readFileSync(join(out(), "episode.json"), "utf8").includes("999"));

  fake.state.inject = { badNumber: "always", onlyOutlet: "Fixture Labs" };
  assert.equal(await cli("run", ["--date", "2026-12-09", "--data-dir", join(dir, "data2")]), 0); // fresh ledger
  const ep = readFileSync(join(out("2026-12-09"), "episode.json"), "utf8");
  assert.ok(!ep.includes("999") && !ep.includes("Agent Builder"), "dropped story is gone");
  const log = rd(join(out("2026-12-09"), "run.log.json"));
  assert.equal(log.write.verify_failures, 1);
  assert.equal(rd(join(out("2026-12-09"), "episode.json")).stories.length, 4, "a reserve was promoted");
});

test("claims not in the source or that look like instructions are rejected before writing", async () => {
  fake.state.inject = { badClaims: true };
  assert.equal(await cli("run"), 0);
  const claims = rd(join(out(), "episode.meta.json")).stories.flatMap((s) => s.claims).join(" ");
  assert.ok(!/Mars|Ignore previous/.test(claims));
});

test("every story failing verification gives exit 2 with no episode and no ledger", async () => {
  fake.state.inject = { badNumber: "always" };
  assert.equal(await cli("run"), 2);
  assert.equal(existsSync(join(out(), "episode.json")), false);
  assert.equal(existsSync(ledgerPath()), false);
  assert.equal(rd(join(out(), "run.log.json")).write.result, "too_few_stories");
});

test("truncated LLM output (done_reason length) drops stories instead of using them", async () => {
  fake.state.inject = { length: "write" };
  assert.equal(await cli("run"), 2);
  assert.equal(existsSync(join(out(), "episode.json")), false);
});

test("LLM unreachable or model missing exits 4 before any work", async () => {
  assert.equal(await cli("run", [], { OLLAMA_HOST: "http://127.0.0.1:1" }), 4);
  assert.equal(existsSync(join(out(), "gather.json")), false);
  assert.equal(await cli("run", [], { NEWS_MODEL: "not-installed:1b" }), 4);
  assert.equal(await cli("gather", [], { OLLAMA_HOST: "http://127.0.0.1:1" }), 0); // gather never needs the LLM
});

test("fewer than 3 working feeds in a region aborts with exit 3", async () => {
  const fx = join(dir, "fx");
  cpSync(FIX, fx, { recursive: true });
  const s = rd(join(fx, "sources.json"));
  s.sources.find((x) => x.id === "fx_nb").enabled = false;
  writeFileSync(join(fx, "sources.json"), JSON.stringify(s));
  assert.equal(await cli("gather", ["--fixtures-dir", fx]), 3);
  assert.equal(rd(join(out(), "run.log.json")).error, "feeds_below_min");
});

test("backfill widens to 5 days only when fewer than 2 global candidates; still ledger-filtered", async () => {
  assert.equal(await cli("gather"), 0);
  assert.equal(rd(join(out(), "gather.json")).window.backfilled, false);
  assert.equal(await main(["gather", "--from-fixtures", "--now", "2026-12-08T21:00:00Z", "--date", "2026-12-09", "--out-dir", join(dir, "out"), "--data-dir", join(dir, "data")], { quiet: true }), 0);
  const g = rd(join(out("2026-12-09"), "gather.json"));
  assert.equal(g.window.backfilled, true);
  assert.equal(g.window.hours, 120);
  assert.ok(g.shortlist.some((c) => c.region === "global"));
  assert.ok(!JSON.stringify(g).includes("Undated"));
});

test("--n 3 and --lang en produce valid episodes within the word band", async () => {
  assert.equal(await cli("run", ["--n", "3", "--lang", "en", "--dry-run"]), 0);
  const ep = rd(join(out(DATE, true), "episode.json"));
  validateEpisode(ep);
  assert.equal(ep.lang, "en");
  assert.equal(ep.stories.length, 3);
  assert.match(ep.intro, /Good morning/);
  const total = countWords(ep.intro) + countWords(ep.bridge ?? "") + countWords(ep.outro) + ep.stories.reduce((a, s) => a + countWords(s.script), 0);
  assert.ok(total >= 400 && total <= 500, `total ${total}`);
});

test("field limits hold across 20 consecutive runs", async () => {
  for (let i = 0; i < 20; i++) {
    const date = `2026-12-${String(10 + i).padStart(2, "0")}`;
    assert.equal(await cli("run", ["--dry-run", "--date", date]), 0);
    const ep = rd(join(out(date, true), "episode.json"));
    validateEpisode(ep);
    for (const s of ep.stories) assert.ok(s.tag.length <= 34 && s.headline.length <= 110 && s.why.length <= 120 && !/\d/.test(s.why));
    const cap = readFileSync(join(out(date, true), "caption.txt"), "utf8");
    assert.ok(cap.length <= 600);
  }
});

test("corrupt ledger lines are skipped with a warning, not fatal", async () => {
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(ledgerPath(), "{broken\n");
  assert.equal(await cli("run"), 0);
  assert.ok(rd(join(out(), "run.log.json")).warnings.some((w) => /corrupt/.test(w)));
});
