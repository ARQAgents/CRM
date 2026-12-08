// Everything shown in Telegram is plain text (no parse_mode). Article-derived strings are normalised before they are shown,
// hashed or posted, so the approver sees exactly the bytes that get approved and published: NFKC, then every format,
// control (tab and newline stay), private-use, surrogate and blank-filler character is removed.
const INVIS = /[\p{Cf}\p{Co}\p{Cs}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029\u3164\uFFA0\u2800\u00AD\u034F\u115F\u1160\u17B4\u17B5\u202F\u180B-\u180F\uFE00-\uFE0F\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
export function clean(s) {
  let t = String(s ?? "").replace(/\r\n?/g, "\n");
  for (let i = 0; i < 4; i++) { const n = t.replace(INVIS, "").normalize("NFKC").replace(INVIS, ""); if (n === t) break; t = n; }
  return t;
}
// one line, no length limit: for fields that must be a single line both in the card and in what is posted
export const flat = (s) => clean(s).replace(/\s+/g, " ").trim();
export const oneLine = (s, max = 400) => { const t = flat(s); return t.length > max ? `${t.slice(0, max - 1)}\u2026` : t; };
// Error text from an outside service, bound for Telegram or saved state: one line, secrets masked, capped.
export const redactErr = (s, max = 200) => oneLine(shortWinPaths(String(s ?? "")).replace(/(bearer\s+|(?:access_token|token|secret|password|authorization|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, "$1[redacted]").replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]"), max);

// Paths in error text shrink to the file name: a chat message never shows where things live on the machine.
// Windows drive paths and UNC paths may contain spaces: take everything up to a quote, a closing paren or the end of the line, keep the last segment.
// (A drive letter must stand alone, so "https://x" is not a path.)
const lastSegment = (m) => m.slice(Math.max(m.lastIndexOf("\\"), m.lastIndexOf("/")) + 1);
export const shortWinPaths = (s) => String(s ?? "").replace(/(?:(?<![A-Za-z0-9])[A-Za-z]:|\\\\[^\\/\s"')]+)[\\/][^"')\r\n]*/g, lastSegment);
export const shortPaths = (s) => shortWinPaths(s).replace(/\/(?:[^\s\\/"'()]+\/)+([^\s\\/"'()]+)/g, "$1");

// Telegram caps a message at 4096 chars; split at 3800 on a line break where possible, never inside a surrogate pair.
export function splitText(text, max = 3800) {
  const out = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    if (cut === max && /[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  out.push(rest);
  return out;
}
