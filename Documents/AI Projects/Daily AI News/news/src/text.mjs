// Text helpers shared by clustering, scoring and verification. Pure functions only.
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", hellip: "…", ndash: "–", mdash: "—", copy: "©" };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

export function stripHtml(html) {
  return decodeEntities(
    String(html).replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ").trim();
}

// NFKC, lowercase, strip diacritics, unify quotes/dashes, drop digit-group commas.
export function norm(s) {
  return String(s ?? "").normalize("NFKC").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[‘’‚′`´]/g, "'").replace(/[“”„″]/g, '"').replace(/[‐‑‒–—―−]/g, "-")
    .replace(/(\d),(?=\d{3})/g, "$1").replace(/\s+/g, " ").trim();
}

export function stripOutlet(title) {
  return title.replace(/\s+[-–—|]\s+([^-–—|]{2,40})$/, (m, o) => (o.trim().split(/\s+/).length <= 4 ? "" : m)).trim();
}

export function tokens(text, stop) {
  const out = new Set();
  for (const t of norm(text).match(/[\p{L}\p{N}]+/gu) ?? []) if ((t.length >= 2 || /\d/.test(t)) && !stop.has(t)) out.add(t);
  return out;
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let i = 0;
  for (const x of a) if (b.has(x)) i++;
  return i / (a.size + b.size - i);
}

export const intersectSize = (a, b) => { let i = 0; for (const x of a) if (b.has(x)) i++; return i; };

// Classify each word: acr (WORD, 5G), camel (OpenAI, iPhone), cap (Name), low. `start` = first word of a sentence.
export function scanWords(text) {
  const out = [];
  for (const m of text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu)) {
    const raw = m[0].split(/['’]/)[0];
    const before = text.slice(0, m.index).trimEnd();
    const start = before === "" || /[.!?:;\n"“”(\[]$/.test(before);
    let kind = "low";
    if (/^[\p{Lu}\p{N}]{2,}$/u.test(raw) && /\p{Lu}/u.test(raw)) kind = "acr";
    else if (/\p{Ll}\p{Lu}/u.test(raw)) kind = "camel";
    else if (/^\p{Lu}\p{Ll}+$/u.test(raw)) kind = "cap";
    out.push({ word: raw, kind, start, norm: norm(raw) });
  }
  return out;
}

// Named entities for clustering: normalized tokens of acronyms/camelCase/capitalized words not in the stoplist.
export function entities(text, stop) {
  const out = new Set();
  for (const w of scanWords(text)) {
    if (w.kind === "low" || stop.has(w.norm) || (w.kind === "cap" && w.norm.length < 3)) continue;
    out.add(w.norm);
  }
  return out;
}

const SCALE = { k: 1e3, thousand: 1e3, libo: 1e3, m: 1e6, mn: 1e6, million: 1e6, milyon: 1e6, b: 1e9, bn: 1e9, billion: 1e9, bilyon: 1e9, trillion: 1e12 };
const CUR = { "₱": "PHP", php: "PHP", "php.": "PHP", p: "PHP", pesos: "PHP", peso: "PHP", piso: "PHP", $: "USD", "us$": "USD", usd: "USD", dollar: "USD", dollars: "USD", "€": "EUR", eur: "EUR", "£": "GBP" };
const NUM_RE = /(?<![\p{L}\p{N}.])(?:(₱|php\.?|p(?=\d)|\$|us\$|usd|€|eur|£)\s?)?(\d+(?:\.\d+)?)(?:\s?(k|m|b|bn|mn|thousand|million|billion|trillion|libo|milyon|bilyon))?(?![\p{L}\p{N}])(?:\s?(%|percent|porsyento|porsiyento)|\s(pesos?|piso|dollars?|usd|php)(?![\p{L}]))?/gu;

// Numbers from already-normalized text: {value, cur, pct, num, scale, raw}.
export function parseNumbers(normText) {
  const out = [];
  for (const m of normText.matchAll(NUM_RE)) {
    const cur = CUR[m[1]] ?? CUR[m[5]] ?? null;
    const value = Number((parseFloat(m[2]) * (SCALE[m[3]] ?? 1)).toPrecision(12));
    out.push({ value, cur, pct: !!m[4], num: m[2], scale: m[3] ?? null, raw: m[0].trim(), index: m.index });
  }
  return out;
}

const MONTHS = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|enero|pebrero|marso|abril|mayo|hunyo|hulyo|agosto|setyembre|oktubre|nobyembre|disyembre";
const MON_ID = { ene: 1, jan: 1, feb: 2, peb: 2, mar: 3, apr: 4, abr: 4, may: 5, jun: 6, hun: 6, jul: 7, hul: 7, aug: 8, ago: 8, sep: 9, set: 9, oct: 10, okt: 10, nov: 11, nob: 11, dec: 12, dis: 12 };
const mon = (s) => MON_ID[s.slice(0, 3)];
const DATE_A = new RegExp(String.raw`\b(${MONTHS})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b`, "g");
const DATE_B = new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(${MONTHS})\b\.?(?:,?\s+(\d{4}))?`, "g");

// Month-day(-year) dates from normalized text: [{m, d, y|null, start, end}].
export function parseDates(normText) {
  const out = [];
  for (const m of normText.matchAll(DATE_A)) out.push({ m: mon(m[1]), d: +m[2], y: m[3] ? +m[3] : null, start: m.index, end: m.index + m[0].length });
  for (const m of normText.matchAll(DATE_B)) out.push({ m: mon(m[2]), d: +m[1], y: m[3] ? +m[3] : null, start: m.index, end: m.index + m[0].length });
  return out.filter((d) => d.d >= 1 && d.d <= 31);
}

// Numbers worth using as clustering evidence: not years, not tiny integers.
export function clusterNumbers(text) {
  const out = new Set();
  for (const n of parseNumbers(norm(text))) {
    if (Number.isInteger(n.value) && n.value >= 1990 && n.value <= 2100 && !n.scale && !n.cur) continue;
    if (Number.isInteger(n.value) && n.value < 10 && !n.cur && !n.pct) continue;
    out.add(String(n.value) + (n.cur ?? "") + (n.pct ? "%" : ""));
  }
  return out;
}
