// Legal controls (dara). Pure, deterministic helpers; word lists live in config/legal.json.
//   allegation gate, public-figure check, corroboration domains, verbatim-copy check, support check, RSS cross-check.
import { norm, sanitize, scanWords } from "./text.mjs";
import { isTagalogWord, isEnglishWord, ACRONYMS, TL_HYPHEN_AFFIXES } from "./lexicon.mjs";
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
      attribution: wordsRe(legal.attribution_markers, "iu"), evaluative: wordsRe(legal.evaluative, "iu"), role: wordsRe(legal.role_words, "iu"), hedgeEn: wordsRe(legal.hedge_markers?.en ?? [], "iu"), hedgeTl: wordsRe(legal.hedge_markers?.tl ?? [], "iu"), impact: wordsRe(legal.impact_words ?? [], "iu"), evaluativeG: wordsRe(legal.evaluative, "giu"), impactG: wordsRe(legal.impact_words ?? [], "giu"),
      roleSrc: [...legal.role_words].sort((a, b) => b.length - a.length).map(esc).join("|"), roleOfSrc: [...(legal.role_words_of ?? [])].sort((a, b) => b.length - a.length).map(esc).join("|"),
      org: new Set(legal.org_words), roleSet: new Set([...legal.role_words, ...(legal.role_words_of ?? [])].map((r) => norm(r))), place: new Set(legal.place_words), first: new Set(legal.first_names),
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
  return String(text).replace(new RegExp(re.source, "giu"), " attributed "); // a lowercase placeholder: the next word must not become sentence-initial (and so lose its name status)
}
// Whole-word mention of an outlet name ("Meta" is not in "metadata", "AP" is not in "happened").
export const nameIn = (text, name) => { const n = norm(name); return n.length >= 2 && new RegExp(String.raw`(?<![\p{L}\p{N}])${esc(n)}(?![\p{L}\p{N}])`, "iu").test(norm(text)); };
export const isEvaluative = (text, legal) => lists(legal).evaluative.test(norm(text));
export const isImpact = (text, legal) => lists(legal).impact.test(norm(text));
// The evaluative/impact words themselves (for "the same word is in the support sentence").
export const interpretiveHits = (text, legal) => { const L = lists(legal); return uniq([...norm(text).matchAll(L.evaluativeG), ...norm(text).matchAll(L.impactG)].map((m) => m[0])); };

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

// ---------- people ----------
// A 2-3 capitalized-word run is a PERSON when its first word is a given name (config first_names) or the source shows a person cue for it (a role next to it,
// "said <name>" / "<name> said", Mr./Ms./Dr./Sen./Atty. before it, he/she/his/her in the same or next sentence). It is NOT a person when any word is a known
// brand/company/place/org word, or the source uses it as an org or product ("<run>'s model", "<run> app", "the <run>"). A run with no cue either way and no
// ordinary words is only POSSIBLE (soft review flag; the checker's own list of persons promotes it). camelCase / ALL-CAPS tokens (xAI, OpenAI) end a run.
const NAME_CONNECT = new Set(["dela", "de", "del", "la", "los", "van", "von", "bin", "binti", "der", "den"]);
const escRun = (s) => s.trim().split(/\s+/).map(esc).join(String.raw`\s+`);
const SAID = "said|says|told|asked|added|noted|wrote|argued|stated|explained|announced|admitted|confirmed|denied|claimed";
const HONOR = "mr|mrs|ms|dr|sen|sec|atty|engr|gov|mayor|rep|prof";
const ORG_NOUN = "model|models|app|apps|platform|chip|chips|ai|llm|series|chatbot|assistant|system|cloud|labs?|engine|software|family|release|tool|service|team|product";
// ALL-CAPS name runs ("JUAN DELA CRUZ") are read as names; known acronyms/brands stay as they are.
function unshout(text, legal, ctx) {
  const L = lists(legal);
  return text.replace(/(?<![\p{L}\p{N}])\p{Lu}{3,15}(?:\s+\p{Lu}{3,15}){1,2}(?![\p{L}\p{N}])/gu, (run) => {
    const ws = run.split(/\s+/);
    if (ws.some((w) => GENERIC_ACR.has(w) || ACRONYMS[w] || L.org.has(w.toLowerCase()) || ctx?.brand.has(w.toLowerCase()))) return run;
    return ws.map((w) => w[0] + w.slice(1).toLowerCase()).join(" ");
  });
}
// Cue lookups over the story's source are expensive (full-source regexes per name) and the same names recur in every line, so they are computed once
// per story: personCues(source, legal) memoizes name -> cue. Hostile sources are bounded by MAX_RUNS candidate runs per scan.
const MAX_RUNS = 200;
const NAME_RE = /(?<![\p{L}\p{N}])\p{Lu}[\p{L}'’-]*(?:\s+(?:(?:dela|de|del|la|los|van|von|bin|binti)\s+)*\p{Lu}[\p{L}'’-]*){1,2}/gu;
const BEFORE_PERSON = new RegExp(String.raw`(?:(?:${SAID})|according\s+to|\b(?:${HONOR})\.?)\s+$`, "iu");
const AFTER_PERSON = new RegExp(String.raw`^\s+(?:${SAID})(?![\p{L}\p{N}])`, "iu");
const PRONOUN_AFTER = /(?<![\p{L}\p{N}])(?:he|she|his|her|him)(?![\p{L}\p{N}])/iu;
const AFTER_ORG = new RegExp(String.raw`^(?:['’]s\s+(?:\p{L}+\s+)?|\s+)(?:${ORG_NOUN})(?![\p{L}\p{N}])`, "iu");
// One linear pass over the source finds every capitalized run with the text around it; a run gets a person cue (said/title/he-she) or an org cue
// ("X's model", "X app", "the X"), and every 2-3 word sub-run of it gets the same. A role next to the name is checked lazily per name.
export function personCues(source, legal) {
  const src = sanitize(source), person = new Set(), org = new Set(), role = new Map();
  const reg = (set, run) => { const w = run.split(/\s+/).filter((x) => !NAME_CONNECT.has(x.toLowerCase()) || x === run); for (let i = 0; i < w.length; i++) for (let j = i + 2; j <= Math.min(w.length, i + 3); j++) set.add(norm(w.slice(i, j).join(" "))); set.add(norm(run)); };
  let seen = 0;
  for (const m of src.matchAll(NAME_RE)) {
    if (++seen > 2000) break;
    const before = src.slice(Math.max(0, m.index - 30), m.index), end = m.index + m[0].length, after = src.slice(end, end + 400);
    if (BEFORE_PERSON.test(before) || AFTER_PERSON.test(after) || PRONOUN_AFTER.test(after.split(/(?<=[.!?])\s+/).slice(0, 2).join(" "))) reg(person, m[0]);
    if (AFTER_ORG.test(after) || /(?<![\p{L}\p{N}])the\s+$/iu.test(before) || /^The\s/.test(m[0])) reg(org, m[0]);
  }
  return {
    person: (name) => { const k = norm(name); if (person.has(k)) return true; if (!role.has(k)) role.set(k, hasRoleInSource(name, src, legal)); return role.get(k); },
    org: (name) => org.has(norm(name)),
  };
}
// Hyphenated capitalized tokens are one name word ("Ana-Marie").
function mergeHyphens(ws, src) {
  const out = [];
  for (const w of ws) {
    const p = out.at(-1);
    if (p && p.kind === "cap" && w.kind === "cap" && src.slice(p.i + p.word.length, w.i) === "-") { p.word = `${p.word}-${w.word}`; p.norm = `${p.norm}-${w.norm}`; p.end = w.i + w.word.length; continue; }
    out.push({ ...w, end: w.i + w.word.length });
  }
  return out;
}
// Returns {persons, possible, org}. source: the story's source text (cues come from it, memoized in cues, plus the line itself); known: names of persons found
// elsewhere in the story, so a lone surname resolves. org: runs that would be "possible" but the source uses as an org/product (soft flag only).
export function scanPersons(text, legal, { exclude = new Set(), ctx = null, source = "", known = [], cues = null } = {}) {
  const L = lists(legal);
  const src = unshout(sanitize(text), legal, ctx), ws = mergeHyphens(scanWords(src), src);
  const cue = cues ?? personCues(source, legal), lineCue = personCues(src, legal);
  const ordinary = (n) => n.split("-").every((p) => isEnglishWord(p) || isTagalogWord(p));
  const badWord = (n) => exclude.has(n) || L.org.has(n) || L.place.has(n) || L.allegationSet.has(n) || ctx?.brand.has(n) || ctx?.stop.has(n);
  const bad = (n) => n.split("-").some(badWord);
  const first = (n) => L.first.has(n.split("-")[0]);
  const persons = new Set(), possible = new Set(), orgLike = new Set(), used = new Set();
  let runs = 0;
  for (let k = 0; k < ws.length && runs < MAX_RUNS; k++) {
    if (ws[k].kind !== "cap" || used.has(k)) continue;
    const idx = [k];
    for (;;) {
      let j = idx.at(-1) + 1;
      const gapEnd = (q) => ws[q].end;
      while (ws[j] && ws[j].kind === "low" && NAME_CONNECT.has(ws[j].norm) && src.slice(gapEnd(j - 1), ws[j].i) === " " && idx.length < 6) j++;
      const nx = ws[j];
      if (!nx || nx.kind !== "cap" || src.slice(gapEnd(j - 1), nx.i) !== " " || idx.filter((x) => ws[x].kind === "cap").length >= 3) break;
      for (let q = idx.at(-1) + 1; q <= j; q++) idx.push(q);
    }
    let caps = idx.filter((x) => ws[x].kind === "cap");
    if (caps.length < 2) continue;
    idx.forEach((x) => used.add(x));
    runs++;
    // a leading ordinary word ("Rider Mark Santos", "Founder Ann Lee") is a title, not part of the name
    while (caps.length >= 3 && ordinary(ws[caps[0]].norm) && !first(ws[caps[0]].norm) && first(ws[caps[1]].norm)) { idx.splice(0, idx.indexOf(caps[0]) + 1); caps = idx.filter((x) => ws[x].kind === "cap"); }
    // a job title at the edge of the run ("Gasa Apac Director") is a title, not part of a name
    while (caps.length >= 3 && L.roleSet.has(ws[caps.at(-1)].norm)) { idx.length = idx.indexOf(caps.at(-1)); caps = idx.filter((x) => ws[x].kind === "cap"); }
    if (caps.length < 2 || caps.some((x) => L.roleSet.has(ws[x].norm))) continue;
    if (idx.some((x) => bad(ws[x].norm))) continue;
    const name = idx.map((x) => ws[x].word).join(" ");
    if (first(ws[idx[0]].norm) || cue.person(name) || lineCue.person(name)) { persons.add(name); continue; }
    if (!idx.every((x) => !ordinary(ws[x].norm))) continue;
    if (cue.org(name) || lineCue.org(name)) orgLike.add(name); else possible.add(name);
  }
  // a lone capitalized word that is the surname of a person found elsewhere in the story is that person
  const surnames = new Map(known.map((n) => [norm(n.split(/\s+/).at(-1)), n]).filter(([s]) => s.length >= 3));
  ws.forEach((w, k) => { if (w.kind === "cap" && !used.has(k) && surnames.has(w.norm) && !bad(w.norm)) persons.add(surnames.get(w.norm)); });
  return { persons: [...persons], possible: [...possible], org: [...orgLike] };
}
export const personNames = (text, legal, exclude = new Set(), ctx = null, opts = {}) => scanPersons(text, legal, { exclude, ctx, ...opts }).persons;

// Public figure = the source gives the person a title RIGHT NEXT to the name: "CEO Sam Altman", "OpenAI chief executive Sam Altman",
// "Sam Altman, CEO of OpenAI", "Sam Altman is the company's chief executive", "X's spokesperson Y". A title elsewhere in the same paragraph does not
// count; neither does a title that belongs to someone else or to a small body: "the CEO's neighbor", "a CEO fan", "minister's driver",
// "president of the homeowners association". Generic job words (role_words_of: head, director, analyst...) count only with an organisation.
const RELATION = "fan|fans|neighbou?r|friend|wife|husband|spouse|brother|sister|cousin|driver|assistant|aide|critic|supporter|nanny|barber|relative|son|daughter|father|mother|tenant|landlord|lawyer|doctor|chauffeur|bodyguard|secretary";
const SMALL_BODY = "homeowners?|residents?|neighbou?rs|neighbou?rhood|club|village|subdivision|barangay|fans?|supporters?|church|parish";
const roleOk = (rest) => !new RegExp(String.raw`^(?:['’]s\b|\s+(?:${RELATION})\b|\s+(?:of|at|for|in)\s+(?:the\s+|a\s+|our\s+)?(?:${SMALL_BODY})\b)`, "iu").test(rest);
const roleRes = new WeakMap();
function roleRegexes(legal) {
  let r = roleRes.get(legal);
  if (r) return r;
  const L = lists(legal);
  const before = new RegExp(String.raw`(?:^|[\s,(])(?:${L.roleSrc})\s*$`, "iu");
  const beforeOf = L.roleOfSrc ? new RegExp(String.raw`(?:^|[\s,(])\p{Lu}[\p{L}\p{N}&.-]*\s+(?:${L.roleOfSrc})\s*$`, "u") : null;
  const after = new RegExp(String.raw`^\s*(?:,|\(|—|-)\s*(?:(?:the|its|their|a|an|his|her|former|current|new|incoming|outgoing|[\p{L}'’-]+['’]s)\s+){0,3}(?:${L.roleSrc})(?![\p{L}\p{N}])`, "iu");
  const isAs = new RegExp(String.raw`^\s+(?:is|was|as|became)\s+(?:the\s+|its\s+|a\s+|an\s+|[\p{L}'’-]+['’]s\s+){0,2}(?:${L.roleSrc})(?![\p{L}\p{N}])`, "iu");
  const afterOf = L.roleOfSrc ? new RegExp(String.raw`^\s*(?:,|\(|—|-|\s+is|\s+was|\s+as)\s*(?:(?:the|its|their|a|an|his|her|former|current|new|senior|lead|principal|chief)\s+){0,3}(?:${L.roleOfSrc})\s+(?:of|at|for|with)\s+\p{Lu}`, "iu") : null;
  roleRes.set(legal, r = { before, beforeOf, after, isAs, afterOf });
  return r;
}
export function hasRoleInSource(name, sourceText, legal) {
  const src = sanitize(sourceText), lo = src.toLowerCase(), n = name.toLowerCase();
  const { before, beforeOf, after, isAs, afterOf } = roleRegexes(legal);
  for (let at = lo.indexOf(n); at >= 0; at = lo.indexOf(n, at + 1)) {
    const pre = src.slice(Math.max(0, at - 50), at), post = src.slice(at + n.length, at + n.length + 80);
    if (before.test(pre) || beforeOf?.test(pre)) return true;
    for (const re of [after, isAs]) { const m = re.exec(post); if (m && roleOk(post.slice(m[0].length))) return true; }
    if (afterOf?.test(post) && /\p{Lu}/u.test(post.match(/(?:of|at|for|with)\s+(\p{L})/iu)?.[1] ?? "")) return true;
  }
  return false;
}

// ---------- attribution of allegations ----------
// Tagalog hedges (daw, raw, umano...) only count in a Taglish line: English "raw customer records" is not a hedge.
export const hasHedge = (text, legal, lang = "en") => lists(legal).hedgeEn.test(norm(text)) || (lang !== "en" && lists(legal).hedgeTl.test(norm(text)));
// A named source sits near its attribution: an opener form naming it, or an attribution marker in the 40 characters before the name.
export function attributedTo(text, name, legal) {
  if (openerAttributed(text, [name], legal)) return true;
  const n = norm(name);
  if (n.length < 2) return false;
  const t = norm(text);
  for (const m of t.matchAll(new RegExp(String.raw`(?<![\p{L}\p{N}])${esc(n)}(?![\p{L}\p{N}])`, "giu"))) if (lists(legal).attribution.test(t.slice(Math.max(0, m.index - 40), m.index))) return true;
  return false;
}
// What may attribute a line that carries an allegation word about a named party: a hedge, an opener naming the story's own outlet(s)/wire, or the
// checker's "quoted:<name>" with that name in the line. A bare "said"/"told"/"ayon" elsewhere, or "according to <some other outlet>", does not.
export function ownAttribution(text, names, asserter, legal, lang = "en") {
  if (hasHedge(text, legal, lang) || openerAttributed(text, names, legal)) return true;
  const q = /^quoted:(.+)$/.exec(String(asserter ?? "").trim());
  return !!q && q[1].trim().length >= 2 && nameIn(text, q[1].trim());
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
