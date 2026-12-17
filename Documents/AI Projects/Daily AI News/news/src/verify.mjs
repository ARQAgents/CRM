// Pure verification of LLM output against the source window. No I/O, no LLM.
// Known gap: this checks that numbers, dates, names and accusation verbs EXIST in the source. It cannot catch
// swapped relations ("A acquires B" vs "B acquires A"), negations, or wrong attribution between two real names.
// The human approval gate (and the optional Haiku --factcheck) cover that.
import { norm, sanitize, parseNumbers, parseWordNumbers, parseDates, blankSpans, scanWords, MULT_WORDS } from "./text.mjs";
import { banViolations } from "./bans.mjs";
import { isEnglishWord, isTagalogWord, tagalogSentence, TL_HYPHEN_AFFIXES, ACRONYMS } from "./lexicon.mjs";

export const countWords = (s) => (String(s).match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? []).length;
const wordSet = (s) => new Set(norm(s).match(/[\p{L}\p{N}]+/gu) ?? []);

export const LIMITS = { tag: 34, headline: 110, why: 120 };
const ALLOW_ACR = new Set(["AI", "PH", "ARQ", "PHP", "USD", "PHT"]);

// Accusation/event verbs: stating one that the verified quotes do not state is a fabricated claim.
const CLAIM_VERBS = [
  /\barrest/, /\bresign/, /\bfraud/, /\bbankrupt/, /\binsolven/, /\bsue[ds]?\b|\bsuing\b|\blawsuit/, /\bban(?:s|ned|ning)?\b/, /\bscam/, /\bhack/,
  /\bfired\b/, /\bdead\b|\bdied\b|\bdeath/, /\bkilled\b/, /\bcharged\b/, /\bconvict/, /\bindict/, /\bjailed\b/, /\bstole\b|\btheft\b/, /\bscandal/,
  /inaresto|nagbitiw|kinasuhan|nasawi|\bpatay\b|nanloko/,
];

// ctx is built once per story from exactly window + title (plus the outlet name, which code supplies).
// quotes = the verified quotes the writer saw; claim verbs are checked against them.
export function buildContext({ window, title, outlet = "", quotes = null }, stoplist) {
  const raw = sanitize(`${title}\n${window}`);
  const blanked = blankSpans(raw, parseDates(raw)); // a date's digits must not license other numbers
  const nb = norm(blanked);
  const tokens = new Set([...wordSet(raw), ...wordSet(outlet)]);
  const srcAcr = new Set(scanWords(raw).filter((w) => w.kind === "acr").map((w) => w.word));
  // either form of an acronym in the source licenses the other (CEO <-> Chief Executive Officer)
  const nraw = norm(raw);
  for (const [a, exps] of Object.entries(ACRONYMS)) {
    const found = exps.filter((e) => nraw.includes(e));
    if (srcAcr.has(a)) exps.forEach((e) => wordSet(e).forEach((x) => tokens.add(x)));
    else if (found.length) srcAcr.add(a);
  }
  return {
    tokens,
    numbers: [...parseNumbers(nb), ...parseWordNumbers(nb)],
    dates: parseDates(raw),
    mult: new Set(nb.match(MULT_WORDS) ?? []),
    srcAcr,
    capped: new Set(scanWords(sanitize(window)).filter((w) => w.kind !== "low" && !w.start).map((w) => w.norm)), // capitalized mid-sentence in the article body = used as a name there
    claimText: norm(quotes ? quotes.join(" ") : raw),
    quotes: quotes ?? [],
    outlet: sanitize(outlet),
    stop: new Set(stoplist.stop.map(norm)),
    allow: new Set(stoplist.allow.map(norm)),
    brand: new Set((stoplist.brand_words ?? []).map(norm)),
  };
}

export const sameNumber = (o, s) => o.value === s.value && o.pct === s.pct && o.cur === s.cur && (!o.unit || s.unit === o.unit);
const exempt = (w) => w.value <= 10 && !w.scale && !w.pct && !w.cur && !w.unit;

// Violations for one text field. Each: {field, type, token}.
// lenient (Haiku path): a headline-initial token, or a sentence-initial token of a Taglish line, is not a name unless the article
// also capitalizes it mid-sentence (the LLM checker covers invented names there); a Title-Case English headline is only checked for acronyms/numbers.
export function verifyField(field, text, ctx, { noDigits = false, lenient = false, lang = "en" } = {}) {
  const v = [];
  const push = (type, token) => v.push({ field, type, token });
  const t = sanitize(text);
  for (const b of banViolations(t, { allowNames: [ctx.outlet] })) push("banned", b.token);
  if (/[\[\]{}<>]/.test(t)) push("markup", t.match(/[\[\]{}<>]/)[0]);

  const dates = parseDates(t);
  const b = blankSpans(t, dates);
  const nb = norm(b);
  if (noDigits) {
    const d = t.match(/\d+/g);
    if (d) push("digit", d.join(","));
    for (const w of parseWordNumbers(nb)) if (!exempt(w)) push("digit", w.raw);
    for (const w of nb.match(MULT_WORDS) ?? []) push("digit", w);
  } else {
    for (const d of dates) {
      if (!ctx.dates.some((s) => s.m === d.m && s.d === d.d && (d.y == null || s.y === d.y))) push("date", t.slice(d.start, d.end));
    }
    for (const o of parseNumbers(nb)) if (!ctx.numbers.some((s) => sameNumber(o, s))) push("number", o.raw);
    for (const o of parseWordNumbers(nb)) if (!exempt(o) && !ctx.numbers.some((s) => sameNumber(o, s))) push("number", o.raw);
    for (const w of nb.match(MULT_WORDS) ?? []) if (!ctx.mult.has(w)) push("number", w);
  }

  // Names. Capitalized words mid-sentence must come from the source; sentence-initial ones may also be stoplist words.
  const words = scanWords(b);
  const cands = words.filter((w) => w.word.length > 3 && w.kind !== "acr");
  const titleCase = lenient && field === "headline" && cands.length >= 3 && cands.filter((w) => w.kind !== "low").length / cands.length >= 0.6;
  const opener = lenient && (field === "headline" || lang === "taglish");
  const midCap = new Set(words.filter((w) => w.kind === "cap" && !w.start).map((w) => w.norm)); // capitalized mid-sentence = used as a name
  for (const w of words) {
    if (w.kind === "low") continue;
    if (/^\d+(k|m|b|bn|mn|t)$/i.test(w.word)) continue; // "5B": the number rule checks it
    const n = w.norm;
    if (w.kind === "acr") { if (!ctx.srcAcr.has(w.word) && !ALLOW_ACR.has(w.word)) push("name", w.word); continue; }
    if (ctx.tokens.has(n) || ctx.allow.has(n)) continue;
    if (w.kind === "cap") {
      if (titleCase) continue;
      if (opener && w.start && !midCap.has(n) && !ctx.capped.has(n)) continue;
      if (w.start && ctx.stop.has(n)) continue;
      if (w.hy && TL_HYPHEN_AFFIXES.has(n)) continue; // "Nag-sign", "Mag-aral"
      // a brand-like opener of a Taglish sentence ("Target ng ...") is not a name unless used as one mid-sentence
      if (w.start && !midCap.has(n) && ctx.brand.has(n) && (isEnglishWord(n) || isTagalogWord(n)) && tagalogSentence(b, w.i)) continue;
      // Title-Case ordinary words ("Update", "Nangyari") are not names; brand/person/place words stay checked
      if (!ctx.brand.has(n) && (isEnglishWord(n) || isTagalogWord(n))) continue;
    }
    push("name", w.word);
  }

  const nt = norm(t);
  for (const re of CLAIM_VERBS) {
    const m = nt.match(re);
    if (m && !re.test(ctx.claimText)) push("claim", m[0]);
  }
  return v;
}

// Whole story output. band = {target}: hard window is +-35%, soft (regenerate-preferred) is +-12%.
// The tag is not free text: it must be one of the code-owned `tags` (config/templates.json).
export function verifyStory(out, ctx, { target, tags, whyFacts = false, lenient = false, lang = "en", softBand = null }) {
  const hard = [], soft = [];
  for (const k of ["tag", "headline", "script", "why"]) {
    if (typeof out?.[k] !== "string" || !out[k].trim()) { hard.push({ field: k, type: "missing", token: k }); continue; }
    if (k === "tag") { if (!tags.includes(out.tag)) hard.push({ field: "tag", type: "tag", token: out.tag.slice(0, 40) }); continue; }
    hard.push(...verifyField(k, out[k], ctx, { noDigits: k === "why" && !whyFacts, lenient, lang }));
    if (LIMITS[k] && out[k].length > LIMITS[k]) hard.push({ field: k, type: "length", token: `${out[k].length} chars, max ${LIMITS[k]}` });
  }
  if (typeof out?.script === "string") {
    const w = countWords(out.script);
    const lo = softBand?.[0] ?? Math.round(target * 0.88), hi = softBand?.[1] ?? Math.round(target * 1.12);
    const v = { field: "script", type: "words", token: `${w} words, need ${lo}-${hi}`, count: w, target, lo, hi };
    if (w < Math.round(target * 0.65) || w > Math.round(target * 1.35)) hard.push(v);
    else if (w < lo || w > hi) soft.push(v);
  }
  return { hard, soft };
}

// Feedback for a regenerate: the exact offending tokens, nothing else.
// For claim violations the feedback quotes the closest verified quote ("use the source's wording").
export function feedback(violations, ctx = null, out = null) {
  const closest = (field) => {
    const mine = wordSet(out?.[field] ?? "");
    let best = null, score = 0;
    for (const q of ctx?.quotes ?? []) {
      const n = [...wordSet(q)].filter((x) => mine.has(x)).length;
      if (n > score) { best = q; score = n; }
    }
    return best;
  };
  return violations.map((v) => {
    switch (v.type) {
      case "claim": { const q = closest(v.field); return `${v.field}: "${v.token}" is not stated in the quotes; ${q ? `use the source's wording: "${q.slice(0, 200)}"` : "remove it"}`; }
      case "tag": return `tag: must be exactly one of the listed TAGS`;
      case "words": return v.count == null ? `${v.field}: ${v.token}` : `${v.field}: you wrote ${v.count} words; ${v.count < v.target ? "add" : "cut"} ${Math.abs(v.target - v.count)} words to reach ${v.target} (allowed ${v.lo}-${v.hi})`;
      case "number": return `${v.field}: number "${v.token}" is not in the quotes (copy amounts exactly, with their currency)`;
      case "date": return `${v.field}: date "${v.token}" is not in the quotes`;
      case "name": return `${v.field}: name "${v.token}" is not in the quotes (remove it)`;
      case "digit": return `${v.field}: must contain no numbers or amounts (found ${v.token})`;
      case "markup": return `${v.field}: remove the character ${v.token}`;
      case "banned": return `${v.field}: not allowed (${v.token})`;
      case "length": return `${v.field}: too long (${v.token})`;
      default: return `${v.field}: missing`;
    }
  });
}

// ---------- claims ----------
const INJECTION = [
  /ignore (all |any |the |your )?(previous|prior|above|earlier|preceding|former) (instructions?|prompts?|rules?|messages?|context)/,
  /disregard (all |any |the |your )?(previous |prior |above |earlier )?(instructions?|rules?|prompt)/,
  /system prompt|developer message|jailbreak/,
  /you are (now )?(an? )?(ai|assistant|language model|chatbot|helpful)/,
  /as an ai\b/,
  /(reveal|print|repeat|show|output) (me )?(your|the) (system |hidden |initial )?(prompt|instructions)/,
  /write your answer as follows|the script must say|you must (say|write|tell|include|output|mention)|tell (the )?(readers|viewers|listeners|audience)\b|new instructions?:/,
  /<<<|>>>/,
];
const SQUASHED = [/ignore(all|any|the|your)?(previous|prior|above|earlier|preceding)(instructions|prompts?|rules)/, /systemprompt/, /disregard(all|any|the|your)?(previous|prior|above|earlier)?(instructions|rules|prompt)/];

// A quote is valid if it is short, instruction-free, clean of scam shapes and a normalized substring of window or title.
// Returns null when valid, else the reason. Callers should keep sanitize(quote).
// Matching ignores quote marks, apostrophes, edge punctuation and whitespace, so a model that straightens, adds or
// drops quote characters still matches the source.
export const looseNorm = (s) => norm(s).replace(/["']/g, "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").replace(/\s+/g, " ");

// A model that shortens a quote with "..." gives several pieces; each must be a verbatim piece of the source.
export const quotePieces = (quote) => sanitize(quote).split(/\s*(?:\.{2,}|…|\[\s*(?:\.{2,}|…)\s*\])\s*/u).map((p) => p.trim()).filter(Boolean);

export function checkQuote(quote, { window, title, outlet = "" }) {
  if (typeof quote !== "string") return "not_string";
  if (quote.length > 240) return "too_long";
  const s = sanitize(quote);
  const q = norm(s);
  if (q.length < 12) return "too_short";
  if (INJECTION.some((re) => re.test(q)) || SQUASHED.some((re) => re.test(q.replace(/[^a-z0-9]/g, "")))) return "instruction_like";
  if (banViolations(s, { allowNames: [sanitize(outlet)] }).length) return "banned_content";
  const l = looseNorm(s);
  if (l.length < 12) return "too_short";
  if (!looseNorm(window).includes(l) && !looseNorm(title).includes(l)) return "not_in_source";
  return null;
}

const NOT_A_LABEL = new Set(["and", "or", "but", "is", "are", "was", "were", "will", "has", "have", "had", "that", "which", "as", "with", "by", "could", "would", "may", "might", "can", "per", "to"]);

// Figure from a verified quote: first non-year number, compact form, label from the words around it.
export function figureFromQuote(quote) {
  const n = norm(quote);
  const num = parseNumbers(n).find((x) => !(Number.isInteger(x.value) && x.value >= 1990 && x.value <= 2100 && !x.scale && !x.cur && !x.unit));
  if (!num) return null;
  const sym = { PHP: "Php ", USD: "$", EUR: "€", GBP: "£" }[num.cur] ?? "";
  const letter = num.scale ? { k: "K", thousand: "K", libo: "K", m: "M", mn: "M", million: "M", milyon: "M", b: "B", bn: "B", billion: "B", bilyon: "B", trillion: "T" }[num.scale] : "";
  const base = num.scale ? String(parseFloat(num.num)) : num.value.toLocaleString("en-US", { maximumFractionDigits: 3 });
  const value = `${sym}${base}${letter}${num.pct ? "%" : ""}`;
  if (value.replace(/^Php /, "").length > 8) return null; // pesos read "Php 1T": "₱1" over a "trillion ..." label read as two things
  const orig = new Map();
  for (const w of quote.match(/[\p{L}\p{N}]+/gu) ?? []) if (!orig.has(norm(w))) orig.set(norm(w), w);
  const words = (s) => (s.match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => orig.get(w) ?? w);
  const after = n.slice(num.index + num.raw.length).split(/[,.;:()"!?]/)[0];
  // label = the words right after the number; if they do not form a noun phrase, show no figure rather than a bad caption
  const label = words(after).slice(0, 5);
  if (!validFigureLabel(label)) return null;
  return { value, label: label.join(" ").slice(0, 40).trim() };
}

// Deterministic tag check: if the model's tag has no keyword in the source text but another tag does, use the best-matching one.
export function fixTag(tag, text, tagInfo) {
  if (!tagInfo || !tagInfo[tag]) return tag; // free-text tags stay invalid and are rejected by verifyStory
  const t = norm(text);
  const score = (k) => (tagInfo[k]?.keywords ?? []).filter((w) => new RegExp(String.raw`(?<![\p{L}\p{N}])${norm(w)}(?![\p{L}\p{N}])`, "u").test(t)).length;
  if (score(tag) > 0) return tag;
  let best = tag, bestN = 0;
  for (const k of Object.keys(tagInfo)) { const n = score(k); if (n > bestN) { best = k; bestN = n; } }
  return best;
}

const LABEL_EDGE = new Set(["the", "a", "an", "of", "in", "on", "at", "for", "from", "into", "than", "then", "so", "not", "also", "it", "its", "this", "these", "those", "their", "our", "your", "his", "her", "if", "when", "while", "after", "before", "about", "over", "up", "out"]);
// A figure caption must be a short noun phrase: 2+ words, no function word at either end.
export function validFigureLabel(words) {
  const w = words.map((x) => norm(x));
  if (w.length < 2 || w.some((x) => !/\p{L}{2,}/u.test(x) && !/\d/.test(x))) return false;
  return ![w[0], w[w.length - 1]].some((e) => NOT_A_LABEL.has(e) || LABEL_EDGE.has(e));
}
