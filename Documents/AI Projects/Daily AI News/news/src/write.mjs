import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";
import { extractMessages, writeMessages } from "./llm/prompts.mjs";
import { EXTRACT_SCHEMA, WRITE_SCHEMA, normalizeExtract } from "./llm/schemas.mjs";
import { LlmError } from "./llm/ollama.mjs";
import { buildContext, verifyStory, feedback, checkQuote, figureFromQuote } from "./verify.mjs";
import { pickEpisode } from "./select.mjs";
import { assemble } from "./assemble.mjs";
import { readLedger, appendRows, dropDrafted, hasEpisodeRows } from "./ledger.mjs";
import { ExitError, EXIT } from "./exit-codes.mjs";
import { writeJson } from "./gather.mjs";

const clean = (s) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : s);
const FIXED_NON_STORY_WORDS = 60;

// One story: extract -> verify claims -> write -> verify script (1 regenerate). Returns {ok, story} or {ok:false, reason}.
async function processStory(c, { llm, cfg, args, log, bandTarget }) {
  const title = c.primary.title, outlet = c.primary.outlet, window = c.window_text;
  const t = cfg.llm.temperature;
  let ex;
  try {
    const m = extractMessages({ title, outlet, date: c.primary.published.slice(0, 10), window });
    ex = normalizeExtract(await llm.chatJson({ ...m, schema: EXTRACT_SCHEMA, temperature: t.extract }));
  } catch (e) { if (e instanceof LlmError) return { ok: false, reason: `llm_${e.kind}` }; throw e; }

  const rejected = [], kept = [], keptIdx = new Map();
  ex.claims.forEach((cl, i) => {
    const why = checkQuote(cl.quote, { window, title });
    if (why || kept.some((k) => k.quote === cl.quote)) rejected.push({ quote: cl.quote.slice(0, 80), reason: why ?? "duplicate" });
    else { keptIdx.set(i + 1, kept.length); kept.push(cl); }
  });
  if (kept.length < 2) return { ok: false, reason: "few_verified_claims", detail: { rejected } };

  const ctx = buildContext({ window, title, outlet }, cfg.stoplist);
  const lo = Math.round(bandTarget * 0.88), hi = Math.round(bandTarget * 1.12);
  const failures = [];
  let notes = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    let out;
    try {
      const m = writeMessages({ outlet, region: c.region, lang: args.lang, band: { lo, hi, target: bandTarget }, quotes: kept.map((k) => k.quote), notes });
      out = await llm.chatJson({ ...m, schema: WRITE_SCHEMA, temperature: t.write });
    } catch (e) { if (e instanceof LlmError) return { ok: false, reason: `llm_${e.kind}` }; throw e; }
    const s = { tag: clean(out?.tag), headline: clean(out?.headline), script: clean(out?.script), why: clean(out?.why) };
    const { hard, soft } = verifyStory(s, ctx, { target: bandTarget });
    if (!hard.length && (!soft.length || attempt === 2)) {
      if (soft.length) log.warn(`story ${c.id}: accepted outside word band (${soft[0].token})`);
      const figQuote = ex.figure_claim != null && keptIdx.has(ex.figure_claim) ? kept[keptIdx.get(ex.figure_claim)].quote : null;
      const figure = figQuote ? figureFromQuote(figQuote) : null;
      const others = [...new Set(c.members.filter((m) => m.tier < 3 && m.outlet !== outlet).map((m) => m.outlet))];
      return { ok: true, story: { id: c.id, region: c.region, ...s, ...(figure ? { figure } : {}), sources: [outlet, ...others].slice(0, 2), actionable: ex.actionable, claims: kept.map((k) => k.quote), regenerated: attempt === 2 } };
    }
    failures.push({ attempt, violations: [...hard, ...soft] });
    notes = feedback([...hard, ...soft]);
  }
  return { ok: false, reason: "verify_failed", detail: { failures } };
}

const atomic = (path, data) => { const tmp = `${path}.tmp`; writeFileSync(tmp, data); renameSync(tmp, path); };

export async function writeStage({ cfg, args, log, paths, llm }) {
  const t0 = Date.now();
  const g = JSON.parse(readFileSync(join(paths.outDir, "gather.json"), "utf8"));
  const date = g.date;
  const ledgerRows = readLedger(paths.ledger, log);
  if (!args.dryRun && !args.force && (hasEpisodeRows(ledgerRows, date) || existsSync(join(paths.outDir, "episode.json")))) {
    throw new ExitError(EXIT.BUG, `an episode for ${date} already exists; use --force to replace it`);
  }

  const pool = [...g.shortlist, ...g.reserves];
  const byId = new Map(pool.map((c) => [c.id, c]));
  const bandTarget = Math.round((450 - FIXED_NON_STORY_WORDS) / args.n);
  const results = new Map();
  let sel, llmFails = 0;
  for (;;) {
    const live = pool.filter((c) => results.get(c.id)?.ok !== false).map((c) => ({ ...c, actionable: results.get(c.id)?.story?.actionable ?? c.actionable }));
    sel = pickEpisode(live, args.n);
    const todo = sel.picks.filter((c) => !results.has(c.id));
    if (!todo.length) break;
    for (const c of todo) {
      log.info(`writing: [${c.region}] ${c.primary.title}`);
      const r = await processStory(byId.get(c.id), { llm, cfg, args, log, bandTarget });
      results.set(c.id, r);
      if (!r.ok) log.warn(`dropped ${c.id} (${r.reason}): ${c.primary.title}`);
      llmFails = !r.ok && /^llm_(http|timeout)$/.test(r.reason) ? llmFails + 1 : 0;
      if (llmFails >= 3) throw new ExitError(EXIT.LLM_UNAVAILABLE, "LLM stopped responding (3 consecutive failures)");
    }
  }

  const drops = [...results].filter(([, r]) => !r.ok).map(([id, r]) => ({ id, title: byId.get(id).primary.title, reason: r.reason, ...r.detail }));
  const stories = sel.picks.map((c) => results.get(c.id).story);
  const writeLog = { model: llm.model, n_target: args.n, band_target_words: bandTarget, picked: stories.length, ph_gap: sel.ph_gap, no_actionable: sel.no_actionable, verify_failures: drops.filter((d) => d.reason === "verify_failed").length, drops, ms: Date.now() - t0 };
  const mergeRunLog = (extra) => {
    const p = join(paths.outDir, "run.log.json");
    const cur = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
    writeJson(p, { ...cur, write: { ...writeLog, ...extra }, warnings: [...(cur.warnings ?? []), ...log.warnings.filter((w) => !(cur.warnings ?? []).includes(w))] });
  };

  if (stories.length < 3) {
    mergeRunLog({ result: "too_few_stories" });
    throw new ExitError(EXIT.TOO_FEW_STORIES, `only ${stories.length} verified stories (need 3); no episode written`);
  }

  const { episode, caption, words, warnings } = assemble({ date, lang: args.lang, stories, templates: cfg.templates });
  const meta = {
    run_id: g.run_id, date, lang: args.lang, model: llm.model, ph_gap: sel.ph_gap, words, warnings,
    stories: stories.map((s) => {
      const c = byId.get(s.id);
      return { id: s.id, region: s.region, outlet: c.primary.outlet, url: c.primary.url, source_urls: c.members.map((m) => m.url), claims: s.claims, regenerated: s.regenerated, text_status: c.text_status, ledger_id: s.id };
    }),
  };
  atomic(join(paths.outDir, "caption.txt"), caption);
  atomic(join(paths.outDir, "episode.meta.json"), JSON.stringify(meta, null, 2));
  atomic(join(paths.outDir, "episode.json"), JSON.stringify(episode, null, 2));
  mergeRunLog({ result: "ok", warnings });

  // ledger LAST, only after the episode is on disk; dry runs never touch it
  if (!args.dryRun) {
    if (args.force) dropDrafted(paths.ledger, date, log);
    appendRows(paths.ledger, stories.map((s) => ({ id: s.id, date, state: "drafted", region: s.region, ...byId.get(s.id).ledger, run_id: g.run_id })));
  }
  return { episode, caption, meta, writeLog };
}
