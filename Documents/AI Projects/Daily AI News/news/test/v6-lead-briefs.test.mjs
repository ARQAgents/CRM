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
import { openerAttributed, maskAttribution, nameIn, entitiesIn } from "../src/legal.mjs";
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
  for (const t of ["AI roundup: five things from this week", "This week in AI: agents, chips and a lawsuit", "The Download newsletter: Dec 16", "Weekly AI news recap - Rappler", "Daily digest: AI in the Philippines", "The Download: agents, chips and a lawsuit", "AI news in brief - Philstar", "5 stories you need to read today"]) assert.ok(r(t), t);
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
const answer = (fake, lines, why = [PRIMARY.split(". ")[1], 2]) => {
  fake.state.write = ({ ss }) => {
    for (const [t, n] of [...lines, why]) fake.state.lineSrc.set(t, n);
    return { tag: "AI TOOLS", headline: loosen(ss[0].text.slice(0, 80).replace(/\s+\S*$/, "")), sentences: lines.map(([t, n]) => ({ text: t, cite: [`S${n}`] })), why: { text: why[0], cite: [`S${why[1]}`] } };
  };
};
const run = (fake, c, o = {}) => processStoryHaiku(c, { llm: llmFor(fake), cfg, args: { lang: "en" }, log: quietLog, bandTarget: 50, ...o });

test("brief shape: the writer is asked for 3-4 sentences ending in a why-it-matters line; default shape is unchanged", async () => {
  const fake = fakeAnthropic();
  await run(fake, mkStory(), { shape: "brief" });
  assert.match(fake.state.calls[0].system, /3-4 sentences, \d+-\d+ words total\. The LAST sentence is the plain "why it matters" line/);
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
  const res = await writeStage({ cfg, args: { date: DATE, lang: "en", n, dryRun: true, force: false, forcePublished: false }, log: createLog({ quiet: true }), paths: { outDir: out, ledger: join(dir, "ledger.jsonl"), releaseBacklog: join(dir, "rb.json") }, llm, storyFn });
  return { ...res, calls };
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
const lead = (fake, lines, why = WHY, c = {}) => { answer(fake, lines, why); return run(fake, mkStory({ second: SEC, ...c }), { shape: "lead", bandTarget: 45 }); };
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
  assert.ok(!kinds(r).includes("L3:second_attribution"), "marker word plus the name in the line is accepted: " + kinds(r).join());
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
