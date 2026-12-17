// Haiku path for one story: write (cited sentences) -> code verifier + Haiku fact-check per line -> repair.
// Repair: flagged lines only are rewritten (up to 2 rounds, rewritten lines re-checked); whole-story regenerate only when L1 or half the lines are flagged.
// Legal gates (config/legal.json): allegations need attribution + 2 independent sources, no private individuals, no verbatim copying,
// every line's support is verified in code, and the story's main entity must also appear in the RSS title/description.
import { buildContext, verifyField, verifyStory, countWords, LIMITS, figureFromQuote, fixTag } from "./verify.mjs";
import { sanitize, norm, scanWords } from "./text.mjs";
import { LlmError } from "./llm/ollama.mjs";
import { detectWireEvidence } from "./wire.mjs";
import { splitSentences, writeSchema, rewriteSchema, REWRITE_SYSTEM, rewriteUser, checkSchema, WRITE_SYSTEM, writeUser, checkSystem, checkUser, newNonce, ASSERTER_RE } from "./llm/haiku-prompts.mjs";
import { strongHits, weakHits, isAttributed, openerAttributed, maskAttribution, nameIn, isEvaluative, entitiesIn, personNames, hasRoleInSource, independentSources, sourceGrams, copyOverlap, supportCheck, rssCrossCheck, rssTitleOverlap, rssTextOf } from "./legal.mjs";

const citeIds = (cite, n) => [...new Set((Array.isArray(cite) ? cite : []).map((c) => /^S?(\d+)$/i.exec(String(c).trim())).filter(Boolean).map((m) => Number(m[1])).filter((i) => i >= 1 && i <= n))];

// The second outlet's excerpt, if the writer can use it: at least 2 citable sentences, and not wire copy (a wire reprint adds no second voice
// and would need its own wire credit). Shared with the write stage so a lead is only counted on text that is really used.
export function acceptedSecond(c) {
  if (!c.second?.text || !c.second.outlet) return null;
  const outlet = sanitize(c.second.outlet), ss = splitSentences(c.second.text);
  if (ss.length < 2 || detectWireEvidence(c.second.text, outlet)) return null;
  return { outlet, ss, text: c.second.text };
}

// shape: "lead" (long story, may use a second outlet's excerpt c.second) | "brief" (3-4 sentences ending in a why-it-matters line) | null (uniform, as before).
export async function processStoryHaiku(c, { llm, cfg, args, log, bandTarget, shape = null }) {
  const title = sanitize(c.primary.title), outlet = sanitize(c.primary.outlet);
  const ss1 = splitSentences(c.window_text);
  const sec = shape === "lead" ? acceptedSecond(c) : null;
  const sec2 = sec?.ss ?? [], second = sec?.outlet ?? null;
  const n1 = ss1.length;
  const window = second ? `${c.window_text}\n\n${c.second.text}` : c.window_text;
  const a = cfg.llm.anthropic, tags = cfg.templates.tags, legal = cfg.legal;
  const lo = Math.round(bandTarget * 0.88), hi = Math.round(bandTarget * 1.12);
  const minW = Math.round(bandTarget * 0.65), maxW = Math.round(bandTarget * 1.35);
  const ss = second ? [...ss1, ...sec2] : ss1;
  const wireEv = detectWireEvidence(c.window_text, outlet);
  const wire = wireEv?.wire ?? null;
  const review = { wire, wire_evidence: wireEv ? `${wireEv.form}: ${wireEv.evidence}` : null, flags: [], actions: [] };
  const fail = (reason, detail = {}) => ({ ok: false, reason, detail, review });
  if (ss1.length < 4) return fail("few_source_sentences", { sentences: ss1.length });
  const ctx = buildContext({ window, title, outlet }, cfg.stoplist);
  const schema = writeSchema(tags);
  const grams = sourceGrams(`${title}. ${window}`);
  const noExclude = new Set();
  // Outlet names are masked only where they sit in an attribution phrase; a company that is both outlet and subject (Microsoft on microsoft.com) stays an entity.
  const mask = (t) => maskAttribution(t, [outlet, wire, second], legal);
  const toks = (t) => norm(t).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  // names and numbers that only the second excerpt has: a line using one of them uses that outlet, whatever sentence ids the writer cited
  const primaryWords = new Set(toks(c.window_text));
  const secondOnly = new Set(second ? [...sec2.flatMap((x) => scanWords(sanitize(x)).filter((w) => w.kind === "cap" && !w.start).map((w) => w.norm)), ...sec2.flatMap((x) => toks(x).filter((w) => /\d/.test(w)))].filter((w) => !primaryWords.has(w) && !toks(second).includes(w)) : []); // the outlet's own name is not a fact  // an attribution names the outlet (or wire, or second outlet): the marker words, or an opener form such as "Per <outlet>," / "<outlet> reports that"
  const attributed = (t) => isAttributed(t, legal) || openerAttributed(t, [outlet, wire, second], legal);
  const sourceText = `${title}. ${window}`;
  let notes = [];
  const spentUsd = () => llm.spend?.summary().run_usd ?? 0;
  const lineOf = (d, id) => (id === "H" ? { get text() { return d.headline; }, set text(v) { d.headline = v; }, cite: [1] } : id === "W" ? d.why : d.sentences.find((s) => s.id === id));
  // Every problem with every line, from the code verifier and the checker's verdicts. Pure: no calls, so it reruns free after a repair.
  const evaluate = (d, verdicts, attempt, round) => {
      // everything wrong with each line, from the code verifier and from the checker
      const bad = new Map(); // id -> {text, reasons[]}
      const info = new Map(); // id -> per-line evidence for the approval gate / meta
      const flag = (id, field, text, source, kind, reason) => {
        review.flags.push({ attempt, ...(round ? { round } : {}), id, field, text, source, kind, reason });
        if (!bad.has(id)) bad.set(id, { text, reasons: [] });
        bad.get(id).reasons.push(reason);
      };
      const vopts = { noDigits: false, lenient: true, lang: args.lang };
      const l1Attributed = openerAttributed(d.sentences[0].text, [outlet, wire], legal, { anchored: true }); // the attribution in line 1 ("According to <outlet>", "Per <outlet>", ...) covers the later script lines
      const all = [{ id: "H", field: "headline", text: d.headline, cite: [1] }, ...d.sentences.map((s) => ({ field: "script", ...s })), { id: "W", field: "why", text: d.why.text, cite: d.why.cite }];
      for (const l of all) {
        if (!l.text) flag(l.id, l.field, l.text, "code", "missing", "empty");
        for (const v of verifyField(l.field, l.text, ctx, vopts)) flag(l.id, l.field, l.text, "code", v.type, `${v.type} "${v.token}" is not in the article`);
        if (LIMITS[l.field] && l.text.length > LIMITS[l.field]) flag(l.id, l.field, l.text, "code", "length", `too long (${l.text.length} chars, max ${LIMITS[l.field]})`);
        if (!l.cite.length) flag(l.id, l.field, l.text, "code", "cite", "cites no source sentence");
        const v = verdicts.get(l.id);
        const ents = entitiesIn(mask(l.text), ctx, legal, noExclude);
        const rec = { entities: ents };
        // which outlet's sentences does the line use? the writer's cites, the checker's support ids, and names/numbers found only in the second excerpt
        const ids = [...new Set([...l.cite, ...citeIds(v?.support ?? [], ss.length)])];
        const usesSecond = !!second && (ids.some((i) => i > n1) || toks(l.text).some((w) => secondOnly.has(w)));
        const usesPrimary = ids.some((i) => i <= n1);
        if (usesSecond) rec.uses_second = true;
        if (second && l.field !== "headline") {
          const namesSecond = openerAttributed(l.text, [second], legal) || (isAttributed(l.text, legal) && nameIn(l.text, second));
          if (usesSecond && !namesSecond) flag(l.id, l.field, l.text, "code", "second_attribution", `uses a fact from ${second}'s sentences without attributing it to ${second} ("according to ${second}", "${second} reports that", "Per ${second},")`);
          else if (usesSecond && usesPrimary && l.id !== "L1" && !nameIn(l.text, outlet)) flag(l.id, l.field, l.text, "code", "second_attribution", `mixes facts from ${outlet} and ${second}; name both outlets in the line or split it`);
          else if (!usesSecond && openerAttributed(l.text, [second], legal)) flag(l.id, l.field, l.text, "code", "attribution_outlet", `names ${second} as the source but the line only uses ${outlet}'s sentences`);
        }
        if (!v) flag(l.id, l.field, l.text, "checker", "unchecked", "not checked");
        else if (v.verdict !== "supported") flag(l.id, l.field, l.text, "checker", v.verdict, v.reason);
        else {
          // support hardening: the cited sentences must exist and contain the line's names/numbers; the asserter must be known
          const sc = supportCheck(l.text, v.support ?? [], ss, { outlet, wire, stoplist: cfg.stoplist, title, fullCtx: ctx, opts: vopts });
          if (!sc.ok) flag(l.id, l.field, l.text, "code", "support", sc.reason);
          else Object.assign(rec, { support_ids: sc.ids.map((i) => `S${i}`), support: sc.text, ...(sc.warnings.length ? { support_warnings: sc.warnings } : {}) });
          const asserter = String(v.asserter ?? "").trim();
          if (!ASSERTER_RE.test(asserter)) flag(l.id, l.field, l.text, "checker", "asserter", "the checker did not say who asserts this");
          else {
            rec.asserter = asserter;
            if (asserter === "unattributed" && ents.length && isEvaluative(l.text, legal)) flag(l.id, l.field, l.text, "code", "unattributed_evaluative", `evaluative claim about ${ents[0]} that the article does not attribute to anyone; state only attributed facts`);
          }
        }
        const co = copyOverlap(l.text, grams, legal);
        rec.copy_max_run = co.max_run;
        if (!co.ok) flag(l.id, l.field, l.text, "code", "copy", `copies ${co.copied_run} ordinary words in a row from the article ("${co.span}"); paraphrase that span in your own words`);
        const hits = strongHits(l.text, legal), weak = weakHits(l.text, legal);
        rec.allegation_words = hits;
        if (weak.length && ents.length) rec.weak_words = weak;
        const persons = personNames(mask(l.text), legal, noExclude);
        const storyAttributed = l1Attributed && l.field === "script" && l.id !== "L1" && !persons.length && !usesSecond; // unless the line names a person as the wrongdoer
        if (hits.length && ents.length && !attributed(l.text) && !storyAttributed) flag(l.id, l.field, l.text, "code", "allegation_attribution", `states "${hits[0]}" about ${ents[0]} without attribution; attribute it ("according to ...", "alleged", "reportedly") or leave it out`);
        rec.persons = persons.map((n) => ({ name: n, public: hasRoleInSource(n, sourceText, legal) }));
        for (const p of rec.persons) if (!p.public) flag(l.id, l.field, l.text, "code", "private_person", `names ${p.name}, who is not identified in the article as an official, executive or public figure; remove the name`);
        info.set(l.id, rec);
      }
      // line 1 states the source up front: a recognised opener naming the outlet (or the wire form)
      if (!wire && !l1Attributed) flag("L1", "script", d.sentences[0].text, "code", "attribution", `line 1 must start by naming ${outlet} as the source ("According to ${outlet}", "${outlet} reports that", "Per ${outlet},")`);
      if (wire && !d.sentences[0].text.toLowerCase().includes(wire.toLowerCase())) flag("L1", "script", d.sentences[0].text, "code", "attribution", `must credit the wire source ${wire} ("According to ${wire}, via ${outlet}")`);
    const words = countWords(d.sentences.map((s) => s.text).join(" "));
    return { bad, info, words, wordsHard: words < minW || words > maxW };
  };


  for (let attempt = 1; ; attempt++) {
    let d, verdicts;
    try {
      const nw = newNonce(), nc = newNonce();
      const w = await llm.parse({ system: WRITE_SYSTEM({ lang: args.lang, outlet, wire, lo, hi, nonce: nw, shape, second, n1, id: c.id }), user: writeUser({ outlet, title, ss, notes, nonce: nw, second, n1 }), schema, effort: a.write_effort, kind: "write" });
      d = {
        tag: sanitize(w.tag), headline: sanitize(w.headline),
        sentences: w.sentences.map((s, i) => ({ text: sanitize(s.text), cite: citeIds(s.cite, ss.length) })).filter((s) => s.text).map((s, i) => ({ ...s, id: `L${i + 1}` })),
        why: { text: sanitize(w.why.text), cite: citeIds(w.why.cite, ss.length) },
      };
      const lines = [{ id: "H", field: "headline", text: d.headline }, ...d.sentences.map((s) => ({ id: s.id, field: "script", text: s.text })), { id: "W", field: "why", text: d.why.text }];
      const res = (await llm.parse({ system: checkSystem(nc), user: checkUser({ outlet, wire, ss, lines, nonce: nc, second, n1 }), schema: checkSchema, effort: a.check_effort, kind: "check" })).results;
      verdicts = new Map(res.map((r) => [r.id, r]));
    } catch (e) { if (e instanceof LlmError) return fail(`llm_${e.kind}`, { error: e.message }); throw e; }
    if (d.sentences.length < 1) return fail("verify_failed", { error: "no sentences" });

    let ev = evaluate(d, verdicts, attempt);
    const ctxf = () => ({ c, d, ss, second, ctx, title, outlet, cfg, args, bandTarget, tags, attempt, review, log, fail, info: ev.info, wire, sourceText });
    if (!ev.bad.size && !ev.wordsHard) return finish({ ...ctxf(), why: d.why.text, sentences: d.sentences });

    // Targeted repair: rewrite only the flagged lines (up to 2 rounds). Whole-story work only when the structure is broken:
    // the attribution line L1 is flagged, or half the lines or more are.
    const structural = ev.bad.has("L1") || ev.bad.size * 2 >= d.sentences.length + 2;
    if (ev.bad.size && !structural) {
      for (let round = 1; round <= 2 && ev.bad.size; round++) {
        const ids = [...ev.bad.keys()], usd0 = spentUsd();
        try {
          const nr = newNonce();
          const script = [{ id: "H", text: d.headline }, ...d.sentences, { id: "W", text: d.why.text }];
          const fixes = ids.map((id) => ({ id, text: ev.bad.get(id).text, cite: lineOf(d, id).cite, reasons: ev.bad.get(id).reasons }));
          const rw = await llm.parse({ system: REWRITE_SYSTEM({ lang: args.lang, outlet, wire, lo, hi, nonce: nr, id: c.id }), user: rewriteUser({ outlet, title, ss, script, fixes, nonce: nr, second, n1 }), schema: rewriteSchema, effort: a.write_effort, kind: "write" });
          const changed = [];
          for (const r of rw.lines) {
            if (!ids.includes(r.id) || changed.includes(r.id)) continue;
            const text = sanitize(r.text);
            if (!text || text === ev.bad.get(r.id).text) continue;
            const l = lineOf(d, r.id), cite = citeIds(r.cite, ss.length);
            l.text = text; l.cite = cite.length ? cite : l.cite;
            verdicts.delete(r.id);
            changed.push(r.id);
          }
          if (changed.length) { // re-check only the rewritten lines
            const nc = newNonce();
            const lines = changed.map((id) => ({ id, text: lineOf(d, id).text }));
            const res = (await llm.parse({ system: checkSystem(nc), user: checkUser({ outlet, wire, ss, lines, nonce: nc, second, n1 }), schema: checkSchema, effort: a.check_effort, kind: "check" })).results;
            for (const r of res) if (changed.includes(r.id)) verdicts.set(r.id, r);
          }
          ev = evaluate(d, verdicts, attempt, round);
          review.actions.push({ attempt, action: "repair", round, ids, rewritten: changed, fixed: ids.filter((id) => !ev.bad.has(id)), usd: Math.round((spentUsd() - usd0) * 1e6) / 1e6 });
        } catch (e) { if (e instanceof LlmError) return fail(`llm_${e.kind}`, { error: e.message }); throw e; }
      }
      if (!ev.bad.size && !ev.wordsHard) return finish({ ...ctxf(), why: d.why.text, sentences: d.sentences });
    } else if (attempt === 1) {
      const name = (id) => (id === "H" ? "headline" : id === "W" ? "why" : `sentence ${id.slice(1)}`);
      notes = [...ev.bad].map(([id, b]) => `${name(id)} ("${b.text.slice(0, 100)}"): ${b.reasons.join("; ")}`);
      if (ev.wordsHard) notes.push(`script is ${ev.words} words; it must be ${lo}-${hi} words`);
      review.actions.push({ attempt, action: "regenerate", ids: [...ev.bad.keys()], words: ev.wordsHard ? ev.words : undefined });
      continue;
    }
    const bad = ev.bad;

    // still failing after the repair rounds (or the regenerate): resolve what can be resolved without another call
    let why = d.why.text, keep = d.sentences;
    if (bad.has("W")) { why = cfg.templates[args.lang].why_fallback; review.actions.push({ attempt, action: "why_fallback", why }); }
    if (bad.has("H")) { review.actions.push({ attempt, action: "drop_story", reason: "headline flagged" }); return fail("verify_failed", { flagged: [...bad.keys()] }); }
    const dropIds = [...bad.keys()].filter((id) => id.startsWith("L"));
    if (dropIds.length) keep = d.sentences.filter((s) => !bad.has(s.id));
    const kw = countWords(keep.map((s) => s.text).join(" "));
    if (kw < minW || kw > maxW || (dropIds.length && keep.length < 3) || dropIds.includes("L1")) { // L1 carries the attribution
      review.actions.push({ attempt, action: "drop_story", reason: `${keep.length} sentences, ${kw} words after dropping ${dropIds.join(",") || "nothing"}` });
      return fail("verify_failed", { flagged: [...bad.keys()] });
    }
    if (dropIds.length) review.actions.push({ attempt, action: "drop_sentences", ids: dropIds, remaining: keep.length, words: kw });
    return finish({ ...ctxf(), why, sentences: keep, whyIsTemplate: why !== d.why.text });
  }
}

// Final gate: the code verifier on the assembled story, the legal gates, then build the story object.
function finish({ c, d, why, sentences, ss, second, ctx, title, outlet, cfg, args, bandTarget, tags, attempt, review, log, fail, info, wire, sourceText, whyIsTemplate = false }) {
  const legal = cfg.legal;
  const cited = [...new Set([...sentences.flatMap((s) => s.cite), ...(whyIsTemplate ? [] : d.why.cite)])].sort((x, y) => x - y).map((i) => ss[i - 1]);
  const s = { tag: fixTag(d.tag, `${title}. ${cited.join(" ")}`, cfg.templates.tag_info), headline: d.headline, script: sentences.map((x) => x.text).join(" "), why };
  const { hard, soft } = verifyStory(s, ctx, { target: bandTarget, tags, whyFacts: true, lenient: true, lang: args.lang });
  if (hard.length) { review.actions.push({ attempt, action: "drop_story", reason: "final verifier", violations: hard }); return fail("verify_failed", { violations: hard }); }
  if (soft.length) log.warn(`story ${c.id}: accepted outside word band (${soft[0].token})`);

  const lines = [{ id: "H", field: "headline", text: d.headline }, ...sentences.map((x) => ({ id: x.id, field: "script", text: x.text })), { id: "W", field: "why", text: why, template: whyIsTemplate }]
    .map((l) => ({ ...l, ...(l.template ? {} : info.get(l.id)) }));

  // independent channel: a named entity of the story must also be in the RSS title/description
  const storyEntities = [...new Set(lines.filter((l) => l.field !== "why").flatMap((l) => l.entities ?? []))];
  const rss = rssCrossCheck(storyEntities, rssTextOf(c));
  if (!rss.ok) {
    const ov = rssTitleOverlap(c.primary?.title, ss.join(" "));
    rss.title_overlap = ov;
    rss.ok = ov.ok;
  }
  review.rss_check = rss;
  if (!rss.ok) { review.actions.push({ attempt, action: "drop_story", reason: "rss_mismatch" }); return fail("rss_mismatch", { entities: rss.checked }); }

  // allegation gate: blocklist word + named person/company in an output line
  const weakLines = lines.filter((l) => l.weak_words?.length);
  if (weakLines.length) review.review_flag = { words: [...new Set(weakLines.flatMap((l) => l.weak_words))], lines: weakLines.map((l) => l.id) }; // weak allegation words: human gate only
  const hitLines = lines.filter((l) => l.allegation_words?.length && l.entities?.length);
  let allegation = null;
  if (hitLines.length) {
    const domains = independentSources(c, wire);
    allegation = { allegation: true, words: [...new Set(hitLines.flatMap((l) => l.allegation_words))], lines: hitLines.map((l) => l.id), independent_sources: domains, corroborated: domains.length >= 2 };
    review.allegation = allegation;
    if (!allegation.corroborated) { review.actions.push({ attempt, action: "drop_story", reason: "allegation_uncorroborated" }); return fail("allegation_uncorroborated", { words: allegation.words, independent_sources: domains }); }
    log.warn(`story ${c.id}: ALLEGATION (${allegation.words.join(", ")}) corroborated by ${domains.join(", ")}: red flag for the approval gate`);
  }

  const figQuote = sentences.flatMap((x) => x.cite).map((i) => ss[i - 1]).find((q) => figureFromQuote(q));
  const figure = figQuote ? figureFromQuote(figQuote) : null;
  const used = second && lines.some((l) => l.uses_second) ? [second] : []; // a second outlet is credited only when a kept line (script or why) uses it
  const others = [...new Set([...used, ...c.members.filter((m) => m.tier < 3 && m.outlet !== outlet).map((m) => m.outlet)])];
  const people = lines.flatMap((l) => l.persons ?? []);
  const named = [...new Map([...storyEntities.map((n) => [n, { name: n, kind: "entity", public: null }]), ...people.map((p) => [p.name, { name: p.name, kind: "person", public: p.public }])]).values()];
  if (review.flags.length) log.warn(`story ${c.id}: ${review.flags.length} line flag(s), ${review.actions.map((x) => x.action).join(" -> ")}`);
  return {
    ok: true, review,
    story: {
      id: c.id, region: c.region, ...s, ...(figure ? { figure } : {}), sources: [outlet, ...others].slice(0, 2), actionable: c.actionable, claims: cited, regenerated: attempt > 1, review,
      lines, named, copy_overlap: { max_run: Math.max(0, ...lines.map((l) => l.copy_max_run ?? 0)), limit: 8 }, wire_evidence: review.wire_evidence,
      ...(allegation ? { allegation: true, red: true, allegation_detail: allegation } : {}), ...(review.review_flag ? { review_flag: review.review_flag } : {}),
    },
  };
}
