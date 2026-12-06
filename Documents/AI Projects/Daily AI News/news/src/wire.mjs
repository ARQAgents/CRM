// Detects a wire-service byline in an article that a local outlet republished ("MANILA (Reuters) - ...", "By AFP").
// Only byline-shaped mentions count: a story that merely says "Reuters reported" is not a reprint.
const WIRES = [
  ["Reuters", "Reuters"], ["AFP", "AFP"], ["Agence France-Presse", "AFP"], ["AP", "AP"], ["Associated Press", "AP"],
  ["Bloomberg", "Bloomberg"], ["Xinhua", "Xinhua"], ["Kyodo", "Kyodo"], ["UPI", "UPI"], ["Dow Jones", "Dow Jones"],
];
const NAMES = WIRES.map(([n]) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
const PATTERNS = [
  new RegExp(String.raw`\(\s*(${NAMES})\s*\)`), // MANILA (Reuters) -
  new RegExp(String.raw`^\s*(?:by\s+)?(${NAMES})(?:\s+(?:and|with)\s+[A-Z][\w.]+)?\s*[-–—:|]\s`, "i"), // "Reuters - ..." at the very start
  new RegExp(String.raw`\b(?:by|with reports? from|reports? from|source|via|courtesy of|contributed by)\s*:?\s+(${NAMES})\b`, "i"),
  new RegExp(String.raw`(?:^|[\s.])[-–—/]\s*(${NAMES})\s*$`), // "... - Reuters" at the end
];
const canon = (raw) => (WIRES.find(([n]) => n.toLowerCase() === raw.toLowerCase()) ?? [null, raw])[1];

// Returns the wire's canonical name, or null. Looks only at the first and last ~350 chars (where bylines live).
export function detectWire(text, outlet = "") {
  const t = String(text).replace(/\s+/g, " ").trim();
  const zones = [t.slice(0, 350), t.slice(-350)];
  for (const z of zones) {
    for (const re of PATTERNS) {
      const m = z.match(re);
      if (!m) continue;
      // "AP"/"UPI"/"AFP" are matched case-sensitively so words like "ap" or "upi" never count
      const raw = m[1];
      const name = canon(raw);
      if (raw.length <= 4 && raw !== raw.toUpperCase()) continue;
      if (outlet && outlet.toLowerCase().includes(name.toLowerCase())) return null; // the outlet IS the wire
      return name;
    }
  }
  return null;
}
