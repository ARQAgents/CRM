import { readFileSync, writeFileSync, renameSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { extractMessages, writeMessages, repairWhyMessages } from "./llm/prompts.mjs";
import { EXTRACT_SCHEMA, WHY_SCHEMA, writeSchema, normalizeExtract, normalizeWrite } from "./llm/schemas.mjs";
import { LlmError } from "./llm/ollama.mjs";
import { buildContext, verifyStory, feedback, checkQuote, quotePieces, looseNorm, LIMITS, figureFromQuote, fixTag } from "./verify.mjs";
import { sanitize } from "./text.mjs";
import { banViolations } from "./bans.mjs";
import { pickEpisode, rankCmp } from "./select.mjs";
import { assemble, wordsFor } from "./assemble.mjs";
import { removeFromBacklog, compileRelease, modelKey, sameKey } from "./releases.mjs";
import { readLedger, commitEpisode, dropDrafted, hasEpisodeRows, hasPublishedRows } from "./ledger.mjs";
import { ExitError, EXIT } from "./exit-codes.mjs";
import { writeJson } from "./gather.mjs";
import { processStoryHaiku, acceptedSecond } from "./haiku.mjs";

const FIXED_NON_STORY_WORDS = 60;
// v6 format (Haiku, n >= 6): one lead of ~LEAD_WORDS and briefs of BRIEF_MIN-BRIEF_MAX words that fill the rest of the episode band.
const LEAD_WORDS = 200, BRIEF_MIN = 55, BRIEF_MAX = 70;
const MAX_LEAD_ATTEMPTS = 2; // cost guard: at most 2 stories are ever tried as the lead per run; after that no lead, everything else is written uniform
const LEAD_MIN_CHARS = 1500; // source text (both outlets) a lead needs; a thinner article cannot carry 200 sourced words

// Refuse BEFORE anything is written: a finished episode for this date needs --force (and --force-published if it was published).
export function guardRerun({ args, paths, log }) {
  if (args.dryRun) return;
  const rows = readLedger(paths.ledger, log);
  const exists = hasEpisodeRows(rows, args.date) || existsSync(join(paths.outDir, "episode.json"));
  if (exists && !args.force) throw new ExitError(EXIT.BUG, `an episode for ${args.date} already exists; use --force to replace it`);
  if (args.force && hasPublishedRows(rows, args.date) && !args.forcePublished) throw new ExitError(EXIT.BUG, `${args.date} has published stories; replacing it needs --force-published as well`);
}

// One story: extract -> verify claims -> write -> verify script (1 regenerate). Returns {ok, story} or {ok:false, reason}.
async function processStory(c, { llm, cfg, args, log, bandTarget }) {
  const title = sanitize(c.primary.title), outlet = sanitize(c.primary.outlet), window = c.window_text;
  const t = cfg.llm.temperature;
  let ex;
  try {
    const m = extractMessages({ title, outlet, date: c.primary.published.slice(0, 10), window });
    ex = normalizeExtract(await llm.chatJson({ ...m, schema: EXTRACT_SCHEMA, temperature: t.extract }));
  } catch (e) { if (e instanceof LlmError) return { ok: false, reason: `llm_${e.kind}`, detail: { error: e.message } }; throw e; }

  // A quote the model shortened with "..." becomes one claim per piece; every piece must be verbatim in the source.
  const rejected = [], kept = [], keptIdx = new Map();
  ex.claims.forEach((cl, i) => {
    const pieces = quotePieces(cl.quote);
    for (const quote of pieces.length ? pieces : [sanitize(cl.quote)]) {
      const why = checkQuote(quote, { window, title, outlet });
      if (why || kept.some((k) => k.quote === quote)) rejected.push({ quote: quote.slice(0, 80), reason: why ?? "duplicate" });
      else { keptIdx.set(i + 1, [...(keptIdx.get(i + 1) ?? []), kept.length]); kept.push({ quote, kind: cl.kind }); }
    }
  });
  if (kept.length < 2) return { ok: false, reason: "few_verified_claims", detail: { rejected } };

  const ctx = buildContext({ window, title, outlet, quotes: kept.map((k) => k.quote) }, cfg.stoplist);
  const lo = Math.round(bandTarget * 0.88), hi = Math.round(bandTarget * 1.12);
  const failures = [];
  const tags = cfg.templates.tags;
  const schema = writeSchema(tags);
  let notes = [], sawVerify = false;
  // One regenerate for a verification failure; word-count-only failures get two.
  for (let attempt = 1; ; attempt++) {
    let s, hard, soft;
    try {
      const m = writeMessages({ outlet, region: c.region, lang: args.lang, band: { lo, hi, target: bandTarget }, quotes: kept.map((k) => k.quote), tags, tagInfo: cfg.templates.tag_info, notes });
      const n = normalizeWrite(await llm.chatJson({ ...m, schema, temperature: t.write }));
      s = { tag: fixTag(sanitize(n.tag), `${title}. ${kept.map((k) => k.quote).join(" ")}`, cfg.templates.tag_info), headline: sanitize(n.headline), script: sanitize(n.script), why: sanitize(n.why) };
      ({ hard, soft } = verifyStory(s, ctx, { target: bandTarget, tags }));
      // only `why` too long: one cheap call that rewrites just `why`
      if (hard.length && hard.every((v) => v.field === "why" && v.type === "length")) {
        const r = await llm.chatJson({ ...repairWhyMessages({ why: s.why, lang: args.lang, max: LIMITS.why - 10 }), schema: WHY_SCHEMA, temperature: t.write });
        s = { ...s, why: sanitize(r?.why) };
        ({ hard, soft } = verifyStory(s, ctx, { target: bandTarget, tags }));
      }
    } catch (e) { if (e instanceof LlmError) return { ok: false, reason: `llm_${e.kind}`, detail: { error: e.message } }; throw e; }
    if (!hard.length && (!soft.length || attempt >= 2)) {
      if (soft.length) log.warn(`story ${c.id}: accepted outside word band (${soft[0].token})`);
      const figQuote = ex.figure_claim != null ? (keptIdx.get(ex.figure_claim) ?? []).map((i) => kept[i].quote).find((q) => figureFromQuote(q)) : null;
      const figure = figQuote ? figureFromQuote(figQuote) : null;
      if (ex.figure_claim != null && !figure) log.warn(`story ${c.id}: figure omitted (no clean label)`);
      const others = [...new Set(c.members.filter((m) => m.tier < 3 && m.outlet !== outlet).map((m) => m.outlet))];
      return { ok: true, story: { id: c.id, region: c.region, ...s, ...(figure ? { figure } : {}), sources: [outlet, ...others].slice(0, 2), actionable: ex.actionable, claims: kept.map((k) => k.quote), regenerated: attempt > 1 } };
    }
    const all = [...hard, ...soft];
    failures.push({ attempt, violations: all });
    if (all.some((v) => v.type !== "words")) sawVerify = true;
    if (attempt >= (sawVerify ? 2 : 3)) return { ok: false, reason: "verify_failed", detail: { failures } };
    notes = feedback(all, ctx, s);
  }
}

const stage = (path, data) => { const tmp = `${path}.tmp`; writeFileSync(tmp, data); return () => renameSync(tmp, path); };
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// sources.txt: the links the approver (and the caption's readers) need; the caption itself stays link-free.
export function sourcesText({ date, items }) {
  const out = [`ARQAgents Daily AI News ${date}: sources`, "AI-assisted summaries. Verify at the source.", ""];
  items.forEach((s, i) => {
    out.push(`${i + 1}. ${s.headline}`, ...s.links.map((l) => `   ${l.outlet}: ${l.url}`), "");
  });
  return `${out.join("\n")}`;
}

export async function writeStage({ cfg, args, log, paths, llm, storyFn = null, minStories = 3, rewriteShort = true }) {
  const t0 = Date.now();
  const g = JSON.parse(readFileSync(join(paths.outDir, "gather.json"), "utf8"));
  const date = g.date;
  llm.beginRun?.(g.run_id);
  const haiku = llm.kind === "anthropic";
  const story = storyFn ?? (haiku ? processStoryHaiku : processStory);
  // a failed re-run must not leave the previous attempt's episode looking current
  const cleanStale = () => {
    if (!args.force || args.dryRun) return;
    for (const f of ["episode.json", "caption.txt", "episode.meta.json", "sources.txt"]) rmSync(join(paths.outDir, f), { force: true });
    rmSync(join(paths.outDir, "sources"), { recursive: true, force: true });
    dropDrafted(paths.ledger, date);
  };

  const pool = [...g.shortlist, ...g.reserves];
  const relPool = args.n >= 6 ? (g.release_pool ?? []) : [];
  const byId = new Map([...pool, ...relPool].map((c) => [c.id, c]));
  const tiered = haiku && args.n >= 6;
  // words per story: {uniform} = the old equal split (also used when no story can carry a lead); {lead, brief} for the v6 format
  const targetsFor = (n) => {
    const room = (wordsFor(n).min + wordsFor(n).max) / 2 - FIXED_NON_STORY_WORDS;
    return { uniform: Math.round(room / n), lead: LEAD_WORDS, brief: Math.min(BRIEF_MAX, Math.max(BRIEF_MIN, Math.round((room - LEAD_WORDS) / Math.max(1, n - 1)))) };
  };
  let targets = targetsFor(args.n);
  const results = new Map();
  let sel, llmFails = 0, rel = null; // rel: the dedicated model-release story (ordered first), null = slot filled by a regular reserve
  const relTag = cfg.releases?.tag ?? "MODEL RELEASE";
  const rx = cfg.releases ? compileRelease(cfg.releases, cfg.scoring) : null;
  // a regular story that is the same release (shared URL or same model name) must not repeat it
  const overlaps = (c, r) => {
    if (c.ledger.canonical_urls.some((u) => r.ledger.canonical_urls.includes(u))) return true;
    return !!rx && sameKey(modelKey(c.primary.title, rx), modelKey(r.primary.title, rx));
  };
  const overlapsRelease = (c) => !!rel && overlaps(c, byId.get(rel.id));
  // The lead is the highest-ranked (score, then tier, recency, id) viable global story, the model release included: a release
  // normally wins on its +25 bonus. Needs enough source text for ~200 sourced words; if none has, no lead and the uniform split applies.
  // Recomputed whenever a drop changes who is on top; a story written for the wrong role is rewritten (rare, one extra Haiku call).
  const canLead = (c) => c.window_text.length + (acceptedSecond(c)?.text.length ?? 0) >= LEAD_MIN_CHARS; // only a second excerpt the writer will really use counts
  const failedLead = new Set(); // failed as the lead: retried once as a brief, never the lead again
  const leadTried = new Set(); // stories that were written as the lead (each counts as one attempt)
  const leadCapped = () => leadTried.size >= MAX_LEAD_ATTEMPTS;
  const leadId = () => {
    if (!tiered) return null;
    // attempts used up: no new promotion; a lead that already succeeded stays
    if (leadCapped()) return [...results].find(([, r]) => r.ok && r.role === "lead")?.[0] ?? null;
    const relC = relPool.find((c) => results.get(c.id)?.ok !== false && !failedLead.has(c.id));
    const regs = pool.filter((c) => c.region === "global" && results.get(c.id)?.ok !== false && !failedLead.has(c.id) && !(relC && ((c.topic && c.topic === relC.topic) || overlaps(c, relC))));
    return [...(relC ? [relC] : []), ...regs].filter(canLead).sort(rankCmp)[0]?.id ?? null;
  };
  const roleOf = (id, lid) => (!tiered || lid === null ? "uniform" : id === lid ? "lead" : "brief");
  const optsFor = (id) => {
    const role = roleOf(id, leadId());
    return { role, bandTarget: role === "lead" ? targets.lead : role === "brief" ? targets.brief : tiered ? uniformTarget() : targets.uniform, ...(role === "uniform" ? {} : { shape: role }) };
  };
  // no-lead fallback inside a tiered run: stories already written as briefs stay short, so the rest are written longer to keep the episode in its band
  const uniformTarget = () => {
    const room = (wordsFor(args.n).min + wordsFor(args.n).max) / 2 - FIXED_NON_STORY_WORDS;
    const wb = [...results].filter(([, r]) => r.ok && r.role === "brief").length;
    return Math.min(110, Math.max(targets.uniform, Math.round((room - targets.brief * wb) / Math.max(1, args.n - wb))));
  };
  const calls = () => llm.spend?.count ?? 0; // in-memory counter: every reserved call, failed ones included
  const leadAttempts = new Map(); // a story that failed as the lead keeps what happened (its later result replaces the review)
  const callsById = new Map(); // per story, across rewrites (a story re-written for a new role keeps its earlier calls)
  const writeOne = async (c) => {
    let o = optsFor(c.id);
    if (o.role === "lead") leadTried.add(c.id);
    const c0 = calls();
    let r = { ...(await story(c, { llm, cfg, args, log, bandTarget: o.bandTarget, shape: o.shape })), role: o.role };
    // a lead that fails verification is retried once as a brief (the next story is promoted to lead); transport/spend failures are not retried
    if (o.role === "lead" && !r.ok && r.reason === "verify_failed") {
      failedLead.add(c.id);
      leadAttempts.set(c.id, { outcome: r.reason, flags: [...new Set((r.review?.flags ?? []).map((f) => f.kind))], actions: (r.review?.actions ?? []).map((a) => a.action) });
      log.warn(`lead ${c.id} failed verification; retrying it as a ${leadCapped() ? "uniform story (no lead: 2 lead attempts failed)" : "brief"}`);
      o = optsFor(c.id);
      r = { ...(await story(c, { llm, cfg, args, log, bandTarget: o.bandTarget, shape: o.shape })), role: o.role, lead_failed: true };
    }
    callsById.set(c.id, (callsById.get(c.id) ?? 0) + calls() - c0);
    return { ...r, calls: calls() - c0 };
  };
  // results written for a role the story no longer has (the lead was dropped, the next story moved up) are discarded and rewritten
  const dropStaleRoles = () => {
    let any = false;
    for (const [id, r] of [...results]) {
      if (leadCapped() && r.role === "brief") continue; // cap reached: a story already written as a brief is never rewritten just to promote it
      if (r.ok && r.role !== roleOf(id, leadId())) { results.delete(id); any = true; }
    }
    return any;
  };
  const writeRelease = async () => {
    rel = null;
    for (const c of relPool) {
      const prev = results.get(c.id);
      if (prev?.ok === false) continue;
      let r = prev;
      if (!r) {
        log.info(`writing: [release] ${c.primary.title}`);
        r = await writeOne(c);
        results.set(c.id, r);
        llmFails = !r.ok && /^llm_(http|timeout)$/.test(r.reason) ? llmFails + 1 : 0;
        if (llmFails >= 3) throw new ExitError(EXIT.LLM_UNAVAILABLE, "LLM stopped responding (3 consecutive failures)");
      }
      if (r.ok) { rel = { ...r.story, tag: relTag, release: true }; results.set(c.id, { ...r, story: rel }); return; }
      log.warn(`release candidate dropped (${r.reason}): ${c.primary.title}`);
    }
  };
  const regularWant = () => args.n - (rel ? 1 : 0);
  const pickAndWrite = async () => {
    for (;;) {
      const live = pool.filter((c) => results.get(c.id)?.ok !== false && !(rel && c.topic && c.topic === rel.topic) && !overlapsRelease(c)).map((c) => ({ ...c, actionable: results.get(c.id)?.story?.actionable ?? c.actionable }));
      // the lead is forced into the picks first, so the theme cap and the one-per-topic rule cannot leave an episode without it
      const lid = leadId();
      sel = pickEpisode(live, regularWant(), { maxPerTheme: args.n >= 6 ? (cfg.scoring.max_per_theme ?? 0) : 0, themes: rel ? [byId.get(rel.id).theme] : [], lead: live.some((c) => c.id === lid) ? lid : null });
      const todo = sel.picks.filter((c) => !results.has(c.id));
      if (!todo.length) break;
      for (const c of todo) {
        log.info(`writing: [${c.region}${tiered ? ` ${optsFor(c.id).role}` : ""}] ${c.primary.title}`);
        const r = await writeOne(byId.get(c.id));
        results.set(c.id, r);
        if (!r.ok) log.warn(`dropped ${c.id} (${r.reason}${r.detail?.error ? `: ${r.detail.error}` : ""}): ${c.primary.title}`);
        llmFails = !r.ok && /^llm_(http|timeout)$/.test(r.reason) ? llmFails + 1 : 0;
        if (llmFails >= 3) throw new ExitError(EXIT.LLM_UNAVAILABLE, "LLM stopped responding (3 consecutive failures)");
      }
    }
  };
  const writeAll = async () => {
    for (;;) {
      if (relPool.length) { await writeRelease(); if (rel) rel.topic = byId.get(rel.id).topic; }
      await pickAndWrite();
      if (!dropStaleRoles()) break;
    }
  };
  // one outcome per story the write stage touched: role, LLM calls, flag kinds, why it was dropped (kept = ids in the episode; null = none assembled yet)
  const outcomeRows = (kept) => [...results].map(([id, r]) => ({ id, title: byId.get(id).primary.title, role: r.role ?? null, outcome: r.ok ? (kept ? (kept.has(id) ? "kept" : "unused") : "written") : r.reason, calls: callsById.get(id) ?? null, ...(leadAttempts.has(id) ? { lead_failed: true, lead_attempt: leadAttempts.get(id) } : {}), flags: [...new Set((r.review?.flags ?? []).map((f) => f.kind))], actions: (r.review?.actions ?? []).map((a) => a.action), ...(r.ok ? {} : { detail: r.detail?.error ?? undefined }) }));
  try {
    await writeAll();
    // Drops left fewer stories than planned and no reserve could replace them: the survivors were written for a longer
    // episode, so the total would fall under the 400-word floor. Rewrite them once, targeted at the real count.
    const have = sel.picks.length + (rel ? 1 : 0);
    if (haiku && rewriteShort && have >= 3 && have < args.n) {
      targets = targetsFor(have);
      log.warn(`only ${have} of ${args.n} stories survived; rewriting them for ${tiered ? `${targets.lead}-word lead + ${targets.brief}-word briefs` : `${targets.uniform} words each`} to keep the episode length`);
      for (const [id, r] of [...results]) if (r.ok) results.delete(id);
      await writeAll();
    }
  } catch (e) {
    if (e instanceof ExitError && e.code === EXIT.SPEND_CAP) cleanStale();
    // an abort (LLM down, spend cap, any throw) still leaves the per-story outcomes in run.log.json; never let this mask the real error
    try {
      const p = join(paths.outDir, "run.log.json");
      const cur = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
      writeJson(p, { ...cur, write: { result: "aborted", error: e instanceof ExitError ? e.message : e?.name ?? "error", ...(e instanceof ExitError ? { exit_code: e.code } : {}), model: llm.model, n_target: args.n, stories: outcomeRows(null), ...(llm.spend ? { spend: llm.spend.summary() } : {}), ms: Date.now() - t0 }, warnings: [...(cur.warnings ?? []), ...log.warnings.filter((w) => !(cur.warnings ?? []).includes(w))] });
    } catch { /* the original error is what matters */ }
    throw e;
  }

  const drops = [...results].filter(([, r]) => !r.ok).map(([id, r]) => ({ id, title: byId.get(id).primary.title, reason: r.reason, ...r.detail }));
  const stories = [...(rel ? [rel] : []), ...sel.picks.map((c) => results.get(c.id).story)];
  const lid = stories.some((s) => s.id === leadId()) ? leadId() : null;
  if (lid) stories.sort((a, b) => (b.id === lid) - (a.id === lid)); // the lead opens the episode (stable: the rest keep their order)
  if (tiered && !lid) log.warn(leadCapped() ? "no lead: 2 lead attempts failed; the rest of the episode was written uniform" : "no lead: no eligible story (a lead needs >= 1500 chars of source text); every story is written at the uniform length");
  const outcomes = outcomeRows(new Set(stories.map((s) => s.id)));
  const writeLog = { stories: outcomes, model: llm.model, n_target: args.n, release: rel ? rel.id : null, lead: lid, band_target_words: tiered && lid ? targets.brief : targets.uniform, ...(tiered && lid ? { lead_target_words: targets.lead } : {}), theme_relaxed: sel.theme_relaxed === true, picked: stories.length, ph_gap: sel.ph_gap, no_actionable: sel.no_actionable, verify_failures: drops.filter((d) => d.reason === "verify_failed").length, drops,
    review: [...results].filter(([, r]) => r.review).map(([id, r]) => ({ id, title: byId.get(id).primary.title, outcome: r.ok ? "kept" : r.reason, ...r.review })),
    ...(llm.spend ? { spend: llm.spend.summary() } : {}), ms: Date.now() - t0 };
  const mergeRunLog = (extra) => {
    const p = join(paths.outDir, "run.log.json");
    const cur = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
    writeJson(p, { ...cur, write: { ...writeLog, ...extra }, warnings: [...(cur.warnings ?? []), ...log.warnings.filter((w) => !(cur.warnings ?? []).includes(w))] });
  };

  if (stories.length < minStories) {
    cleanStale();
    mergeRunLog({ result: "too_few_stories" });
    throw new ExitError(EXIT.TOO_FEW_STORIES, `only ${stories.length} verified stories (need ${minStories}); no episode written`);
  }

  let assembled;
  try { assembled = assemble({ date, lang: args.lang, stories, templates: cfg.templates, enforceMin: haiku }); } catch (e) {
    if (!e.tooShort) throw e;
    cleanStale();
    mergeRunLog({ result: "too_short", words: e.total });
    throw new ExitError(EXIT.TOO_FEW_STORIES, `episode is only ${e.total} spoken words (need ${wordsFor(stories.length).min}-${wordsFor(stories.length).max}) with ${stories.length} stories; no episode written`);
  }
  const { episode, caption, words, warnings } = assembled;
  const capBans = banViolations(caption.split("\n").filter((l) => l.startsWith("•")).join("\n"));
  if (capBans.length) throw new Error(`caption failed output bans: ${capBans[0].token}`);

  const links = (c) => { const seen = new Set(); return [{ outlet: c.primary.outlet, url: c.primary.url }, ...c.members.filter((m) => m.tier < 3).map((m) => ({ outlet: m.outlet, url: m.url }))].filter((l) => l.url && !seen.has(l.url) && seen.add(l.url)); };
  const meta = {
    run_id: g.run_id, date, lang: args.lang, model: llm.model, provider: llm.kind ?? "ollama", ...(llm.spend ? { spend: llm.spend.summary() } : {}), ph_gap: sel.ph_gap, words, warnings,
    stories: stories.map((s) => {
      const c = byId.get(s.id);
      const visible = looseNorm(c.second ? `${c.window_text} ${c.second.text}` : c.window_text);
      return {
        id: s.id, region: s.region, ...(s.release ? { release: true } : {}), ...(s.id === lid ? { lead: true } : {}), outlet: c.primary.outlet, url: c.primary.url, source_urls: c.members.map((m) => m.url),
        single_source: c.single_source === true, text_via: c.primary.via,
        ...(s.draft_note ? { draft_note: s.draft_note } : {}), claims: s.claims.map((q) => ({ quote: q, visible: visible.includes(looseNorm(q)) })),
        regenerated: s.regenerated, ...(s.review ? { review: s.review } : {}), text_status: c.text_status, ledger_id: s.id,
        // legal evidence for the approval gate (Haiku path)
        ...(s.lines ? { lines: s.lines, named: s.named, copy_overlap: s.copy_overlap, wire: s.review?.wire ?? null, wire_evidence: s.wire_evidence, allegation: s.allegation === true, red: s.red === true, ...(s.review_flag ? { review_flag: s.review_flag } : {}), ...(s.possible_person ? { possible_person: s.possible_person } : {}), ...(s.allegation_detail ? { allegation_detail: s.allegation_detail } : {}), source_archive: `sources/${s.id}.json` } : {}),
      };
    }),
    dropped: [...results].filter(([, r]) => !r.ok).map(([id, r]) => ({ id, title: byId.get(id).primary.title, reason: r.reason, flags: r.review?.flags ?? [], actions: r.review?.actions ?? [], ...(r.review?.allegation ? { allegation: r.review.allegation } : {}), ...(r.review?.rss_check ? { rss_check: r.review.rss_check } : {}) })),
  };

  // evidence of good faith: the exact source text each kept story was written from
  const srcDir = join(paths.outDir, "sources");
  rmSync(srcDir, { recursive: true, force: true });
  mkdirSync(srcDir, { recursive: true });
  const archive = stories.map((s) => {
    const c = byId.get(s.id);
    return stage(join(srcDir, `${s.id}.json`), JSON.stringify({ id: s.id, url: c.primary.url, outlet: c.primary.outlet, title: c.primary.title, fetched_at: c.fetched_at ?? g.now, sha256: sha256(c.window_text), text_via: c.primary.via, rss: { title: c.primary.title, summary: c.primary.summary ?? "" }, members: c.members.map((m) => ({ outlet: m.outlet, url: m.url, title: m.title })), ...(c.second ? { second: { outlet: c.second.outlet, url: c.second.url, title: c.second.title, sha256: sha256(c.second.text), text: c.second.text } } : {}), window_text: c.window_text }, null, 2));
  });
  const ordered = [...stories.filter((s) => s.region === "global"), ...stories.filter((s) => s.region === "ph")]; // episode order
  const sourcesTxt = sourcesText({ date, items: ordered.map((s) => ({ headline: s.headline, links: links(byId.get(s.id)) })) });
  // everything staged first; episode.json is renamed LAST among the outputs, the ledger after it
  const commit = [...archive, stage(join(paths.outDir, "caption.txt"), caption), stage(join(paths.outDir, "sources.txt"), sourcesTxt), stage(join(paths.outDir, "episode.meta.json"), JSON.stringify(meta, null, 2)), stage(join(paths.outDir, "episode.json"), JSON.stringify(episode, null, 2))];
  commit.forEach((fn) => fn());
  mergeRunLog({ result: "ok", warnings });

  if (!args.dryRun) {
    const rows = stories.map((s) => ({ id: s.id, date, state: "drafted", region: s.region, ...byId.get(s.id).ledger, run_id: g.run_id }));
    commitEpisode(paths.ledger, date, rows, { force: args.force, forcePublished: args.forcePublished });
    // the release leaves the backlog only now that it is in a draft; candidates that failed verification are dropped too (transport errors keep theirs)
    if (relPool.length) removeFromBacklog(paths.releaseBacklog, [...(rel ? [rel.id] : []), ...relPool.filter((c) => { const r = results.get(c.id); return r?.ok === false && !r.reason.startsWith("llm_"); }).map((c) => c.id)], log);
  }
  return { episode, caption, meta, writeLog };
}
