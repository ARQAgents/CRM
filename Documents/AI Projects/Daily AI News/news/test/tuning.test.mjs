// Regression tests for "tune verifier for real model output": each case comes from a violation seen with qwen2.5:7b.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.mjs";
import { startFakeOllama } from "./helpers/fake-ollama.mjs";
import { buildContext, verifyField, verifyStory, feedback, checkQuote, quotePieces } from "../src/verify.mjs";
import { banViolations } from "../src/bans.mjs";
import { isTagalogWord } from "../src/lexicon.mjs";
import { writeMessages } from "../src/llm/prompts.mjs";
import { normalizeWrite, writeSchema } from "../src/llm/schemas.mjs";
import { createClient } from "../src/llm/ollama.mjs";

const CFG = join(dirname(fileURLToPath(import.meta.url)), "..", "config");
const stoplist = JSON.parse(readFileSync(join(CFG, "stoplist.json"), "utf8"));
const templates = JSON.parse(readFileSync(join(CFG, "templates.json"), "utf8"));
const TAGS = templates.tags;

const SRC = "Globe Business will manage McDonald's Philippines AWS infrastructure. YouTube is cutting off fully AI tracks from subscription payouts. Odyssey CEO Oliver Cameron talks robots.";
const ctx = buildContext({ title: "Globe manages AWS", outlet: "Newsbytes.PH", window: SRC, quotes: [SRC.split(". ")[1] + "."] }, stoplist);
const names = (field, text) => verifyField(field, text, ctx).filter((v) => v.type === "name").map((v) => v.token);

// ---------------------------------------------------------------- 1. title case / tags
test("1. Title Case dictionary words are not names; brands, people and places still are", () => {
  assert.deepEqual(names("headline", "Tech Update: Management Manages Small Business, Expert Talks"), []);
  assert.deepEqual(names("why", "Small shops win. Business owners gain."), []);
  for (const t of ["Samsung", "Marcos resigns", "Duterte", "Apple launches it", "Manila firms", "Gemini helps", "Musk said it"]) assert.ok(names("headline", t).length > 0, t);
  assert.deepEqual(names("headline", "Globe grows"), []); // brand word that IS in the source
});

test("1. tag is a closed list: free text and Title Case tags are rejected, listed tags pass", () => {
  const out = { tag: "AI TOOLS", headline: "Globe manages AWS", script: "word ".repeat(98).trim(), why: "Mas mura ito." };
  const v = (o) => verifyStory(o, ctx, { target: 98, tags: TAGS }).hard;
  assert.deepEqual(v(out), []);
  assert.equal(v({ ...out, tag: "Tech Update" })[0].type, "tag");
  assert.equal(v({ ...out, tag: "ai tools" })[0].type, "tag");
  assert.ok(TAGS.every((t) => t.length <= 34 && /^[A-Z &]+$/.test(t)));
  assert.deepEqual(writeSchema(TAGS).properties.tag.enum, TAGS);
});

test("1. writer prompt lists TAGS and demands sentence case", () => {
  const { system, user } = writeMessages({ outlet: "X", region: "ph", lang: "en", band: { lo: 80, hi: 100, target: 90 }, quotes: ["Acme sells tools."], tags: TAGS });
  assert.match(user, /^TAGS: AI TOOLS \| /m);
  assert.match(system, /sentence case.*never Title Case/);
});

// ---------------------------------------------------------------- 2. Tagalog lexicon
test("2. Tagalog words (incl. affixed verbs) pass at sentence start; capitalized names still need the source", () => {
  for (const w of ["nangyari", "inilunsad", "nagbigay", "magbibigay", "binili", "ngayon", "nagbabalita", "kumuha", "napaalala"]) assert.ok(isTagalogWord(w), w);
  for (const w of ["marcos", "duterte", "samsung", "nagano", "zuckerberg"]) assert.ok(!isTagalogWord(w), w);
  assert.deepEqual(names("script", "Nangyari ito. Inilunsad ng Globe ang plano."), []);
  assert.deepEqual(names("script", "Nangyari ito kay Duterte."), ["Duterte"]);
});

// ---------------------------------------------------------------- 3. outlet names
test("3. the story's own outlet name is allowed exactly; anything else domain-like is still banned", () => {
  assert.deepEqual(verifyField("script", "Ayon sa Newsbytes.PH, lumago ang Globe.", ctx), []);
  assert.deepEqual(verifyField("script", "Ayon sa Newsbytes.PH.", ctx), []);
  for (const t of ["Bisitahin ang Newsbytes.PH.evil.com", "Ayon sa xNewsbytes.PH", "Ayon sa Other.PH", "Ayon sa Newsbytes.PH/free"]) assert.ok(verifyField("script", t, ctx).some((v) => v.type === "banned"), t);
  assert.ok(banViolations("Ayon sa Newsbytes.PH").length > 0); // no allow list, no pass
});

// ---------------------------------------------------------------- 4. word band
test("4. normalizeWrite joins the sentence array; feedback says exactly how many words to add or cut", () => {
  assert.equal(normalizeWrite({ tag: "AI TOOLS", headline: "h", sentences: [" One. ", "Two.", 5, ""], why: "w" }).script, "One. Two.");
  assert.equal(normalizeWrite({ script: "old style" }).script, "");
  const low = verifyStory({ tag: "AI TOOLS", headline: "Globe", script: "word ".repeat(40).trim(), why: "ok" }, ctx, { target: 98, tags: TAGS }).hard[0];
  assert.match(feedback([low])[0], /you wrote 40 words; add 58 words to reach 98 \(allowed 86-110\)/);
  const high = verifyStory({ tag: "AI TOOLS", headline: "Globe", script: "word ".repeat(130).trim(), why: "ok" }, ctx, { target: 98, tags: TAGS });
  assert.equal(high.hard.length, 0); // 130 is inside the +-35% hard window (64-132)
  assert.match(feedback(high.soft)[0], /cut 32 words/);
});

// ---------------------------------------------------------------- pipeline-level tests
const DATE = "2026-12-06", NOW = "2026-12-05T21:00:00Z";
let fake;
before(async () => { fake = await startFakeOllama(); });
after(() => fake.close());
beforeEach(() => { fake.state.inject = {}; fake.state.calls.length = 0; });

async function run(extra = []) {
  const d = mkdtempSync(join(tmpdir(), "tune-"));
  const code = await main(["run", "--from-fixtures", "--now", NOW, "--date", DATE, "--dry-run", "--out-dir", join(d, "out"), "--data-dir", join(d, "data"), ...extra], { quiet: true, env: { OLLAMA_HOST: fake.host, NEWS_PROVIDER: "ollama" } });
  const dir = join(d, "out", DATE + "-dry");
  return { code, dir, log: JSON.parse(readFileSync(join(dir, "run.log.json"), "utf8")) };
}
const writesPerStory = () => {
  const m = new Map();
  for (const c of fake.state.calls.filter((x) => x.job === "write")) { const k = c.user.split(/<<<QUOTES-[0-9a-f]+>>>/)[1].split("<<<END-")[0]; m.set(k, (m.get(k) ?? 0) + 1); }
  return [...m.values()];
};

test("4. a word-count-only miss gets up to 2 regenerates and the feedback names the exact count", async () => {
  fake.state.inject = { scale: [0.4, 0.4, 1] };
  const r = await run();
  assert.equal(r.code, 0);
  assert.ok(writesPerStory().every((n) => n === 3), `writes per story: ${writesPerStory()}`);
  const retry = fake.state.calls.filter((c) => c.job === "write" && c.user.includes("Fix exactly these problems"));
  assert.ok(retry.every((c) => /you wrote \d+ words; add \d+ words to reach \d+ \(allowed \d+-\d+\)/.test(c.user)));
  assert.ok(retry.length > 0);
});

test("4. a verification failure still gets only one regenerate, even with a word miss on top", async () => {
  fake.state.inject = { scale: [0.4], badNumber: "always" };
  const r = await run();
  assert.equal(r.code, 2);
  assert.ok(writesPerStory().every((n) => n === 2), `writes per story: ${writesPerStory()}`);
});

test("5. why over 120 characters is fixed by one cheap repair call, not a full regenerate", async () => {
  fake.state.inject = { longWhy: true };
  const r = await run();
  assert.equal(r.code, 0);
  assert.ok(fake.state.calls.some((c) => c.job === "repair"));
  assert.ok(writesPerStory().every((n) => n === 1), `writes per story: ${writesPerStory()}`);
  const ep = JSON.parse(readFileSync(join(r.dir, "episode.json"), "utf8"));
  assert.ok(ep.stories.every((s) => s.why.length <= 120));
});

test("6. a claim-verb violation is fed back with the source's wording", () => {
  const out = { headline: "YouTube bans AI tracks", script: "x", why: "y" };
  const v = verifyField("headline", out.headline, ctx).filter((x) => x.type === "claim");
  assert.equal(v[0].token, "bans");
  const fb = feedback(v, ctx, out)[0];
  assert.match(fb, /use the source's wording: "YouTube is cutting off fully AI tracks from subscription payouts\."/);
});

test("1/9. a free-text tag from the model is rejected and regenerated", async () => {
  fake.state.inject = { badTag: "Tech Update" };
  const r = await run();
  assert.equal(r.code, 2);
  assert.ok(r.log.write.drops.every((d) => d.failures.every((f) => f.violations.some((v) => v.type === "tag"))));
});

// ---------------------------------------------------------------- 7. quote matching
const WIN = "OpenAI and Anthropic said researchers at both companies had “separately found weaknesses in the cipher.” They said they’ve been “working closely with the US government,” which was apparent.";
const TITLE = "Joint statement";
const chk = (q) => checkQuote(q, { window: WIN, title: TITLE });

test("7. quotes match across curly/straight quotes, apostrophes and dropped quote marks", () => {
  assert.equal(chk('OpenAI and Anthropic said researchers at both companies had "separately found weaknesses in the cipher."'), null);
  assert.equal(chk("OpenAI and Anthropic said researchers at both companies had separately found weaknesses in the cipher."), null);
  assert.equal(chk("They said they've been 'working closely with the US government,' which was apparent."), null);
  assert.equal(chk("They said they have been working closely with the US government"), "not_in_source");
});

test("7. an ellipsized quote is split into pieces and each piece is matched", () => {
  const pieces = quotePieces("OpenAI and Anthropic said researchers at both companies had ... working closely with the US government...");
  assert.equal(pieces.length, 2);
  assert.ok(pieces.every((p) => chk(p) === null));
  assert.equal(quotePieces("A fine quote here … and another [...] one").length, 3);
  assert.equal(chk("OpenAI and Anthropic said they invented time travel at both companies"), "not_in_source");
});

test("7. an ellipsized extract becomes verbatim claims in the pipeline", async () => {
  fake.state.inject = { ellipsis: true };
  const r = await run();
  assert.ok([0, 2].includes(r.code));
  const meta = r.code === 0 ? JSON.parse(readFileSync(join(r.dir, "episode.meta.json"), "utf8")) : null;
  if (meta) assert.ok(meta.stories.every((s) => s.claims.length >= 2 && s.claims.every((c) => c.visible)));
  assert.ok(fake.state.calls.some((c) => c.job === "write" && /\n\d+\. /.test(c.user)), "writer received the pieces as numbered quotes");
  assert.ok(!fake.state.calls.some((c) => c.job === "write" && /\.\.\./.test(c.user.split(/<<<QUOTES-[0-9a-f]+>>>/)[1])), "no ellipsis reaches the writer");
});

// ---------------------------------------------------------------- 8. llm errors
const clientCfg = (host) => ({ host, model: "qwen2.5:7b", num_ctx: 4096, keep_alive: "1m", call_timeout_ms: 5000, warmup_timeout_ms: 5000, seed: 7 });
const EXTRACT_SYS = "You extract factual claims from a news article.";

test("8. an Ollama 500 is retried once, then reported with status and message", async () => {
  fake.state.inject = { http500: 99 };
  const c = createClient(clientCfg(fake.host));
  await assert.rejects(c.chatJson({ system: EXTRACT_SYS, user: "TEXT:\nx\n<<<END-1>>>", schema: {}, temperature: 0 }), (e) => e.kind === "http" && /HTTP 500: model runner crashed/.test(e.message));
  assert.equal(fake.state.calls.filter((x) => x.job === "extract").length, 2); // original try + exactly one retry
  fake.state.inject = { http500: 1 };
  const ok = await c.chatJson({ system: EXTRACT_SYS, user: "TEXT:\nA sentence that is long enough to extract.\n<<<END-1>>>", schema: {}, temperature: 0 });
  assert.ok(Array.isArray(ok.claims));
});

test("8. a 4xx is not retried", async () => {
  let n = 0;
  const f = async () => { n++; return new Response("bad request", { status: 400 }); };
  const c = createClient(clientCfg("http://x.test"), f);
  await assert.rejects(c.chatJson({ system: "s", user: "u", schema: {}, temperature: 0 }), (e) => /HTTP 400/.test(e.message));
  assert.equal(n, 1);
});

// ---------------------------------------------------------------- 9. languages
test("9. taglish prompt carries two natural example sentences; en has its own; en run works end to end", async () => {
  const q = { outlet: "TechCrunch", region: "global", band: { lo: 80, hi: 100, target: 90 }, quotes: ["Acme sells tools."], tags: TAGS };
  const tl = writeMessages({ ...q, lang: "taglish" }).user;
  assert.match(tl, /Ayon sa TechCrunch, naglabas ang kumpanya[^"]*"\s+"Kung may online shop ka/);
  assert.match(writeMessages({ ...q, lang: "en" }).user, /According to TechCrunch, the company released/);
  assert.match(writeMessages({ ...q, lang: "taglish" }).system, /sentence case/);
  const r = await run(["--lang", "en"]);
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(readFileSync(join(r.dir, "episode.meta.json"), "utf8")).lang, "en");
});
