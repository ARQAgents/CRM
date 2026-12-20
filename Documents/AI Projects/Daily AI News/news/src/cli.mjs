import { parseArgs } from "node:util";
import { join, resolve } from "node:path";
import { ExitError, EXIT } from "./exit-codes.mjs";
import { loadConfig, ROOT } from "./config.mjs";
import { createLog } from "./log.mjs";
import { gather } from "./gather.mjs";
import { readDraftConfig, tryDraft } from "./draft-import.mjs";
import { writeStage, guardRerun } from "./write.mjs";
import { createClient } from "./llm/ollama.mjs";
import { createAnthropicClient } from "./llm/anthropic.mjs";
import { createSpend } from "./spend.mjs";
import { fixtureNet } from "./fixture-fetch.mjs";
import { realNet } from "./net.mjs";
import { markDate } from "./ledger.mjs";

const realDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const USAGE =`usage: news <gather|write|run|ledger|spend> [flags]
  gather | write | run        run one stage or both
  ledger mark <date> <published|rejected>
  spend                      print total LLM spend vs the cap
flags: --date YYYY-MM-DD  --lang taglish|en  --n 4 (6 = 5 stories + the model-release slot)  --dry-run  --force  --now <iso>
       --from-fixtures  --profile acer|g7  --provider anthropic|ollama  --factcheck (P2, not implemented)
exit:  0 ok, 1 bug/refused, 2 <3 stories, 3 feeds below minimum, 4 LLM unavailable, 5 spend cap reached`;

const OPTIONS = {
  date: { type: "string" }, lang: { type: "string", default: "taglish" }, n: { type: "string", default: "4" },
  "dry-run": { type: "boolean", default: false }, force: { type: "boolean", default: false }, "force-published": { type: "boolean", default: false }, now: { type: "string" },
  "from-fixtures": { type: "boolean", default: false }, "fixtures-dir": { type: "string" }, profile: { type: "string", default: "acer" }, provider: { type: "string" },
  "out-dir": { type: "string" }, "data-dir": { type: "string" }, factcheck: { type: "boolean", default: false },
};

// Returns the process exit code. Never calls process.exit, so tests can run it in-process.
export async function main(argv, { env = process.env, net = realNet, quiet = false, sdk = null } = {}) {
  const log = createLog({ quiet });
  let spend = null;
  try {
    const { values: v, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
    const [cmd, ...rest] = positionals;
    const dataDir = resolve(v["data-dir"] ?? join(ROOT, "data"));
    const ledger = join(dataDir, "ledger.jsonl");

    if (cmd === "ledger") {
      const [sub, date, state] = rest;
      if (sub !== "mark" || !realDate(date ?? "") || !state) throw new ExitError(EXIT.BUG, USAGE);
      const n = markDate(ledger, date, state);
      if (!n) throw new ExitError(EXIT.BUG, `no rows for ${date} can be marked ${state}`);
      log.info(`ledger: ${n} row(s) for ${date} marked ${state}`);
      return EXIT.OK;
    }
    const mkSpend = (cfg, date, runId) => { const a = cfg.llm.anthropic; return createSpend({ path: join(dataDir, "llm-spend.json"), capUsd: a.cap_php / a.php_per_usd, runCapUsd: a.run_cap_usd, phpPerUsd: a.php_per_usd, date, runId, capPeriod: a.cap_period }); };
    if (cmd === "spend") {
      process.stdout.write(`${mkSpend(loadConfig({ env }), "", "none").format()}\n`);
      return EXIT.OK;
    }
    if (!["gather", "write", "run"].includes(cmd)) throw new ExitError(EXIT.BUG, USAGE);

    const now = v.now ? Date.parse(v.now) : Date.now();
    if (Number.isNaN(now)) throw new ExitError(EXIT.BUG, `bad --now "${v.now}"`);
    const date = v.date ?? new Date(now + 8 * 3600e3).toISOString().slice(0, 10); // Manila calendar date
    if (!realDate(date)) throw new ExitError(EXIT.BUG, `bad --date "${date}"`);
    const n = Number(v.n);
    if (!Number.isInteger(n) || n < 3 || n > 6) throw new ExitError(EXIT.BUG, "--n must be 3 to 6");
    if (!["taglish", "en"].includes(v.lang)) throw new ExitError(EXIT.BUG, `--lang must be taglish or en`);
    if (v.factcheck) log.warn("--factcheck is a P2 stub: not implemented, ignoring");

    const fixturesDir = v["from-fixtures"] ? resolve(v["fixtures-dir"] ?? join(ROOT, "test", "fixtures")) : null;
    const cfg = loadConfig({ env, profile: v.profile, fixturesDir, provider: v.provider });
    const args = { date, now, lang: v.lang, n, dryRun: v["dry-run"], force: v.force, forcePublished: v["force-published"] };
    const outBase = resolve(v["out-dir"] ?? join(ROOT, "out"));
    const paths = { outDir: join(outBase, date + (args.dryRun ? "-dry" : "")), ledger, pageDates: join(dataDir, "page-dates.json"), releaseBacklog: join(dataDir, "release-backlog.json") };
    const netImpl = fixturesDir ? fixtureNet(fixturesDir) : net;
    guardRerun({ args, paths, log }); // refuse a finished date before anything is written

    let llm = null;
    if (cmd !== "gather") {
      if (cfg.llm.provider === "anthropic") {
        spend = mkSpend(cfg, date, `${date}-pending`);
        llm = createAnthropicClient({ cfg: cfg.llm, env, spend, sdk }); // exit 4 if the key is missing
        log.info(`LLM ready: ${llm.model} (spend cap PHP ${cfg.llm.anthropic.cap_php})`);
      } else {
        llm = createClient(cfg.llm);
        await llm.preflight(); // exit 4 before any work
        log.info(`LLM ready: ${cfg.llm.model} @ ${cfg.llm.host}`);
      }
    }
    const draftCfg = cmd === "run" && llm?.kind === "anthropic" ? readDraftConfig(dataDir, log) : null;
    if (draftCfg) {
      const r = await tryDraft({ cfg, args, log, paths, llm, net: netImpl, draftCfg, fixturesDir });
      if (r.used) {
        log.info(`episode (from draft): ${r.episode.stories.length} stories, ${r.meta.words.total} words -> ${paths.outDir}`);
        log.info(spend.format());
        return EXIT.OK;
      }
      log.warn(`draft not used (${r.reason}); running the normal pipeline`);
    }
    if (cmd !== "write") {
      const r = await gather({ cfg, args, net: netImpl, log, paths, fixturesDir });
      log.info(`gather: ${r.gather.shortlist.length} shortlist + ${r.gather.reserves.length} reserves -> ${paths.outDir}`);
    }
    if (cmd !== "gather") {
      const r = await writeStage({ cfg, args, log, paths, llm });
      log.info(`episode: ${r.episode.stories.length} stories, ${r.meta.words.total} words -> ${paths.outDir}`);
    }
    if (spend) log.info(spend.format());
    return EXIT.OK;
  } catch (e) {
    if (e instanceof ExitError) { process.stderr.write(`${e.message}\n`); if (spend) { try { process.stderr.write(`${spend.format()}\n`); } catch { /* ledger unreadable: already reported above */ } } return e.code; }
    process.stderr.write(`${e.stack ?? e}\n`);
    return EXIT.BUG;
  }
}
