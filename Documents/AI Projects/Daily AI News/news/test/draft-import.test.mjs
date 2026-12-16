// Outside draft import: offline, fixture network, mocked Anthropic client.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdtempSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { main } from "../src/cli.mjs";
import { citeFor, readDraftConfig } from "../src/draft-import.mjs";
import { fakeAnthropic, loosen } from "./helpers/fake-anthropic.mjs";

const NOW = "2026-12-05T21:00:00Z", DATE = "2026-12-06";
const rd = (p) => JSON.parse(readFileSync(p, "utf8"));
const src = (id, outlet, region, host) => ({ id, outlet, region, tier: 2, gate: "none", url: `file:feeds/${id}.xml`, enabled: true, domains: [host], tz: "+00:00" });
const SOURCES = { min_working_per_region: 3, sources: [src("g", "Tech Daily", "global", "global.test"), src("p", "Manila Desk", "ph", "local.test")] };

const STORIES = [
  ["g-orchard", "global", "Orchard", "invoice sorting", "bakeries"],
  ["g-lantern", "global", "Lantern", "voice booking", "clinics"],
  ["g-harbor", "global", "Harbor", "stock forecasting", "grocers"],
  ["g-meadow", "global", "Meadow", "photo editing", "boutiques"],
  ["p-tala", "ph", "Tala", "payroll checking", "cooperatives"],
  ["p-bayan", "ph", "Bayan", "parcel tracking", "resellers"],
];
const sentences = (name, job, who) => [
  `${name} Labs released a new assistant on Friday that handles ${job} for ${who}.`,
  `The company said the assistant works inside the messaging apps that ${who} already use each day.`,
  `${name} Labs explained that owners can review every suggestion before anything is sent to a customer.`,
  `Early testers reported that the setup took one afternoon and did not require any technical staff.`,
  `The firm plans to add support for more languages after it collects feedback from the first users.`,
  `A spokesperson said the ${job} feature will remain optional for existing subscribers of ${name} Labs.`,
];
const html = (title, ss) => `<!doctype html><html><head><title>${title}</title><meta name="description" content="${title}"><meta property="article:published_time" content="2026-12-05T10:00:00Z"></head><body><article><p>${ss.slice(0, 3).join(" ")}</p><p>${ss.slice(3).join(" ")}</p></article></body></html>`;
const outletOf = (region) => (region === "ph" ? "Manila Desk" : "Tech Daily");

let dir, fake, fx, drafts, data;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "draft-"));
  fake = fakeAnthropic();
  fx = join(dir, "fx"); drafts = join(dir, "drafts"); data = join(dir, "data");
  for (const d of [join(fx, "articles"), drafts, data]) mkdirSync(d, { recursive: true });
  writeFileSync(join(fx, "sources.json"), JSON.stringify(SOURCES));
  for (const [slug, , name, job, who] of STORIES) writeFileSync(join(fx, "articles", `${slug}.html`), html(`${name} Labs releases ${job} assistant`, sentences(name, job, who)));
});

function makeDraft(over = {}, edit = (s) => s) {
  const stories = STORIES.map(([slug, region, name, job, who]) => {
    const ss = sentences(name, job, who);
    const lines = ss.slice(0, 5).map((s, i) => (i === 0 ? `According to ${outletOf(region)}, ` : "") + loosen(s));
    const headline = loosen(`${name} Labs brings ${job} help to ${who}`);
    const why = loosen(ss[4]);
    lines.forEach((l, i) => fake.state.lineSrc.set(l, i + 1));
    fake.state.lineSrc.set(headline, 1);
    fake.state.lineSrc.set(why, 5);
    return edit({ url: `https://${region === "ph" ? "local" : "global"}.test/articles/${slug}`, region, tag: "AI TOOLS", headline, script: lines.join(" "), why }, slug);
  });
  writeFileSync(join(drafts, `arq-draft-${DATE}.json`), JSON.stringify({ date: DATE, generated_at: "2026-12-05T20:00:00Z", stories, ...over }));
}
const enable = () => writeFileSync(join(data, "draft-source.json"), JSON.stringify({ dir: drafts }));
const out = () => join(dir, "out", DATE);
async function run() {
  const errs = [];
  const orig = process.stderr.write;
  process.stderr.write = (s) => { errs.push(String(s)); return true; };
  try {
    const code = await main(["run", "--from-fixtures", "--fixtures-dir", fx, "--now", NOW, "--date", DATE, "--lang", "en", "--n", "6", "--provider", "anthropic", "--out-dir", join(dir, "out"), "--data-dir", data], { quiet: true, env: { ANTHROPIC_API_KEY: "sk-ant-TESTKEY" }, sdk: fake.sdk });
    return { code, stderr: errs.join("") };
  } finally { process.stderr.write = orig; }
}
const writes = () => fake.state.calls.filter((c) => c.system.includes("You write one story")).length;

test("a good draft becomes the episode: same files, no Haiku writing call, fact-check still runs", async () => {
  enable(); makeDraft();
  const { code, stderr } = await run();
  assert.equal(code, 0, stderr);
  const ep = rd(join(out(), "episode.json")), meta = rd(join(out(), "episode.meta.json"));
  assert.equal(ep.stories.length, 6, JSON.stringify(meta.dropped));
  assert.equal(writes(), 0);
  assert.equal(fake.state.calls.length, 6); // one check per story
  assert.deepEqual(meta.draft.haiku_rewrote, []);
  assert.deepEqual(ep.stories.map((s) => s.region), ["global", "global", "global", "global", "ph", "ph"]);
  for (const s of ep.stories) assert.match(s.script, /^According to /);
  for (const f of ["caption.txt", "sources.txt"]) assert.ok(existsSync(join(out(), f)), f);
  assert.equal(readFileSync(join(data, "ledger.jsonl"), "utf8").trim().split("\n").length, 6);
});

test("not enabled: the draft file is ignored", async () => {
  makeDraft();
  await run();
  assert.equal(existsSync(join(out(), "gather.json")) && rd(join(out(), "gather.json")).source === "draft", false);
  assert.ok(!existsSync(join(out(), "episode.meta.json")) || !rd(join(out(), "episode.meta.json")).draft);
});

for (const [name, setup] of [
  ["missing file", () => {}],
  ["stale draft", () => makeDraft({ generated_at: "2026-12-04T20:00:00Z" })],
  ["wrong date", () => makeDraft({ date: "2026-12-05" })],
  ["outlets outside sources.json", () => makeDraft({}, (s) => ({ ...s, url: s.url.replace(".test", ".example") }))],
  ["invalid JSON", () => writeFileSync(join(drafts, `arq-draft-${DATE}.json`), "{nope")],
]) {
  test(`falls back to the normal pipeline: ${name}`, async () => {
    enable(); setup();
    await run();
    const log = rd(join(out(), "run.log.json"));
    assert.equal(log.error, "feeds_below_min", "the normal gather stage ran");
    assert.equal(fake.state.calls.length, 0); // this fixture set has no feeds, so the normal run stops at gathering
  });
}

test("a line the checker rejects is not published as written", async () => {
  enable(); makeDraft();
  fake.state.check = ({ text }) => (/Lantern Labs brings/.test(text.replace(/really /g, "")) ? { verdict: "distorted", reason: "overstated" } : null);
  const { code, stderr } = await run();
  assert.equal(code, 0, stderr);
  const meta = rd(join(out(), "episode.meta.json"));
  assert.ok(meta.draft.haiku_rewrote.length || meta.dropped.length);
});

test("citeFor picks the sentence that carries the line", () => {
  const ss = ["Cats sleep through most afternoons quietly.", "Orchard Labs released an invoice assistant on Friday."];
  assert.deepEqual(citeFor("Orchard released its invoice assistant", ss, 1), ["S2"]);
});

// ---- review fixes ----
const patchDraft = (fn) => { const p = join(drafts, `arq-draft-${DATE}.json`); const d = rd(p); fn(d); writeFileSync(p, JSON.stringify(d)); };
const goodRun = async () => { const r = await run(); assert.equal(r.code, 0, r.stderr); return { ep: rd(join(out(), "episode.json")), meta: rd(join(out(), "episode.meta.json")) }; };

test("the same article twice in a draft (tracking parameter) is used once; topic is set for one-per-topic selection", async () => {
  enable(); makeDraft();
  patchDraft((d) => d.stories.push({ ...d.stories[0], url: `${d.stories[0].url}?utm_source=x` }));
  const { meta } = await goodRun();
  assert.equal(meta.stories.length, 6);
  assert.equal(new Set(meta.stories.map((s) => s.url)).size, 6);
  const g = rd(join(out(), "gather.json"));
  assert.ok([...g.shortlist, ...g.release_pool].every((c) => typeof c.topic === "string" && c.topic), "topic comes from the page title");
});

test("the stored URL is the cleaned final URL, not the draft's text", async () => {
  enable(); makeDraft({}, (s) => ({ ...s, url: `${s.url}?utm_campaign=z#frag` }));
  const { meta } = await goodRun();
  for (const s of meta.stories) assert.doesNotMatch(s.url, /utm_|#/);
});

test("a source with no matching feed item is flagged for the human gate; a matching one uses the feed's own summary", async () => {
  enable(); makeDraft();
  mkdirSync(join(fx, "feeds"), { recursive: true });
  writeFileSync(join(fx, "feeds", "g.xml"), `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title><item><title>Orchard Labs releases invoice sorting assistant</title><link>https://global.test/articles/g-orchard</link><pubDate>Fri, 05 Dec 2026 10:00:00 +0000</pubDate><description>Orchard Labs released an invoice sorting assistant for bakeries.</description></item></channel></rss>`);
  const { meta } = await goodRun();
  const by = (slug) => meta.stories.find((s) => s.url.endsWith(slug));
  assert.equal(by("g-orchard").draft_note, undefined);
  assert.match(by("g-lantern").draft_note, /NOT independent/);
  assert.match(by("p-tala").draft_note, /NOT independent/);
});

test("release:true counts only when the page title is a model release", async () => {
  enable(); makeDraft({}, (s, slug) => (slug === "g-orchard" ? { ...s, release: true } : slug === "g-meadow" ? { ...s, release: true } : s));
  writeFileSync(join(fx, "articles", "g-meadow.html"), html("Meadow Labs releases Claude Meadow", sentences("Meadow", "photo editing", "boutiques")));
  await run();
  const pool = rd(join(out(), "gather.json")).release_pool;
  assert.equal(pool.length, 1);
  assert.match(pool[0].primary.title, /Claude Meadow/);
});

test("off-topic page (gate) and tier-3 sources are not used", async () => {
  enable(); makeDraft();
  writeFileSync(join(fx, "sources.json"), JSON.stringify({ ...SOURCES, sources: [{ ...SOURCES.sources[0], tier: 3 }, SOURCES.sources[1]] }));
  await run();
  assert.equal(rd(join(out(), "run.log.json")).error, "feeds_below_min", "fell back to the normal pipeline");
  assert.equal(existsSync(join(out(), "gather.json")), false, "no draft gather.json left behind");
  assert.equal(fake.state.calls.length, 0);
});

test("a page that fails the topic gate is skipped", async () => {
  enable(); makeDraft();
  writeFileSync(join(fx, "sources.json"), JSON.stringify({ ...SOURCES, sources: [{ ...SOURCES.sources[0], gate: "ai" }, SOURCES.sources[1]] }));
  writeFileSync(join(fx, "articles", "g-orchard.html"), html("Orchard bakery opens a second shop", sentences("Orchard", "invoice sorting", "bakeries")).replace(/<meta name="description"[^>]*>/, ""));
  await run();
  const g = existsSync(join(out(), "gather.json")) ? rd(join(out(), "gather.json")) : { shortlist: [], release_pool: [] };
  assert.ok(![...g.shortlist, ...g.release_pool].some((c) => /g-orchard/.test(c.primary.url)));
});

test("a draft file that is old by file time is stale even with a fresh generated_at", async () => {
  enable(); makeDraft();
  const old = new Date(Date.parse(NOW) - 72 * 3600e3);
  utimesSync(join(drafts, `arq-draft-${DATE}.json`), old, old);
  await run();
  assert.equal(rd(join(out(), "run.log.json")).error, "feeds_below_min");
});

test("draft-source.json: relative and UNC dirs are refused, max_age_hours is capped at 48", () => {
  const warns = [];
  const log = { warn: (m) => warns.push(m) };
  const cfgFor = (c) => { writeFileSync(join(data, "draft-source.json"), JSON.stringify(c)); return readDraftConfig(data, log); };
  assert.equal(cfgFor({ dir: "relative/drafts" }), null);
  assert.equal(cfgFor({ dir: "\\\\host\\share\\drafts" }), null);
  assert.equal(cfgFor({ dir: "//host/share/drafts" }), null);
  assert.equal(warns.length, 3);
  assert.equal(cfgFor({ dir: drafts, max_age_hours: 500 }).maxAgeHours, 48);
});

test("once Haiku has been called the draft run is not retried with the normal pipeline", async () => {
  enable(); makeDraft();
  fake.state.check = () => ({ verdict: "distorted", reason: "no" });
  const { code } = await run();
  assert.notEqual(code, 0);
  assert.ok(fake.state.calls.length > 0);
  assert.notEqual(rd(join(out(), "run.log.json")).error, "feeds_below_min", "the normal gather did not run on top");
});

test("draft mode never re-runs the band rewrite when a story is dropped", async () => {
  enable(); makeDraft();
  fake.state.check = ({ text }) => (/Lantern/.test(text) ? { verdict: "distorted", reason: "no" } : null);
  const { code } = await run();
  const log = rd(join(out(), "run.log.json"));
  assert.ok(!(log.warnings ?? []).some((w) => /rewriting them for/.test(w)), `code ${code}`);
});
