// Legal controls (dara). Pure, deterministic helpers; word lists live in config/legal.json.
//   allegation gate, public-figure check, corroboration domains, verbatim-copy check, support check, RSS cross-check.
import { norm, sanitize, scanWords } from "./text.mjs";
import { isTagalogWord, ACRONYMS, TL_HYPHEN_AFFIXES } from "./lexicon.mjs";
import { buildContext, verifyField } from "./verify.mjs";
import { wireOfOutlet } from "./wire.mjs";

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordsRe = (list, flags = "giu") => new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${[...list].sort((a, b) => b.length - a.length).map((w) => esc(norm(w))).join("|")})(?![\p{L}\p{N}])`, flags);
const compiled = new WeakMap();
function lists(legal) {
  if (!compiled.has(legal)) {
    const strong = [...legal.allegation.strong.en, ...legal.allegation.strong.tl], weak = [...legal.allegation.weak.en, ...legal.allegation.weak.tl];
    const allegation = [...strong, ...weak];
    compiled.set(legal, {
      strong: wordsRe(strong), weak: wordsRe(weak), allegation: wordsRe(allegation), allegationSet: new Set(allegation.flatMap((w) => norm(w).split(" "))),
      attribution: wordsRe(legal.attribution_markers, "iu"), evaluative: wordsRe(legal.evaluative, "iu"), role: wordsRe(legal.role_words, "iu"),
      org: new Set(legal.org_words), place: new Set(legal.place_words), first: new Set(legal.first_names),
    });
  }
  return compiled.get(legal);
}
const uniq = (a) => [...new Set(a)];
const GENERIC_ACR = new Set(["AI", "PH", "ARQ", "PHP", "USD", "PHT", "CEO", "CFO", "CTO", "COO", "CIO", "US", "EU", "UK", "UN", "IT", "GDP", "IPO", "SME", "MSME", "BPO", "API"]); // titles and generic terms, not companies or people

// ---------- allegation gate ----------
const hitsOf = (re, text) => uniq([...norm(text).matchAll(re)].map((m) => m[0]));
export const allegationHits = (text, legal) => hitsOf(lists(legal).allegation, text); // strong + weak
export const strongHits = (text, legal) => hitsOf(lists(legal).strong, text); // drop + attribution gate
export const weakHits = (text, legal) => hitsOf(lists(legal).weak, text); // review flag only
export const isAttributed = (text, legal) => lists(legal).attribution.test(norm(text));
// Opener forms that name an outlet ("Per Rappler,", "TechCrunch reports that", "In a report from The Decoder"). Only the listed shapes with the
// outlet name right in them count, so "per month" or a bare "report" never attributes anything. names: outlet (and wire / second outlet).
// anchored: the opener must start within the first few characters of the line (line 1 states its source up front, not at the end).
const openerRes = new WeakMap();
const nameList = (names) => (names ?? []).map((n) => norm(n)).filter((n) => n.length >= 2);
function openerRe(ok, legal, extra = []) {
  const key = ok.join("|") + "#" + extra.length;
  let cache = openerRes.get(legal);
  if (!cache) openerRes.set(legal, cache = new Map());
  let re = cache.get(key);
  if (!re) {
    const alts = ok.flatMap((n) => [...(legal.attribution_openers ?? []), ...extra].map((tpl) => tpl.split("{o}").map((p) => esc(p.toLowerCase())).join(esc(n))));
    cache.set(key, re = alts.length ? new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${alts.join("|")})(?![\p{L}\p{N}])`, "giu") : /(?!)/g);
  }
  return re;
}
export function openerAttributed(text, names, legal, { anchored = false } = {}) {
  const ok = nameList(names);
  if (!ok.length) return false;
  const re = openerRe(ok, legal);
  re.lastIndex = 0;
  const t = norm(text);
  for (const m of t.matchAll(re)) if (!anchored || m.index <= 3) return true;
  return false;
}
// The text with the attribution phrases that name these outlets blanked out ("Per Rappler,", "According to Reuters, via Rappler"), so the outlet
// names are not read as story subjects while a company that is the subject of its own outlet's article (Microsoft, OpenAI) still is.
export function maskAttribution(text, names, legal) {
  const ok = nameList(names);
  if (!ok.length) return text;
  const re = openerRe(ok, legal, ["via {o}"]);
  re.lastIndex = 0;
  return String(text).replace(new RegExp(re.source, "giu"), " ");
}
// Whole-word mention of an outlet name ("Meta" is not in "metadata", "AP" is not in "happened").
export const nameIn = (text, name) => { const n = norm(name); return n.length >= 2 && new RegExp(String.raw`(?<![\p{L}\p{N}])${esc(n)}(?![\p{L}\p{N}])`, "iu").test(norm(text)); };
export const isEvaluative = (text, legal) => lists(legal).evaluative.test(norm(text));

// Named people/companies in a line: acronyms (not CEO/AI...), camelCase, capitalized mid-sentence words, brands.
// A sentence opener only counts when it is also capitalized mid-sentence, or is a brand. `exclude` = outlet/wire tokens.
export function entitiesIn(text, ctx, legal, exclude = new Set()) {
  const L = lists(legal);
  const ws = scanWords(sanitize(text));
  const mid = new Set(ws.filter((w) => w.kind === "cap" && !w.start).map((w) => w.norm));
  const out = new Set();
  for (const w of ws) {
    const n = w.norm;
    if (w.kind === "low" || exclude.has(n) || L.allegationSet.has(n) || /^\d+(k|m|b|bn|mn|t)$/i.test(w.word) || /^P\d+$/.test(w.word)) continue;
    if (w.kind === "acr") { if (!GENERIC_ACR.has(w.word)) out.add(w.word); continue; }
    if (w.kind === "cap") {
      if (ctx.stop.has(n) || (w.hy && TL_HYPHEN_AFFIXES.has(n))) continue;
      if (L.place.has(n) || ctx.allow.has(n)) continue;
      if (w.start && !mid.has(n) && !ctx.brand.has(n)) continue; // a sentence opener is not evidence of a name
      if (!w.start && isTagalogWord(n) && !ctx.brand.has(n)) continue;
    }
    out.add(w.word);
  }
  return [...out];
}

// Person-like names: 2-3 adjacent capitalized words whose first word is a given name, no org/place words.
export function personNames(text, legal, exclude = new Set()) {
  const L = lists(legal);
  const ws = scanWords(sanitize(text)), src = sanitize(text);
  const out = new Set();
  for (let k = 0; k < ws.length - 1; k++) {
    if (ws[k].kind !== "cap" || !L.first.has(ws[k].norm)) continue;
    const run = [ws[k]];
    while (run.length < 3) {
      const nx = ws[k + run.length], last = run[run.length - 1];
      if (!nx || !["cap", "camel"].includes(nx.kind) || src.slice(last.i + last.word.length, nx.i) !== " ") break;
      run.push(nx);
    }
    if (run.length < 2 || run.some((w) => exclude.has(w.norm) || L.org.has(w.norm) || L.place.has(w.norm))) continue;
    out.add(run.map((w) => w.word).join(" "));
  }
  return [...out];
}

// Public figure = the article gives the person a title/role next to the name (not just any mention).
export function hasRoleInSource(name, sourceText, legal) {
  const L = lists(legal), src = norm(sourceText), n = norm(name);
  for (let at = src.indexOf(n); at >= 0; at = src.indexOf(n, at + 1)) {
    const near = src.slice(Math.max(0, at - 60), at + n.length + 60);
    if (L.role.test(near)) return true;
  }
  return false;
}

// ---------- corroboration ----------
const TWO_LEVEL = new Set(["com.ph", "org.ph", "gov.ph", "net.ph", "edu.ph", "co.uk", "com.au", "co.jp", "com.sg", "co.id", "com.my", "co.nz", "com.hk"]);
export function registrableDomain(url) {
  try {
    const parts = new URL(url).hostname.toLowerCase().replace(/^www\./, "").split(".");
    return TWO_LEVEL.has(parts.slice(-2).join(".")) ? parts.slice(-3).join(".") : parts.slice(-2).join(".");
  } catch { return null; }
}
// Independent sources in a cluster: one per registrable domain, and everything carrying the same wire story counts once.
export function independentSources(c, primaryWire = null) {
  const keys = new Map(); // key -> label
  const pd = registrableDomain(c.primary?.url);
  const add = (m, wire) => {
    const d = registrableDomain(m.url);
    // the primary's own domain carries the primary's wire credit; other republishers need their own evidence (m.wire)
    const w = wire ?? (d && d === pd ? primaryWire : null) ?? m.wire ?? wireOfOutlet(m.outlet) ?? wireOfOutlet(d ?? "");
    const k = w ? `wire:${w}` : d;
    if (k && !keys.has(k)) keys.set(k, w ? `${w} (wire)` : d);
  };
  add(c.primary, primaryWire);
  for (const m of c.members ?? []) if ((m.tier ?? 1) < 3) add(m, null);
  return [...keys.values()];
}

// ---------- verbatim copy ----------
const prep = (s) => norm(s).replace(/'/g, "");
const toks = (s) => [...prep(s).matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ t: m[0], i: m.index }));
export function sourceGrams(text, n = 8) {
  const w = toks(text).map((x) => x.t), set = new Set();
  for (let i = 0; i + n <= w.length; i++) set.add(w.slice(i, i + n).join(" "));
  return set;
}
// Longest run of consecutive ordinary words copied from the source that is NOT an allowed attributed quote (<=25 words inside quotation marks).
// Names, numbers, acronyms, capitalized titles and job titles inside a run do not count: they cannot be paraphrased.
const CONNECT = new Set(["of", "and", "the", "for", "ng", "at", "sa", "de", "&"]);
const casePrep = (s) => String(s ?? "").normalize("NFKC").normalize("NFD").replace(/\p{M}/gu, "").replace(/[‘’‚′`´]/g, "'").replace(/'/g, "");
export function copyOverlap(line, grams, legal, n = 8) {
  const t = toks(line);
  const cased = casePrep(line);
  const sameLen = cased.length === prep(line).length;
  const L = lists(legal);
  const roleSet = new Set(legal.role_words.flatMap((w) => norm(w).split(" ")));
  const exempt = t.map((x, k) => {
    const cw = sameLen ? cased.slice(x.i, x.i + x.t.length) : x.t;
    if (/\d/.test(cw) || (/^\p{Lu}{2,}$/u.test(cw)) || roleSet.has(x.t)) return true;
    if (!/^\p{Lu}/u.test(cw)) return false;
    const before = cased.slice(0, x.i).trimEnd();
    const start = before === "" || /[.!?:"]$/.test(before);
    return !start || L.org.has(x.t); // a capitalized sentence opener is an ordinary word unless it is an org word
  });
  for (let k = 1; k < t.length - 1; k++) if (CONNECT.has(t[k].t) && exempt[k - 1] && exempt[k + 1]) exempt[k] = true;
  const covered = new Array(t.length).fill(false);
  for (let i = 0; i + n <= t.length; i++) if (grams.has(t.slice(i, i + n).map((x) => x.t).join(" "))) for (let k = i; k < i + n; k++) covered[k] = true;
  const nl = prep(line);
  const quotes = [...nl.matchAll(/"([^"]+)"/g)].map((m) => ({ s: m.index, e: m.index + m[0].length, words: toks(m[1]).length }));
  const attributed = isAttributed(line, legal);
  let max = 0, bad = 0, span = "";
  for (let i = 0; i < t.length;) {
    if (!covered[i]) { i++; continue; }
    let j = i;
    while (j < t.length && covered[j]) j++;
    const len = exempt.slice(i, j).filter((e) => !e).length;
    const allowed = attributed && quotes.some((q) => q.words <= 25 && t[i].i >= q.s && t[j - 1].i < q.e);
    max = Math.max(max, len);
    if (!allowed && len > bad) { bad = len; span = (sameLen ? cased : nl).slice(t[i].i, t[j - 1].i + t[j - 1].t.length).slice(0, 140); }
    i = j;
  }
  return { max_run: max, copied_run: bad, span, ok: bad < n };
}

// ---------- support check ----------
// The sentences the checker cites must exist. Numbers and dates in the line must be in the cited sentences (strict).
// A name must be in the cited sentences, the article title or the sentence just before a cited one (a pronoun often hides it);
// a name found elsewhere in the article is only a warning, a name that is nowhere in the article (fullCtx) is a flag.
export function supportCheck(line, ids, ss, { outlet, wire, stoplist, title = "", fullCtx = null, opts = {} }) {
  const valid = uniq(ids.map((x) => /^S?(\d+)$/i.exec(String(x).trim())).filter(Boolean).map((m) => Number(m[1])).filter((i) => i >= 1 && i <= ss.length));
  if (!valid.length) return { ok: false, ids: [], reason: "the checker cited no existing source sentence", warnings: [] };
  const o = `${outlet} ${wire ?? ""}`;
  const cited = valid.map((i) => ss[i - 1]).join(" ");
  const near = [...new Set(valid.flatMap((i) => [i - 1, i]))].filter((i) => i >= 1).map((i) => ss[i - 1]).join(" ");
  const strict = verifyField("x", line, buildContext({ window: cited, title: "", outlet: o }, stoplist), opts).filter((v) => ["number", "date"].includes(v.type));
  const wide = verifyField("x", line, buildContext({ window: near, title, outlet: o }, stoplist), opts).filter((v) => v.type === "name");
  const gone = new Set(fullCtx ? verifyField("x", line, fullCtx, opts).filter((v) => v.type === "name").map((v) => v.token) : []);
  const names = wide.filter((v) => gone.has(v.token) || !fullCtx), warnings = wide.filter((v) => !names.includes(v)).map((v) => v.token);
  const missing = [...strict, ...names];
  return { ok: !missing.length, ids: valid, text: valid.map((i) => ss[i - 1]), warnings, reason: missing.length ? `cited sentences do not contain ${missing.map((v) => `"${v.token}"`).join(", ")}` : null };
}

// ---------- RSS cross-check ----------
// An independent channel: at least one named entity of the story must also appear in the RSS titles/descriptions.
export function rssCrossCheck(entities, rssText) {
  if (!entities.length) return { ok: true, checked: [] };
  // either form of an acronym in the RSS text stands for the other (DICT <-> Department of Information and Communications Technology)
  let hay = norm(rssText);
  for (const [a, exps] of Object.entries(ACRONYMS)) {
    const al = a.toLowerCase();
    if (new RegExp(`(?<![a-z0-9])${al}(?![a-z0-9])`).test(hay)) hay += ` ${exps.join(" ")}`;
    else if (exps.some((e) => hay.includes(e))) hay += ` ${al}`;
  }
  const found = entities.filter((e) => new RegExp(String.raw`(?<![\p{L}\p{N}])${esc(norm(e))}(?![\p{L}\p{N}])`, "u").test(hay));
  return { ok: found.length > 0, checked: entities, found };
}
// Fallback when no named entity crosses over: the RSS title's content words (>=5 letters) must largely appear
// in the cited source sentences, i.e. the fetched page is the article the feed announced.
export function rssTitleOverlap(rssTitle, citedText, min = 2) {
  const words = [...new Set(norm(rssTitle ?? "").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 5))];
  const hay = norm(citedText ?? "");
  const hit = words.filter((w) => hay.includes(w));
  return { ok: hit.length >= Math.min(min, words.length) && hit.length > 0, words, hit };
}
export const rssTextOf = (c) => [c.primary?.title, c.primary?.summary, ...(c.members ?? []).flatMap((m) => [m.title, m.summary])].filter(Boolean).join(" ");
