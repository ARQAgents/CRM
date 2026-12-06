#!/usr/bin/env node
import { parseArgs } from "node:util";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { loadEnvFile } from "../src/gate/env.mjs";
import { createTg, whoami } from "../src/gate/tg.mjs";
import { verifyLog, approvalsPath } from "../src/gate/approvals.mjs";
import { ROOT } from "../src/config.mjs";

const USAGE = `usage: gate <whoami|verify-log> [flags]
  whoami                     send any message to the bot; prints your numeric Telegram id for TELEGRAM_APPROVER_ID
  verify-log <YYYY-MM-DD>    check the approver log hash chain for that date
flags: --root <dir>  gate data root (default D:\Server\news-gate; holds .env, approvals/, gate/)
       --channel <name>  default from config/gate.json`;

const { values: v, positionals: [cmd, arg] } = parseArgs({ allowPositionals: true, options: { root: { type: "string", default: "D:\Server\news-gate" }, channel: { type: "string" } } });
const root = resolve(v.root);
const cfg = JSON.parse(readFileSync(join(ROOT, "config", "gate.json"), "utf8"));

if (cmd === "whoami") {
  const tg = createTg({ token: loadEnvFile(join(root, ".env")).TELEGRAM_BOT_TOKEN });
  process.stderr.write("Waiting up to 5 minutes. Send any message to the bot now...\n");
  const w = await whoami(tg);
  if (!w) { process.stderr.write("No message received.\n"); process.exit(1); }
  process.stdout.write(`TELEGRAM_APPROVER_ID=${w.id}   (${w.name}${w.username ? ` @${w.username}` : ""}, ${w.chat_type} chat)\n`);
} else if (cmd === "verify-log" && /^\d{4}-\d{2}-\d{2}$/.test(arg ?? "")) {
  const r = verifyLog(approvalsPath(root, v.channel ?? cfg.channel, arg));
  process.stdout.write(r.ok ? `OK ${r.lines} lines, head ${r.head}\n` : `BROKEN at line ${r.line}: ${r.reason}\n`);
  process.exit(r.ok ? 0 : 1);
} else {
  process.stderr.write(`${USAGE}\n`);
  process.exit(1);
}
