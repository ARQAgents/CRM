// Calibration from the live run after d20f431: tokens, copy check, Taglish names, support check, allegation tiers. All offline;
// the flag texts below are the ones logged in out/haiku2-tl/run.log.json and out/2026-12-06-dry/run.log.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { createSpend } from "../src/spend.mjs";
import { createAnthropicClient } from "../src/llm/anthropic.mjs";
import { processStoryHaiku } from "../src/haiku.mjs";
import { loadConfig } from "../src/config.mjs";
import { buildContext, verifyField } from "../src/verify.mjs";
import { copyOverlap, sourceGrams, supportCheck, strongHits, weakHits } from "../src/legal.mjs";
import { WRITE_SYSTEM } from "../src/llm/haiku-prompts.mjs";
import { fakeAnthropic } from "./helpers/fake-anthropic.mjs";

const cfg = loadConfig({ env: {} });
const DATE = "2026-12-06";
const schema = z.object({ a: z.string() });
const names = (v) => v.filter((x) => x.type === "name").map((x) => x.token);

// ---------- 1. tokens ----------
function client(responses) {
  const calls = [], ests = [];
  const spend = createSpend({ path: join(mkdtempSync(join(tmpdir(), "cal-")), "s.json"), capUsd: 1, runCapUsd: 1, phpPerUsd: 58, date: DATE, runId: "t" });
  const reserve = spend.reserve;
  spend.reserve = (e) => { ests.push(e); return reserve(e); };
  const sdk = { messages: { async parse(req) { calls.push(req); const r = responses.shift(); if (r instanceof Error) throw r; return r; } } };
  return { llm: createAnthropicClient({ cfg: cfg.llm, env: {}, spend, sdk }), calls, ests, spend };
}
const ok = { usage: { input_tokens: 1000, output_tokens: 500 }, stop_reason: "end_turn", parsed_output: { a: "x" } };
const cut = { usage: { input_tokens: 1000, output_tokens: 12000 }, stop_reason: "max_tokens", parsed_output: null };
const parseErr = () => new Error("Failed to parse structured output: AnthropicError: Failed to parse structured output as JSON: Unterminated string in JSON at position 498 (line 1 column 499)");

test("T1 max_tokens is per kind (write 12000, check 16000) and the reservation uses the configured value", async () => {
  const c = client([ok, ok]);
  await c.llm.parse({ system: "s", user: "u", schema, effort: "medium", kind: "write" });
  await c.llm.parse({ system: "s", user: "u", schema, effort: "high", kind: "check" });
  assert.deepEqual(c.calls.map((x) => x.max_tokens), [12000, 16000]);
  assert.ok(c.ests[0] >= 12000 * 0.5e-6 && c.ests[0] < 12000 * 0.5e-6 + 1e-4, `write est ${c.ests[0]}`);
  assert.ok(c.ests[1] >= 16000 * 0.5e-6 && c.ests[1] < 16000 * 0.5e-6 + 1e-4, `check est ${c.ests[1]}`);
});

test("T2 stop_reason max_tokens: one retry at the same settings, reserved and recorded (not free)", async () => {
  const c = client([cut, ok]);
  assert.deepEqual(await c.llm.parse({ system: "s", user: "u", schema, effort: "medium", kind: "write" }), { a: "x" });
  assert.equal(c.calls.length, 2);
  assert.equal(c.ests.length, 2);
  assert.equal(c.calls[0].max_tokens, c.calls[1].max_tokens);
  assert.equal(c.spend.summary().calls, 2);
});

test("T3 max_tokens twice: invalid_json after exactly one retry", async () => {
  const c = client([cut, cut, ok]);
  await assert.rejects(c.llm.parse({ system: "s", user: "u", schema, effort: "medium", kind: "write" }), (e) => e.kind === "invalid_json" && /max_tokens/.test(e.message));
  assert.equal(c.calls.length, 2);
});

test("T4 structured-output parse failure is llm_invalid_json (not llm_http), retried once", async () => {
  const c = client([parseErr(), parseErr()]);
  await assert.rejects(c.llm.parse({ system: "s", user: "u", schema, effort: "medium", kind: "write" }), (e) => e.kind === "invalid_json");
  assert.equal(c.calls.length, 2);
  const d = client([parseErr(), ok]);
  assert.deepEqual(await d.llm.parse({ system: "s", user: "u", schema, effort: "medium", kind: "check" }), { a: "x" });
});

// ---------- 2. copy check ----------
const SRC = "Globe Telecom said Vince Bautista, President and Chief Executive Officer of 917Ventures, will lead the corporate venture builder in 2027. Globe plans to sign partnerships with about 10 AI startups next year to grow its portfolio.";

test("T5 names, numbers and titles from the source do not count toward the copied run; 8 ordinary words still do", () => {
  const g = sourceGrams(SRC);
  const names = "Vince Bautista, President and Chief Executive Officer of 917Ventures, said Globe Telecom plans a new venture.";
  assert.equal(copyOverlap(names, g, cfg.legal).ok, true);
  const prose = "Globe plans to sign partnerships with about 10 AI startups next year to grow its portfolio.";
  const r = copyOverlap(prose, g, cfg.legal);
  assert.equal(r.ok, false);
  assert.match(r.span, /sign partnerships with about 10 AI startups next year/);
  assert.equal(copyOverlap("Globe plans to sign deals with roughly 10 AI startups next year.", g, cfg.legal).ok, true);
});

test("T6 writer prompt carries the paraphrase rule (both languages)", () => {
  for (const lang of ["en", "taglish"]) assert.match(WRITE_SYSTEM({ lang, outlet: "Rappler", wire: null, lo: 90, hi: 110 }), /never reuse more than 6 consecutive words from the article except names, titles, and short attributed quotes/);
});

// ---------- story harness ----------
const ARTICLE = [
  "Tidal told users on Monday that it will remove tracks made entirely by AI from the service.",
  "The company said the ban covers every upload submitted by labels and independent artists.",
  "Tidal said human artists who use AI tools for parts of a song can stay on the platform.",
  "A spokesperson for Tidal said the rule starts next month for all new releases.",
  "Rival services are still deciding on their own policies for such music, analysts said.",
].join(" ");
const story = () => ({ id: "s1", region: "global", actionable: true, window_text: ARTICLE, primary: { title: "Tidal bans fully AI music", outlet: "Rappler", url: "https://www.rappler.com/a" }, members: [{ outlet: "Rappler", url: "https://www.rappler.com/a", title: "Tidal bans fully AI music", tier: 2 }] });
const GOOD = {
  tag: "AI TOOLS", headline: "Tidal bans fully AI music from its service",
  sentences: [
    { text: "According to Rappler, Tidal banned tracks made entirely by AI on its service.", n: 1 },
    { text: "Tidal said the ban applies to everything that labels and independent artists upload.", n: 2 },
    { text: "Artists who use AI tools for only parts of a song can stay on Tidal.", n: 3 },
    { text: "The rule starts next month, a Tidal spokesperson said.", n: 4 },
  ],
  why: { text: "Other streaming services have not yet set policies for AI music.", n: 5 },
};
function run(spec, tweak, setup) {
  const f = fakeAnthropic();
  setup?.(f);
  f.state.write = ({ attempt }) => {
    const s = tweak ? tweak(structuredClone(spec), attempt) : spec;
    for (const l of [...s.sentences, s.why]) f.state.lineSrc.set(l.text, l.n);
    f.state.lineSrc.set(s.headline, 1);
    return { tag: s.tag, headline: s.headline, sentences: s.sentences.map((x) => ({ text: x.text, cite: [`S${x.n}`] })), why: { text: s.why.text, cite: [`S${s.why.n}`] } };
  };
  const spend = createSpend({ path: join(mkdtempSync(join(tmpdir(), "cal-")), "s.json"), capUsd: 1, runCapUsd: 1, phpPerUsd: 58, date: DATE, runId: "t" });
  const llm = createAnthropicClient({ cfg: cfg.llm, env: {}, spend, sdk: f.sdk });
  return processStoryHaiku(story(), { llm, cfg, args: { lang: "en" }, log: { warn() {}, info() {} }, bandTarget: 40 }).then((r) => ({ ...r, f }));
}

test("T7 copy-only flag: the copied span goes to a targeted line rewrite (no whole-story regenerate); only that line changes", async () => {
  const COPY = "Tidal said the ban covers every upload submitted by labels and independent artists.";
  const REWRITTEN = "Labels and independent artists who upload to the service are all covered by the ban, Tidal said.";
  const r = await run(GOOD, (s) => { s.sentences[1].text = COPY; return s; }, (f) => {
    f.state.rewrite = ({ fixes }) => fixes.map((x) => ({ id: x.id, text: REWRITTEN }));
  });
  assert.ok(r.ok, JSON.stringify(r.detail));
  assert.equal(r.f.state.writes.Rappler, 1);
  const rw = r.f.state.calls.filter((c) => c.system.startsWith("You fix flagged lines"));
  assert.equal(rw.length, 1);
  assert.match(rw[0].messages[0].content, /FIX \[L2\] .*the ban covers every upload submitted by labels and independent artists/);
  assert.match(rw[0].messages[0].content, /^L1: According to Rappler/m); // full script is context
  assert.deepEqual(r.review.actions.map((x) => [x.action, x.round, x.fixed]), [["repair", 1, ["L2"]]]);
  assert.equal(r.story.lines.find((l) => l.id === "L2").text, REWRITTEN);
  assert.equal(r.story.lines.find((l) => l.id === "L3").text, GOOD.sentences[2].text); // unflagged lines untouched
});

// ---------- 3. Taglish / headline names ----------
const OA = "OpenAI and Anthropic said on Tuesday that they reported the flaws to the US government. They are working closely with it on what to release and when. Both companies stressed acting quickly and responsibly. YouTube said it is cutting off fully AI tracks from subscription payouts.";
test("T8 logged Taglish false positives (Agad, Maagap, Ibinubukod) are not names; invented mid-sentence names still are", () => {
  const ctx = buildContext({ window: OA, title: "Joint statement from OpenAI and Anthropic" }, cfg.stoplist);
  const lenient = { lenient: true, lang: "taglish" };
  const L4 = "Agad nilang ini-report ang mga kahinaan sa gobyerno ng US, at patuloy silang nakikipag-ugnayan dito tungkol sa kung ano at kailan ilalabas.";
  const L3 = "Maagap nila itong iniulat sa gobyerno ng US, at mula noon ay malapit silang nakikipagtulungan dito.";
  const H = "Ibinubukod ng YouTube sa subscription payouts ang 'fully AI' na musika";
  assert.deepEqual(names(verifyField("script", L4, ctx)), ["Agad"]); // the old behavior
  for (const [f, t] of [["script", L4], ["script", L3], ["headline", H]]) assert.deepEqual(names(verifyField(f, t, ctx, lenient)), [], t);
  assert.deepEqual(names(verifyField("script", "Sinabi ni Zuckerberg na agad itong ilalabas.", ctx, lenient)), ["Zuckerberg"]);
  assert.deepEqual(names(verifyField("script", "Agad nilang ininform ang XYZ tungkol dito.", ctx, lenient)), ["XYZ"]);
});

test("T9 Title-Case English headline: ordinary words are not names; acronyms still checked", () => {
  const ctx = buildContext({ window: SRC, title: "Globe's 917Ventures targets 10 AI startup partnerships in 2027" }, cfg.stoplist);
  const lenient = { lenient: true, lang: "en" };
  const H = "Globe's 917Ventures Targets About 10 AI Startup Partnerships Next Year";
  assert.deepEqual(names(verifyField("headline", H, ctx, lenient)), []);
  assert.deepEqual(names(verifyField("headline", "Globe Targets 10 AI Startup Deals With XYZ", ctx, lenient)), ["XYZ"]);
});

// ---------- 4. support check ----------
const SS = ["YouTube said it will cut off fully AI tracks from subscription payouts in 2027.", "The company will also label such tracks for listeners.", "Listeners can filter them out in settings.", "Rival services have not said what they will do.", "Netflix was named as one of them."];
const fullCtx = buildContext({ window: SS.join(" "), title: "YouTube cuts off fully AI tracks" }, cfg.stoplist);
const sup = (line, ids) => supportCheck(line, ids, SS, { outlet: "Rappler", wire: null, stoplist: cfg.stoplist, title: "YouTube cuts off fully AI tracks", fullCtx });
test("T10 support: a name in the sentence before the cited one, or in the title, passes; a name elsewhere in the article only warns", () => {
  assert.equal(sup("YouTube will also label such tracks for listeners.", ["S2"]).ok, true); // pronoun in S2, name in S1
  const far = sup("YouTube lets listeners filter them out in settings.", ["S3"]); // not in S3, not in S2; in the title
  assert.equal(far.ok, true);
  const warn = sup("Netflix was not the only service with a rule for AI tracks.", ["S4"]); // Netflix only in S5 (after), in the article
  assert.equal(warn.ok, true);
  assert.deepEqual(warn.warnings, ["Netflix"]);
});
test("T11 support: names missing from the whole article flag; numbers stay strict", () => {
  const r = sup("Spotify will label such tracks for listeners.", ["S2"]);
  assert.equal(r.ok, false);
  assert.match(r.reason, /Spotify/);
  const n = sup("The payouts end in 2027 for such tracks.", ["S2"]); // 2027 is in S1, not the cited S2
  assert.equal(n.ok, false);
  assert.match(n.reason, /2027/);
});

// ---------- 5. allegation tiers ----------
test("T12 strong vs weak word lists", () => {
  assert.deepEqual(strongHits("Acme was sued and its CEO arrested", cfg.legal).sort(), ["arrested", "sued"]);
  assert.deepEqual(weakHits("Tidal banned AI music", cfg.legal), ["banned"]);
  assert.deepEqual(strongHits("Tidal banned AI music", cfg.legal), []);
  assert.deepEqual(weakHits("GASA warns scams are rising", cfg.legal), ["scams"]);
  for (const w of ["plagiarized", "embezzlement", "harassment", "indicted", "bribery", "kinasuhan", "kurakot", "sinuhulan", "ninakaw"]) assert.equal(strongHits(`x ${w} y`, cfg.legal).length, 1, w);
  for (const w of ["leak", "breach", "probe", "fired", "bankrupt", "imbestigasyon", "sinibak"]) assert.equal(weakHits(`x ${w} y`, cfg.legal).length, 1, w);
});

test("T13 weak word about a named company (Tidal banned): story kept, single source, no per-line attribution, review_flag set", async () => {
  const r = await run(GOOD, (s) => { s.sentences[2] = { text: "Tidal banned AI tools for whole songs but artists who use them for parts can stay.", n: 3 }; return s; });
  assert.ok(r.ok, JSON.stringify([r.detail, r.review.flags.map((f) => [f.id, f.kind, f.reason])]));
  assert.ok(!r.review.flags.some((f) => f.kind === "allegation_attribution"));
  assert.equal(r.story.allegation, undefined);
  assert.ok(r.story.review_flag.words.includes("banned"));
  assert.ok(r.story.review_flag.lines.includes("L1"));
  assert.equal(r.f.state.writes.Rappler, 1);
});
