// Everything shown in Telegram is plain text (no parse_mode). Article-derived strings still get scrubbed:
// control characters, bidi overrides and zero-width characters can hide or reorder text in the approver's view.
const BAD = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;
export const clean = (s) => String(s ?? "").replace(/\r\n?/g, "\n").replace(BAD, "");
export const oneLine = (s, max = 400) => { const t = clean(s).replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };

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
