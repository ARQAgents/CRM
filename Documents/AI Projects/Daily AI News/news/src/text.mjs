// Text helpers shared by clustering, scoring and verification. Pure functions only.
export { stripHtml } from "./html.mjs";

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

// Untrusted text -> safe text: NFKC, control/format/private-use characters (zero-width, bidi, tags) removed, whitespace collapsed.
export function sanitize(s) {
  return String(s ?? "").normalize("NFKC").replace(/[\p{Cc}\s]+/gu, " ").replace(/[\p{Cf}\p{Co}\p{Cs}\p{Cn}]/gu, "").replace(/\s+/g, " ").trim();
}

// A word mixing Latin with Cyrillic or Greek letters is a homoglyph trick.
export function hasMixedScript(s) {
  for (const w of String(s).match(/[\p{L}\p{M}]+/gu) ?? []) {
    if (/\p{Script=Latin}/u.test(w) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(w)) return w;
  }
  return null;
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

// Classify each word: acr (WORD, 5G), camel (OpenAI, iPhone), capnum (Gemini2), cap (Name), low.
// `start` = first word of a sentence/field/clause opener.
export function scanWords(text) {
  const out = [];
  for (const m of text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu)) {
    const raw = m[0].split(/['’]/)[0];
    const before = text.slice(0, m.index).trimEnd();
    const start = before === "" || /[.!?:;\n"“”(\[]$/.test(before);
    let kind = "low";
    if (/^[\p{Lu}\p{N}]{2,}$/u.test(raw) && /\p{Lu}/u.test(raw)) kind = "acr";
    else if (/\p{Ll}\p{Lu}/u.test(raw)) kind = "camel";
    else if (/^\p{Lu}\p{L}*\p{N}/u.test(raw)) kind = "capnum";
    else if (/^\p{Lu}\p{Ll}+$/u.test(raw)) kind = "cap";
    out.push({ word: raw, kind, start, i: m.index, hy: text[m.index + m[0].length] === "-", norm: norm(raw) });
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

// ---------- numbers ----------
const SCALE = { k: 1e3, thousand: 1e3, libo: 1e3, m: 1e6, mn: 1e6, million: 1e6, milyon: 1e6, b: 1e9, bn: 1e9, billion: 1e9, bilyon: 1e9, trillion: 1e12 };
const CUR = { "₱": "PHP", php: "PHP", "php.": "PHP", p: "PHP", pesos: "PHP", peso: "PHP", piso: "PHP", $: "USD", "us$": "USD", usd: "USD", dollar: "USD", dollars: "USD", "€": "EUR", eur: "EUR", euro: "EUR", euros: "EUR", "£": "GBP" };
const ORD = new Set(["st", "nd", "rd", "th"]);
// Measurement/time units that must agree between output and source (5 days != 5 years). Values are canonical names.
export const UNITS = {
  second: "second", seconds: "second", sec: "second", secs: "second", segundo: "second",
  minute: "minute", minutes: "minute", min: "minute", mins: "minute", minuto: "minute",
  hour: "hour", hours: "hour", hr: "hour", hrs: "hour", oras: "hour",
  day: "day", days: "day", araw: "day", week: "week", weeks: "week", wk: "week", wks: "week", linggo: "week",
  month: "month", months: "month", buwan: "month", year: "year", years: "year", yr: "year", yrs: "year", taon: "year",
  decade: "decade", decades: "decade", century: "century", centuries: "century",
  mbps: "mbps", gbps: "gbps", kbps: "kbps", gb: "gb", mb: "mb", tb: "tb", kb: "kb", kw: "kw", mw: "mw", gw: "gw", mwh: "mwh", gwh: "gwh",
  hz: "hz", mhz: "mhz", ghz: "ghz", kg: "kg", km: "km", x: "x", s: "s",
};
const NUM_RE = /(?<![\p{L}\p{N}.])(?:(₱|php\.?|p(?=\d)|\$|us\$|usd|€|eur|£)\s?)?(\d+(?:\.\d+)?)(\p{L}*)/gu;
const T_SCALE = /^[\s-]?(thousand|million|billion|trillion|libo|milyon|bilyon)(?![\p{L}])/u;
const T_PCT = /^[\s-]?(%|percent|per cent|porsyento|porsiyento)(?![\p{L}])/u;
const T_CUR = /^[\s-]?(pesos?|piso|dollars?|usd|php|euros?)(?![\p{L}])/u;
const T_UNIT = /^[\s-]?([\p{L}]+)(?![\p{L}])/u;

// Numbers from already-normalized text: {value, cur, pct, unit, num, scale, raw, index}.
export function parseNumbers(normText) {
  const out = [];
  for (const m of normText.matchAll(NUM_RE)) {
    let cur = CUR[m[1]] ?? null, scale = null, unit = null, pct = false;
    const glued = m[3];
    if (glued) {
      if (SCALE[glued] != null) scale = glued;
      else if (ORD.has(glued)) { /* 3rd -> 3 */ }
      else if (UNITS[glued]) unit = UNITS[glued];
      else continue; // 5G, 4o, 3D: a name, not a number
    }
    let end = m.index + m[0].length;
    const tail = (re) => { const t = re.exec(normText.slice(end, end + 24)); if (t) end += t[0].length; return t; };
    if (!glued) { const s = tail(T_SCALE); if (s) scale = s[1]; }
    if (!unit) {
      const p = tail(T_PCT);
      if (p) pct = true;
      else if (!cur) { const c = tail(T_CUR); if (c) cur = CUR[c[1]] ?? "PHP"; }
      if (!pct && !cur) { const u = T_UNIT.exec(normText.slice(end, end + 24)); if (u && UNITS[u[1]] && u[1] !== "x" && u[1] !== "s") { unit = UNITS[u[1]]; end += u[0].length; } }
    }
    const value = Number((parseFloat(m[2]) * (scale ? SCALE[scale] : 1)).toPrecision(12));
    out.push({ value, cur, pct, unit, num: m[2], scale, raw: normText.slice(m.index, end).trim(), index: m.index });
  }
  return out;
}

// ---------- spelled-out numbers ----------
const W_UNITS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  isa: 1, isang: 1, dalawa: 2, dalawang: 2, tatlo: 3, tatlong: 3, apat: 4, lima: 5, limang: 5, anim: 6, pito: 7, pitong: 7, walo: 8, walong: 8, siyam: 9, sampu: 10, sampung: 10 };
const W_TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, dalawampu: 20, tatlumpu: 30, apatnapu: 40, limampu: 50, animnapu: 60, pitumpu: 70, walumpu: 80, siyamnapu: 90 };
const W_SCALE = { thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12, libo: 1e3, milyon: 1e6, bilyon: 1e9 };
const W_HUNDRED = new Set(["hundred", "daan"]);
const TL_SCALE = new Set(["daan", "libo", "milyon", "bilyon"]); // bare, these are ordinary words ("daan" = road/way); they count only after a multiplier
const W_ALL = (w) => w in W_UNITS || w in W_TENS || w in W_SCALE || W_HUNDRED.has(w) || w === "labing" || w === "dozen";
const WP_PCT = new Set(["percent", "porsyento", "porsiyento"]);
const WP_CUR = { peso: "PHP", pesos: "PHP", piso: "PHP", dollar: "USD", dollars: "USD" };

// Words that assert a quantity without a digit: must appear in the source to be used.
export const MULT_WORDS = /\b(doubled|doubling|tripled|quadrupled|quintupled|halved|dozens?|hundreds|thousands|millions|billions|twice|thrice|triple|half of|kalahati|(?:one|two|three|four|a)[- ](?:third|thirds|fourth|fifth|fifths|quarter|quarters|half))\b/g;

// Spelled-out numbers from normalized text: {value, scale (has hundred/thousand/...), pct, cur, unit, raw}.
export function parseWordNumbers(normText) {
  const words = [...normText.matchAll(/[\p{L}]+/gu)].map((m) => ({ w: m[0], i: m.index }));
  const out = [];
  for (let k = 0; k < words.length; k++) {
    let w = words[k].w;
    const article = (w === "a" || w === "an") && k + 1 < words.length && (W_SCALE[words[k + 1].w] || W_HUNDRED.has(words[k + 1].w) || words[k + 1].w === "dozen");
    if (!article && !W_ALL(w)) continue;
    // never inside a hyphenated compound with a non-number word ("magbibigay-daan"), nor a bare Tagalog scale word
    const nw = (x) => x != null && W_ALL(x.w);
    if ((normText[words[k].i - 1] === "-" && !nw(words[k - 1])) || (normText[words[k].i + w.length] === "-" && !nw(words[k + 1]))) continue;
    if (!article && TL_SCALE.has(w)) continue;
    // "5 billion", "2.5 million": the digit parser owns it
    if ((w in W_SCALE || W_HUNDRED.has(w)) && /[\d%]$/.test(normText.slice(0, words[k].i).trimEnd())) continue;
    if (!article && w === "dozen") continue;
    let total = 0, cur = 0, scale = false, j = k, any = false;
    if (article) { cur = 1; j++; }
    for (; j < words.length; j++) {
      w = words[j].w;
      const prev = words[j - 1]?.w;
      if (w === "and" || w === "at" || w === "na" || w === "ng") {
        const nx = words[j + 1]?.w;
        if (any && nx && W_ALL(nx) && (w !== "na" && w !== "ng" || prev in W_UNITS)) continue;
        break;
      }
      if (w === "labing") { cur += 10; any = true; continue; }
      if (w in W_UNITS) { if (prev === "labing") cur += 0; cur += W_UNITS[w]; any = true; }
      else if (w in W_TENS) { cur += W_TENS[w]; any = true; }
      else if (W_HUNDRED.has(w)) { cur = (cur || 1) * 100; scale = true; any = true; }
      else if (w in W_SCALE) { total += (cur || 1) * W_SCALE[w]; cur = 0; scale = true; any = true; }
      else if (w === "dozen") { cur = (cur || 1) * 12; scale = true; any = true; }
      else break;
    }
    if (!any) continue;
    let end = j, pct = false, curr = null, unit = null;
    const nx = words[end]?.w;
    if (nx && WP_PCT.has(nx)) { pct = true; end++; }
    else if (nx === "per" && words[end + 1]?.w === "cent") { pct = true; end += 2; }
    else if (nx && WP_CUR[nx]) { curr = WP_CUR[nx]; end++; }
    else if (nx && UNITS[nx] && nx !== "x" && nx !== "s") unit = UNITS[nx];
    const last = words[end - 1];
    out.push({ value: total + cur, scale, pct, cur: curr, unit, raw: normText.slice(words[k].i, last.i + last.w.length) });
    k = Math.max(k, end - 1);
  }
  return out;
}

// ---------- dates ----------
const MONTHS = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|enero|pebrero|marso|abril|mayo|hunyo|hulyo|agosto|setyembre|oktubre|nobyembre|disyembre";
const MON_ID = { ene: 1, jan: 1, feb: 2, peb: 2, mar: 3, apr: 4, abr: 4, may: 5, jun: 6, hun: 6, jul: 7, hul: 7, aug: 8, ago: 8, sep: 9, set: 9, oct: 10, okt: 10, nov: 11, nob: 11, dec: 12, dis: 12 };
const mon = (s) => MON_ID[s.slice(0, 3).toLowerCase()];
const DATE_A = new RegExp(String.raw`\b(${MONTHS})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b`, "gi");
const DATE_B = new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(${MONTHS})\b\.?(?:,?\s+(\d{4}))?`, "gi");
// lowercase "may" is the Tagalog/English word, not the month
const isMonthWord = (w) => !(w.toLowerCase() === "may" && w[0] !== "M");

// Month-day(-year) dates (any case; pass sanitized, un-lowercased text so "may 5 firms" is not May 5): [{m, d, y|null, start, end}].
export function parseDates(text) {
  const out = [];
  for (const m of text.matchAll(DATE_A)) if (isMonthWord(m[1])) out.push({ m: mon(m[1]), d: +m[2], y: m[3] ? +m[3] : null, start: m.index, end: m.index + m[0].length });
  for (const m of text.matchAll(DATE_B)) if (isMonthWord(m[2])) out.push({ m: mon(m[2]), d: +m[1], y: m[3] ? +m[3] : null, start: m.index, end: m.index + m[0].length });
  return out.filter((d) => d.d >= 1 && d.d <= 31);
}

export function blankSpans(text, spans) {
  let out = text;
  for (const s of spans) out = out.slice(0, s.start) + " ".repeat(s.end - s.start) + out.slice(s.end);
  return out;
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
