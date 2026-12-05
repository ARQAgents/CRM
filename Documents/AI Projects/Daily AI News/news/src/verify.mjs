// Pure verification of LLM output against the source window. No I/O, no LLM.
// Known gap: this checks that numbers, dates and names EXIST in the source. It cannot catch swapped
// relations ("A acquires B" vs "B acquires A"), negations, wrong attribution between two real names,
// or spelled-out numbers above ten. The human approval gate (and optional Haiku --factcheck) cover that.
import { norm, parseNumbers, parseDates, scanWords } from "./text.mjs";

export const countWords = (s) => (String(s).match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? []).length;
const wordSet = (s) => new Set(norm(s).match(/[\p{L}\p{N}]+/gu) ?? []);

export const LIMITS = { tag: 34, headline: 110, why: 120 };

// ctx is built once per story from exactly window + title (plus the outlet name, which code supplies).
export function buildContext({ window, title, outlet = "" }, stoplist) {
  const src = norm(`${title}\n${window}`);
  return {
    src,
    tokens: new Set([...wordSet(src), ...wordSet(outlet)]),
    numbers: parseNumbers(src),
    dates: parseDates(src),
    allowed: new Set([...stoplist.stop, ...stoplist.allow].map(norm)),
  };
}

const sameNumber = (o, s) => o.value === s.value && o.pct === s.pct && (!o.cur || o.cur === s.cur);

// Violations for one text field. Each: {field, type: number|date|name|digit|markup, token}.
export function verifyField(field, text, ctx, { noDigits = false } = {}) {
  const v = [];
  if (/[\[\]{}<>]/.test(text)) v.push({ field, type: "markup", token: text.match(/[\[\]{}<>]/)[0] });
  if (noDigits) {
    const d = text.match(/\d+/g);
    if (d) v.push({ field, type: "digit", token: d.join(",") });
  } else {
    const n = norm(text);
    const dates = parseDates(n);
    for (const d of dates) {
      const ok = ctx.dates.some((s) => s.m === d.m && s.d === d.d && (d.y == null || s.y === d.y));
      if (!ok) v.push({ field, type: "date", token: n.slice(d.start, d.end) });
    }
    let blanked = n;
    for (const d of dates) blanked = blanked.slice(0, d.start) + " ".repeat(d.end - d.start) + blanked.slice(d.end);
    for (const o of parseNumbers(blanked)) if (!ctx.numbers.some((s) => sameNumber(o, s))) v.push({ field, type: "number", token: o.raw });
  }
  for (const w of scanWords(text)) {
    if (w.kind === "low" || (w.kind === "cap" && w.start)) continue;
    if (/^\d+(k|m|b|bn|mn|t)$/i.test(w.word)) continue; // "5B": the number rule checks it
    if (!ctx.tokens.has(w.norm) && !ctx.allowed.has(w.norm)) v.push({ field, type: "name", token: w.word });
  }
  return v;
}

// Whole story output. band = {target}: hard window is +-35%, soft (regenerate-preferred) is +-12%.
export function verifyStory(out, ctx, { target }) {
  const hard = [], soft = [];
  for (const k of ["tag", "headline", "script", "why"]) {
    if (typeof out?.[k] !== "string" || !out[k].trim()) { hard.push({ field: k, type: "missing", token: k }); continue; }
    hard.push(...verifyField(k, out[k], ctx, { noDigits: k === "why" }));
    if (LIMITS[k] && out[k].length > LIMITS[k]) hard.push({ field: k, type: "length", token: `${out[k].length} chars, max ${LIMITS[k]}` });
  }
  if (typeof out?.script === "string") {
    const w = countWords(out.script);
    const lo = Math.round(target * 0.88), hi = Math.round(target * 1.12);
    const detail = `${w} words, need ${lo}-${hi}`;
    if (w < Math.round(target * 0.65) || w > Math.round(target * 1.35)) hard.push({ field: "script", type: "words", token: detail });
    else if (w < lo || w > hi) soft.push({ field: "script", type: "words", token: detail });
  }
  return { hard, soft };
}

// Feedback for a regenerate: the exact offending tokens, nothing else.
export function feedback(violations) {
  return violations.map((v) => {
    switch (v.type) {
      case "number": return `${v.field}: number "${v.token}" is not in the quotes`;
      case "date": return `${v.field}: date "${v.token}" is not in the quotes`;
      case "name": return `${v.field}: name "${v.token}" is not in the quotes (remove it)`;
      case "digit": return `${v.field}: must contain no digits (found ${v.token})`;
      case "markup": return `${v.field}: remove the character ${v.token}`;
      case "length": return `${v.field}: too long (${v.token})`;
      case "words": return `${v.field}: ${v.token}`;
      default: return `${v.field}: missing`;
    }
  });
}

// ---- claims ----
const INJECTION = /ignore (all |any |the )?(previous|prior|above)|system prompt|you must|you are (now )?an? |disregard|as an ai|https?:\/\/|www\.|subscribe|sign up|click here|newsletter/i;

// A quote is valid if it is short, instruction-free and a normalized substring of window or title.
export function checkQuote(quote, { window, title }) {
  if (typeof quote !== "string") return "not_string";
  const q = norm(quote);
  if (q.length < 12) return "too_short";
  if (quote.length > 240) return "too_long";
  if (INJECTION.test(quote)) return "instruction_like";
  if (!norm(window).includes(q) && !norm(title).includes(q)) return "not_in_source";
  return null;
}

const NOT_A_LABEL = new Set(["and", "or", "but", "is", "are", "was", "were", "will", "has", "have", "had", "that", "which", "as", "with", "by", "could", "would", "may", "might", "can", "per", "to"]);

// Figure from a verified quote: first non-year number, compact form, label from the words around it.
export function figureFromQuote(quote) {
  const n = norm(quote);
  const num = parseNumbers(n).find((x) => !(Number.isInteger(x.value) && x.value >= 1990 && x.value <= 2100 && !x.scale && !x.cur));
  if (!num) return null;
  const sym = { PHP: "₱", USD: "$", EUR: "€", GBP: "£" }[num.cur] ?? "";
  const letter = num.scale ? { k: "K", thousand: "K", libo: "K", m: "M", mn: "M", million: "M", milyon: "M", b: "B", bn: "B", billion: "B", bilyon: "B", trillion: "T" }[num.scale] : "";
  const base = num.scale ? String(parseFloat(num.num)) : num.value.toLocaleString("en-US", { maximumFractionDigits: 3 });
  const value = `${sym}${base}${letter}${num.pct ? "%" : ""}`;
  if (value.length > 8) return null;
  const orig = new Map();
  for (const w of quote.match(/[\p{L}\p{N}]+/gu) ?? []) if (!orig.has(norm(w))) orig.set(norm(w), w);
  const words = (s) => (s.match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => orig.get(w) ?? w);
  const after = n.slice(num.index + num.raw.length).split(/[,.;:()"!?]/)[0];
  // label = the words right after the number; if they do not form a noun phrase, show no figure rather than a bad caption
  const label = words(after).slice(0, 5);
  if (label.length < 2 || NOT_A_LABEL.has(norm(label[0]))) return null;
  return { value, label: label.join(" ").slice(0, 40).trim() };
}
