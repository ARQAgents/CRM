// Detects a wire-service credit in an article that a local outlet republished. Only credit-shaped forms count; if in doubt, null
// (the story then credits the outlet only):
//   dateline   "MANILA (Reuters) -", "WASHINGTON, Dec 5 (AP) —"
//   byline     "By Jane Doe, Associated Press" at the start
//   start      "Reuters/ ..." or "Reuters - ..." at the very start
//   end credit "— Reuters", "with reports from Reuters", "(Reuters)" as the last words
// A passing mention ("a Reuters poll"), "by/via/source/courtesy of X" anywhere else, or an outlet-name substring never counts.
const WIRES = [
  ["Reuters", "Reuters"], ["REUTERS", "Reuters"], ["AFP", "AFP"], ["Agence France-Presse", "AFP"], ["AP", "AP"], ["Associated Press", "AP"], ["ASSOCIATED PRESS", "AP"],
  ["Bloomberg", "Bloomberg"], ["BLOOMBERG", "Bloomberg"], ["Xinhua", "Xinhua"], ["Kyodo", "Kyodo"], ["UPI", "UPI"], ["Dow Jones", "Dow Jones"],
];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NAMES = [...WIRES].sort((a, b) => b[0].length - a[0].length).map(([n]) => esc(n)).join("|");
const D = "[-–—]";
const FORMS = [
  ["dateline", [new RegExp(String.raw`^[^()]{0,70}\(\s*(${NAMES})\s*\)\s*${D}`, "u")], "start"],
  ["byline", [new RegExp(String.raw`^\s*By\s+(?:[\p{Lu}][\p{L}.'’-]*,?\s+(?:and\s+|of\s+)?){0,4}(?:the\s+)?(${NAMES})(?![\p{L}\p{N}])`, "u")], "start"],
  ["start credit", [new RegExp(String.raw`^\s*(${NAMES})\s*(?:\/|${D}\s)`, "u")], "start"],
  ["end credit", [
    new RegExp(String.raw`${D}\s*(${NAMES})\s*\.?\s*$`, "u"),
    new RegExp(String.raw`with reports? from\s+(${NAMES})(?![\p{L}\p{N}])[^.]{0,40}\.?\s*$`, "iu"),
    new RegExp(String.raw`\(\s*(${NAMES})\s*\)\s*\.?\s*$`, "u"),
  ], "end"],
];
const canon = (raw) => (WIRES.find(([n]) => n === raw) ?? [null, raw])[1];
// word-boundary test (never substring: the outlet "Rappler" must not match the wire "AP"); short acronyms are case-sensitive
const hasWord = (text, name) => new RegExp(String.raw`(?<![\p{L}\p{N}])${esc(name)}(?![\p{L}\p{N}])`, name.length <= 3 ? "u" : "iu").test(text);
export const outletIsWire = (outlet, wire) => !!outlet && WIRES.some(([n, c]) => c === wire && hasWord(outlet, n));
// The wire an outlet name or domain IS ("Reuters", "AP News", "reuters.com"), else null.
export const wireOfOutlet = (outlet = "") => WIRES.find(([n]) => hasWord(String(outlet), n))?.[1] ?? null;

// {wire, form, evidence} or null. Looks only at the first and last ~350 chars (where credits live).
export function detectWireEvidence(text, outlet = "") {
  const t = String(text).replace(/\s+/g, " ").trim();
  const zones = { start: t.slice(0, 350), end: t.slice(-200) };
  for (const [form, res, zone] of FORMS) {
    for (const re of res) {
      const m = zones[zone].match(re);
      if (!m) continue;
      const wire = canon(m[1]);
      if (outletIsWire(outlet, wire)) continue; // the outlet IS the wire: not a reprint; keep looking
      return { wire, form, evidence: m[0].trim().slice(0, 120) };
    }
  }
  return null;
}

export const detectWire = (text, outlet = "") => detectWireEvidence(text, outlet)?.wire ?? null;
