import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, openSync, closeSync, writeSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { renameRetry } from "./state.mjs";
import { RUN_MARKER } from "./renderinfo.mjs";

// Real child processes for the two long jobs: the pipeline (Haiku) and the render (Kokoro + HyperFrames).
// argv arrays, never a shell. Each child gets an env ALLOWLIST: the gate's own environment (Telegram token, healthcheck URLs) never reaches it.
// Interface used by the gate: start(kind, args) -> {pid} | status(pid) -> {alive, exit} | kill(pid).
// Every child has a run record (run/<date>-<kind>.json) so a restarted gate can tell "still running", "finished with exit N" and "died".

const BASE_ENV = ["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES", "ALLUSERSPROFILE", "USERNAME", "COMPUTERNAME", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "LANG"];

// Only allowlisted names, matched case-insensitively (Windows), plus the explicit extras for that kind of child.
export function childEnv(extra = {}, src = process.env) {
  const ok = new Set(BASE_ENV);
  const out = {};
  for (const k of Object.keys(src)) if (ok.has(k.toUpperCase()) && src[k] != null) out[k] = src[k];
  for (const [k, v] of Object.entries(extra)) if (v) out[k] = v;
  return out;
}

// Windows: child.kill() leaves Chromium and ffmpeg behind, so the whole tree goes (taskkill /T /F).
export function killTreeDefault(pid, { platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  if (platform === "win32") { spawnSyncImpl("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 15e3, stdio: "ignore" }); return; }
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
}

// A pid we did not start (after a restart) only counts as alive if a node process holds it: Windows reuses pids.
export function aliveDefault(pid, { platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  try { process.kill(pid, 0); } catch (e) { if (e.code !== "EPERM") return false; }
  if (platform !== "win32") return true;
  const r = spawnSyncImpl("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 15e3 });
  return r.error || r.status !== 0 ? true : /^"node\.exe"/i.test(String(r.stdout).trim());
}

const sha256File = (p) => new Promise((res, rej) => { const h = createHash("sha256"); createReadStream(p).on("data", (c) => h.update(c)).on("end", () => res(h.digest("hex"))).on("error", rej); });
const writeJson = (p, o) => { mkdirSync(dirname(p), { recursive: true }); const t = `${p}.tmp`; writeFileSync(t, JSON.stringify(o)); renameRetry(t, p); };
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

// Staging dir for the render, inside cut/: video/build.mjs writes a whole project (and a meta.json) into its outDir, which must not be cut/ itself.
export const renderStageDir = (cutDir) => join(cutDir, "render");

export function createRunner({
  repoRoot, root, outRoot, dataDir, secrets = {}, timeouts = {}, minMp4Bytes = 100e3,
  commands = null, spawnImpl = spawn, killTree = killTreeDefault, isAlive = aliveDefault, execPath = process.execPath, srcEnv = process.env, log = () => {},
}) {
  const runDir = join(root, "run"), logDir = join(root, "logs");
  const jobs = new Map(); // pid -> {kind, record, done, child}
  const defaults = {
    pipeline: ({ date, lang, n }) => ({
      file: execPath, cwd: repoRoot, env: childEnv({ ANTHROPIC_API_KEY: secrets.ANTHROPIC_API_KEY }, srcEnv),
      argv: [join(repoRoot, "bin", "news.mjs"), "run", "--lang", lang, ...(n ? ["--n", String(n)] : []), "--date", date, "--provider", "anthropic", "--data-dir", dataDir, "--out-dir", outRoot],
    }),
    render: ({ cutDir, episodePath }) => ({
      file: execPath, cwd: join(repoRoot, "..", "video"), env: childEnv({ KOKORO_CACHE: secrets.KOKORO_CACHE }, srcEnv),
      argv: [join(repoRoot, "..", "video", "build.mjs"), episodePath, renderStageDir(cutDir), "--render"],
    }),
  };
  const cmdFor = (kind, args) => {
    const c = (commands?.[kind] ?? defaults[kind])?.(args);
    if (!c) throw new Error(`unknown job kind ${kind}`);
    return { ...c, env: c.env ?? childEnv({}, srcEnv) };
  };
  const recPath = (date, kind) => join(runDir, `${date}-${kind}.json`);

  // After a clean render exit: the mp4 appears under its final name only whole (tmp, rename), and its sha is checked across the move.
  async function adoptMp4(args) {
    const name = `arq-daily-ai-news-${args.date}.mp4`;
    const staged = join(renderStageDir(args.cutDir), name), final = join(args.cutDir, name), tmp = `${final}.tmp`;
    if (!existsSync(staged) || statSync(staged).size < minMp4Bytes) throw new Error(`render exited 0 but ${name} is missing or too small`);
    const before = await sha256File(staged);
    rmSync(tmp, { force: true }); rmSync(final, { force: true });
    renameRetry(staged, tmp);
    renameRetry(tmp, final);
    if ((await sha256File(final)) !== before) { rmSync(final, { force: true }); throw new Error("mp4 sha changed while moving it into place"); }
    return before;
  }

  function finish(job, exit, extra = {}) {
    job.record = { ...job.record, exit, ended_at: Date.now(), ...extra };
    try { writeJson(recPath(job.record.date, job.kind), job.record); } catch (e) { log({ evt: "run_record_failed", msg: e.message }); }
    job.done = true;
    clearTimeout(job.timer);
  }

  return {
    start(kind, args) {
      const c = cmdFor(kind, args);
      mkdirSync(logDir, { recursive: true }); mkdirSync(runDir, { recursive: true });
      if (kind === "render") rmSync(renderStageDir(args.cutDir), { recursive: true, force: true });
      const fd = openSync(join(logDir, `${kind}-${args.date}.log`), "a");
      if (kind === "render") writeSync(fd, `\n${RUN_MARKER} ${new Date().toISOString()}\n`); // so the failure line quoted later is from THIS run
      let child;
      try { child = spawnImpl(c.file, c.argv, { cwd: c.cwd, env: c.env, stdio: ["ignore", fd, fd], windowsHide: true, shell: false }); } finally { closeSync(fd); }
      const pid = child.pid;
      if (!pid) throw new Error(`${kind} child did not start`);
      const job = { kind, child, done: false, timer: null, record: { kind, date: args.date, pid, started_at: Date.now(), exit: null } };
      jobs.set(pid, job);
      writeJson(recPath(args.date, kind), job.record);
      const ms = timeouts[kind];
      if (ms) job.timer = setTimeout(() => { if (!job.done) { log({ evt: "child_timeout", kind, pid }); job.timedOut = true; killTree(pid); } }, ms);
      job.timer?.unref?.();
      child.on("error", (e) => { log({ evt: "child_error", kind, pid, msg: e.message }); if (!job.done) finish(job, 1); });
      child.on("exit", async (code, signal) => {
        if (job.done) return;
        const exit = job.timedOut ? 124 : code ?? (signal ? 137 : 1);
        if (exit === 0 && kind === "render") {
          try { finish(job, 0, { mp4_sha: await adoptMp4(args) }); } catch (e) { log({ evt: "render_adopt_failed", msg: e.message }); finish(job, 1); }
        } else finish(job, exit);
      });
      return { pid };
    },
    status(pid) {
      const job = jobs.get(pid);
      if (job) return { alive: !job.done, exit: job.done ? job.record.exit : null };
      // not ours any more (the gate restarted): the run record says how it ended, otherwise ask the OS
      const rec = existsSync(runDir) ? readdirSync(runDir).filter((f) => f.endsWith(".json")).map((f) => readJson(join(runDir, f))).find((r) => r?.pid === pid) : null;
      if (rec?.exit != null) return { alive: false, exit: rec.exit };
      return { alive: isAlive(pid), exit: null };
    },
    kill(pid) { killTree(pid); },
    // test hook: wait for every job started by this runner to finish
    async idle() { while ([...jobs.values()].some((j) => !j.done)) await new Promise((r) => setTimeout(r, 20)); },
  };
}
