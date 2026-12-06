#!/usr/bin/env node
import { parseArgs } from "node:util";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { loadEnvFile } from "../src/gate/env.mjs";
import { createTg, whoami } from "../src/gate/tg.mjs";
import { verifyLog, approvalsPath } from "../src/gate/approvals.mjs";
import { ROOT } from "../src/config.mjs";
import { startDaemon } from "../src/gate/daemon.mjs";
import { runPurge } from "../src/gate/purge.mjs";

// Windows paths are written with forward slashes: a backslash in a JS string is an escape (\S -> S, \n -> newline).
const DEFAULT_ROOT = "D:/Server/news-gate";
const USAGE = `usage: gate <run|whoami|verify-log|purge> [flags]
  run [--dry-run-day]        the daemon (PM2 starts this): preflight, pipeline, Telegram approval, render, poster. --dry-run-day = full flow, but nothing is ever uploaded or scheduled
  purge [--dry-run|--apply]  retention pass (docs/retention.md); lists what would be deleted unless --apply
  whoami                     message the bot from your private chat, then send back the code printed here; prints your numeric Telegram id for TELEGRAM_APPROVER_ID
  verify-log <YYYY-MM-DD>    check the approver log hash chain for that date
flags: --root <dir>  gate data root (default ${DEFAULT_ROOT}; holds .env, approvals/, gate/)
       --channel <name>  default from config/gate.json`;

const { values: v, positionals: [cmd, arg] } = parseArgs({ allowPositionals: true, options: { root: { type: "string", default: DEFAULT_ROOT }, channel: { type: "string" }, "dry-run-day": { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false }, apply: { type: "boolean", default: false } } });
const root = resolve(v.root);
const cfg = JSON.parse(readFileSync(join(ROOT, "config", "gate.json"), "utf8"));

if (cmd === "run") {
  let d;
  try { d = await startDaemon({ root, dryRunDay: v["dry-run-day"] }); } catch (e) { process.stderr.write(`news-gate: ${e.message}\n`); process.exit(1); }
  let bye = null;
  const shutdown = (why, code = 0) => { bye ??= d.stop().catch(() => {}).finally(() => { process.stderr.write(`news-gate: stopped (${why})\n`); process.exit(code); }); };
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(sig, () => shutdown(sig));
  process.on("message", (m) => { if (m === "shutdown") shutdown("pm2 shutdown message"); }); // PM2 on Windows sends no signals: shutdown_with_message
  process.on("uncaughtException", (e) => { process.stderr.write(`news-gate: uncaught ${e?.stack ?? e}\n`); shutdown("uncaughtException", 1); });
  process.on("unhandledRejection", (e) => { process.stderr.write(`news-gate: unhandled rejection ${e?.stack ?? e}\n`); shutdown("unhandledRejection", 1); });
} else if (cmd === "purge") {
  if (v.apply && v["dry-run"]) { process.stderr.write("--apply and --dry-run exclude each other\n"); process.exit(1); }
  const uploadsDir = cfg.retention?.poster_uploads_dir ?? null;
  const r = runPurge({ apply: v.apply, now: Date.now(), root, outRoot: join(root, "out"), channel: v.channel ?? cfg.channel, retention: cfg.retention, uploadsDir, allowedRoots: [root, ...(uploadsDir ? [uploadsDir] : [])], log: (e) => process.stdout.write(`${JSON.stringify(e)}\n`) });
  process.exit(r.errors.length ? 1 : 0);
} else if (cmd === "whoami") {
  const tg = createTg({ token: loadEnvFile(join(root, ".env")).TELEGRAM_BOT_TOKEN });
  process.stderr.write("Waiting up to 5 minutes. Send any message to the bot now, from your private chat...\n");
  let w;
  try { w = await whoami(tg, { onCode: (c) => process.stderr.write(`Now send this one-time code to the bot, in the same chat: ${c}\n`) }); } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(1); }
  if (!w) { process.stderr.write("No confirmed message received.\n"); process.exit(1); }
  process.stdout.write(`TELEGRAM_APPROVER_ID=${w.id}   (${w.name}${w.username ? ` @${w.username}` : ""}, ${w.chat_type} chat)\n`);
} else if (cmd === "verify-log" && /^\d{4}-\d{2}-\d{2}$/.test(arg ?? "")) {
  const r = verifyLog(approvalsPath(root, v.channel ?? cfg.channel, arg));
  process.stdout.write(r.ok ? `OK ${r.lines} lines, head ${r.head}\n` : `BROKEN at line ${r.line}: ${r.reason}\n`);
  process.exit(r.ok ? 0 : 1);
} else {
  process.stderr.write(`${USAGE}\n`);
  process.exit(1);
}
