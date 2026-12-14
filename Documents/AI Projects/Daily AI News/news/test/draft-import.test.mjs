// Outside draft import: offline, fixture network, mocked Anthropic client.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { main } from "../src/cli.mjs";
import { citeFor } from "../src/draft-import.mjs";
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
