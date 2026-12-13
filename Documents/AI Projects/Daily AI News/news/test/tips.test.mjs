// Tip feed: ranking hints only. Fixtures, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { createLog } from "../src/log.mjs";
import { gather, buildCandidates } from "../src/gather.mjs";
import { fixtureNet } from "../src/fixture-fetch.mjs";
import { enrich } from "../src/cluster.mjs";
import { compileRelease, detectReleases } from "../src/releases.mjs";
import { pickEditions, parseEdition, applyTips } from "../src/tips.mjs";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const cfg0 = loadConfig({ env: { NEWS_PROVIDER: "ollama" }, fixturesDir: FIX });
const stop = new Set(cfg0.stoplist.stop);
const rx = compileRelease(cfg0.releases, cfg0.scoring);
const tc0 = { ...cfg0.tips, max_edition_age_days: 2 }; // shipped default is 3 (weekends)
const NOW = Date.parse("2026-12-05T21:00:00Z"), DATE = "2026-12-06";
const H = 3600e3;

let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tips-")); });

// ---------- parsing ----------
const nug = (o) => ({ id: "n1", segment: "main", type: "insight", category: "policy", headline: "Headline", body: "body", sources: [], attribution: null, ...o });
const parse = (nuggets, tc = tc0) => parseEdition({ nuggets }, { edition_date: "2026-12-05", tc, rx, stop });

test("pickEditions: agent.json list or {editions}, only dates within 2 days of the run date, newest first, capped", () => {
  const eds = [{ date: "2026-12-06" }, { date: "2026-12-05" }, { date: "2026-12-04" }, { date: "2026-12-03" }, { date: "2026-12-07" }, { date: "nope" }, null, { date: "2026-02-30" }];
  assert.deepEqual(pickEditions({ editions: eds }, { date: DATE, tc: tc0 }), ["2026-12-06", "2026-12-05"]);
  assert.deepEqual(pickEditions(eds, { date: DATE, tc: { ...tc0, max_editions: 5 } }), ["2026-12-06", "2026-12-05", "2026-12-04"]);
  assert.throws(() => pickEditions({ nope: 1 }, { date: DATE, tc: tc0 }), /no editions list/);
});

test("parseEdition: takes and unknown types are ignored; person via attribution or headline; X post counts", () => {
  const r = parse([
    nug({ id: "t", type: "take", headline: "Sam Altman should resign", attribution: "Sam Altman on X" }),
    nug({ id: "q", type: "quote", headline: "Frontier labs will merge", attribution: "Dario Amodei, Anthropic CEO, on X" }),
    nug({ id: "h", headline: "Elon Musk sues over the Grok rollout" }),
    nug({ id: "w", type: "wat", headline: "Sam Altman again", attribution: "Sam Altman" }),
  ]);
  assert.equal(r.seen, 2);
  assert.deepEqual(r.items.filter((i) => i.kind === "person").map((i) => [i.person, i.nugget_id]), [["amodei", "q"], ["musk", "h"]]);
  assert.ok(!r.items.some((i) => i.nugget_id === "t" || i.nugget_id === "w"));
});

test("parseEdition: topic entities, ignore list, min entities; id sanitised; caps on count and string length", () => {
  const r = parse([nug({ headline: "Zeta Labs cuts API prices for startups" }), nug({ id: "b!d id", headline: "Nothing here" })]);
  const topic = r.items.find((i) => i.kind === "topic");
  assert.ok(topic.ents.has("zeta") && topic.ents.has("labs") && topic.ents.has("api"));
  assert.equal(r.items.filter((i) => i.nugget_id === "2026-12-05#1").length, 0); // one entity at most: no tip
  const many = parse(Array.from({ length: 200 }, (_, i) => nug({ id: `n${i}`, headline: `Zeta Labs launch ${i} API` })));
  assert.equal(many.seen, 60);
  const long = parse([nug({ headline: `Zeta Labs ${"x".repeat(5000)}`, attribution: "y".repeat(5000) })]);
  assert.ok(long.items.length >= 1);
  assert.deepEqual(parse([{ headline: 3 }, null, "str"]).items, []);
  assert.throws(() => parseEdition({ nuggets: "x" }, { edition_date: "d", tc: tc0, rx, stop }), /no nuggets/);
});

test("parseEdition: release tip needs category models AND a release-pattern headline with a model name", () => {
  const r = parse([
    nug({ id: "a", category: "models", headline: "Anthropic launches Claude Opus 5" }),
    nug({ id: "b", category: "policy", headline: "Anthropic launches Claude Opus 6" }),
    nug({ id: "c", category: "models", headline: "Why Claude Opus 7 matters" }),
    nug({ id: "d", category: "models", headline: "OpenAI could launch GPT-6 soon" }),
  ]);
  assert.deepEqual(r.releases.map((x) => [x.nugget_id, x.key]), [["a", "claude opus 5"]]);
});

// ---------- scoring ----------
const mk = (title, o = {}) => enrich({ source: "tc", outlet: "TechCrunch", region: "global", tier: 2, gate: "none", url: `https://x.test/${encodeURIComponent(title)}`, title, summary: `${title.split(" ")[0]} price cut for customers.`, published: NOW - 2 * H, content: "", ...o }, stop);
const items = [
  mk("Sam Altman says OpenAI will cut API pricing for startups", { outlet: "A", source: "a" }),
  mk("Zeta Labs cuts API prices by 40 percent for startups", { outlet: "B", source: "b" }),
  mk("Quark Systems launches cheaper hosting plan for customers", { outlet: "C", source: "c" }),
];
const build = (tips, over = {}, its = items, ledgerItems = []) => {
  const cfg = { ...cfg0, tips: { ...tc0, ...over.tips }, scoring: { ...cfg0.scoring, ...over.scoring } };
  return buildCandidates(its, { now: NOW, windowMs: 30 * H, cfg, ledgerItems, tips });
};
const byTitle = (res, t) => res.all.find((c) => c.lead.title.startsWith(t));
const person = (id, names, extra = {}) => ({ kind: "person", person: id, names, nugget_id: `p-${id}`, edition_date: "2026-12-05", ...extra });
const topic = (ents, id = "tp") => ({ kind: "topic", ents: new Set(ents), nugget_id: id, edition_date: "2026-12-05" });
const withTips = (...i) => ({ items: i, releases: [], stats: {} });

test("person boost applied, recorded in breakdown and tip, other clusters untouched", () => {
  const base = build(null);
  const res = build(withTips(person("altman", ["Sam Altman", "Altman"])));
  const a = byTitle(res, "Sam Altman"), a0 = byTitle(base, "Sam Altman");
  assert.equal(a.score, a0.score + 15);
  assert.equal(a.breakdown.tip, 15);
  assert.deepEqual(a.tip, { kind: "person", nugget_id: "p-altman", edition_date: "2026-12-05" });
  assert.equal(byTitle(res, "Zeta").score, byTitle(base, "Zeta").score);
  assert.equal(res.boosted.length, 1);
});

test("topic boost needs the minimum shared entities", () => {
  const base = build(null);
  const two = build(withTips(topic(["zeta", "labs"])));
  assert.equal(byTitle(two, "Zeta").score, byTitle(base, "Zeta").score + 8);
  assert.equal(byTitle(two, "Zeta").tip.kind, "topic");
  const one = build(withTips(topic(["zeta", "unrelated"])));
  assert.equal(byTitle(one, "Zeta").score, byTitle(base, "Zeta").score);
});

test("at most one boost per cluster (best kind wins) and never above max_boost; max_boosted caps the run", () => {
  const base = build(null);
  const both = build(withTips(topic(["sam", "altman"]), person("altman", ["Altman"])));
  assert.equal(byTitle(both, "Sam Altman").score, byTitle(base, "Sam Altman").score + 15);
  assert.equal(byTitle(both, "Sam Altman").tip.kind, "person");
  const capped = build(withTips(person("altman", ["Altman"])), { tips: { max_boost: 6 } });
  assert.equal(byTitle(capped, "Sam Altman").score, byTitle(base, "Sam Altman").score + 6);
  const few = build(withTips(person("altman", ["Altman"]), topic(["zeta", "labs"]), topic(["quark", "systems"], "t3")), { tips: { max_boosted: 2 } });
  assert.equal(few.boosted.length, 2);
  const lost = few.all.find((c) => !c.tip); // the lowest base score loses the last slot
  const b0 = (c) => base.all.find((x) => x.id === c.id).score;
  assert.ok(few.boosted.every((c) => b0(c) >= b0(lost)));
});

test("a boost lifts a cluster over min_score; it never creates a cluster", () => {
  const base = build(null);
  const floor = byTitle(base, "Sam Altman").score + 1;
  assert.ok(!build(null, { scoring: { min_score: floor } }).clusters.some((c) => c.lead.title.startsWith("Sam Altman")));
  const res = build(withTips(person("altman", ["Altman"])), { scoring: { min_score: floor } });
  assert.ok(res.clusters.some((c) => c.lead.title.startsWith("Sam Altman")));
  const nobody = build(withTips(person("amodei", ["Dario Amodei", "Amodei"]), topic(["claude", "opus", "gpt"])));
  assert.equal(nobody.all.length, base.all.length);
  assert.deepEqual(nobody.clusters.map((c) => c.id).sort(), base.clusters.map((c) => c.id).sort());
  assert.equal(nobody.boosted.length, 0);
});

test("a boost bypasses no other gate: ledger, tier-3-only, no business relevance, ph region, item gate", () => {
  const tip = withTips(person("altman", ["Altman"]));
  const led = [{ canons: [], tTokens: items[0].tTokens, tsTokens: items[0].tsTokens, ents: items[0].ents, nums: items[0].nums, published: 0 }];
  assert.equal(build(tip, {}, items, led).drops.ledger, 1);
  assert.ok(!build(tip, {}, items, led).all.some((c) => c.lead.title.startsWith("Sam Altman")));
  const t3 = [mk("Sam Altman says OpenAI will cut API pricing for startups", { tier: 3 })];
  const r3 = build(tip, {}, t3);
  assert.equal(r3.drops.tier3_only, 1);
  assert.equal(r3.all.length, 0);
  const norel = [mk("Sam Altman visits Tokyo", { summary: "A long trip." })];
  const rn = build(tip, {}, norel);
  assert.equal(rn.clusters.length, 0);
  assert.equal(rn.all[0].drop, "no_business_relevance");
  assert.ok(!rn.all[0].tip);
  const ph = [mk("Sam Altman says OpenAI will cut API pricing for startups", { region: "ph", gate: "none" })];
  assert.ok(!build(tip, {}, ph).all[0].tip);
  assert.deepEqual(applyTips([], tip, tc0), []);
});

// ---------- release confirmation ----------
const T = Date.parse("2026-12-10T00:00:00Z");
const rm = (title, o = {}) => ({ source: "techcrunch", outlet: "TechCrunch", url: `https://x.test/${encodeURIComponent(title)}`, title, summary: "", tier: 2, region: "global", published: T, gate: "ai", ...o });
const rclus = (members, id) => ({ id, region: "global", members, score: 50, breakdown: {}, actionable: true, topic: null, newest: T, tier: 2 });
const relTips = parse([nug({ id: "r1", category: "models", headline: "Anthropic launches Claude Opus 5" })]);

test("release via tip: one tier<=2 outlet + a tip naming the same model qualifies; otherwise not; lab rule unchanged", () => {
  const args = { rx, rc: cfg0.releases, date: "2026-12-10" };
  const one = rclus([rm("Anthropic releases Claude Opus 5 today")], "one");
  const other = rclus([rm("Mistral launches Mistral Large 4")], "other");
  const t3 = rclus([rm("Anthropic releases Claude Opus 5 today", { tier: 3 })], "t3");
  assert.deepEqual(detectReleases([one, other, t3], args).map((x) => x.c.id), []);
  const got = detectReleases([one, other, t3], { ...args, tips: relTips });
  assert.deepEqual(got.map((x) => x.c.id), ["one"]);
  assert.deepEqual(got[0].entry.tip, { nugget_id: "r1", edition_date: "2026-12-05" });
  assert.equal(got[0].entry.key, "claude opus 5");
  const wrongTier = rclus([rm("Anthropic releases Claude Opus 5 today", { tier: 2 }), rm("Claude Opus 5 chatter", { tier: 3 })], "mixed");
  assert.equal(detectReleases([wrongTier], { ...args, tips: relTips }).length, 1);
  const lab = rclus([rm("Introducing GPT-5.5", { source: "openai", outlet: "OpenAI", tier: 1 })], "lab");
  const l = detectReleases([lab], { ...args, tips: relTips });
  assert.equal(l.length, 1);
  assert.equal(l[0].entry.tip, undefined);
});

// ---------- end to end (gather with a fake aidailybrief) ----------
const AGENT = { editions: [{ date: "2026-12-05", title: "t", teaser: "x", tags: [], json: "/e/2026-12-05.json" }, { date: "2026-11-20", title: "old" }] };
const MARK = "ZZMARK-4412";
const EDITION = { date: "2026-12-05", nuggets: [
  nug({ id: "e1", type: "quote", headline: `Zeta Labs slashes API prices ${MARK}`, body: `body ${MARK}`, attribution: `Zeta Labs founder ${MARK}, on X` }),
  nug({ id: "e2", type: "quote", headline: "Claude Opus 5 shipped by Anthropic", attribution: "Dario Amodei on X", category: "models" }),
  nug({ id: "e3", type: "take", headline: `Zeta Labs is doomed ${MARK}`, attribution: null }),
] };
const json = (o) => ({ status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify(o) });
const fakeNet = (routes) => {
  const base = fixtureNet(FIX);
  const seen = [];
  return { seen, resolve: base.resolve, transport: async (url, opts) => {
    const u = new URL(url);
    if (u.hostname !== "aidailybrief.ai" && u.hostname !== "www.aidailybrief.ai" && u.hostname !== "evil.example") return base.transport(url, opts);
    seen.push(u.hostname + u.pathname);
    const r = routes[u.pathname] ?? { status: 404, headers: {}, text: "" };
    return typeof r === "function" ? r(url) : r;
  } };
};
const good = { "/robots.txt": { status: 200, headers: { "content-type": "text/plain" }, text: "User-agent: *\nDisallow: /admin\nDisallow: /api/admin\n" }, "/agent.json": json(AGENT), "/e/2026-12-05.json": json(EDITION) };

async function run(net, { dryRun = false, tips = {} } = {}) {
  const cfg = { ...cfg0, tips: { ...tc0, timeout_ms: 1500, ...tips } };
  const out = join(dir, "out"), data = join(dir, "data");
  const log = createLog({ quiet: true });
  const paths = { outDir: join(out, DATE + (dryRun ? "-dry" : "")), ledger: join(data, "ledger.jsonl"), pageDates: join(data, "page-dates.json"), releaseBacklog: join(data, "release-backlog.json") };
  const r = await gather({ cfg, args: { date: DATE, now: NOW, lang: "en", n: 5, dryRun, force: false }, net, log, paths, fixturesDir: FIX });
  const rd = (f) => JSON.parse(readFileSync(join(paths.outDir, f), "utf8"));
  return { r, log, paths, runLog: rd("run.log.json"), cands: rd("candidates.json"), gatherJson: rd("gather.json") };
}

test("end to end: boost recorded, only the 2 newest-in-range editions read, takes ignored, summary logged, nugget text never written anywhere", async () => {
  const net = fakeNet(good);
  const x = await run(net);
  const zeta = x.cands.find((c) => /Zeta Labs/.test(c.title));
  assert.equal(zeta.tip.kind, "topic");
  assert.equal(zeta.tip.nugget_id, "e1");
  assert.equal(zeta.breakdown.tip, 8);
  const t = x.runLog.gather.tips;
  assert.deepEqual([t.editions, t.nuggets_seen, t.nuggets_used, t.boosts_applied, t.errors], [["2026-12-05"], 2, 2, t.boosted.length, []]);
  assert.ok(t.boosts_applied >= 1);
  assert.ok(!net.seen.includes("aidailybrief.ai/e/2026-11-20.json"));
  assert.ok(net.seen.includes("aidailybrief.ai/robots.txt"));
  // nothing from the tip feed in any output file (gather.json feeds the write stage / LLM prompts)
  const files = [...readdirSync(x.paths.outDir).map((f) => join(x.paths.outDir, f)), ...(existsSync(join(dir, "data")) ? readdirSync(join(dir, "data")).map((f) => join(dir, "data", f)) : [])];
  for (const f of files) {
    const s = readFileSync(f, "utf8");
    for (const bad of [MARK, "slashes", "Zeta Labs is doomed", "Dario Amodei", "aidailybrief", "AI Daily Brief"]) assert.ok(!s.includes(bad), `${bad} leaked into ${f}`);
  }
  assert.ok(!/aidailybrief/i.test(JSON.stringify(x.gatherJson)));
});

test("end to end: a tip never adds a story; shortlist/reserve ids are the same with and without tips", async () => {
  const none = await run(fakeNet({}));
  dir = mkdtempSync(join(tmpdir(), "tips-"));
  const nobody = { ...good, "/e/2026-12-05.json": json({ nuggets: [nug({ id: "z", type: "quote", headline: "Frontier labs will merge", attribution: "Dario Amodei, Anthropic CEO, on X" })] }) };
  const withT = await run(fakeNet(nobody));
  const ids = (x) => [...x.gatherJson.shortlist, ...x.gatherJson.reserves].map((s) => s.id).sort();
  assert.deepEqual(ids(withT), ids(none));
  assert.equal(withT.runLog.gather.tips.boosts_applied, 0);
});

const fails = {
  "404": { ...good, "/agent.json": { status: 404, headers: {}, text: "" } },
  "bad JSON": { ...good, "/agent.json": { status: 200, headers: { "content-type": "application/json" }, text: "{not json" } },
  "wrong shape": { ...good, "/agent.json": json({ editions: "nope" }) },
  "oversized agent.json": { ...good, "/agent.json": { status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify({ editions: [], pad: "x".repeat(1_100_000) }) } },
  "oversized edition": { ...good, "/e/2026-12-05.json": { status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify({ nuggets: [], pad: "x".repeat(1_100_000) }) } },
  "redirect off domain": { ...good, "/agent.json": { status: 302, headers: { location: "https://evil.example/agent.json" }, text: "" } },
  "wrong content type": { ...good, "/agent.json": { status: 200, headers: { "content-type": "text/html" }, text: JSON.stringify(AGENT) } },
  "robots disallow": { ...good, "/robots.txt": { status: 200, headers: { "content-type": "text/plain" }, text: "User-agent: *\nDisallow: /\n" } },
  "5xx": { ...good, "/agent.json": { status: 503, headers: {}, text: "" } },
  "hang": { ...good, "/agent.json": () => new Promise(() => {}) },
};
for (const [name, routes] of Object.entries(fails)) {
  test(`tip feed failure (${name}): run continues with no tips and one warning`, async () => {
    const x = await run(fakeNet(routes), { tips: { timeout_ms: 600 } });
    assert.ok(x.gatherJson.shortlist.length > 0, "stories still gathered");
    const t = x.runLog.gather.tips;
    assert.equal(t.boosts_applied, 0);
    assert.ok(x.cands.every((c) => !c.tip));
    assert.ok(t.errors.length >= 1, JSON.stringify(t));
    assert.ok(x.log.warnings.some((w) => /^tip feed:/.test(w)));
  });
}

test("one bad edition does not discard the other", async () => {
  const x = await run(fakeNet({ ...good, "/agent.json": json({ editions: [{ date: "2026-12-06" }, { date: "2026-12-05" }] }), "/e/2026-12-06.json": json({ oops: 1 }) }));
  assert.deepEqual(x.runLog.gather.tips.editions, ["2026-12-05"]);
  assert.equal(x.runLog.gather.tips.errors.length, 1);
  assert.ok(x.cands.some((c) => c.tip));
});

test("disabled: no fetch to aidailybrief, no tips key in the run log", async () => {
  const net = fakeNet(good);
  const x = await run(net, { tips: { enabled: false } });
  assert.equal(net.seen.length, 0);
  assert.equal(x.runLog.gather.tips, undefined);
});

test("dry run: the tip feed is fetched but nothing is written to the data dir", async () => {
  const net = fakeNet(good);
  const x = await run(net, { dryRun: true });
  assert.ok(net.seen.includes("aidailybrief.ai/agent.json"));
  assert.ok(x.cands.some((c) => c.tip));
  const data = join(dir, "data");
  assert.deepEqual(existsSync(data) ? readdirSync(data) : [], []);
});
