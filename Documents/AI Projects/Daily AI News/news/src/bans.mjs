// Things that must never reach a published script, headline or caption, whatever the source said.
// Scam/phishing shapes (links, handles, contact asks, payout bait), emoji, lookalike digits.
import { norm, hasMixedScript } from "./text.mjs";

const TLD = "com|ph|ly|me|co|net|org|io|ai|gg|gov|edu|app|dev|xyz|info|biz|ws|tv|cc|to|link|click|top|site|online|store|shop|page|live|ru|cn|tk|ml|ga|cf|gl|is|gd|sh";
const DOMAIN = new RegExp(String.raw`(?<![\p{L}\p{N}])[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:${TLD})(?![\p{L}\p{N}])`, "iu");
const URLISH = /\b(?:https?:\/\/|www\.)\S+/i;
const HANDLE = /(?:^|[\s(,])@[\w.]{2,}/;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const HASHTAG = /(?:^|[\s(,])#\p{L}/u;
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Presentation}\u{1F1E6}-\u{1F1FF}]/u;
const FOREIGN_DIGIT = /(?![0-9])\p{Nd}/u;
// Contact-me / payout-bait vocabulary. Plain mentions of WhatsApp or GCash in news stay legal.
const SCAM = [
  /\b(?:gcash|g-cash|paymaya|maya|bank|card)\s+(?:details|number|pin|password|credentials)\b/,
  /\bsend\s+(?:us|me|your|the)\b/,
  /\bclaim\s+(?:your|now|free|this|a prize|the prize|it)\b/,
  /\b(?:message|contact|text|dm|chat|join|add|reach)\s+(?:us|me|them|our|the admin)\b/,
  /\b(?:on|via|thru|through|at|sa)\s+(?:telegram|whatsapp|viber|messenger)\s+(?:to|for|at|number|group|channel)\b/,
  /\bt\.me\b|\bbit\.ly\b|\btinyurl\b/,
  /\bpromo\s*code\b|\bvoucher code\b|\bgiveaway\b|\bfree money\b|\blink in bio\b|\bclick (?:the |this )?link\b|\bwire transfer\b|\bone[- ]time password\b|\botp\b/,
];

// Violations [{type, token}] for one text. Hashtags are allowed only in the code-owned caption template.
// allowNames: exact outlet display names ("Newsbytes.PH") that would otherwise look like a domain. Only a standalone
// occurrence counts; "Newsbytes.PH.evil.com" or "xNewsbytes.PH" is still a domain.
export function banViolations(text, { allowHashtags = false, allowNames = [] } = {}) {
  const v = [];
  let t = String(text);
  for (const name of allowNames) {
    if (!name) continue;
    const n = name.toLowerCase();
    for (let from = 0, i; (i = t.toLowerCase().indexOf(n, from)) >= 0; ) {
      const before = t[i - 1] ?? " ", after = t[i + n.length] ?? " ";
      if (/[\p{L}\p{N}.\-/@]/u.test(before) || /[\p{L}\p{N}\-/@]/u.test(after) || /\.[\p{L}\p{N}]/u.test(t.slice(i + n.length, i + n.length + 2))) from = i + n.length;
      else t = `${t.slice(0, i)} ${t.slice(i + n.length)}`;
    }
  }
  const add = (type, token) => v.push({ type: "banned", token: `${type}: ${String(token).slice(0, 40)}` });
  let m;
  if ((m = t.match(URLISH))) add("link", m[0]);
  else if ((m = t.match(DOMAIN))) add("domain", m[0]);
  if ((m = t.match(EMAIL))) add("email", m[0]);
  else if ((m = t.match(HANDLE))) add("handle", m[0].trim());
  if (!allowHashtags && (m = t.match(HASHTAG))) add("hashtag", m[0].trim());
  if ((m = t.match(EMOJI))) add("emoji", m[0]);
  if ((m = t.match(FOREIGN_DIGIT))) add("non-ASCII digit", m[0]);
  const n = norm(t);
  for (const re of SCAM) if ((m = n.match(re))) add("scam wording", m[0]);
  const mixed = hasMixedScript(t);
  if (mixed) add("mixed-script word", mixed);
  return v;
}
