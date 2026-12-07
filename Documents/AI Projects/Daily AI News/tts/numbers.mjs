// Digits -> English words before G2P (numbers.md: Filipino news speech says digits in English, even inside a Tagalog
// sentence: "three point two percent", "twenty twenty-six", "three hundred fifty pesos"). Numbers the script already
// spells in Tagalog (labing-anim, isang daan) are not touched. Output wraps each English phrase in SPAN_OPEN/SPAN_CLOSE
// so taglish.mjs routes it to eSpeak as one chunk.
export const SPAN_OPEN = "\u0001", SPAN_CLOSE = "\u0002";
const span = (s) => `${SPAN_OPEN}${s}${SPAN_CLOSE}`;

const ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const SCALES = [[1e12, "trillion"], [1e9, "billion"], [1e6, "million"], [1e3, "thousand"]];
const two = (n) => (n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? " " + ONES[n % 10] : ""));
const three = (n) => [n >= 100 && `${ONES[Math.floor(n / 100)]} hundred`, n % 100 && two(n % 100)].filter(Boolean).join(" ");

export function englishNumber(n) {
  if (n === 0) return "zero";
  const parts = [];
  for (const [v, name] of SCALES) if (n >= v) { parts.push(`${three(Math.floor(n / v))} ${name}`); n %= v; }
  if (n) parts.push(three(n));
  return parts.join(" ");
}
export function englishYear(n) {
  if (n >= 2000 && n < 2010) return n === 2000 ? "two thousand" : `two thousand ${ONES[n - 2000]}`;
  const lo = n % 100;
  return `${two(Math.floor(n / 100))} ${lo === 0 ? "hundred" : lo < 10 ? "oh " + ONES[lo] : two(lo)}`;
}
const digitsWords = (s) => [...s].map((d) => ONES[d]).join(" ");
const ORD_IRREG = { one: "first", two: "second", three: "third", five: "fifth", eight: "eighth", nine: "ninth", twelve: "twelfth" };
function englishOrdinal(n) {
  const w = englishNumber(n).split(" "), last = w.pop();
  const o = ORD_IRREG[last] ?? (last.endsWith("y") ? last.slice(0, -1) + "ieth" : last + "th");
  return [...w, o].join(" ");
}
const TL_ORD = "_ una ikalawa ikatlo ikaapat ikalima ikaanim ikapito ikawalo ikasiyam ikasampu".split(" ");

const NUM = String.raw`\d+(?:\.\d+)?`;
const RE = new RegExp(
  String.raw`\bika-(\d+)\b|\b(\d+)(?:st|nd|rd|th)\b|\b(19|20)(\d)0s\b|\b(\d{1,2}):(\d{2})\b` +
  String.raw`|(₱|\$|\bPHP\s?)?(?<![\p{L}\d.])(${NUM})(?:\s?[-–]\s?(${NUM}))?(?:([KMBT])(?![\p{L}\d])|(?![\p{L}\d]))(\s?%)?(?:\s+(trillion|billion|million|thousand)(?![\p{L}]))?`,
  "giu");
const SUFFIX = { K: "thousand", M: "million", B: "billion", T: "trillion" };
const DECADE = { 1: "tens", 2: "twenties", 3: "thirties", 4: "forties", 5: "fifties", 6: "sixties", 7: "seventies", 8: "eighties", 9: "nineties" };

function cardinal(s, { allowYear }) {
  const [int, dec] = s.split(".");
  if (int.length > 15) return digitsWords(int);
  if (!dec && int.length >= 4 && int[0] === "0") return digitsWords(int);        // phone numbers, codes: 0917
  if (allowYear && !dec && int.length === 4 && +int >= 1900 && +int <= 2099) return englishYear(+int);
  return englishNumber(+int) + (dec ? " point " + digitsWords(dec) : "");
}

export function expandNumbers(text) {
  return text.replace(RE, (m, ika, ord, dc, dd, hh, mm, cur, a, b, suf, pct, unit) => {
    if (ika) { const n = +ika; return n < 11 ? TL_ORD[n] : span(englishOrdinal(n)); }
    if (ord) return span(englishOrdinal(+ord));
    if (dc) return span(`${two(+dc)} ${dd === "0" ? "hundreds" : DECADE[dd]}`);
    if (hh) return span(+mm === 0 ? englishNumber(+hh) : `${englishNumber(+hh)} ${+mm < 10 ? "oh " + ONES[+mm] : two(+mm)}`);
    const scale = (suf && SUFFIX[suf.toUpperCase()]) || unit?.toLowerCase();
    const plainNumber = !cur && !pct && !scale && !b;
    const say = (s) => cardinal(s, { allowYear: plainNumber });
    const money = cur ? (cur[0] === "$" ? ["dollars", "dollar", "cents"] : ["pesos", "piso", "centavos"]) : null;
    if (money && !scale && !b && a === "1") return "isang " + money[1];       // ₱1 -> "isang piso"
    if (money && !scale && !b && /^\d+\.\d\d$/.test(a)) {                    // ₱12.50 -> twelve pesos and fifty centavos
      const [p, c] = a.split(".");
      return span(+c ? `${englishNumber(+p)} ${money[0]} and ${englishNumber(+c)} ${money[2]}` : `${englishNumber(+p)} ${money[0]}`);
    }
    let words = say(a) + (b ? ` to ${say(b)}` : "");
    if (scale) words += ` ${scale}`;
    if (pct) words += " percent";
    if (money) words += ` ${money[0]}`;
    return span(words);
  });
}
