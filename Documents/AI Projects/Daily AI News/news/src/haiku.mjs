// Haiku path for one story: write (cited sentences) -> code verifier + Haiku fact-check per line -> repair.
// Repair: regenerate once with the reasons; then why -> neutral template, bad sentences dropped (if enough remain), else drop the story.
import { buildContext, verifyField, verifyStory, countWords, LIMITS, figureFromQuote, fixTag } from "./verify.mjs";
import { sanitize } from "./text.mjs";
import { LlmError } from "./llm/ollama.mjs";
import { detectWire } from "./wire.mjs";
import { splitSentences, writeSchema, checkSchema, WRITE_SYSTEM, writeUser, CHECK_SYSTEM, checkUser } from "./llm/haiku-prompts.mjs";

const citeIds = (cite, n) => [...new Set((Array.isArray(cite) ? cite : []).map((c) => /^S?(\d+)$/i.exec(String(c).trim())).filter(Boolean).map((m) => Number(m[1])).filter((i) => i >= 1 && i <= n))];

export async function processStoryHaiku(c, { llm, cfg, args, log, bandTarget }) {
  const title = sanitize(c.primary.title), outlet = sanitize(c.primary.outlet), window = c.window_text;
  const a = cfg.llm.anthropic, tags = cfg.templates.tags;
  const lo = Math.round(bandTarget * 0.88), hi = Math.round(bandTarget * 1.12);
  const minW = Math.round(bandTarget * 0.65), maxW = Math.round(bandTarget * 1.35);
  const ss = splitSentences(window);
  const wire = detectWire(window, outlet);
  const review = { wire, flags: [], actions: [] };
  const fail = (reason, detail = {}) => ({ ok: false, reason, detail, review });
  if (ss.length < 4) return fail("few_source_sentences", { sentences: ss.length });
  const ctx = buildContext({ window, title, outlet }, cfg.stoplist);
  const schema = writeSchema(tags);
  let notes = [];

  for (let attempt = 1; ; attempt++) {
    let d, verdicts;
    try {
      const w = await llm.parse({ system: WRITE_SYSTEM({ lang: args.lang, outlet, wire, lo, hi }), user: writeUser({ outlet, title, ss, notes }), schema, effort: a.write_effort, kind: "write" });
      d = {
        tag: sanitize(w.tag), headline: sanitize(w.headline),
        sentences: w.sentences.map((s) => ({ text: sanitize(s.text), cite: citeIds(s.cite, ss.length) })).filter((s) => s.text),
        why: { text: sanitize(w.why.text), cite: citeIds(w.why.cite, ss.length) },
      };
      const lines = [{ id: "H", field: "headline", text: d.headline }, ...d.sentences.map((s, i) => ({ id: `L${i + 1}`, field: "script", text: s.text })), { id: "W", field: "why", text: d.why.text }];
      const res = (await llm.parse({ system: CHECK_SYSTEM, user: checkUser({ outlet, wire, ss, lines }), schema: checkSchema, effort: a.check_effort, kind: "check" })).results;
      verdicts = new Map(res.map((r) => [r.id, r]));
    } catch (e) { if (e instanceof LlmError) return fail(`llm_${e.kind}`, { error: e.message }); throw e; }
    if (d.sentences.length < 1) return fail("verify_failed", { error: "no sentences" });

    // everything wrong with each line, from the code verifier and from the checker
    const bad = new Map(); // id -> {text, reasons[]}
    const flag = (id, field, text, source, kind, reason) => {
      review.flags.push({ attempt, id, field, text, source, kind, reason });
      if (!bad.has(id)) bad.set(id, { text, reasons: [] });
      bad.get(id).reasons.push(reason);
    };
    const all = [{ id: "H", field: "headline", text: d.headline, cite: [1] }, ...d.sentences.map((s, i) => ({ id: `L${i + 1}`, field: "script", ...s })), { id: "W", field: "why", text: d.why.text, cite: d.why.cite }];
    for (const l of all) {
      if (!l.text) flag(l.id, l.field, l.text, "code", "missing", "empty");
      for (const v of verifyField(l.field, l.text, ctx, { noDigits: false })) flag(l.id, l.field, l.text, "code", v.type, `${v.type} "${v.token}" is not in the article`);
      if (LIMITS[l.field] && l.text.length > LIMITS[l.field]) flag(l.id, l.field, l.text, "code", "length", `too long (${l.text.length} chars, max ${LIMITS[l.field]})`);
      if (!l.cite.length) flag(l.id, l.field, l.text, "code", "cite", "cites no source sentence");
      const v = verdicts.get(l.id);
      if (!v) flag(l.id, l.field, l.text, "checker", "unchecked", "not checked");
      else if (v.verdict !== "supported") flag(l.id, l.field, l.text, "checker", v.verdict, v.reason);
    }
    if (wire && !d.sentences[0].text.toLowerCase().includes(wire.toLowerCase())) flag("L1", "script", d.sentences[0].text, "code", "attribution", `must credit the wire source ${wire} ("According to ${wire}, via ${outlet}")`);

    const script = d.sentences.map((s) => s.text).join(" ");
    const words = countWords(script);
    const wordsHard = words < minW || words > maxW;
    const accept = () => finish(c, { d, why: d.why.text, sentences: d.sentences, ss, ctx, title, outlet, cfg, args, bandTarget, tags, attempt, review, log, fail });
    if (!bad.size && !wordsHard) return accept();

    if (attempt === 1) {
      const name = (id) => (id === "H" ? "headline" : id === "W" ? "why" : `sentence ${id.slice(1)}`);
      notes = [...bad].map(([id, b]) => `${name(id)} ("${b.text.slice(0, 160)}"): ${b.reasons.join("; ")}`);
      if (wordsHard) notes.push(`script is ${words} words; it must be ${lo}-${hi} words`);
      review.actions.push({ attempt, action: "regenerate", ids: [...bad.keys()], words: wordsHard ? words : undefined });
      continue;
    }

    // attempt 2 still failing: resolve what can be resolved without another call
    let why = d.why.text, keep = d.sentences;
    if (bad.has("W")) { why = cfg.templates[args.lang].why_fallback; review.actions.push({ attempt, action: "why_fallback", why }); }
    if (bad.has("H")) { review.actions.push({ attempt, action: "drop_story", reason: "headline flagged" }); return fail("verify_failed", { flagged: [...bad.keys()] }); }
    const dropIds = [...bad.keys()].filter((id) => id.startsWith("L"));
    if (dropIds.length) keep = d.sentences.filter((_, i) => !bad.has(`L${i + 1}`));
    const kw = countWords(keep.map((s) => s.text).join(" "));
    if (kw < minW || kw > maxW || (dropIds.length && keep.length < 3) || dropIds.includes("L1")) { // L1 carries the attribution
      review.actions.push({ attempt, action: "drop_story", reason: `${keep.length} sentences, ${kw} words after dropping ${dropIds.join(",") || "nothing"}` });
      return fail("verify_failed", { flagged: [...bad.keys()] });
    }
    if (dropIds.length) review.actions.push({ attempt, action: "drop_sentences", ids: dropIds, remaining: keep.length, words: kw });
    return finish(c, { d, why, sentences: keep, ss, ctx, title, outlet, cfg, args, bandTarget, tags, attempt, review, log, fail, whyIsTemplate: why !== d.why.text });
  }
}

// Final gate: the existing code verifier on the assembled story, then build the story object.
function finish(c, { d, why, sentences, ss, ctx, title, outlet, cfg, args, bandTarget, tags, attempt, review, log, fail, whyIsTemplate = false }) {
  const cited = [...new Set([...sentences.flatMap((s) => s.cite), ...(whyIsTemplate ? [] : d.why.cite)])].sort((x, y) => x - y).map((i) => ss[i - 1]);
  const s = { tag: fixTag(d.tag, `${title}. ${cited.join(" ")}`, cfg.templates.tag_info), headline: d.headline, script: sentences.map((x) => x.text).join(" "), why };
  const { hard, soft } = verifyStory(s, ctx, { target: bandTarget, tags, whyFacts: true });
  if (hard.length) { review.actions.push({ attempt, action: "drop_story", reason: "final verifier", violations: hard }); return fail("verify_failed", { violations: hard }); }
  if (soft.length) log.warn(`story ${c.id}: accepted outside word band (${soft[0].token})`);
  const figQuote = sentences.flatMap((x) => x.cite).map((i) => ss[i - 1]).find((q) => figureFromQuote(q));
  const figure = figQuote ? figureFromQuote(figQuote) : null;
  const others = [...new Set(c.members.filter((m) => m.tier < 3 && m.outlet !== outlet).map((m) => m.outlet))];
  if (review.flags.length) log.warn(`story ${c.id}: ${review.flags.length} line flag(s), ${review.actions.map((x) => x.action).join(" -> ")}`);
  return { ok: true, review, story: { id: c.id, region: c.region, ...s, ...(figure ? { figure } : {}), sources: [outlet, ...others].slice(0, 2), actionable: c.actionable, claims: cited, regenerated: attempt > 1, review } };
}
