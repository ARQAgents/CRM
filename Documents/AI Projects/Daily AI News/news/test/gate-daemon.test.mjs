import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, existsSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../src/gate/daemon.mjs";
import { createRunner } from "../src/gate/runner.mjs";
import { lockPath, dayPath } from "../src/gate/state.mjs";
import { approvalsPath } from "../src/gate/approvals.mjs";
import { world, ME, D, at } from "./helpers/gate-world.mjs";
import { tmpDir } from "./helpers/gate-day.mjs";

const until = async (fn, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout: ${fn}`); await new Promise((r) => setTimeout(r, 15)); } };

// a healthchecks.io stand-in: records "POST /path body"
async function fakeHc() {
  const pings = [];
  const srv = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { pings.push({ path: req.url, body: b }); res.end("OK"); }); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { pings, base, env: Object.fromEntries(["PREFLIGHT", "DRAFT", "REQUEST", "PUBLISH", "ALIVE"].map((n) => [`HC_URL_${n}`, `${base}/${n.toLowerCase()}-secretuuid`])), close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) };
}

// A world plus a running daemon on fakes. The clock is the world's mock clock; ticks run every 10 ms of real time.
async function rig({ dry = false, cfgOver = {}, envOver = {}, hc = null, ...worldOpts } = {}) {
  const w = await world(worldOpts);
  const kokoro = join(w.root, "kokoro"); mkdirSync(kokoro, { recursive: true });
  const cfg = { ...w.cfg, ...cfgOver, render: { ...w.cfg.render, measured: true, ...cfgOver.render }, poster: { ...w.cfg.poster, base_url: w.fp.url, ...cfgOver.poster } };
  const env = { TELEGRAM_BOT_TOKEN: w.fk.token, TELEGRAM_APPROVER_ID: String(ME), ANTHROPIC_API_KEY: "sk-ant-test-key-123", KOKORO_CACHE: kokoro, ...(hc?.env ?? {}), ...envOver };
  const out = { lines: [], write(s) { this.lines.push(...String(s).trim().split("\n")); } };
  const running = [];
  const start = async (over = {}) => { const d = await startDaemon({ root: w.root, cfg, dryRunDay: dry, clock: () => w.clock.now, tickMs: 10, tgBaseUrl: w.fk.url, runner: w.runner, envOverride: env, out, statfs: () => ({ bavail: 1e9, bsize: 4096 }), ...over }); running.push(d); return d; };
  w.fp.health = { ok: true, expires_at: null, page_id: "page123" };
  return { w, cfg, env, out, start, async done() { for (const d of running) await d.stop().catch(() => {}); await w.close(); } };
}
const phase = (w) => w.day()?.phase;

test("daemon: starts, holds the lock, refuses a second instance, stops gracefully and frees the lock", async () => {
  const r = await rig();
  try {
    const d = await r.start();
    assert.equal(readFileSync(lockPath(r.w.root), "utf8"), String(process.pid));
    await d.stop();
    writeFileSync(lockPath(r.w.root), String(process.ppid)); // another live process holds the lock
    await assert.rejects(r.start(), /already running/);
    rmSync(lockPath(r.w.root));
    const d1 = await r.start();
    r.w.clock.set("04:56");
    await until(() => r.w.day()?.preflight?.ok === true);
    await d1.stop(); await d1.stop(); // idempotent
    assert.equal(existsSync(lockPath(r.w.root)), false, "lock released");
    assert.ok(r.out.lines.some((l) => l.includes('"evt":"started"')) && r.out.lines.some((l) => l.includes('"evt":"stopped"')));
    const d2 = await r.start(); await d2.stop(); // and a new instance can start
  } finally { await r.done(); }
});

test("daemon: refuses to start on bad config/env, and a refused start leaves no lock", async () => {
  const r = await rig();
  try {
    await assert.rejects(r.start({ cfg: { ...r.cfg, render: { ...r.cfg.render, measured: false } } }), /render\.measured is false/);
    const dry = await r.start({ cfg: { ...r.cfg, render: { ...r.cfg.render, measured: false } }, dryRunDay: true }); await dry.stop(); // allowed with --dry-run-day
    await assert.rejects(r.start({ cfg: { ...r.cfg, schedule: { ...r.cfg.schedule, reminders: ["09:00", "06:30"] } } }), /ascending/); // assertSchedule is called
    await assert.rejects(r.start({ cfg: { ...r.cfg, poster: { ...r.cfg.poster, page_id: null } } }), /page_id/);
    await assert.rejects(r.start({ envOverride: { ...r.env, ANTHROPIC_API_KEY: "" } }), /missing ANTHROPIC_API_KEY/);
    await assert.rejects(r.start({ envOverride: { ...r.env, TELEGRAM_APPROVER_ID: "@founder" } }), /numeric/);
    assert.equal(existsSync(lockPath(r.w.root)), false);
  } finally { await r.done(); }
});

test("daemon: a .env inside a git checkout is refused; one outside is read", async () => {
  const base = tmpDir(), repo = join(base, "repo"), ok = join(base, "gate");
  mkdirSync(join(repo, ".git"), { recursive: true }); mkdirSync(ok, { recursive: true });
  writeFileSync(join(repo, ".env"), "TELEGRAM_BOT_TOKEN=1:x\n");
  await assert.rejects(startDaemon({ root: repo, envCeiling: base, cfg: null }), /inside a git checkout/);
  writeFileSync(join(ok, ".env"), "TELEGRAM_BOT_TOKEN=123456789:abcdefghij\nTELEGRAM_APPROVER_ID=42\n");
  await assert.rejects(startDaemon({ root: ok, envCeiling: base }), /missing ANTHROPIC_API_KEY/); // read fine, then validated
});

test("preflight failure: day SKIPPED_PREFLIGHT, Telegram says why, healthchecks get /fail, no pipeline", async () => {
  const hc = await fakeHc();
  const r = await rig({ hc });
  try {
    r.w.fp.health = { ok: false, expires_at: null, page_id: "page123" };
    const d = await r.start();
    r.w.clock.set("04:56");
    await until(() => phase(r.w) === "SKIPPED_PREFLIGHT");
    await until(() => r.w.sent().some((t) => t.startsWith("No publish today: preflight failed")));
    assert.match(r.w.sent().at(-1), /Page token is invalid/);
    assert.equal(r.w.runner.started.length, 0);
    await until(() => ["/preflight-secretuuid/fail", "/draft-secretuuid/fail", "/request-secretuuid/fail", "/publish-secretuuid/fail"].every((p) => hc.pings.some((x) => x.path === p)));
    assert.equal(hc.pings.some((x) => x.path === "/preflight-secretuuid"), false, "no success ping on a failed preflight");
    await d.stop();
    assert.ok(!r.out.lines.join("\n").includes("secretuuid"), "the healthcheck URLs never reach the log");
  } finally { await r.done(); await hc.close(); }
});

test("dry-run-day: full flow to the post time, the poster is never asked to upload or post, nothing is marked published", async () => {
  const hc = await fakeHc();
  const r = await rig({ dry: true, hc, leadMin: 12 });
  const { w } = r;
  try {
    const d = await r.start();
    w.clock.set("04:56");
    await until(() => w.day()?.preflight?.ok === true);
    w.clock.set("05:00");
    await until(() => phase(w) === "GATHERING" && w.runner.started.length === 1);
    w.finishPipeline(0);
    w.clock.set("05:03");
    await until(() => phase(w) === "AWAITING_APPROVAL");
    // a real update through the long-poll path
    w.fk.pushText(ME, "/status");
    await until(() => w.sent().some((t) => /status|STATUS|Today|today/.test(t) && !t.startsWith("STORY")));
    for (const i of [0, 1, 2]) await w.decide(d.gate, i, "a");
    await w.decide(d.gate, 3, "r");
    await until(() => phase(w) === "RENDERING"); // the last decision cuts and renders by itself
    w.finishRender(0);
    await until(() => phase(w) === "SCHEDULED");
    await until(() => w.sent().some((t) => t.startsWith("DRY RUN, nothing is really scheduled")));
    const would = r.out.lines.map((l) => JSON.parse(l)).find((e) => e.evt === "dry_run_would_post");
    assert.ok(would && would.platforms[0] === "facebook" && would.when === "2026-12-07T05:15:00+08:00" && would.caption.includes("Corrections: ryan@arqagents.com"));
    w.clock.set("05:11"); await until(() => w.day().publish.recheck_at);
    w.clock.set("05:15:40"); await until(() => phase(w) === "HELD");
    assert.match(w.day().reason, /^dry-run-day/);
    await until(() => w.day().finalized);
    assert.ok(w.sent().some((t) => t.startsWith(`DRY RUN COMPLETE for ${D}`)));
    // the point of the mode
    assert.deepEqual(w.fp.calls.filter((c) => c.startsWith("POST ")), [], "poster saw no POST at all");
    assert.equal(w.fp.postCount, 0); assert.equal(w.fp.uploads.size, 0);
    const log = readFileSync(approvalsPath(w.root, w.cfg.channel, D), "utf8");
    assert.ok(!log.includes('"event":"published"') && !log.includes('"event":"scheduled"'), "a rehearsal leaves no scheduled/published line in the legal log");
    assert.ok(log.includes("dry-run-day: would schedule post"));
    assert.ok(Object.values(Object.fromEntries(w.ledger().map((x) => [x.id, x.state]))).filter((s) => s === "published").length === 0);
    assert.deepEqual(w.ledger().map((x) => x.state).sort(), ["blocked", "rejected", "rejected", "rejected"], "approved stories are freed, the human-rejected one stays blocked");
    // summary right at the terminal state (no fixed 07:30), once
    await until(() => w.day().summary_sent);
    const sums = w.sent().filter((t) => t.startsWith(`NOT POSTED SUMMARY ${D}`)); // an approved day says POSTED / NOT POSTED first
    assert.equal(sums.length, 1); assert.match(sums[0], /HELD.*3 approved.*API spend today/);
    // healthchecks: every check heard success, none failed
    await until(() => ["/preflight-secretuuid", "/draft-secretuuid", "/request-secretuuid", "/publish-secretuuid", "/alive-secretuuid"].every((p) => hc.pings.some((x) => x.path === p)));
    assert.deepEqual(hc.pings.filter((x) => x.path.endsWith("/fail")), []);
    assert.match(hc.pings.find((x) => x.path === "/publish-secretuuid").body, /dry-run/);
    await d.stop();
  } finally { await r.done(); await hc.close(); }
});

test("telegram alert that cannot be delivered falls back to a /fail ping", async () => {
  const hc = await fakeHc();
  const r = await rig({ hc });
  try {
    mkdirSync(join(r.w.root, "gate", r.cfg.channel), { recursive: true });
    writeFileSync(dayPath(r.w.root, r.cfg.channel, D), "{not json"); // corrupt state -> the gate alerts
    r.w.fk.rejectSend = "chat not found";
    r.w.clock.set("05:10");
    const d = await r.start();
    await until(() => hc.pings.some((x) => x.path === "/alive-secretuuid/fail" && /telegram alert undelivered/.test(x.body)));
    await d.stop();
  } finally { await r.done(); await hc.close(); }
});

test("restart recovery with a real long-running child: no second pipeline, the day ends when the child dies", async () => {
  const r = await rig();
  const { w } = r;
  let spawned = 0;
  const mkRunner = () => createRunner({
    repoRoot: tmpdir(), root: w.root, outRoot: w.outRoot, dataDir: w.dataDir,
    spawnImpl: (...a) => { spawned++; return spawnReal(...a); },
    commands: { pipeline: () => ({ file: process.execPath, argv: ["-e", "setInterval(()=>{},1000)"], cwd: process.cwd() }) },
  });
  const { spawn: spawnReal } = await import("node:child_process");
  try {
    let runner = mkRunner();
    let d = await r.start({ runner });
    w.clock.set("05:00");
    await until(() => phase(w) === "GATHERING" && w.day().pipeline.pid);
    const pid = w.day().pipeline.pid;
    await d.stop(); // PM2 restart
    assert.equal(runner.status(pid).alive, true, "the child outlives the gate");
    runner = mkRunner(); // a brand-new process
    d = await r.start({ runner });
    w.clock.set("05:05");
    await new Promise((x) => setTimeout(x, 150));
    assert.equal(spawned, 1, "restart must not start the pipeline again");
    assert.equal(phase(w), "GATHERING");
    runner.kill(pid);
    await until(() => phase(w) === "SKIPPED_PIPELINE");
    assert.equal(spawned, 1);
    await d.stop();
  } finally { await r.done(); }
});
