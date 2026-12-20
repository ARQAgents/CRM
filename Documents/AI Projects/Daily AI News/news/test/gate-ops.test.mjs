import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createPreflight, fbTokenHealth } from "../src/gate/preflight.mjs";
import { createHc, pingsFor } from "../src/gate/hc.mjs";
import { createDryRunPoster } from "../src/gate/poster-dry.mjs";
import { PosterError } from "../src/gate/poster.mjs";
import { buildSummary } from "../src/gate/summary.mjs";
import { planPurge, runPurge } from "../src/gate/purge.mjs";
import { loadGateCfg, at } from "./helpers/gate-cfg.mjs";
import { tmpDir } from "./helpers/gate-day.mjs";
import { ROOT, loadConfig } from "../src/config.mjs";

const NOW = at("04:55", "2026-12-07");
const llm = loadConfig({ env: {} }).llm;

// ---------- preflight ----------
function pf({ poster = {}, tg = {}, env = {}, dry = false, statfs, dataDir = tmpDir(), cfg = loadGateCfg() } = {}) {
  const kokoro = tmpDir();
  return createPreflight({
    cfg, dryRunDay: dry, clock: () => NOW, outRoot: join(tmpDir(), "out"), dataDir, llm,
    poster: { status: async () => ({}), health: async () => ({ ok: true, expires_at: null }), ...poster },
    tg: { call: async () => ({ is_bot: true }), ...tg },
    env: { ANTHROPIC_API_KEY: "k", KOKORO_CACHE: kokoro, ...env },
    statfs: statfs ?? (() => ({ bavail: 1e9, bsize: 4096 })),
  });
}
const notFound = () => Object.assign(new PosterError("poster GET /api/health/facebook -> 404 not found", 404));

test("preflight: everything fine", async () => {
  const r = await pf()();
  assert.deepEqual([r.ok, r.detail, r.warnings], [true, null, []]);
  assert.equal(r.checks.length, 6);
});
test("preflight: poster down, bad token, telegram down, low disk, spend headroom, missing keys each fail the day", async () => {
  const cases = [
    [{ poster: { status: async () => { throw new PosterError("poster unreachable: ECONNREFUSED"); } } }, /poster: poster unreachable/],
    [{ poster: { health: async () => ({ ok: false, expires_at: null }) } }, /facebook: Facebook says the Page token is invalid/],
    [{ tg: { call: async () => { throw new Error("getMe failed: fetch failed"); } } }, /telegram: getMe failed/],
    [{ statfs: () => ({ bavail: 100, bsize: 4096 }) }, /disk: only 0\.0 GB free/],
    [{ env: { ANTHROPIC_API_KEY: "" } }, /tools: ANTHROPIC_API_KEY not set/],
    [{ env: { KOKORO_CACHE: join(tmpDir(), "nope") } }, /KOKORO_CACHE folder does not exist/],
  ];
  for (const [over, re] of cases) { const r = await pf(over)(); assert.equal(r.ok, false, String(re)); assert.match(r.detail, re); }
  const dataDir = tmpDir(); // spend: almost at the cap
  writeFileSync(join(dataDir, "llm-spend.json"), JSON.stringify({ entries: [{ usd: llm.anthropic.cap_php / llm.anthropic.php_per_usd - 0.01 }] }));
  const r = await pf({ dataDir })(); assert.equal(r.ok, false); assert.match(r.detail, /spend headroom/);
  const bad = tmpDir(); writeFileSync(join(bad, "llm-spend.json"), "garbage"); // an unreadable ledger fails closed
  const r2 = await pf({ dataDir: bad })(); assert.equal(r2.ok, false); assert.match(r2.detail, /spend ledger unusable/);
});
test("preflight: missing health endpoint = unknown -> live refuses, dry-run-day alerts and continues", async () => {
  const poster = { health: async () => { throw notFound(); }, status: async () => ({ facebook: true }) };
  const live = await pf({ poster })();
  assert.equal(live.ok, false); assert.match(live.detail, /token health unknown.*poster-health\.patch/);
  const dry = await pf({ poster, dry: true })();
  assert.equal(dry.ok, true); assert.match(dry.warnings[0], /unknown.*dry-run-day: continuing/);
});
test("preflight: no health endpoint but /api/status carries the token block -> used", async () => {
  const health = async () => { throw notFound(); };
  assert.equal((await fbTokenHealth({ health, status: async () => ({ fbToken: { valid: true, expires: 0 } }) }, null)).state, "ok");
  assert.equal((await fbTokenHealth({ health, status: async () => ({ fbToken: { valid: false } }) }, null)).state, "bad");
  assert.equal((await fbTokenHealth({ health, status: async () => ({ pages: [{ id: "p1", token: { valid: true } }, { id: "p2", token: { valid: false } }] }) }, "p2")).state, "bad");
  assert.equal((await fbTokenHealth({ health: async () => { throw new PosterError("boom", 500); }, status: async () => ({}) }, null)).state, "unknown");
  assert.equal((await fbTokenHealth({ health: async () => ({ ok: false, unknown: true }), status: async () => ({}) }, null)).state, "unknown");
});
test("preflight: a token expiring within a week warns, an expired one fails", async () => {
  const soon = new Date(NOW + 3 * 864e5).toISOString(), gone = new Date(NOW - 864e5).toISOString();
  const w = await pf({ poster: { health: async () => ({ ok: true, expires_at: soon }) } })();
  assert.equal(w.ok, true); assert.match(w.warnings[0], /expires 2026-12-09/);
  const f = await pf({ poster: { health: async () => ({ ok: true, expires_at: gone }) } })();
  assert.equal(f.ok, false);
});

// ---------- healthchecks ----------
test("hc: success and /fail pings, no URL in any failure log, missing URL = off", async () => {
  const seen = [], logs = [];
  const fetchImpl = async (url, o) => { seen.push([url, o.body]); return { ok: !url.includes("down") }; };
  const hc = createHc({ env: { HC_URL_DRAFT: "https://hc-ping.com/aaa-secret", HC_URL_ALIVE: "https://hc-ping.com/down-secret/" }, fetchImpl, log: (e) => logs.push(e) });
  assert.deepEqual(hc.configured, ["DRAFT", "ALIVE"]);
  assert.equal(await hc.ping("DRAFT", { msg: "skip:expired" }), true);
  assert.equal(await hc.ping("DRAFT", { ok: false, msg: "boom" }), true);
  assert.equal(await hc.ping("PUBLISH"), false);
  assert.equal(await hc.ping("ALIVE", { ok: false }), false);
  assert.deepEqual(seen.map((s) => s[0]), ["https://hc-ping.com/aaa-secret", "https://hc-ping.com/aaa-secret/fail", "https://hc-ping.com/down-secret/fail"]);
  assert.equal(seen[0][1], "skip:expired");
  assert.ok(!JSON.stringify(logs).includes("secret"));
});
test("hc: skipped-on-purpose = success skip:<reason>; broken = /fail; only unreached checks hear it", () => {
  const base = { date: "2026-12-07", reason: null, preflight: { ok: true }, draft: { episode_sha: "x" }, tg: { request_sent_at: 1 } };
  assert.deepEqual(pingsFor({ ...base, phase: "EXPIRED" }), [{ name: "PUBLISH", ok: true, msg: "skip:expired" }]);
  assert.deepEqual(pingsFor({ ...base, phase: "SKIPPED_BY_FOUNDER", tg: {}, draft: null }).map((p) => [p.name, p.ok, p.msg]), [["DRAFT", true, "skip:founder"], ["REQUEST", true, "skip:founder"], ["PUBLISH", true, "skip:founder"]]);
  const broke = pingsFor({ ...base, phase: "SKIPPED_PIPELINE", reason: "pipeline exit 4", draft: null, tg: {} });
  assert.deepEqual(broke.map((p) => [p.name, p.ok]), [["DRAFT", false], ["REQUEST", false], ["PUBLISH", false]]); assert.match(broke[0].msg, /pipeline exit 4/);
  assert.deepEqual(pingsFor({ ...base, phase: "SKIPPED_PREFLIGHT", preflight: { ok: false }, draft: null, tg: {} }).map((p) => p.name), ["PREFLIGHT", "DRAFT", "REQUEST", "PUBLISH"]);
  assert.deepEqual(pingsFor({ ...base, phase: "PUBLISHED" }).map((p) => [p.name, p.ok]), [["PUBLISH", true]]);
  assert.deepEqual(pingsFor({ ...base, phase: "HELD", reason: "/hold" }).map((p) => p.msg), ["skip:held"]);
  assert.deepEqual(pingsFor({ ...base, phase: "HELD", reason: "dry-run-day: nothing was posted" }, { dryRun: true }).map((p) => [p.name, p.ok]), [["PUBLISH", true]]);
  assert.deepEqual(pingsFor({ ...base, phase: "CUT_PROPOSED" }), []);
});

// ---------- dry-run poster ----------
test("dry-run poster: no write method can reach the real poster", async () => {
  const calls = [];
  const real = new Proxy({}, { get: (_, k) => async () => { calls.push(String(k)); return { ok: true }; } });
  const dir = tmpDir(), logs = [];
  const p = createDryRunPoster({ real, dir: join(dir, "dryrun"), log: (e) => logs.push(e) });
  const mp4 = join(dir, "a.mp4"); writeFileSync(mp4, "bytes");
  await p.status(); await p.health("pg");
  const file = await p.upload(mp4, "arq.mp4");
  const post = await p.createPost({ caption: "cap", file, page: "pg", when: "2026-12-07T07:00:00+08:00" });
  assert.deepEqual(calls, ["status", "health"], "only the two read-only calls reach the real poster");
  assert.equal((await p.getPost(post.id)).caption, "cap");
  assert.equal((await p.findLive({ whenMs: Date.parse(post.when), captionSha: (await import("node:crypto")).createHash("sha256").update("cap").digest("hex") })).id, post.id);
  assert.deepEqual((await p.listPosts()).map((x) => x.id), [post.id]);
  await p.deletePost(post.id);
  assert.equal(await p.getPost(post.id), null);
  await assert.rejects(p.deletePost(post.id), (e) => e instanceof PosterError && e.status === 404);
  assert.deepEqual(logs.map((l) => l.evt), ["dry_run_would_upload", "dry_run_would_post", "dry_run_would_delete"]);
});

// ---------- summary ----------
test("summary: outcome, story counts, spend", () => {
  const dataDir = tmpDir(), spendPath = join(dataDir, "llm-spend.json");
  writeFileSync(spendPath, JSON.stringify({ entries: [{ date: "2026-12-07", usd: 0.0123 }, { date: "2026-12-06", usd: 0.02 }] }));
  const day = { date: "2026-12-07", phase: "PUBLISHED", stories: [{ status: "APPROVED" }, { status: "APPROVED" }, { status: "APPROVED" }, { status: "REJECTED" }] };
  const line = buildSummary(day, { spendPath, llm });
  assert.match(line, /^SUMMARY 2026-12-07: PUBLISHED\. stories 4: 3 approved, 1 rejected, 0 timed out\. API spend today \$0\.0123 .*this month \$0\.0323 of cap \$3\.45\.$/);
  assert.match(buildSummary(day, { spendPath: join(dataDir, "x.json"), llm: { anthropic: null } }), /spend unreadable/);
});

// ---------- retention / purge ----------
function tree() {
  const root = tmpDir(), outRoot = join(root, "out"), ch = "arq-en";
  const put = (p, c = "x") => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, c); };
  for (const date of ["2024-01-01", "2026-06-01", "2026-12-01"]) { // 2y+ old, 6 months, recent
    const d = join(outRoot, date);
    for (const f of ["episode.json", "episode.meta.json", "caption.txt", "sources.txt", "candidates.json", "gather.json", "run.log.json", "notes.keep"]) put(join(d, f));
    put(join(d, "sources", "a.json")); put(join(d, `arq-daily-ai-news-${date}.mp4`), "m".repeat(50));
    for (const f of ["episode.json", "caption.txt", "sources.txt", "meta.json", `arq-daily-ai-news-${date}.mp4`]) put(join(d, "cut", f));
    put(join(d, "cut", "render", "index.html"));
    put(join(root, "approvals", ch, `${date}.jsonl`)); put(join(root, "gate", ch, `${date}.json`)); put(join(root, "gate", ch, `${date}.json.bak`));
    put(join(root, "editor", date, "notes.json")); put(join(root, "logs", `pipeline-${date}.log`)); put(join(root, "logs", `render-${date}.log`)); put(join(root, "run", `${date}-render.json`));
  }
  put(join(root, ".env"), "SECRET=1"); put(join(root, "gate", ".lock"), "1"); put(join(root, "logs", "other.txt"));
  return { root, outRoot, ch };
}
const rel = (root, r) => r.items.map((i) => i.path.slice(root.length + 1).replaceAll("\\", "/")).sort();

test("purge plan: 90-day class for video/candidates/logs, 2-year class for the archive, nothing else", () => {
  const { root, outRoot, ch } = tree();
  const r = planPurge({ root, outRoot, channel: ch, now: at("03:00", "2026-12-07") });
  const got = rel(root, r);
  // 2026-06-01 is 189 days old: only the 90-day class
  assert.deepEqual(got.filter((p) => p.includes("2026-06-01")), [
    "logs/pipeline-2026-06-01.log", "logs/render-2026-06-01.log", "out/2026-06-01/arq-daily-ai-news-2026-06-01.mp4", "out/2026-06-01/candidates.json",
    "out/2026-06-01/cut/arq-daily-ai-news-2026-06-01.mp4", "out/2026-06-01/cut/render", "out/2026-06-01/gather.json", "out/2026-06-01/run.log.json", "run/2026-06-01-render.json"]);
  // 2024-01-01 gets both classes
  const old = got.filter((p) => p.includes("2024-01-01"));
  for (const must of ["approvals/arq-en/2024-01-01.jsonl", "gate/arq-en/2024-01-01.json", "gate/arq-en/2024-01-01.json.bak", "editor/2024-01-01", "out/2024-01-01/episode.json", "out/2024-01-01/sources", "out/2024-01-01/cut/meta.json", "out/2024-01-01/arq-daily-ai-news-2024-01-01.mp4"]) assert.ok(old.includes(must), must);
  assert.equal(got.some((p) => p.includes("2026-12-01")), false, "recent days untouched");
  assert.equal(got.some((p) => /\.env|\.lock|other\.txt|notes\.keep/.test(p)), false, "unlisted files are never candidates");
  assert.equal(planPurge({ root, outRoot, channel: ch, now: at("03:00", "2026-12-07") }).today, "2026-12-07");
});
test("purge: dry run deletes nothing; apply deletes exactly the plan and leaves the rest", () => {
  const { root, outRoot, ch } = tree();
  const logs = [];
  const args = { root, outRoot, channel: ch, now: at("03:00", "2026-12-07"), allowedRoots: [root], log: (e) => logs.push(e) };
  const dry = runPurge({ ...args, apply: false });
  assert.ok(dry.items.length > 10 && dry.deleted === 0);
  assert.ok(existsSync(join(outRoot, "2024-01-01", "episode.json")));
  assert.ok(logs.some((l) => l.evt === "purge_would_delete") && logs.at(-1).apply === false);
  const run = runPurge({ ...args, apply: true });
  assert.equal(run.deleted, dry.items.length); assert.deepEqual(run.errors, []);
  assert.equal(existsSync(join(outRoot, "2024-01-01", "episode.json")), false);
  assert.ok(existsSync(join(root, ".env")) && existsSync(join(root, "logs", "other.txt")) && existsSync(join(outRoot, "2026-12-01", "episode.json")));
  assert.ok(existsSync(join(outRoot, "2024-01-01", "notes.keep")), "an unlisted file stays, and so does its folder");
  assert.equal(existsSync(join(outRoot, "2026-06-01", "candidates.json")), false);
  assert.ok(existsSync(join(outRoot, "2026-06-01", "episode.json")), "6-month-old archive is kept");
  assert.deepEqual(rel(root, runPurge({ ...args, apply: true })), [], "idempotent");
});
test("purge: a takedown holds the day's archive for 2 years from the takedown; the poster upload copy is exactly the recorded file", () => {
  const { root, outRoot, ch } = tree();
  writeFileSync(join(outRoot, "2024-01-01", "takedown.json"), JSON.stringify({ requests: [{ requested_at: "2026-11-20T00:00:00Z" }] }));
  const uploads = tmpDir(); writeFileSync(join(uploads, "abc.mp4"), "x"); writeFileSync(join(uploads, "other.mp4"), "x");
  writeFileSync(join(root, "gate", ch, "2026-06-01.json"), JSON.stringify({ publish: { upload_file: "abc.mp4" } }));
  const r = planPurge({ root, outRoot, channel: ch, now: at("03:00", "2026-12-07"), uploadsDir: uploads });
  const got = rel(root, r);
  assert.equal(got.some((p) => p.includes("out/2024-01-01/episode.json") || p.includes("approvals/arq-en/2024-01-01")), false, "held");
  assert.ok(r.items.some((i) => i.path === join(uploads, "abc.mp4")) && !r.items.some((i) => i.path.endsWith("other.mp4")));
  // a delete outside the allowed roots is refused
  const x = runPurge({ root, outRoot, channel: ch, now: at("03:00", "2026-12-07"), uploadsDir: uploads, allowedRoots: [root], apply: true });
  assert.ok(x.errors.some((e) => /outside the allowed/.test(e.error)) && existsSync(join(uploads, "abc.mp4")));
});
test("purge: symlinks and junctions are skipped, never followed", (t) => {
  const { root, outRoot, ch } = tree();
  const target = tmpDir(); writeFileSync(join(target, "precious.txt"), "x"); rmSync(join(outRoot, "2024-01-01", "sources"), { recursive: true });
  try { symlinkSync(target, join(outRoot, "2024-01-01", "sources"), "junction"); } catch (e) { return t.skip(`cannot create links here: ${e.code}`); }
  const r = planPurge({ root, outRoot, channel: ch, now: at("03:00", "2026-12-07") });
  assert.ok(r.skipped.some((s) => s.why === "symlink") && !r.items.some((i) => i.path.endsWith(join("2024-01-01", "sources"))));
  runPurge({ root, outRoot, channel: ch, now: at("03:00", "2026-12-07"), allowedRoots: [root], apply: true });
  assert.ok(existsSync(join(target, "precious.txt")), "the link target survives a purge");
});

// ---------- CLI ----------
test("cli: purge defaults to a dry run, --apply and --dry-run exclude each other, run refuses a root without a usable .env", () => {
  const { root } = tree();
  const run = (...a) => spawnSync(process.execPath, [join(ROOT, "bin", "gate.mjs"), ...a, "--root", root], { encoding: "utf8" });
  const p = run("purge");
  assert.equal(p.status, 0); assert.match(p.stdout, /"evt":"purge_would_delete"/); assert.match(p.stdout, /"apply":false/);
  assert.ok(existsSync(join(root, "out", "2024-01-01", "episode.json")));
  assert.equal(run("purge", "--apply", "--dry-run").status, 1);
  const r = run("run");
  assert.equal(r.status, 1); assert.match(r.stderr, /news-gate:/);
});
