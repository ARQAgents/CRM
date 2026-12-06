import { readFileSync, mkdirSync, appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadEnvFile } from "./env.mjs";
import { assertReviewWindow, manilaDate, manilaParts } from "./time.mjs";
import { acquireLock, lockPath } from "./state.mjs";
import { createTg, createPoller } from "./tg.mjs";
import { createPoster } from "./poster.mjs";
import { createDryRunPoster } from "./poster-dry.mjs";
import { createRunner } from "./runner.mjs";
import { createPreflight } from "./preflight.mjs";
import { createHc, pingsFor } from "./hc.mjs";
import { buildSummary } from "./summary.mjs";
import { runPurge } from "./purge.mjs";
import { createGate } from "./gate.mjs";
import { redactErr } from "./text.mjs";
import { loadConfig, ROOT } from "../config.mjs";

const MIN = 60e3;
const ALIVE_EVERY = 5 * MIN;
const STALL_AFTER = 3 * MIN; // a long-poll lasts 25 s: no successful poll for this long means Telegram is unreachable

export const loadGateConfig = (repoRoot = ROOT) => JSON.parse(readFileSync(join(repoRoot, "config", "gate.json"), "utf8"));

// Everything that must hold before the gate touches anything. Throws one readable Error.
export function assertConfig(cfg, { dryRunDay = false } = {}) {
  if (!["en", "taglish"].includes(cfg.lang)) throw new Error(`config lang must be en or taglish, got ${JSON.stringify(cfg.lang)}`);
  if (!/^[a-z0-9-]+$/.test(String(cfg.channel))) throw new Error("config channel must be lowercase letters, digits and dashes");
  if (!(cfg.tick_sec >= 5)) throw new Error("config tick_sec must be at least 5");
  if (cfg.render?.measured !== true && !dryRunDay) throw new Error("render.measured is false in config/gate.json: time 5 renders on the G7, write the p95 into render.p95_min and set measured true (or start with --dry-run-day)");
  assertReviewWindow(cfg); // throws when the human review window is under min_review_window_min
  if (!dryRunDay && !(typeof cfg.poster?.page_id === "string" && cfg.poster.page_id)) throw new Error("config poster.page_id is not set: the live gate will not post without the Page id");
}

export function checkEnv(env, where = ".env") {
  const miss = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_APPROVER_ID", "ANTHROPIC_API_KEY"].filter((k) => !env[k]);
  if (miss.length) throw new Error(`${where} is missing ${miss.join(", ")}`);
  if (!/^\d+$/.test(env.TELEGRAM_APPROVER_ID)) throw new Error("TELEGRAM_APPROVER_ID must be the numeric Telegram user id (run: gate whoami)");
  return env;
}
export const readEnv = (root, { ceiling = null } = {}) => checkEnv(loadEnvFile(join(root, ".env"), { ceiling }), join(root, ".env")); // loadEnvFile throws if .env sits inside a git checkout

// The daemon: validates, takes the lock, wires the gate to its real parts, runs the 30 s tick and the Telegram long-poll until stop().
// Everything outside the config/env/lock step is injectable so tests run it on fakes: clock, tgBaseUrl, runner, fetchImpl, tickMs.
export async function startDaemon({
  root: rootArg, dryRunDay = false, cfg = null, repoRoot = ROOT, clock = Date.now, tickMs = null, tgBaseUrl, runner = null, fetchImpl = globalThis.fetch,
  out = process.stdout, envCeiling = null, statfs, envOverride = null,
} = {}) {
  const root = resolve(rootArg);
  const env = envOverride ? checkEnv(envOverride, "env") : readEnv(root, { ceiling: envCeiling });
  cfg = cfg ?? loadGateConfig(repoRoot);
  assertConfig(cfg, { dryRunDay });

  const secrets = Object.entries(env).filter(([k, v]) => v.length >= 8 && /TOKEN|KEY|HC_URL/.test(k)).map(([, v]) => v);
  const scrub = (line) => secrets.reduce((s, v) => s.split(v).join("[secret]"), line);
  const log = (e) => { try { out.write(`${scrub(JSON.stringify({ ts: new Date(clock()).toISOString(), ...e }))}\n`); } catch { /* a closed stdout must not stop the gate */ } };

  const release = acquireLock(lockPath(root)); // throws "gate already running (pid N)"
  let stopped = false, lastPollOk = Date.now(), lastAlive = 0; // liveness is real elapsed time, not the schedule clock
  try {
    const outRoot = join(root, "out"), dataDir = join(root, "data");
    mkdirSync(outRoot, { recursive: true }); mkdirSync(dataDir, { recursive: true });
    const { llm, templates } = loadConfig({ env: {} });
    const tg = createTg({ token: env.TELEGRAM_BOT_TOKEN, ...(tgBaseUrl ? { baseUrl: tgBaseUrl } : {}) });
    const realPoster = createPoster({ baseUrl: cfg.poster.base_url, fetchImpl });
    const poster = dryRunDay ? createDryRunPoster({ real: realPoster, dir: join(root, "dryrun"), log }) : realPoster;
    const hc = createHc({ env, fetchImpl, log });
    runner = runner ?? createRunner({
      repoRoot, root, outRoot, dataDir, log, secrets: { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY, KOKORO_CACHE: env.KOKORO_CACHE },
      timeouts: { pipeline: (cfg.pipeline.timeout_min + 1) * MIN, render: (cfg.render.p95_min + cfg.render.safety_min) * MIN },
    });
    const pre = createPreflight({ cfg, poster, tg, outRoot, dataDir, env, llm, dryRunDay, clock, ...(statfs ? { statfs } : {}) });
    const sendAlert = (text) => tg.send(Number(env.TELEGRAM_APPROVER_ID), `ALERT: ${text}`).catch((e) => { hc.ping("ALIVE", { ok: false, msg: `telegram alert undelivered: ${text}` }); log({ evt: "alert_failed", msg: redactErr(e.message) }); });

    const preflight = async (a) => {
      const r = await pre(a);
      log({ evt: "preflight", ok: r.ok, checks: r.checks });
      for (const w of r.warnings) await sendAlert(`preflight warning: ${w}`);
      if (r.ok) await hc.ping("PREFLIGHT", { msg: r.warnings.length ? `ok with warnings: ${r.warnings.join("; ")}` : "ok" });
      return { ok: r.ok, detail: r.detail };
    };
    const onPhase = async (day) => { for (const p of pingsFor(day, { dryRun: dryRunDay })) await hc.ping(p.name, p); };
    const gate = createGate({
      cfg, root, outRoot, dataDir, approverId: env.TELEGRAM_APPROVER_ID, tg, poster, runner, preflight, clock, templates, log, dryRun: dryRunDay, onPhase,
      alertFallback: (text) => hc.ping("ALIVE", { ok: false, msg: `telegram alert undelivered: ${text}` }),
      summary: (day) => buildSummary(day, { spendPath: join(dataDir, "llm-spend.json"), llm, dryRun: dryRunDay }),
    });

    // Telegram long-poll. An update that arrives while we are stopping is not handled and its offset is not saved: it replays on the next start.
    const tgPoll = { ...tg, getUpdates: async (a) => { const r = await tg.getUpdates(a); lastPollOk = Date.now(); return r; } };
    const poller = createPoller({
      tg: tgPoll, offsetPath: join(root, "gate", "tg-offset.json"),
      onUpdate: async (u) => { if (stopped) throw new Error("stopping"); await gate.onUpdate(u); },
      onError: (e) => { if (!stopped) log({ evt: "poll_error", msg: redactErr(e.message) }); },
    });
    const pollDone = poller.run();

    // Monthly retention pass. Dry run unless config retention.apply is true; runs in the quiet hours only.
    const purgeMaybe = () => {
      const p = manilaParts(clock());
      const marker = join(root, "gate", `purge-${p.date.slice(0, 7)}.done`);
      if (p.hhmm < "03:00" || p.hhmm >= "04:30" || existsSync(marker)) return;
      const apply = cfg.retention?.apply === true;
      const file = join(root, "logs", `purge-${p.date.slice(0, 7)}.jsonl`);
      mkdirSync(join(root, "logs"), { recursive: true });
      const r = runPurge({ apply, now: clock(), root, outRoot, channel: cfg.channel, retention: cfg.retention, uploadsDir: cfg.retention?.poster_uploads_dir ?? null, allowedRoots: [root, outRoot, ...(cfg.retention?.poster_uploads_dir ? [cfg.retention.poster_uploads_dir] : [])], log: (e) => appendFileSync(file, `${JSON.stringify({ ts: new Date(clock()).toISOString(), ...e })}\n`) });
      writeFileSync(marker, new Date(clock()).toISOString());
      log(r.summary);
    };

    const every = tickMs ?? cfg.tick_sec * 1000;
    let wake = () => {}, timer = null;
    const loop = (async () => {
      while (!stopped) {
        try {
          await gate.tick();
          purgeMaybe();
          const now = Date.now();
          if (now - lastAlive >= ALIVE_EVERY) {
            lastAlive = now;
            if (now - lastPollOk > STALL_AFTER) await hc.ping("ALIVE", { ok: false, msg: "telegram polling stalled" });
            else await hc.ping("ALIVE", { msg: "ok" });
          }
        } catch (e) { log({ evt: "tick_error", msg: redactErr(e.message) }); }
        if (!stopped) await new Promise((r) => { wake = r; timer = setTimeout(r, every); });
      }
    })();

    log({ evt: "started", pid: process.pid, dry_run_day: dryRunDay, lang: cfg.lang, channel: cfg.channel, hc: hc.configured });
    let stopping = null;
    const stop = () => stopping ??= (async () => {
      stopped = true; clearTimeout(timer); wake(); poller.stop();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 20e3).unref())]); // let the action in flight finish; state is saved at every step
      await Promise.race([gate.drain(), new Promise((r) => setTimeout(r, 10e3).unref())]);
      release();
      log({ evt: "stopped" });
    })();
    return { gate, stop, poller, pollDone, loop, runner, paths: { root, outRoot, dataDir } };
  } catch (e) { release(); throw e; }
}
