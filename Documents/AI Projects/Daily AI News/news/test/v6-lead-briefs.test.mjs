// v6 "lead story + briefs": roles and word targets, second-outlet lead, opener variants, roundups, theme cap, cut without the lead. All offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.mjs";
import { createLog } from "../src/log.mjs";
import { createSpend } from "../src/spend.mjs";
import { createAnthropicClient } from "../src/llm/anthropic.mjs";
import { processStoryHaiku } from "../src/haiku.mjs";
import { writeStage } from "../src/write.mjs";
import { wordsFor } from "../src/assemble.mjs";
import { isRoundup, themeOf, passesGate } from "../src/score.mjs";
import { pickEpisode } from "../src/select.mjs";
import { personCues, hasHedge, scanPersons, openerAttributed, maskAttribution, nameIn, entitiesIn, personNames, hasRoleInSource, strongHits, weakHits, isEvaluative } from "../src/legal.mjs";
import { assemble } from "../src/assemble.mjs";
import { verifyStory } from "../src/verify.mjs";
import { z } from "zod";
import { cardA } from "../src/gate/cards.mjs";
import { buildContext } from "../src/verify.mjs";
import { acceptedSecond } from "../src/haiku.mjs";
import { main } from "../src/cli.mjs";
import { WRITE_SYSTEM, openerFor } from "../src/llm/haiku-prompts.mjs";
import { buildCut } from "../src/gate/subset.mjs";
import { validateEpisode } from "../../video/validate.mjs";
import { fakeAnthropic, loosen } from "./helpers/fake-anthropic.mjs";
import { makeDraft } from "./helpers/gate-draft.mjs";

const cfg = loadConfig({ env: {} });
const DATE = "2026-12-17";
const countWords = (s) => s.split(/\s+/).filter(Boolean).length;
const quietLog = { warn() {}, info() {} };

// ---------- AI gate, roundups, themes ----------
test("roundup titles are skipped; ordinary titles are not", () => {
  const r = (t) => isRoundup({ title: t }, cfg.scoring);
  for (const t of ["AI roundup: five things from this week", "This week in AI: agents, chips and a lawsuit", "Weekly AI news recap - Rappler", "Daily digest: AI in the Philippines", "The Download: agents, chips and a lawsuit", "AI news in brief - Philstar", "5 stories you need to read today"]) assert.ok(r(t), t);
  for (const t of ["Anthropic launches Claude for Philippine banks", "OpenAI cuts API prices by half", "DICT weighs a rule on AI chatbots - Rappler"]) assert.ok(!r(t), t);
});

test("themeOf: keyword map, title counts double, no hit = null", () => {
  const t = (title, sum = "") => themeOf(title, sum, cfg.scoring);
  assert.equal(t("Hackers breach a data broker", "Ransomware gang claims the attack"), "cybersecurity");
  assert.equal(t("Startup raises $50M Series B", "The funding values it at $400M"), "funding");
  assert.equal(t("Nvidia ships a new GPU for data centers"), "chips_infra");
  assert.equal(t("A quiet Tuesday for the sector"), null);
});

test("pickEpisode: at most 2 per theme, the next reserve is pulled; the cap relaxes only to avoid a short episode", () => {
  const c = (id, region, score, theme) => ({ id, region, score, tier: 2, newest: 1, topic: id, actionable: true, theme });
  const pool = [c("g1", "global", 90, "cybersecurity"), c("g2", "global", 85, "cybersecurity"), c("g3", "global", 80, "cybersecurity"), c("g4", "global", 70, "funding"), c("g5", "global", 60, "chips_infra"), c("p1", "ph", 50, "cybersecurity"), c("p2", "ph", 40, "jobs"), c("p3", "ph", 30, null)];
  const sel = pickEpisode(pool, 6, { maxPerTheme: 2 });
  assert.equal(sel.picks.length, 6);
  assert.ok(sel.picks.filter((p) => p.theme === "cybersecurity").length <= 2, sel.picks.map((p) => p.id).join());
  assert.ok(!sel.theme_relaxed);
  assert.ok(!sel.picks.some((p) => p.id === "g3"));
  const short = pickEpisode(pool.slice(0, 3), 3, { maxPerTheme: 2 }); // nothing else to pull: ship 3 rather than 2
  assert.equal(short.picks.length, 3);
  assert.ok(short.theme_relaxed);
  assert.equal(pickEpisode(pool, 4, { maxPerTheme: 2, themes: ["cybersecurity", "cybersecurity"] }).picks.some((p) => p.theme === "cybersecurity"), false, "themes already taken (release slot) count");
});

test("gate: a non-AI Philippine business story is dropped (Dito, 2026-12-17); a Philippine AI story stays", () => {
  const dito = { gate: "ph", title: "Dito Telecommunity skips loan interest payments", summary: "Dito Telecommunity said it will not pay interest on its loans this quarter, the Philippine telco told lenders." };
  assert.equal(passesGate(dito, cfg.topics).ok, false);
  assert.equal(passesGate({ gate: "ph", title: "DICT launches AI chatbot for Philippine government services", summary: "" }, cfg.topics).ok, true);
});

// ---------- openers ----------
test("openerAttributed: the listed forms with the outlet name count, nothing else does", () => {
  const ok = (t, names = ["Rappler"]) => openerAttributed(t, names, cfg.legal);
  assert.ok(ok("Per Rappler, DICT is drafting the rule."));
  assert.ok(ok("Rappler reports that DICT is drafting the rule."));
  assert.ok(ok("In a report from Rappler, DICT is drafting the rule."));
  assert.ok(ok("In a report from The Decoder, a new model shipped.", ["The Decoder"]));
  assert.ok(ok("Sa ulat ng Rappler, gumagawa ng rule ang DICT."));
  assert.ok(!ok("DICT is drafting the rule, which costs 20 dollars per month."));
  assert.ok(!ok("Per month, DICT is drafting the rule."));
  assert.ok(!ok("Per Inquirer, DICT is drafting the rule."), "a different outlet is not this story's attribution");
  assert.ok(!ok("Rappler is a news site.") && !ok("A report from Rapplerx, DICT."));
});

test("opener is picked per story from the id: four English forms, all accepted by the attribution check", () => {
  const forms = new Set(["00", "01", "02", "03"].map((k) => openerFor("en", "Rappler", `abc${k}`)));
  assert.equal(forms.size, 4);
  for (const f of forms) assert.ok(openerAttributed(`${f} DICT is drafting the rule.`, ["Rappler"], cfg.legal) || /^According to/.test(f), f);
  assert.match(WRITE_SYSTEM({ lang: "en", outlet: "Rappler", wire: null, lo: 50, hi: 70, id: "abc01" }), /Rappler reports that/);
  assert.match(openerFor("taglish", "Rappler", "abc02"), /^Sa ulat ng Rappler/);
  assert.match(WRITE_SYSTEM({ lang: "en", outlet: "Rappler", wire: "Reuters", lo: 50, hi: 70, id: "abc01" }), /According to Reuters, via Rappler/, "wire form is fixed");
});

// ---------- the writer: brief, lead, second outlet ----------
const PRIMARY = [
  "Acme AI launched Agent Builder, a no-code tool for building customer support agents, on Tuesday.",
  "Agent Builder costs 20 dollars per month for each workspace, according to the company.",
  "Acme AI said more than 5000 small businesses joined the waitlist during the beta.",
  "The tool connects to Messenger and email inboxes without any code.",
  "Acme AI previously sold only developer interfaces for building chat assistants.",
  "Company executives said the launch targets shops and clinics with small support teams.",
].join(" ");
const SECOND = [
  "Analysts told The Decoder the price undercuts rival tools by half.",
  "Beta Labs charges 40 dollars per month for a comparable plan, the analysts noted.",
  "The builder will reach the Philippines later this year, the company told the outlet.",
].join(" ");
const mkStory = (o = {}) => ({ id: "ab01", region: "global", actionable: true, window_text: PRIMARY, primary: { title: "Acme AI launches Agent Builder", outlet: "Rappler" }, members: [], ...o });
function llmFor(fake) {
  const spend = createSpend({ path: join(mkdtempSync(join(tmpdir(), "v6-")), "s.json"), capUsd: 1, runCapUsd: 1, phpPerUsd: 58, date: DATE, runId: "t" });
  return createAnthropicClient({ cfg: cfg.llm, env: {}, spend, sdk: fake.sdk });
}
// writer answer: [text, source sentence number] pairs
const answer = (fake, lines, why = [PRIMARY.split(". ")[1], 2], headline = null) => {
  fake.state.write = ({ ss }) => {
    for (const [t, n] of [...lines, why]) fake.state.lineSrc.set(t, n);
    const h = headline ?? loosen(ss[0].text.slice(0, 80).replace(/\s+\S*$/, ""));
    fake.state.lineSrc.set(h, headline ? lines[0][1] : fake.state.lineSrc.get(h) ?? 1);
    return { tag: "AI TOOLS", headline: h, sentences: lines.map(([t, n, part]) => ({ text: t, cite: [`S${n}`], part: part ?? "other" })), why: { text: why[0], cite: [`S${why[1]}`] } };
  };
};
const run = (fake, c, { lang = "en", ...o } = {}) => processStoryHaiku(c, { llm: llmFor(fake), cfg, args: { lang }, log: quietLog, bandTarget: 50, ...o });

test("brief shape: the writer is asked for 3-4 sentences ending in a why-it-matters line; default shape is unchanged", async () => {
  const fake = fakeAnthropic();
  await run(fake, mkStory(), { shape: "brief" });
  assert.match(fake.state.calls[0].system, /3-4 sentences, \d+-\d+ words total\. The LAST sentence is the "why it matters" line\. Build it ONLY from a consequence the article itself states/);
  assert.match(fake.state.calls[0].system, /Name who says it inside that same sentence/); // v6.3: the why line carries its own attribution
  assert.match(fake.state.calls[0].system, /Write each sentence from scratch/); // v6.3: anti-copy wording
  assert.doesNotMatch(fake.state.calls[0].system, /the outlet notes that/, "the real outlet name is filled in");
  const f2 = fakeAnthropic();
  await run(f2, mkStory());
  assert.match(f2.state.calls[0].system, /4-6 sentences, \d+-\d+ words total/);
  assert.doesNotMatch(f2.state.calls[0].system, /why it matters/);
  assert.match(f2.state.calls[0].system, /Roundup or newsletter articles/);
});

test("lead shape with a second outlet: second outlet is named in the lines that use it and credited in sources; opener 'Per Rappler,' is accepted", async () => {
  const fake = fakeAnthropic();
  answer(fake, [
    ["Per Rappler, Acme AI launched Agent Builder, a tool for building support agents without code, on Tuesday.", 1],
    ["The tool costs 20 dollars per month for each workspace, the company said.", 2],
    ["According to The Decoder, analysts said the price undercuts rival tools by half.", 7],
    ["Over 5000 small firms signed up for the beta.", 3],
  ]);
  const r = await run(fake, mkStory({ second: { outlet: "The Decoder", url: "https://decoder.test/a", title: "Agent Builder undercuts rivals", text: SECOND } }), { shape: "lead", bandTarget: 45 });
  assert.ok(r.ok, JSON.stringify(r.detail ?? r.review.flags));
  assert.match(r.story.script, /^Per Rappler, /);
  assert.deepEqual(r.story.sources, ["Rappler", "The Decoder"]);
  assert.match(fake.state.calls[0].system, /Two outlets: source sentences S1-S6 are from the outlet above; sentences S7 onward are from a second outlet, The Decoder/);
  assert.match(fake.state.calls[0].messages[0].content, /Source sentences S1-S6 are from Rappler; S7 onward are from the second outlet The Decoder/);
  assert.match(fake.state.calls[1].messages[0].content, /S7 onward are from the second outlet The Decoder/);
});

test("lead with a second outlet: a line that uses its sentences without naming it is flagged (no attribution loophole through line 1)", async () => {
  const fake = fakeAnthropic();
  answer(fake, [
    ["According to Rappler, Acme AI launched Agent Builder, a tool for building support agents without code, on Tuesday.", 1],
    ["The tool costs 20 dollars per month for each workspace, the company said.", 2],
    ["Analysts say the price undercuts rival tools by half.", 7], // second outlet's fact, outlet not named
    ["Over 5000 small firms signed up for the beta.", 3],
  ]);
  const r = await run(fake, mkStory({ second: { outlet: "The Decoder", url: "https://decoder.test/a", title: "Agent Builder undercuts rivals", text: SECOND } }), { shape: "lead", bandTarget: 45 });
  assert.ok(r.review.flags.some((f) => f.kind === "second_attribution" && f.id === "L3"), JSON.stringify(r.review.flags));
  if (r.ok) assert.ok(!/undercuts rival tools by half/.test(r.story.script) || /The Decoder/.test(r.story.script.match(/[^.]*undercuts[^.]*\./)?.[0] ?? ""));
});

test("a brief never sees the second outlet, even when the story carries one", async () => {
  const fake = fakeAnthropic();
  const r = await run(fake, mkStory({ second: { outlet: "The Decoder", url: "https://decoder.test/a", title: "t", text: SECOND } }), { shape: "brief" });
  assert.doesNotMatch(fake.state.calls[0].system, /Two outlets/);
  assert.doesNotMatch(fake.state.calls[0].messages[0].content, /Decoder|Beta Labs/);
  assert.ok(r.ok ? r.story.sources.length === 1 : true);
});

// ---------- the write stage: who leads, word targets, order, re-write when the lead drops ----------
const T = Date.parse("2026-12-17T00:00:00Z");
const longText = (outlet) => Array.from({ length: 26 }, (_, i) => `${outlet} sentence number ${i + 1} describes a development at some length for the test.`).join(" ");
const mkPool = (id, region, score, o = {}) => ({
  id, region, score, breakdown: {}, actionable: true, tier: 2, newest: T, topic: id, theme: null, single_source: true,
  primary: { outlet: `${id}News`, url: `https://${id}.test/a`, title: `${id} headline`, summary: "", tier: 2, published: "2026-12-16T20:00:00.000Z", via: null },
  fetched_at: "2026-12-17T00:00:00Z", members: [{ outlet: `${id}News`, url: `https://${id}.test/a`, title: `${id} headline`, summary: "", tier: 2, published: "2026-12-16T20:00:00.000Z", wire: null }],
  text_status: "ok", window_text: longText(id),
  ledger: { canonical_urls: [`https://${id}.test/a`], title_norm: `${id} headline`, entities: [id], numbers: [], outlets: [`${id}News`] }, ...o,
});
async function runStage({ shortlist, reserves = [], release = [], failIds = [], failLeadIds = [], n = 6 }) {
  const dir = mkdtempSync(join(tmpdir(), "v6w-"));
  const out = join(dir, "out"); mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "gather.json"), JSON.stringify({ run_id: "r1", date: DATE, now: "2026-12-17T00:00:00Z", shortlist, reserves, release_pool: release.map((r) => ({ ...r, release: true })) }));
  const calls = [];
  const storyFn = async (c, { bandTarget, shape }) => {
    calls.push({ id: c.id, bandTarget, shape });
    if (failIds.includes(c.id) || (shape === "lead" && failLeadIds.includes(c.id))) return { ok: false, reason: "verify_failed", detail: {} };
    const w = shape === "lead" ? 200 : bandTarget;
    return { ok: true, story: { id: c.id, region: c.region, tag: "AI TOOLS", headline: `${c.id} headline`, script: Array.from({ length: w }, (_, k) => `w${k}`).join(" "), why: "Why it matters.", sources: [c.primary.outlet], actionable: true, claims: [], regenerated: false } };
  };
  const llm = { kind: "anthropic", model: "fake", beginRun() {} };
  const log = createLog({ quiet: true });
  const res = await writeStage({ cfg, args: { date: DATE, lang: "en", n, dryRun: true, force: false, forcePublished: false }, log, paths: { outDir: out, ledger: join(dir, "ledger.jsonl"), releaseBacklog: join(dir, "rb.json") }, llm, storyFn });
  return { ...res, calls, warnings: log.warnings, out };
}
const pool6 = () => [mkPool("g1", "global", 90), mkPool("g2", "global", 80), mkPool("g3", "global", 70), mkPool("p1", "ph", 60), mkPool("p2", "ph", 50), mkPool("p3", "ph", 40), mkPool("g4", "global", 30)];

test("write stage: top-ranked global story is the lead (written at the lead target, first in the episode); the rest are briefs", async () => {
  const p = pool6();
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5) });
  const leadCall = r.calls.find((c) => c.shape === "lead");
  assert.equal(leadCall.id, "g1");
  assert.equal(leadCall.bandTarget, 200);
  assert.equal(r.calls.filter((c) => c.shape === "lead").length, 1);
  const brief = r.calls.filter((c) => c.shape === "brief");
  assert.equal(brief.length, 5);
  assert.ok(brief.every((c) => c.bandTarget >= 55 && c.bandTarget <= 70), JSON.stringify(brief));
  assert.equal(r.episode.stories[0].headline, "g1 headline");
  assert.equal(r.writeLog.lead, "g1");
  assert.equal(r.meta.stories[0].lead, true);
  assert.ok(r.meta.words.total >= wordsFor(6).min && r.meta.words.total <= wordsFor(6).max, `words ${r.meta.words.total}`);
  assert.deepEqual(r.episode.stories.map((s) => s.region), ["global", "global", "global", "ph", "ph", "ph"]);
});

test("write stage: a release that out-scores the rest leads; a lower-scored release does not", async () => {
  const p = pool6();
  const hi = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5), release: [mkPool("r1", "global", 95, { tier: 1 })] });
  assert.equal(hi.writeLog.lead, "r1");
  assert.equal(hi.episode.stories[0].tag, "MODEL RELEASE");
  const lo = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5), release: [mkPool("r1", "global", 20, { tier: 1 })] });
  assert.equal(lo.writeLog.lead, "g1");
  assert.equal(lo.episode.stories[0].headline, "g1 headline");
  assert.equal(lo.episode.stories[1].tag, "MODEL RELEASE", "the release follows the lead");
});

test("write stage: when the lead fails verification the next story is promoted and re-written as the lead; dropped lead leaves a valid episode", async () => {
  const p = pool6();
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5), failIds: ["g1"] });
  assert.equal(r.writeLog.lead, "g2");
  const g2 = r.calls.filter((c) => c.id === "g2");
  assert.deepEqual(g2.map((c) => c.shape), ["lead"], "g2 was never written as a brief first, or was rewritten");
  assert.equal(r.episode.stories[0].headline, "g2 headline");
  assert.equal(r.episode.stories.length, 6);
  validateEpisode(r.episode);
});

test("write stage: a release written as a brief is re-written as the lead when the higher-ranked story that outranked it is dropped", async () => {
  const p = pool6();
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5), release: [mkPool("r1", "global", 85, { tier: 1 })], failIds: ["g1"] });
  assert.equal(r.writeLog.lead, "r1");
  assert.deepEqual(r.calls.filter((c) => c.id === "r1").map((c) => c.shape), ["brief", "lead"]);
  assert.equal(r.episode.stories[0].tag, "MODEL RELEASE");
  assert.equal(r.episode.stories.length, 6);
});

test("write stage: a story with too little source text cannot lead", async () => {
  const p = pool6();
  p[0] = mkPool("g1", "global", 90, { window_text: "Short text. ".repeat(20) });
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5) });
  assert.equal(r.writeLog.lead, "g2");
});

test("write stage: theme cap, at most two stories of a theme", async () => {
  const p = [mkPool("g1", "global", 90, { theme: "cybersecurity" }), mkPool("g2", "global", 85, { theme: "cybersecurity" }), mkPool("g3", "global", 80, { theme: "cybersecurity" }), mkPool("g4", "global", 70), mkPool("g5", "global", 65), mkPool("p1", "ph", 60, { theme: "cybersecurity" }), mkPool("p2", "ph", 50), mkPool("p3", "ph", 40), mkPool("p4", "ph", 35)];
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5) });
  const written = r.episode.stories.map((s) => s.headline.split(" ")[0]);
  assert.equal(written.filter((id) => ["g1", "g2", "g3", "p1"].includes(id)).length, 2, written.join());
  assert.equal(r.episode.stories.length, 6);
});

test("write stage: uniform split (old behaviour) below n=6 and for the Ollama path", async () => {
  const p = pool6();
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5), n: 4 });
  assert.ok(r.calls.every((c) => c.shape === undefined));
  assert.equal(r.writeLog.lead, null);
});

// ---------- the approval gate's cut ----------
test("cut: the human drops the lead, the rest stay as written (no rewrite), the cut is valid and 6 -> 4 works", () => {
  const specs = [{ region: "global", words: 200 }, ...Array.from({ length: 2 }, () => ({ region: "global", words: 62 })), ...Array.from({ length: 3 }, () => ({ region: "ph", words: 62 }))];
  const d = makeDraft(mkdtempSync(join(tmpdir(), "v6c-")), { specs });
  const inp = { episode: JSON.parse(readFileSync(join(d.outDir, "episode.json"), "utf8")), meta: JSON.parse(readFileSync(join(d.outDir, "episode.meta.json"), "utf8")), sourcesTxt: readFileSync(join(d.outDir, "sources.txt"), "utf8"), templates: cfg.templates };
  assert.ok(countWords(inp.episode.stories[0].script) > 190, "draft opens with the long lead");
  const leadId = d.ids[0];
  const cut = buildCut({ ...inp, approvedIds: d.ids.filter((id) => id !== leadId).slice(0, 4) });
  validateEpisode(cut.episode);
  assert.equal(cut.episode.stories.length, 4);
  assert.ok(!cut.episode.stories.some((s) => s.headline === inp.episode.stories[0].headline));
  assert.equal(cut.episode.stories[0].script, inp.episode.stories[1].script, "next story kept verbatim, not re-written");
  assert.ok(cut.words.total >= 150);
  const keepLead = buildCut({ ...inp, approvedIds: d.ids.slice(0, 3) });
  assert.equal(keepLead.episode.stories[0].headline, inp.episode.stories[0].headline);
});

// ---------- review fixes (Queenie Q*, Red R*) ----------
const SEC = { outlet: "The Decoder", url: "https://decoder.test/a", title: "Agent Builder undercuts rivals", text: SECOND };
const L1_OK = ["According to Rappler, Acme AI launched Agent Builder, a tool for building support agents without code, on Tuesday.", 1];
const WHY = ["Pricing is 20 dollars monthly per workspace.", 2];
const lead = (fake, lines, why = WHY, c = {}, headline = null) => { answer(fake, lines, why, headline); return run(fake, mkStory({ second: SEC, ...c }), { shape: "lead", bandTarget: 45 }); };
const kinds = (r) => r.review.flags.map((f) => `${f.id}:${f.kind}`);

test("R1: an outlet that is also the story's subject (Microsoft on its own blog) stays an entity; only the attribution phrase is masked", () => {
  const ctx = buildContext({ window: "Microsoft launched a tool.", title: "t", outlet: "Microsoft" }, cfg.stoplist);
  const text = "According to Microsoft, Microsoft committed fraud against customers.";
  assert.equal(maskAttribution(text, ["Microsoft"], cfg.legal).includes("According"), false);
  assert.ok(entitiesIn(maskAttribution(text, ["Microsoft"], cfg.legal), ctx, cfg.legal, new Set()).includes("Microsoft"));
  assert.ok(maskAttribution("According to Reuters, via Rappler, DICT acted.", ["Rappler", "Reuters"], cfg.legal).includes("DICT"));
});

test("R1: an unattributed evaluative line about a company outlet's own story is flagged", async () => {
  const fake = fakeAnthropic();
  fake.state.asserter = ({ id }) => (id === "L2" ? "unattributed" : "reporter");
  const lines = [["According to Microsoft, Microsoft launched Agent Builder, a tool for building support agents without code, on Tuesday.", 1], ["Many shops see Microsoft as the best option, with a price of 20 dollars per month for each workspace.", 2], ["Over 5000 small firms signed up for the beta.", 3]];
  answer(fake, lines);
  const r = await run(fake, mkStory({ window_text: PRIMARY.replaceAll("Acme AI", "Microsoft"), primary: { title: "Microsoft launches Agent Builder", outlet: "Microsoft" } }), { shape: "brief", bandTarget: 40 });
  assert.ok(kinds(r).includes("L2:unattributed_evaluative"), kinds(r).join());
});

test("R2/Q2: an opener naming the second outlet over the primary's facts fails", async () => {
  const r = await lead(fakeAnthropic(), [L1_OK, ["Per The Decoder, pricing is 20 dollars monthly per workspace, the company said.", 2], ["Over 5000 small firms signed up for the beta.", 3]]);
  assert.ok(kinds(r).includes("L2:attribution_outlet"), kinds(r).join());
});

test("R2: second-outlet use is found from the checker's support ids and from names/numbers only the second excerpt has, not just the writer's cite", async () => {
  const fake = fakeAnthropic();
  fake.state.check = ({ id }) => (id === "L2" ? { verdict: "supported", reason: "", support: ["S2", "S7"] } : null);
  const r = await lead(fake, [L1_OK, ["The tool costs 20 dollars per month for each workspace, and analysts said it undercuts rival tools by half.", 2], ["Over 5000 small firms signed up for the beta.", 3]]);
  assert.ok(kinds(r).includes("L2:second_attribution"), "checker support spans the second outlet: mixed line must name both: " + kinds(r).join());
  const r2 = await lead(fakeAnthropic(), [L1_OK, ["The tool costs 20 dollars per month for each workspace.", 2], ["A comparable plan from a rival costs 40 dollars per month.", 3]]);
  assert.ok(kinds(r2).includes("L3:second_attribution"), "a number only the second excerpt has: " + kinds(r2).join());
});

test("R3: the second outlet's name is matched as a whole word (Meta is not metadata, AP is not happened)", () => {
  assert.equal(nameIn("The metadata leak was big", "Meta"), false);
  assert.equal(nameIn("The company happened to fail", "AP"), false);
  assert.ok(nameIn("Per Meta, the tool shipped", "Meta") && nameIn("according to AP, it shipped", "AP"));
});

test("R3: a bare mention of the second outlet without an attribution shape does not satisfy the check", async () => {
  const r = await lead(fakeAnthropic(), [L1_OK, ["The tool costs 20 dollars per month for each workspace, the company said.", 2], ["The Decoder is a site where analysts said the price undercuts rival tools by half.", 7], ["Over 5000 small firms signed up for the beta.", 3]]);
  assert.ok(kinds(r).includes("L3:second_attribution"), "a marker AFTER the name / loose co-occurrence is not attribution (R2): " + kinds(r).join());
  const ok3 = await lead(fakeAnthropic(), [L1_OK, ["The tool costs 20 dollars per month for each workspace, the company said.", 2], ["Analysts said, per The Decoder, the price undercuts rival tools by half.", 7], ["Over 5000 small firms signed up for the beta.", 3]]);
  assert.ok(!kinds(ok3).includes("L3:second_attribution"), "an attribution marker or opener right before the name is accepted: " + kinds(ok3).join());
  const r2 = await lead(fakeAnthropic(), [L1_OK, ["Rival tools cost twice as much, The Decoder.", 7], ["The tool costs 20 dollars per month for each workspace, the company said.", 2], ["Over 5000 small firms signed up for the beta.", 3]]);
  assert.ok(kinds(r2).includes("L2:second_attribution"), kinds(r2).join());
});

test("R4: a wire reprint as the second excerpt is not used", async () => {
  const wire = { ...SEC, text: "MANILA (Reuters) - Analysts told the outlet the price undercuts rival tools by half. Beta Labs charges 40 dollars per month for a comparable plan, the analysts noted." };
  assert.equal(acceptedSecond({ second: wire }), null);
  assert.ok(acceptedSecond({ second: SEC }));
  const fake = fakeAnthropic();
  await run(fake, mkStory({ second: wire }), { shape: "lead" });
  assert.doesNotMatch(fake.state.calls[0].system, /Two outlets/);
});

test("R5/Q10: a one-sentence second excerpt is ignored and does not make a thin story eligible to lead", async () => {
  assert.equal(acceptedSecond({ second: { ...SEC, text: "Just one long enough sentence appears in this excerpt here" } }), null);
  const p = pool6();
  p[0] = mkPool("g1", "global", 90, { window_text: longText("g1").slice(0, 1000), second: { outlet: "X", url: "https://x.test", title: "t", text: "One single sentence that is long enough to count as text but is only one sentence ".repeat(8) } });
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5) });
  assert.equal(r.writeLog.lead, "g2");
});

test("R6: lead parts 3 and 4 are sourced like everything else", () => {
  const sys = WRITE_SYSTEM({ lang: "en", outlet: "Rappler", wire: null, lo: 176, hi: 224, shape: "lead" });
  assert.doesNotMatch(sys, /follow directly/);
  assert.match(sys, /Parts 3 and 4 are sourced like everything else/);
});

test("Q3: the second outlet is credited when only the why line uses it", async () => {
  const r = await lead(fakeAnthropic(), [L1_OK, ["The tool costs 20 dollars per month for each workspace, the company said.", 2], ["Over 5000 small firms signed up for the beta.", 3]], ["According to The Decoder, analysts said it undercuts rivals.", 7]);
  assert.ok(r.ok, JSON.stringify(r.detail ?? kinds(r)));
  assert.deepEqual(r.story.sources, ["Rappler", "The Decoder"]);
});

test("Q4/R8: line 1 must open by naming the primary outlet, at the start of the line", async () => {
  const bare = await run(fakeAnthropic(), mkStory(), {});
  assert.ok(bare.ok);
  const fake = fakeAnthropic();
  answer(fake, [["Acme AI launched Agent Builder, a tool for building support agents without code, on Tuesday.", 1], ["The tool costs 20 dollars per month for each workspace, the company said.", 2], ["Over 5000 small firms signed up for the beta.", 3]]);
  const r = await run(fake, mkStory(), { bandTarget: 40 });
  assert.ok(kinds(r).includes("L1:attribution"), kinds(r).join());
  const f2 = fakeAnthropic();
  answer(f2, [["Per Inquirer, Acme AI launched Agent Builder, a tool for building support agents without code, on Tuesday.", 1], ["The tool costs 20 dollars per month for each workspace, the company said.", 2], ["Over 5000 small firms signed up for the beta.", 3]]);
  assert.ok(kinds(await run(f2, mkStory(), { bandTarget: 40 })).includes("L1:attribution"), "wrong outlet");
  const f3 = fakeAnthropic();
  answer(f3, [["Acme AI launched Agent Builder, a tool for building support agents without code, on Tuesday, according to Rappler.", 1], ["The tool costs 20 dollars per month for each workspace, the company said.", 2], ["Over 5000 small firms signed up for the beta.", 3]]);
  assert.ok(kinds(await run(f3, mkStory(), { bandTarget: 40 })).includes("L1:attribution"), "attribution at the end of the line does not count for line 1");
  assert.ok(openerAttributed("Per Rappler, x happened", ["Rappler"], cfg.legal, { anchored: true }) && !openerAttributed("It happened, per Rappler", ["Rappler"], cfg.legal, { anchored: true }));
});

test("Q5: roundup patterns do not drop ordinary stories", () => {
  for (const t of ["Reader's Digest names AI tool of the year", "Anthropic's weekly update adds Claude memory", "Substack newsletter platform adds AI writing tools", "Newsletter subscribers hit by AI scam"]) assert.ok(!isRoundup({ title: t }, cfg.scoring), t);
  for (const t of ["This week in AI: agents", "AI news in brief", "Week in review: OpenAI and Google", "Weekly AI news recap"]) assert.ok(isRoundup({ title: t }, cfg.scoring), t);
});

test("Q6: n<=5 is unchanged: no theme cap, no second-outlet fetch", async () => {
  const same = (id, s) => mkPool(id, "global", s, { theme: "cybersecurity" });
  const p = [same("g1", 90), same("g2", 85), same("g3", 80), same("g4", 70), mkPool("p1", "ph", 60), mkPool("p2", "ph", 50)];
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5), n: 4 });
  assert.equal(r.episode.stories.filter((s) => /^g/.test(s.headline)).length, 2); // 2+2 quota, all cyber: not capped
  const dir = mkdtempSync(join(tmpdir(), "v6g-"));
  const gather = async (n) => {
    await main(["gather", "--from-fixtures", "--now", "2026-12-05T21:00:00Z", "--date", "2026-12-06", "--out-dir", join(dir, "out" + n), "--data-dir", join(dir, "data" + n), "--n", String(n), "--dry-run"], { quiet: true, env: {} });
    const g = JSON.parse(readFileSync(join(dir, "out" + n, "2026-12-06-dry", "gather.json"), "utf8"));
    return [...g.shortlist, ...g.reserves].some((s) => s.second);
  };
  assert.equal(await gather(4), false);
  assert.equal(await gather(6), true);
});

test("Q7: theme keywords do not fire on Bill Gates, press release, privacy policy", () => {
  const t = (title) => themeOf(title, "", cfg.scoring);
  assert.notEqual(t("Bill Gates says AI will change schools"), "regulation_legal");
  assert.notEqual(t("Acme press release on quarterly earnings"), "model_release");
  assert.notEqual(t("Acme updates its privacy policy"), "regulation_legal");
  assert.equal(t("Senate bill passes to regulate AI chatbots"), "regulation_legal");
});

test("Q1: the lead is forced into the picks, so the theme cap and the one-per-topic rule cannot leave the episode without one", async () => {
  const CY = "cybersecurity";
  const p = [mkPool("g1", "global", 90, { theme: CY }), mkPool("g2", "global", 85), mkPool("g3", "global", 80), mkPool("p1", "ph", 60, { theme: CY }), mkPool("p2", "ph", 50, { theme: CY }), mkPool("p3", "ph", 40), mkPool("g4", "global", 30), mkPool("g5", "global", 20)];
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5) });
  assert.equal(r.writeLog.lead, "g1");
  assert.equal(r.episode.stories[0].headline, "g1 headline");
  assert.equal(r.episode.stories.length, 6);
  assert.ok(r.meta.words.total >= wordsFor(6).min);
  const sel = pickEpisode([{ id: "g1", region: "global", score: 90, tier: 2, newest: 1, topic: "acme", theme: CY }, { id: "p1", region: "ph", score: 80, tier: 2, newest: 1, topic: "acme", theme: CY }, { id: "g2", region: "global", score: 70, tier: 2, newest: 1, topic: "b" }], 2, { maxPerTheme: 1, lead: "g1" });
  assert.ok(sel.picks.some((c) => c.id === "g1"));
});

test("R7: a lead that fails verification is retried once as a brief, and the next story leads", async () => {
  const p = pool6();
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5), failLeadIds: ["g1"] });
  assert.deepEqual(r.calls.filter((c) => c.id === "g1").map((c) => c.shape), ["lead", "brief"]);
  assert.equal(r.writeLog.lead, "g2");
  assert.ok(r.episode.stories.some((s) => s.headline === "g1 headline"), "g1 survives as a brief");
  assert.equal(r.episode.stories[0].headline, "g2 headline");
});

// ---------- round 2 (Dara, Red, Queenie) ----------
const ctx0 = buildContext({ window: "", title: "", outlet: "Rappler" }, cfg.stoplist);
const ACME = [
  "Acme Corp, a Manila software maker, launched a new delivery app on Monday for small shops.",
  "Acme Corp chief executive Jane Reyes said the company will fix the bug this week.",
  "Mark Santos, a delivery rider, said the app crashed twice during his shift.",
  "The app costs 99 pesos per month for each shop and works on any phone.",
  "Regulators sued Acme Corp on Tuesday over unpaid taxes, the regulator said in a statement.",
  "The company plans to add more shops across Cebu and Davao by the end of the year.",
].join(" ");
const acmeStory = (o = {}) => mkStory({ window_text: ACME, primary: { title: "Acme Corp launches a delivery app", outlet: "Rappler" }, ...o });
const O1 = ["According to Rappler, Acme Corp launched a new delivery app on Monday for small shops in Manila.", 1];
const WHYA = ["The app costs 99 pesos monthly per shop.", 4];
const brief = (fake, lines, o = {}) => { answer(fake, lines, WHYA); return run(fake, acmeStory(o), { shape: "brief", bandTarget: 40 }); };

test("D1a: people are found without a given-name list (and not product/company names); the checker's persons are unioned in", async () => {
  const p = (t) => personNames(t, cfg.legal, new Set(), ctx0);
  assert.deepEqual(p("Dario Amodei said Anthropic grew."), ["Dario Amodei"]);
  assert.deepEqual(p("Ilya Sutskever left the lab."), ["Ilya Sutskever"]);
  assert.deepEqual(p("Juan Dela Cruz was arrested."), ["Juan Dela Cruz"]);
  for (const t of ["Agent Builder is new.", "Hugging Face raised money.", "Beta Labs charges 40 dollars.", "Hangzhou Unitree ships robots.", "Nvidia Corp rose.", "Open Source Initiative said."]) assert.deepEqual(p(t), [], t);
  // the checker names someone the code cannot (two ordinary words): the line is flagged anyway
  const fake = fakeAnthropic();
  fake.state.check = ({ id }) => (id === "L2" ? { verdict: "supported", reason: "", support: ["S4"], persons: ["Lake Stone"] } : null);
  const r = await brief(fake, [O1, ["Lake Stone said the app costs 99 pesos per month for each shop.", 4], ["The app works on any phone.", 4]]);
  assert.ok(kinds(r).includes("L2:private_person"), kinds(r).join());
  const fake2 = fakeAnthropic();
  fake2.state.check = ({ id }) => (id === "L2" ? { verdict: "supported", reason: "", support: ["S4"], persons: ["Nobody Named"] } : null); // not in the line: ignored
  assert.ok(!kinds(await brief(fake2, [O1, ["The app costs 99 pesos per month for each shop.", 4], ["The app works on any phone.", 4]])).includes("L2:private_person"));
});

test("D1b: a role counts only right next to the name; generic job words need an organisation", () => {
  const src = "OpenAI CEO Sam Altman said it. Jane Roe, a researcher at Acme, left. Bob Lee is an analyst. Tim Cook is the company's chief executive. Amy Wu told reporters. The head of Acme met Joe Rey. Acme spokesperson Kim Ho spoke. Pat Dee, director of Zed, agreed. The CEO spoke to Ann Bo in Manila.";
  const y = (n) => hasRoleInSource(n, src, cfg.legal);
  for (const n of ["Sam Altman", "Jane Roe", "Tim Cook", "Kim Ho", "Pat Dee"]) assert.ok(y(n), n);
  for (const n of ["Bob Lee", "Amy Wu", "Joe Rey", "Ann Bo"]) assert.ok(!y(n), n);
});

test("D1c: a named person plus an allegation word hard-fails unless public and attributed in the sentence", async () => {
  const bare = await brief(fakeAnthropic(), [O1, ["Jane Reyes was sued over the delivery app on Tuesday.", 5], ["The app costs 99 pesos monthly per shop.", 4]]);
  assert.ok(kinds(bare).includes("L2:person_allegation"), kinds(bare).join());
  const hedged = await brief(fakeAnthropic(), [O1, ["Jane Reyes, the chief executive, was reportedly sued over the delivery app on Tuesday.", 5], ["The app costs 99 pesos monthly per shop.", 4]]);
  assert.ok(!kinds(hedged).includes("L2:person_allegation"), kinds(hedged).join());
  const priv = await brief(fakeAnthropic(), [O1, ["Mark Santos was reportedly sued over the delivery app.", 3], ["The app costs 99 pesos monthly per shop.", 4]]);
  assert.ok(kinds(priv).includes("L2:private_person"), kinds(priv).join());
});

test("D2/D4/D6: strong lines carry their own attribution (also for 'the company'); weak lines need attribution or a hedge in the line", async () => {
  const strong = (text) => brief(fakeAnthropic(), [O1, [text, 5], ["The app costs 99 pesos monthly per shop.", 4]]);
  assert.ok(kinds(await strong("Acme Corp was sued over unpaid taxes on Tuesday.")).includes("L2:allegation_attribution"));
  assert.ok(kinds(await strong("The company was sued over unpaid taxes on Tuesday.")).includes("L2:allegation_attribution"), "D4: a definite description is an entity");
  assert.ok(kinds(await strong("It was sued over unpaid taxes on Tuesday.")).includes("L2:allegation_attribution"), "D4: a pronoun is an entity");
  assert.ok(kinds(await strong("Regulators said Acme Corp was sued over unpaid taxes on Tuesday.")).includes("L2:allegation_attribution"), "bare 'said' no longer attributes");
  assert.ok(kinds(await strong("According to Bloomberg, Acme Corp was sued over unpaid taxes.")).includes("L2:allegation_attribution"), "R1: a third outlet is not the source");
  for (const ok of ["Acme Corp was reportedly sued over unpaid taxes on Tuesday.", "Per Rappler, Acme Corp was sued over unpaid taxes on Tuesday.", "Acme Corp stands accused of unpaid taxes on Tuesday, a suit says."]) assert.ok(!kinds(await strong(ok)).includes("L2:allegation_attribution"), ok);
  const weak = await brief(fakeAnthropic(), [O1, ["Acme Corp had an outage on Tuesday that hit the delivery app.", 5], ["The app costs 99 pesos monthly per shop.", 4]]);
  assert.ok(kinds(weak).includes("L2:weak_attribution"), kinds(weak).join());
  const weakOk = await brief(fakeAnthropic(), [O1, ["Rappler reports Acme Corp had an outage on Tuesday that hit the delivery app.", 5], ["The app costs 99 pesos monthly per shop.", 4]]);
  assert.ok(!kinds(weakOk).includes("L2:weak_attribution"), kinds(weakOk).join());
});

test("D3: new allegation and evaluative words are in the config lists", () => {
  for (const w of ["sue", "infringed", "violation", "unlawfully", "misled", "discrimination", "monopoly", "fined", "piracy"]) assert.ok(strongHits(`Acme ${w} users`, cfg.legal).length, w);
  for (const w of ["ilegal", "nagsinungaling", "multa", "paglabag", "labag sa batas"]) assert.ok(strongHits(`Ang Acme ay ${w}`, cfg.legal).length, w);
  for (const w of ["sanctions", "penalty", "exploited", "vulnerability", "outage"]) assert.ok(weakHits(`Acme faces ${w}`, cfg.legal).length, w);
  for (const w of ["threat", "boost", "will lead to", "set to", "poised", "expected to", "likely"]) assert.ok(isEvaluative(`Acme is ${w} grow`, cfg.legal), w);
});

test("D5: a what-it-means / why-it-matters sentence the article does not attribute fails; a quoted party must be named", async () => {
  const fakeU = fakeAnthropic();
  fakeU.state.asserter = ({ text }) => (/matters/.test(text) ? "unattributed" : "reporter");
  const r = await brief(fakeU, [O1, ["The app costs 99 pesos monthly per shop.", 4], ["That matters for small shops watching costs.", 4]]);
  assert.ok(kinds(r).includes("L3:unattributed_implication"), kinds(r).join());
  const fakeQ = fakeAnthropic();
  fakeQ.state.asserter = ({ text }) => (/shops watching/.test(text) ? "quoted:Jane Reyes" : "reporter");
  const q1 = await brief(fakeQ, [O1, ["The app costs 99 pesos monthly per shop.", 4], ["Small shops watching costs may care.", 4]]);
  assert.ok(kinds(q1).includes("L3:unattributed_implication"), "quoted party not named in the sentence");
  const fakeQ2 = fakeAnthropic();
  fakeQ2.state.asserter = ({ text }) => (/shops watching/.test(text) ? "quoted:Jane Reyes" : "reporter");
  const q2 = await brief(fakeQ2, [O1, ["The app costs 99 pesos monthly per shop.", 4], ["Jane Reyes said small shops watching costs may care.", 4]]);
  assert.ok(!kinds(q2).includes("L3:unattributed_implication"), kinds(q2).join());
  // lead: meaning/watch parts are held to the same rule
  const fakeL = fakeAnthropic();
  fakeL.state.asserter = ({ text }) => (/Philippines/.test(text) ? "unattributed" : "reporter");
  const l = await lead(fakeL, [L1_OK, ["The tool costs 20 dollars per month for each workspace, the company said.", 2, "what"], ["Shops in the Philippines may see the tool soon.", 6, "meaning"], ["Over 5000 small firms signed up for the beta.", 3, "background"]]);
  assert.ok(kinds(l).includes("L3:unattributed_implication") || kinds(l).includes("L2:unattributed_implication"), kinds(l).join());
});

test("D5: the Telegram approval card lists the means/watch lines", () => {
  const sv = { sid6: "abc123", ep: { region: "global", headline: "H", script: "S", why: "W" }, meta: { lines: [{ id: "L4", part: "meaning", text: "Shops may save money.", asserter: "reporter" }, { id: "L1", part: "what", text: "x" }], named: [] }, links: [] };
  const card = cardA(sv, { index: 1, total: 6, editor: null });
  assert.match(card, /MEANS\/WATCH/);
  assert.match(card, /L4 \[meaning\]: Shops may save money\./);
  assert.doesNotMatch(card, /L1 \[what\]/);
});

test("D7: the caption credits every outlet a story used; the lead's outlets are never trimmed", () => {
  const st = (i, sources, h = "A fairly long headline about something happening in the market today ok") => ({ region: i < 3 ? "global" : "ph", tag: "AI TOOLS", headline: `${h} ${i}`, script: Array.from({ length: 100 }, (_, k) => `w${k}`).join(" "), why: "Because.", sources });
  const short = assemble({ date: DATE, lang: "en", stories: [st(0, ["Alpha", "Beta"], "Short"), st(1, ["Gamma"], "Short"), st(2, ["Delta"], "Short"), st(3, ["Eps"], "Short")], templates: cfg.templates });
  assert.match(short.caption, /Alpha/); assert.match(short.caption, /Beta/); assert.match(short.caption, /Eps/);
  const longOnes = assemble({ date: DATE, lang: "en", stories: [st(0, ["Alpha Daily", "Beta Wire"]), ...[1, 2, 3, 4, 5].map((i) => st(i, [`Outlet Number ${i} Gazette`, `Second Number ${i} Times`]))], templates: cfg.templates, band: { hardMin: 100, hardMax: 900, min: 100, max: 900 } });
  assert.ok(longOnes.caption.length <= 600, String(longOnes.caption.length));
  assert.ok(longOnes.caption.includes("Alpha Daily") && longOnes.caption.includes("Beta Wire"), "lead outlets kept");
});

test("D8/D9: attributed quotes are capped (25 per outlet); only outlets whose sentences were used are credited", async () => {
  const q = ["The app costs 99 pesos monthly per shop.", 4];
  const long = await brief(fakeAnthropic(), [O1, ['Jane Reyes said "the company will fix the bug this week and then ship a better delivery app for small shops in Manila" on Monday.', 2], ['Rappler reports "the app crashed twice during his shift and again on the way back to the shop that night" per rider Mark.', 3]]);
  assert.ok(kinds(long).some((k) => /:quote_cap$/.test(k)), kinds(long).join());
  const ok = await run(fakeAnthropic(), mkStory({ members: [{ outlet: "Rappler", url: "https://r.test/a", title: "t", tier: 2 }, { outlet: "Inquirer", url: "https://i.test/a", title: "t", tier: 2 }] }), { shape: "brief" });
  assert.ok(ok.ok, JSON.stringify(ok.detail));
  assert.deepEqual(ok.story.sources, ["Rappler"], "Inquirer's sentences were not used");
  void q;
});

test("R3/Q4: masking leaves the next name intact (no sentence-initial loss)", () => {
  const m = (t, n) => maskAttribution(t, [n], cfg.legal);
  assert.deepEqual(personNames(m("Rappler reports Juan Dela Cruz was arrested over fake AI ads.", "Rappler"), cfg.legal, new Set(), ctx0), ["Juan Dela Cruz"]);
  const ctx = buildContext({ window: "Acme committed fraud.", title: "t", outlet: "Meta" }, cfg.stoplist);
  assert.ok(entitiesIn(m("Meta says Acme committed fraud against users.", "Meta"), ctx, cfg.legal, new Set()).includes("Acme"));
});

test("R4: second-only names, sentence-initial names and spelled numbers count as second-outlet facts", async () => {
  const sec = { ...SEC, text: "Zorblax announced the chip on Monday in a statement. Analysts counted forty thousand units shipped to resellers." };
  const base = [L1_OK, ["The tool costs 20 dollars per month for each workspace, the company said.", 2]];
  const a = await lead(fakeAnthropic(), [...base, ["Zorblax also entered the market this week with a rival product.", 3]], WHY, { second: sec });
  assert.ok(kinds(a).includes("L3:second_attribution"), kinds(a).join());
  const b = await lead(fakeAnthropic(), [...base, ["About forty thousand firms already use a rival product.", 3]], WHY, { second: sec });
  assert.ok(kinds(b).includes("L3:second_attribution"), kinds(b).join());
});

test("R5: a lead headline that states a second-only allegation or number is flagged", async () => {
  const sec = { ...SEC, text: "Zorblax was sued on Monday over the chip design in a statement. Analysts counted forty thousand units shipped to resellers." };
  const r = await lead(fakeAnthropic(), [L1_OK, ["The tool costs 20 dollars per month for each workspace, the company said.", 2], ["Over 5000 small firms signed up for the beta.", 3]], WHY, { second: sec }, "Zorblax sued over chip design as Acme launches builder");
  assert.ok(kinds(r).includes("H:headline_second"), kinds(r).join());
});

test("Q1: a forced lead keeps the PH half: the theme cap yields for PH, the lead evicts a global", () => {
  const CY = "cybersecurity", mk = (id, region, score, o = {}) => ({ id, region, score, tier: 2, newest: 1, topic: id, theme: null, actionable: true, ...o });
  const pool = [mk("g1", "global", 90, { theme: CY }), mk("g2", "global", 85), mk("g3", "global", 80), mk("p1", "ph", 60, { theme: CY }), mk("p2", "ph", 50, { theme: CY }), mk("p3", "ph", 40), mk("g4", "global", 30), mk("g5", "global", 20)];
  const r = pickEpisode(pool, 6, { maxPerTheme: 2, lead: "g1" });
  assert.equal(r.picks.filter((c) => c.region === "ph").length, 3);
  assert.ok(r.picks.some((c) => c.id === "g1"));
  assert.equal(r.picks.length, 6);
  assert.ok(r.picks.every((c) => !["g4", "g5"].includes(c.id)), "the lowest-ranked globals are the ones left out");
});

test("Q3: roundup patterns are anchored; ordinary titles that contain the words stay", () => {
  for (const t of ["OpenAI pauses the download of its model weights", "Meta's AI digest feature rolls out to users", "Things to know about the AI Act", "Reader's Digest names AI tool of the year"]) assert.ok(!isRoundup({ title: t }, cfg.scoring), t);
  for (const t of ["Morning Digest: Nvidia earnings beat", "The Download: agents, chips and a lawsuit", "7 things to know about Claude"]) assert.ok(isRoundup({ title: t }, cfg.scoring), t);
});

// ---------- round 3 ----------
test("R3-1: English 'raw' is not a hedge; Tagalog hedges count only on Taglish lines", async () => {
  assert.equal(hasHedge("Raw customer records were stolen from the vendor's servers last week.", cfg.legal), false);
  assert.equal(hasHedge("Raw customer records were stolen from the vendor's servers last week.", cfg.legal, "taglish"), false, "taglish: English raw is never a hedge");
  assert.equal(hasHedge("Ninakaw daw ang records.", cfg.legal, "taglish"), true, "taglish: daw still hedges");
  assert.equal(hasHedge("Acme Corp was allegedly sued", cfg.legal), true);
  assert.equal(hasHedge("Nakuha daw ang data ng Acme Corp", cfg.legal), false, "English line: no Tagalog hedge");
  const strong = (text) => brief(fakeAnthropic(), [O1, [text, 5], ["The app costs 99 pesos monthly per shop.", 4]]);
  assert.ok(kinds(await strong("Raw customer data of Acme Corp was sued over on Tuesday.")).includes("L2:allegation_attribution"));
  assert.ok(kinds(await strong("Acme Corp was fined for a raw data violation on Tuesday.")).includes("L2:allegation_attribution"));
});

test("R3-2: product and company names are not people; real people with a cue are; uncertain runs are only 'possible'", () => {
  const sc = (t, source = t) => scanPersons(t, cfg.legal, { ctx: ctx0, source });
  for (const t of ["Huawei Pangu model beats rivals.", "Alibaba Qwen ships a new release.", "Baidu Ernie grows.", "Tencent Hunyuan update lands.", "Zhipu Chatglm ships.", "Naver Hyperclova X arrives.", "Zellic Cyera deal closes.", "Muntinlupa Alabang floods again.", "Elon Musk xAI launched a model."]) {
    const r = sc(t);
    assert.ok(!r.persons.some((p) => /Pangu|Qwen|Ernie|Hunyuan|Chatglm|Hyperclova|Cyera|Alabang|xAI/.test(p)), t + " " + JSON.stringify(r));
    assert.deepEqual(r.possible, [], t);
  }
  assert.deepEqual(sc("Dario Amodei said Anthropic grew.").persons, ["Dario Amodei"]);
  assert.deepEqual(sc("Quennell Voss left.", "Quennell Voss left. She was the founder of the shop.").persons, ["Quennell Voss"], "she/he cue in the next sentence");
  assert.deepEqual(sc("Sen. Veldor Zimmik spoke.").persons, ["Veldor Zimmik"], "honorific cue");
  const unc = sc("Veldor Zimmik faced a lawsuit.");
  assert.deepEqual([unc.persons, unc.possible], [[], ["Veldor Zimmik"]], "no cue either way: soft only");
  assert.deepEqual(sc("The Veldor Zimmik model is new.").possible, [], "org use: 'the <run>' / '<run> model'");
  assert.deepEqual(scanPersons("Elon Musk xAI said it.", cfg.legal, { ctx: ctx0, source: "Elon Musk xAI said it." }).persons.join(), "", "no cue: 'said' follows xAI, and camelCase ends the run");
});

test("R3-3: name connectors, ALL-CAPS names and a lone surname", () => {
  const sc = (t, o = {}) => scanPersons(t, cfg.legal, { ctx: ctx0, source: t, ...o }).persons;
  assert.deepEqual(sc("Juan dela Cruz was arrested."), ["Juan dela Cruz"]);
  assert.deepEqual(sc("Juan de la Cruz was arrested."), ["Juan de la Cruz"]);
  assert.deepEqual(sc("JUAN DELA CRUZ was arrested."), ["Juan Dela Cruz"]);
  assert.deepEqual(sc("Santos was charged on Monday.", { known: ["Maria Santos"] }), ["Maria Santos"]);
  assert.deepEqual(sc("Santos was charged on Monday."), []);
  assert.ok(sc("NVIDIA AMD and DICT expand.").length === 0, "known acronyms stay acronyms");
});

test("R3-3 flow: a lone surname after a full name is the same private person, and a possible person is a soft flag on the story", async () => {
  const window = "Acme Corp launched a delivery app on Monday for small shops in Manila. Maria Santos, a delivery rider, said the app crashed twice. Veldor Zimmik faces a lawsuit over the app, Rappler reports. The app costs 99 pesos per month for each shop and works on any phone. Regulators sued Acme Corp over taxes, the regulator said.";
  const r1 = await brief(fakeAnthropic(), [O1, ["Santos was reportedly sued over the app on Tuesday.", 2], ["The app costs 99 pesos monthly per shop.", 4]], { window_text: window });
  assert.ok(kinds(r1).includes("L2:private_person"), kinds(r1).join());
  const two = { primary: { title: "Acme Corp launches a delivery app", outlet: "Rappler", url: "https://www.rappler.com/a" }, members: [{ outlet: "Rappler", url: "https://www.rappler.com/a", title: "t", tier: 2 }, { outlet: "Inquirer", url: "https://business.inquirer.net/b", title: "t", tier: 2 }] };
  const r2 = await brief(fakeAnthropic(), [O1, ["Rappler reports Veldor Zimmik faces a lawsuit over the app.", 3], ["The app costs 99 pesos monthly per shop.", 4]], { window_text: window, ...two });
  assert.ok(!kinds(r2).some((k) => /private_person/.test(k)), kinds(r2).join());
  assert.ok(r2.ok, JSON.stringify(r2.detail ?? kinds(r2)));
  assert.deepEqual(r2.story.possible_person.names, ["Veldor Zimmik"]);
});

test("R3-4: bare pronouns make a line entity-bearing only for strong hits; weak hits need the noun", async () => {
  const w = (text, n = 5) => brief(fakeAnthropic(), [O1, [text, n], ["The app costs 99 pesos monthly per shop.", 4]]);
  for (const text of ["It could help prevent a breach before attackers reach banks' systems.", "It found a vulnerability in widely used open-source code."]) {
    const k = kinds(await w(text));
    assert.ok(!k.includes("L2:weak_attribution") && !k.includes("L2:allegation_attribution"), text + " " + k.join());
  }
  assert.ok(kinds(await w("The company had a vulnerability in widely used open-source code.")).includes("L2:weak_attribution"), "the noun counts for weak hits");
  assert.ok(kinds(await w("It was sued over unpaid taxes on Tuesday.")).includes("L2:allegation_attribution"), "a pronoun counts for strong hits");
});

test("R3-5: an unattributed evaluative/impact line fails whatever its part label; the card lists every unattributed line", async () => {
  const fake = fakeAnthropic();
  fake.state.asserter = ({ text }) => (/threat/.test(text) ? "unattributed" : "reporter");
  const r = await brief(fake, [O1, ["The new app is a threat to rival delivery services in Manila.", 1, "other"], ["The app costs 99 pesos monthly per shop.", 4, "what"]]);
  assert.ok(kinds(r).includes("L2:unattributed_implication"), kinds(r).join());
  const card = cardA({ sid6: "abc123", ep: { region: "global", headline: "H", script: "S", why: "W" }, meta: { lines: [{ id: "L2", part: "other", text: "A threat to rivals.", asserter: "unattributed" }, { id: "L3", part: "what", text: "Fact.", asserter: "reporter" }], named: [] }, links: [] }, { index: 1, total: 6, editor: null });
  assert.match(card, /L2 \[other\]: A threat to rivals\./);
  assert.doesNotMatch(card, /L3 \[what\]/);
});

test("R3-6: a role next to someone else, a relation or a small body does not make a public figure", () => {
  const y = (s, n = "Pat Lee") => hasRoleInSource(n, s, cfg.legal);
  for (const s of ["Pat Lee, the CEO's neighbor, was arrested", "Pat Lee, president of the homeowners association, was arrested", "Pat Lee, a CEO fan", "Pat Lee, minister's driver", "Pat Lee is the president's cousin"]) assert.equal(y(s), false, s);
  for (const s of ["Pat Lee, CEO of Acme, was arrested", "Pat Lee, the minister of finance, spoke", "Pat Lee is the president of Acme Corp", "CEO Pat Lee spoke", "Pat Lee, the company's chief executive."]) assert.equal(y(s), true, s);
});

test("R3-8: curly and guillemet quotes count toward the quote cap", async () => {
  const long = "the company will fix the bug this week and then ship a better delivery app for small shops in Manila and across the whole country by the end of the year";
  for (const q of [`“${long}”`, `«${long}»`]) {
    const r = await brief(fakeAnthropic(), [O1, [`Jane Reyes said ${q} on Monday.`, 2], ["The app costs 99 pesos monthly per shop.", 4]]);
    assert.ok(kinds(r).includes("L2:quote_cap"), q.slice(0, 3) + " " + kinds(r).join());
  }
});

test("R3-9: a checker 'reporter' on an interpretive line whose support has no attribution is downgraded to unattributed", async () => {
  const r = await brief(fakeAnthropic(), [O1, ["The delivery app could affect costs for small shops at 99 pesos monthly.", 4], ["The app works on any phone.", 4]]);
  assert.ok(kinds(r).includes("L2:unattributed_implication"), kinds(r).join());
  const ok = await brief(fakeAnthropic(), [O1, ["The fix could affect small shops, Jane Reyes said.", 2], ["The app works on any phone.", 4]]);
  assert.ok(!kinds(ok).includes("L2:unattributed_implication"), "support sentence carries an attribution: " + kinds(ok).join());
});

// ---------- final patch ----------
test("P1: person/org cues are computed once per story: 10 lines over a 5k-char hostile source scan in under 300 ms", () => {
  const hostile = "Zeke Dumlao is here. ".repeat(250);
  const hostile2 = Array.from({ length: 250 }, (_, i) => `Zeke Q${String.fromCharCode(97 + (i % 26))}${"x".repeat(i % 7)}mlao is here.`).join(" ");
  for (const src of [hostile, hostile2]) {
    const t0 = performance.now();
    const cues = personCues(src, cfg.legal);
    const known = scanPersons(src, cfg.legal, { ctx: ctx0, source: src, cues }).persons;
    for (let i = 0; i < 10; i++) scanPersons("Zeke Dumlao was sued over a lawsuit on Tuesday, and Zeke Qaxmlao too.", cfg.legal, { ctx: ctx0, source: src, known, cues });
    assert.ok(performance.now() - t0 < 300, `scan took ${Math.round(performance.now() - t0)} ms`);
  }
  const many = Array.from({ length: 600 }, (_, i) => `Aaa${i.toString(36)}b Ccc${i.toString(36)}d`).join(" ");
  assert.ok(scanPersons(many, cfg.legal, { ctx: ctx0, source: "" }).possible.length <= 200, "candidate runs are capped");
});

test("P2: a run the source uses as an org/product is still reported (soft) when it sits in an allegation line", async () => {
  const sc = scanPersons("Veldor Zimmik faced a lawsuit.", cfg.legal, { ctx: ctx0, source: "The Veldor Zimmik model is new. Veldor Zimmik app sales rose." });
  assert.deepEqual([sc.persons, sc.possible, sc.org], [[], [], ["Veldor Zimmik"]]);
  const window = "Acme Corp launched a delivery app on Monday for small shops in Manila. The Veldor Zimmik model powers the app and Veldor Zimmik faces a lawsuit, Rappler reports. Shops in Cebu joined the pilot on Tuesday. The app costs 99 pesos per month for each shop and works on any phone. Regulators sued Acme Corp over taxes, the regulator said.";
  const two = { primary: { title: "Acme Corp launches a delivery app", outlet: "Rappler", url: "https://www.rappler.com/a" }, members: [{ outlet: "Rappler", url: "https://www.rappler.com/a", title: "t", tier: 2 }, { outlet: "Inquirer", url: "https://business.inquirer.net/b", title: "t", tier: 2 }] };
  const r = await brief(fakeAnthropic(), [O1, ["Rappler reports Veldor Zimmik faces a lawsuit over the app.", 2], ["The app costs 99 pesos monthly per shop.", 4]], { window_text: window, ...two });
  assert.ok(r.ok, JSON.stringify(r.detail ?? kinds(r)));
  assert.deepEqual(r.story.possible_person.org, ["Veldor Zimmik"]);
  const card = cardA({ sid6: "abc123", ep: { region: "global", headline: "H", script: "S", why: "W" }, meta: { possible_person: { names: [], org: ["Veldor Zimmik"], lines: ["L2"] }, lines: [], named: [] }, links: [] }, { index: 1, total: 6, editor: null });
  assert.match(card, /Veldor Zimmik \(looks like org\/product\)/);
});

test("P3: the asserter exemption needs the SAME interpretive word in the support sentence", async () => {
  const win = "Acme Corp launched a delivery app on Monday for small shops in Manila. The app costs 99 pesos per month and is expected to help shops. The change could affect costs, the company said. The app works on any phone and rivals are a threat.";
  const t = (text, n) => brief(fakeAnthropic(), [O1, [text, n], ["The app works on any phone.", 4]], { window_text: win });
  // line says "affect"; support (S2) only has "expected to": different word -> downgraded
  assert.ok(kinds(await t("The delivery app could affect costs for small shops at 99 pesos monthly.", 2)).includes("L2:unattributed_implication"));
  // same word in the support sentence ("expected to") -> kept
  assert.ok(!kinds(await t("The app is expected to help shops at 99 pesos monthly.", 2)).includes("L2:unattributed_implication"));
});

test("P4: hyphenated capitalized names are one name word", () => {
  const sc = (t, source = t) => scanPersons(t, cfg.legal, { ctx: ctx0, source });
  assert.deepEqual(sc("Ana-Marie Reyes was arrested.").persons, ["Ana-Marie Reyes"]);
  assert.deepEqual(sc("Sen. Jose-Maria Veldor spoke.").persons, ["Jose-Maria Veldor"]);
  assert.deepEqual(sc("Mary-Kate Zimmik said hello.").persons, ["Mary-Kate Zimmik"]);
});

// ---------- v6.1 (first real-Haiku dry run) ----------
test("V1: only clearly multi-item recaps at the title start are roundups; single-subject explainers stay", () => {
  for (const x of ["These 10 charts show what changed in AI in 2026", "Here are ten AI stories that defined 2026", "The 5 biggest AI stories of 2026", "These five takeaways from the OpenAI keynote", "AI year in review: agents, chips and lawsuits", "2026 year in review"]) assert.ok(isRoundup({ title: x }, cfg.scoring), x);
  for (const x of ["The 3 ways OpenAI's new model changes coding", "Here's 3 ways Anthropic is changing Claude Code", "The 2 key ways Meta's Llama 5 differs", "Nvidia revenue jumps in 3 charts", "Ten ways AI is changing healthcare", "Google's year in review feature gets Gemini", "Nvidia's fiscal year in review shows record AI demand", "OpenAI ships 3 new models", "10 years after AlphaGo, DeepMind unveils a new agent"]) assert.ok(!isRoundup({ title: x }, cfg.scoring), x);
  assert.ok(isRoundup({ title: "Spotify's year in review: what 2026 sounded like" }, cfg.scoring));
});

// windows the real writer can split into sentences (each one starts with a capital)
const prose = (id) => Array.from({ length: 26 }, (_, i) => `Item ${id} number ${i + 1} describes a development at some length for the test.`).join(" ");
const poolReal = () => pool6().map((c) => ({ ...c, window_text: prose(c.id), primary: { ...c.primary, summary: prose(c.id).slice(0, 590) }, members: c.members.map((m) => ({ ...m, summary: prose(c.id).slice(0, 590) })) }));

test("V6-2: a structured-output parse error never leaks its message (it can quote model/article text) to the error, stderr or run.log.json", async () => {
  const secret = "ZEBRAQUILL confidential article sentence";
  const sdk = { messages: { async parse() { throw new Error(`Failed to parse structured output: AnthropicError: Unterminated string near "${secret}"`); } } };
  const spend = createSpend({ path: join(mkdtempSync(join(tmpdir(), "v6l-")), "s.json"), capUsd: 1, runCapUsd: 1, phpPerUsd: 58, date: DATE, runId: "t" });
  const llm = createAnthropicClient({ cfg: { ...cfg.llm, anthropic: { ...cfg.llm.anthropic, retries: 0 } }, env: {}, spend, sdk });
  await assert.rejects(llm.parse({ system: "s", user: "u", schema: z.object({ a: z.string() }), effort: "medium", kind: "write" }), (e) => e.kind === "invalid_json" && /^Anthropic error: invalid_json \(Error\) after \d+ ms$/.test(e.message) && !e.message.includes("ZEBRAQUILL"));
  // through the write stage: nothing of it reaches stderr or run.log.json
  const dir = mkdtempSync(join(tmpdir(), "v6x-")), out = join(dir, "out"); mkdirSync(out, { recursive: true });
  const p = poolReal();
  writeFileSync(join(out, "gather.json"), JSON.stringify({ run_id: "r1", date: DATE, now: "2026-12-17T00:00:00Z", shortlist: p.slice(0, 5), reserves: p.slice(5), release_pool: [] }));
  const errs = [], orig = process.stderr.write;
  process.stderr.write = (s) => { errs.push(String(s)); return true; };
  try {
    await writeStage({ cfg, args: { date: DATE, lang: "en", n: 6, dryRun: true, force: false, forcePublished: false }, log: createLog({ quiet: false }), paths: { outDir: out, ledger: join(dir, "l.jsonl"), releaseBacklog: join(dir, "rb.json") }, llm }).catch(() => {});
  } finally { process.stderr.write = orig; }
  assert.ok(!errs.join("").includes("ZEBRAQUILL"));
  assert.ok(!readFileSync(join(out, "run.log.json"), "utf8").includes("ZEBRAQUILL"));
});

test("V6-3: an aborted write stage (3 LLM failures in a row) still writes write.stories into run.log.json", async () => {
  const sdk = { messages: { async parse() { throw Object.assign(new Error("boom body"), { status: 500, name: "InternalServerError", error: { error: { type: "api_error" } } }); } } };
  const spend = createSpend({ path: join(mkdtempSync(join(tmpdir(), "v6l-")), "s.json"), capUsd: 1, runCapUsd: 1, phpPerUsd: 58, date: DATE, runId: "t" });
  const llm = createAnthropicClient({ cfg: { ...cfg.llm, anthropic: { ...cfg.llm.anthropic, retries: 0 } }, env: {}, spend, sdk });
  const dir = mkdtempSync(join(tmpdir(), "v6x-")), out = join(dir, "out"); mkdirSync(out, { recursive: true });
  const p = poolReal();
  writeFileSync(join(out, "gather.json"), JSON.stringify({ run_id: "r1", date: DATE, now: "2026-12-17T00:00:00Z", shortlist: p.slice(0, 5), reserves: p.slice(5), release_pool: [] }));
  await assert.rejects(writeStage({ cfg, args: { date: DATE, lang: "en", n: 6, dryRun: true, force: false, forcePublished: false }, log: createLog({ quiet: true }), paths: { outDir: out, ledger: join(dir, "l.jsonl"), releaseBacklog: join(dir, "rb.json") }, llm }), /LLM stopped responding/);
  const w = JSON.parse(readFileSync(join(out, "run.log.json"), "utf8")).write;
  assert.equal(w.result, "aborted");
  assert.equal(w.stories.length, 3);
  assert.ok(w.stories.every((s) => s.outcome === "llm_http" && s.calls === 1 && /HTTP 500 \(api_error\)/.test(s.detail)), JSON.stringify(w.stories));
  assert.equal(spend.count, 3, "failed calls are counted by the in-memory counter");
});

test("V6-4: PH ai_terms include the common model and product names", () => {
  for (const x of ["DeepSeek", "Llama", "Mistral", "Grok", "xAI", "Qwen", "Copilot", "Gemini", "ChatGPT", "Claude"]) assert.equal(passesGate({ gate: "ph", title: `Philippine banks test ${x} for customer service`, summary: "" }, cfg.topics).ok, true, x);
});

test("V6-5/6: per-story calls come from an in-memory counter; the real writer (processStoryHaiku + fake LLM + spend) fills calls, flags and actions", async () => {
  const fake = fakeAnthropic();
  const spend = createSpend({ path: join(mkdtempSync(join(tmpdir(), "v6l-")), "s.json"), capUsd: 1, runCapUsd: 1, phpPerUsd: 58, date: DATE, runId: "t" });
  const llm = createAnthropicClient({ cfg: cfg.llm, env: {}, spend, sdk: fake.sdk });
  const dir = mkdtempSync(join(tmpdir(), "v6x-")), out = join(dir, "out"); mkdirSync(out, { recursive: true });
  const p = poolReal();
  writeFileSync(join(out, "gather.json"), JSON.stringify({ run_id: "r1", date: DATE, now: "2026-12-17T00:00:00Z", shortlist: p.slice(0, 5), reserves: p.slice(5), release_pool: [] }));
  let res;
  try { res = await writeStage({ cfg, args: { date: DATE, lang: "en", n: 6, dryRun: true, force: false, forcePublished: false }, log: createLog({ quiet: true }), paths: { outDir: out, ledger: join(dir, "l.jsonl"), releaseBacklog: join(dir, "rb.json") }, llm }); } catch (e) { void e; }
  const w = JSON.parse(readFileSync(join(out, "run.log.json"), "utf8")).write;
  assert.ok(w.stories.length >= 3, "stories section present");
  assert.ok(w.stories.every((s) => Number.isInteger(s.calls) && s.calls >= 2), JSON.stringify(w.stories.map((s) => [s.id, s.role, s.calls])));
  assert.equal(w.stories.reduce((n, s) => n + s.calls, 0), spend.count, "per-story calls add up to the counter");
  assert.equal(spend.count, fake.state.calls.length, "the counter equals the real number of SDK calls");
  const lf = w.stories.find((s) => s.lead_failed);
  assert.ok(lf, "the fake writer cannot produce a 200-word lead: it fails verification as the lead and is retried: " + JSON.stringify(w.stories.map((s) => [s.id, s.role, s.outcome, s.calls])));
  assert.ok(lf.calls >= 4 && lf.lead_attempt.actions.length > 0 && lf.lead_attempt.outcome === "verify_failed", JSON.stringify(lf));
  void res;
});

test("V2: lead fails as lead and as brief -> the next eligible story is promoted and written as the lead (no brief-then-rewrite); run log has per-story outcomes; 'no lead' is logged when nothing qualifies", async () => {
  const p = pool6();
  const r = await runStage({ shortlist: p.slice(0, 5), reserves: p.slice(5), failIds: ["g1"] });
  assert.deepEqual(r.calls.filter((c) => c.id === "g1").map((c) => c.shape), ["lead", "brief"], "tried as lead, retried once as brief");
  assert.deepEqual(r.calls.filter((c) => c.id === "g2").map((c) => c.shape), ["lead"], "promoted once, never a brief first");
  assert.equal(r.writeLog.lead, "g2");
  assert.equal(r.episode.stories[0].headline, "g2 headline");
  assert.ok(r.calls.filter((c) => c.shape === "brief" && c.id !== "g1").every((c) => c.bandTarget >= 55 && c.bandTarget <= 70));
  const g1 = r.writeLog.stories.find((s) => s.id === "g1");
  assert.deepEqual([g1.outcome, g1.lead_failed, g1.role], ["verify_failed", true, "brief"]);
  assert.equal(r.writeLog.stories.find((s) => s.id === "g2").role, "lead");
  const logged = JSON.parse(readFileSync(join(r.out, "run.log.json"), "utf8")).write;
  assert.ok(Array.isArray(logged.stories) && logged.stories.length >= 6, "run.log.json write.stories");
  assert.ok(!r.warnings.some((w) => /no lead/.test(w)));
  const thin = pool6().map((c) => ({ ...c, window_text: "Short text. ".repeat(20) }));
  const r2 = await runStage({ shortlist: thin.slice(0, 5), reserves: thin.slice(5) });
  assert.ok(r2.warnings.some((w) => /^no lead: no eligible story/.test(w)), r2.warnings.join("|"));
  assert.ok(r2.calls.every((c) => c.shape === undefined));
});

test("V3: PH gate needs an AI term in the title or 2+ distinct AI terms; a phone launch with 'AI camera' in the blurb drops", () => {
  const g = (title, summary = "") => passesGate({ gate: "ph", title, summary }, cfg.topics);
  assert.deepEqual(g("Infinix HOT 70 Pro 5G launched, priced in the Philippines", "The phone has an AI camera and AI features, a 6000 mAh battery and 5G."), { ok: false, reason: "weak_ai_link" });
  assert.equal(g("DICT launches AI chatbot for Philippine government services").ok, true);
  assert.equal(g("Philippine banks roll out new fraud tools", "The banks use machine learning and a chatbot to flag scams.").ok, true, "2 distinct AI terms in the summary");
  assert.equal(g("Meralco sees data center demand lifting power load").ok, true);
});

test("V4: a brief of 48 or 73 words is inside the accepted range: no warning, no extra LLM call", () => {
  const ctx = buildContext({ window: "x", title: "t", outlet: "Rappler" }, cfg.stoplist);
  const words = (n) => ({ tag: "AI TOOLS", headline: "Headline", script: Array.from({ length: n }, (_, i) => `w${i}`).join(" "), why: "Because." });
  const v = (n, o = {}) => verifyStory(words(n), ctx, { target: 62, tags: cfg.templates.tags, lenient: true, ...o });
  assert.equal(v(73).soft.length, 1, "uniform soft band 55-69 would warn");
  assert.deepEqual([v(48, { softBand: [45, 80] }).soft.length, v(73, { softBand: [45, 80] }).soft.length], [0, 0]);
  assert.equal(v(82, { softBand: [45, 80] }).soft.length, 1, "outside 45-80 still warns");
  assert.equal(v(100, { softBand: [45, 80] }).hard.length, 1, "the hard range is unchanged");
});

test("V4 flow: a 48-word brief is accepted in one write + one check call, with no word-band warning", async () => {
  const fake = fakeAnthropic();
  answer(fake, [["According to Rappler, Acme Corp rolled out a fresh delivery application on Monday aimed at shops across Manila.", 1], ["Chief executive Jane Reyes promised that engineers will repair the reported bug within a few days.", 2], ["Shops pay 99 pesos monthly, and the software runs on any modern handset.", 4]], WHYA);
  const warns = [];
  const r = await processStoryHaiku(acmeStory(), { llm: llmFor(fake), cfg, args: { lang: "en" }, log: { warn: (m) => warns.push(m), info() {} }, bandTarget: 62, shape: "brief" });
  const n = countWords(r.story?.script ?? "");
  assert.ok(r.ok, JSON.stringify(r.detail ?? kinds(r)));
  assert.ok(n >= 45 && n < 55, String(n));
  assert.equal(fake.state.calls.length, 2, "no repair/regenerate for word count");
  assert.ok(!warns.some((w) => /word band/.test(w)), warns.join());
});

test("V5: a failed Anthropic call reports HTTP status, error type and elapsed ms, nothing else (no body text, no key)", async () => {
  const mk = (err) => {
    const sdk = { messages: { async parse() { throw err; } } };
    const spend = createSpend({ path: join(mkdtempSync(join(tmpdir(), "v6d-")), "s.json"), capUsd: 1, runCapUsd: 1, phpPerUsd: 58, date: DATE, runId: "t" });
    return createAnthropicClient({ cfg: { ...cfg.llm, anthropic: { ...cfg.llm.anthropic, retries: 0 } }, env: { ANTHROPIC_API_KEY: "sk-ant-SECRETKEY" }, spend, sdk });
  };
  const over = Object.assign(new Error("529 {\"type\":\"error\",\"message\":\"secret body sk-ant-SECRETKEY\"}"), { status: 529, name: "InternalServerError", error: { type: "error", error: { type: "overloaded_error", message: "secret body" } } });
  await assert.rejects(mk(over).parse({ system: "s", user: "u", schema: z.object({ a: z.string() }), effort: "medium", kind: "write" }), (e) => e.kind === "http" && /^Anthropic HTTP 529 \(overloaded_error\) after \d+ ms$/.test(e.message) && e.status === 529 && e.type === "overloaded_error" && Number.isFinite(e.ms) && !/secret|SECRETKEY/.test(e.message));
  const to = Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" });
  await assert.rejects(mk(to).parse({ system: "s", user: "u", schema: z.object({ a: z.string() }), effort: "medium", kind: "write" }), (e) => e.kind === "timeout" && /\(APIConnectionTimeoutError\) after \d+ ms/.test(e.message));
});

test("V7: cost guard: at most 2 lead attempts per run; after that no promotion and no rewrite of briefs; total calls stay bounded when every lead fails", async () => {
  const fake = fakeAnthropic();
  const spend = createSpend({ path: join(mkdtempSync(join(tmpdir(), "v6l-")), "s.json"), capUsd: 1, runCapUsd: 1, phpPerUsd: 58, date: DATE, runId: "t" });
  const llm = createAnthropicClient({ cfg: cfg.llm, env: {}, spend, sdk: fake.sdk });
  const dir = mkdtempSync(join(tmpdir(), "v6x-")), out = join(dir, "out"); mkdirSync(out, { recursive: true });
  const p = poolReal();
  writeFileSync(join(out, "gather.json"), JSON.stringify({ run_id: "r1", date: DATE, now: "2026-12-17T00:00:00Z", shortlist: p.slice(0, 5), reserves: p.slice(5), release_pool: [] }));
  const log = createLog({ quiet: true });
  try { await writeStage({ cfg, args: { date: DATE, lang: "en", n: 6, dryRun: true, force: false, forcePublished: false }, log, paths: { outDir: out, ledger: join(dir, "l.jsonl"), releaseBacklog: join(dir, "rb.json") }, llm }); } catch (e) { void e; }
  const w = JSON.parse(readFileSync(join(out, "run.log.json"), "utf8")).write;
  assert.equal(w.stories.filter((s) => s.lead_failed).length, 2, "exactly 2 stories were tried as the lead: " + JSON.stringify(w.stories.map((s) => [s.id, s.role, s.calls, !!s.lead_failed])));
  assert.ok(log.warnings.some((m) => /^no lead: 2 lead attempts failed/.test(m)), log.warnings.join("|"));
  // 2 failed lead attempts (write+check, regenerate: 4 calls; plus the retry as a story: 2) + 6 stories x 2 calls
  const LEAD = 6, BRIEF = 2;
  assert.ok(spend.count <= 2 * LEAD + 6 * BRIEF, `total calls ${spend.count} (bound ${2 * LEAD + 6 * BRIEF}): ${JSON.stringify(w.stories.map((s) => [s.id, s.role, s.calls]))}`);
  assert.equal(spend.count, fake.state.calls.length);
  assert.ok(w.stories.filter((s) => !s.lead_failed).every((s) => s.calls <= 2), "stories that were never leads cost one write + one check: " + JSON.stringify(w.stories.map((s) => [s.id, s.calls])));
});
