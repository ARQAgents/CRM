import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createRunner, childEnv, renderStageDir, aliveDefault, killTreeDefault } from "../src/gate/runner.mjs";
import { tmpDir } from "./helpers/gate-day.mjs";

const SECRETS = { TELEGRAM_BOT_TOKEN: "111111:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", TELEGRAM_APPROVER_ID: "42", HC_URL_ALIVE: "https://hc-ping.com/secret-uuid", ANTHROPIC_API_KEY: "sk-ant-test-key", GITHUB_TOKEN: "ghp_x" };
const SRC = { PATH: "C:\\bin", SystemRoot: "C:\\Windows", TEMP: "C:\\tmp", ...SECRETS };
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error("timeout waiting"); };
const sha = (b) => createHash("sha256").update(b).digest("hex");

function fakeSpawn() {
  const calls = []; let pid = 5000;
  const impl = (file, argv, opts) => { const child = new EventEmitter(); child.pid = ++pid; calls.push({ file, argv, opts, child }); return child; };
  return { impl, calls };
}
function mk(over = {}) {
  const root = tmpDir();
  const dirs = { root, outRoot: join(root, "out"), dataDir: join(root, "data"), repoRoot: join(root, "app", "news") };
  return { ...dirs, runner: createRunner({ ...dirs, secrets: { ANTHROPIC_API_KEY: SECRETS.ANTHROPIC_API_KEY, KOKORO_CACHE: "D:\\models\\kokoro" }, srcEnv: SRC, ...over }) };
}

test("childEnv: allowlist only, case-insensitive, extras explicit", () => {
  const e = childEnv({ ANTHROPIC_API_KEY: "k" }, SRC);
  assert.deepEqual(Object.keys(e).sort(), ["ANTHROPIC_API_KEY", "PATH", "SystemRoot", "TEMP"]);
  assert.equal(Object.keys(childEnv({}, SRC)).includes("ANTHROPIC_API_KEY"), false);
});

test("pipeline child: exact argv, no shell, only ANTHROPIC_API_KEY + system vars", () => {
  const sp = fakeSpawn();
  const t = mk({ spawnImpl: sp.impl });
  const { pid } = t.runner.start("pipeline", { date: "2026-12-07", lang: "en", outDir: join(t.outRoot, "2026-12-07") });
  const c = sp.calls[0];
  assert.equal(c.opts.shell, false);
  assert.deepEqual(c.argv.slice(1), ["run", "--lang", "en", "--date", "2026-12-07", "--provider", "anthropic", "--data-dir", t.dataDir, "--out-dir", t.outRoot]);
  assert.ok(c.argv[0].endsWith(join("bin", "news.mjs")));
  assert.deepEqual(Object.keys(c.opts.env).sort(), ["ANTHROPIC_API_KEY", "PATH", "SystemRoot", "TEMP"]);
  assert.equal(JSON.stringify(c.opts.env).includes("TELEGRAM"), false);
  assert.equal(t.runner.status(pid).alive, true);
});

test("render child: build.mjs into a staging dir, KOKORO_CACHE only, no secrets", () => {
  const sp = fakeSpawn();
  const t = mk({ spawnImpl: sp.impl });
  const cutDir = join(t.outRoot, "2026-12-07", "cut");
  t.runner.start("render", { date: "2026-12-07", cutDir, episodePath: join(cutDir, "episode.json") });
  const c = sp.calls[0];
  assert.deepEqual(c.argv.slice(1), [join(cutDir, "episode.json"), renderStageDir(cutDir), "--render"]);
  assert.ok(c.argv[0].endsWith("build.mjs"));
  assert.notEqual(renderStageDir(cutDir), cutDir, "build.mjs writes meta.json into its outDir: never the cut dir itself");
  assert.deepEqual(Object.keys(c.opts.env).sort(), ["KOKORO_CACHE", "PATH", "SystemRoot", "TEMP"]);
  assert.equal(JSON.stringify(c.opts.env).includes("sk-ant"), false);
});

test("a real child never sees the Telegram token or healthcheck URLs", async () => {
  const t = mk({
    commands: {
      pipeline: () => ({ file: process.execPath, cwd: t0(), argv: ["-e", `require("fs").writeFileSync(process.argv[1], JSON.stringify(process.env))`, join(t0(), "env.json")], env: childEnv({ ANTHROPIC_API_KEY: "sk-ant-test-key" }, { ...process.env, ...SECRETS }) }),
    },
  });
  function t0() { return t.root; }
  mkdirSync(t.root, { recursive: true });
  t.runner.start("pipeline", { date: "2026-12-07", lang: "en" });
  await t.runner.idle();
  const seen = JSON.parse(readFileSync(join(t.root, "env.json"), "utf8"));
  assert.equal(seen.ANTHROPIC_API_KEY, "sk-ant-test-key");
  for (const k of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_APPROVER_ID", "HC_URL_ALIVE", "GITHUB_TOKEN"]) assert.equal(k in seen, false, k);
});

test("timeout: the whole tree is killed, exit recorded as 124", async () => {
  const sp = fakeSpawn(); const killed = [];
  const t = mk({ spawnImpl: sp.impl, timeouts: { pipeline: 40 }, killTree: (pid) => { killed.push(pid); sp.calls[0].child.emit("exit", 1, null); } });
  const { pid } = t.runner.start("pipeline", { date: "2026-12-07", lang: "en" });
  await until(() => killed.length === 1);
  assert.deepEqual(killed, [pid]);
  await until(() => t.runner.status(pid).alive === false);
  assert.equal(t.runner.status(pid).exit, 124);
});

test("windows: taskkill /T /F with an argv array", () => {
  const calls = [];
  killTreeDefault(4321, { platform: "win32", spawnSyncImpl: (...a) => { calls.push(a); return {}; } });
  assert.deepEqual(calls[0].slice(0, 2), ["taskkill", ["/PID", "4321", "/T", "/F"]]);
});

test("render: exit 0 moves the mp4 into place whole (tmp, rename) and records its sha", async () => {
  const sp = fakeSpawn();
  const t = mk({ spawnImpl: sp.impl, minMp4Bytes: 4 });
  const cutDir = join(t.outRoot, "2026-12-07", "cut"); mkdirSync(cutDir, { recursive: true });
  const { pid } = t.runner.start("render", { date: "2026-12-07", cutDir, episodePath: join(cutDir, "episode.json") });
  const stage = renderStageDir(cutDir); mkdirSync(stage, { recursive: true });
  const bytes = Buffer.from("not really an mp4 but bytes");
  writeFileSync(join(stage, "arq-daily-ai-news-2026-12-07.mp4"), bytes);
  assert.equal(existsSync(join(cutDir, "arq-daily-ai-news-2026-12-07.mp4")), false, "nothing under the final name before the child exits");
  sp.calls[0].child.emit("exit", 0, null);
  await until(() => t.runner.status(pid).alive === false);
  assert.equal(t.runner.status(pid).exit, 0);
  assert.deepEqual(readFileSync(join(cutDir, "arq-daily-ai-news-2026-12-07.mp4")), bytes);
  assert.equal(readdirSync(cutDir).some((f) => f.endsWith(".tmp")), false);
  const rec = JSON.parse(readFileSync(join(t.root, "run", "2026-12-07-render.json"), "utf8"));
  assert.equal(rec.mp4_sha, sha(bytes));
});

test("render: exit 0 without a (big enough) mp4 is a failure (exit 1, nothing under the final name)", async () => {
  const sp = fakeSpawn();
  const t = mk({ spawnImpl: sp.impl });
  const cutDir = join(t.outRoot, "2026-12-07", "cut"); mkdirSync(cutDir, { recursive: true });
  const { pid } = t.runner.start("render", { date: "2026-12-07", cutDir, episodePath: "x" });
  sp.calls[0].child.emit("exit", 0, null);
  await until(() => t.runner.status(pid).alive === false);
  assert.equal(t.runner.status(pid).exit, 1);
  assert.equal(existsSync(join(cutDir, "arq-daily-ai-news-2026-12-07.mp4")), false);
});

test("restart recovery: a fresh runner finds a live child by pid, can kill it, and reads exit codes from the run record", async () => {
  const a = mk({ commands: { pipeline: () => ({ file: process.execPath, argv: ["-e", "setInterval(()=>{},1000)"], cwd: process.cwd() }) } });
  const { pid } = a.runner.start("pipeline", { date: "2026-12-07", lang: "en" });
  const b = createRunner({ repoRoot: a.repoRoot, root: a.root, outRoot: a.outRoot, dataDir: a.dataDir, srcEnv: SRC }); // = gate restarted
  assert.deepEqual(b.status(pid), { alive: true, exit: null });
  b.kill(pid);
  await a.runner.idle();
  assert.equal(b.status(pid).alive, false);
  assert.notEqual(b.status(pid).exit, null, "the record carries the exit code");
  // dead child, no record at all (gate crashed first): dead, exit unknown
  rmSync(join(a.root, "run"), { recursive: true });
  assert.deepEqual(b.status(pid), { alive: false, exit: null });
});

test("a child that exits 3 is reported with exit 3", async () => {
  const t = mk({ commands: { pipeline: () => ({ file: process.execPath, argv: ["-e", "process.exit(3)"], cwd: process.cwd() }) } });
  const { pid } = t.runner.start("pipeline", { date: "2026-12-07", lang: "en" });
  await t.runner.idle();
  assert.deepEqual(t.runner.status(pid), { alive: false, exit: 3 });
});

test("windows: a real process tree (child + grandchild) dies with kill()", { skip: process.platform !== "win32" }, async () => {
  const t = mk({});
  const gpFile = join(t.root, "gp.pid");
  const parent = `const {spawn}=require("child_process");const g=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});require("fs").writeFileSync(${JSON.stringify(gpFile)},String(g.pid));setInterval(()=>{},1000)`;
  const r = createRunner({ repoRoot: t.repoRoot, root: t.root, outRoot: t.outRoot, dataDir: t.dataDir, commands: { pipeline: () => ({ file: process.execPath, argv: ["-e", parent], cwd: process.cwd() }) } });
  const { pid } = r.start("pipeline", { date: "2026-12-07", lang: "en" });
  await until(() => existsSync(gpFile) && readFileSync(gpFile, "utf8").length > 0);
  const gp = Number(readFileSync(gpFile, "utf8"));
  assert.equal(aliveDefault(gp), true);
  r.kill(pid);
  await r.idle();
  await until(() => !aliveDefault(gp));
  assert.equal(aliveDefault(pid), false);
});
