// Taglish -> Kokoro phonemes (Mayumi's reference in tts/lexicon/ + rules in tagalog-g2p.mjs).
// Lookup order per word: names/companies (case-sensitive, multi-word) -> acronyms -> Tagalog lexicon -> English
// (Manila-anchor override, keep_english list, eSpeak) -> orthographic English -> Tagalog rules. Default is TAGALOG.
// Digits are spoken in English (numbers.mjs). No dots ever reach the phoneme string (each one is a full stop).
import { phonemize as espeak } from "phonemizer";
import { LEXICON, NAMES, MAX_NAME_WORDS, FIL_PRON, KEEP_ENGLISH, ACRONYMS, LETTER_NAMES } from "./lexicon-data.mjs";
import { tagalogG2P, isHyphenPrefix } from "./tagalog-g2p.mjs";
import { expandNumbers, englishNumber, SPAN_OPEN, SPAN_CLOSE } from "./numbers.mjs";

const PUNCT = /^[,.;:!?—…"«»“”]+$/;
const DOTTED_ACRONYM = /^(?:\p{L}\.){2,}$/u;
const TOKEN = /(?:\p{L}\.){2,}|[\p{L}\p{N}][\p{L}\p{N}'’-]*[\p{L}\p{N}]|[\p{L}\p{N}]|[,.;:!?—…"«»“”]+/gu;

/** Stressed-vowel variants for the A/B (applied to every Tagalog-rule/lexicon word): plain = Mayumi's reference IPA. */
export const VOWEL_VARIANTS = ["plain", "long", "open", "long-noglottal"];
// Winner of the Whisper-CER A/B on held-out lines (see voice-dataset/training/tl_eval_cer.py): stressed vowel lengthened, no glottal stops.
export const DEFAULT_VOWELS = "long-noglottal";
function applyVowels(ipa, variant) {
  if (variant === "plain") return ipa;
  if (variant === "long-noglottal") ipa = ipa.replace(/ʔ/g, "");
  return ipa.replace(/ˈ([^aeiou]*)([aeiou])/g, (_, onset, v) => variant.startsWith("long") ? `ˈ${onset}${v}ː` : `ˈ${onset}${v === "e" ? "ɛ" : v === "o" ? "ɔ" : v}`);
}

/** Filipino letter names, secondary stress on all but the last letter: OTP -> ˌotiˈpi. */
function spell(letters) {
  const l = [...letters.toLowerCase()].map((c) => LETTER_NAMES[c] ?? c);
  return l.map((x, i) => (i === l.length - 1 ? "ˈ" : "ˌ") + x).join("");
}

const orthoEnglish = (w) => /th|ph|ck|ee|sh|(?<![aeiou])w[^aeiou]|[cfqvxz]/.test(w);
const isEnglishWord = (w) => KEEP_ENGLISH.has(w) || (w.endsWith("s") && KEEP_ENGLISH.has(w.slice(0, -1)));

/** One word -> { ipa } (final) or { en } (needs eSpeak) . */
function wordItem(tok, vowels, atStart) {
  const bare = tok.replace(/\./g, "");
  if (NAMES.has(tok)) return { ipa: NAMES.get(tok) };
  if (ACRONYMS.has(bare)) return { ipa: ACRONYMS.get(bare) };
  const w = bare.toLowerCase().replace(/’/g, "'");
  if (/^\p{Lu}$/u.test(bare) || (DOTTED_ACRONYM.test(tok))) return { ipa: spell(bare) };              // initials, A.B.C.
  if (/^\p{Lu}{2,}s?$/u.test(bare)) return { ipa: spell(bare.replace(/s$/, "")) + (bare.endsWith("s") ? "s" : "") };
  if (LEXICON.has(w)) return { ipa: applyVowels(LEXICON.get(w), vowels) };
  if (FIL_PRON.has(w)) return { ipa: FIL_PRON.get(w) };
  if (isEnglishWord(w)) return { en: w };
  if (/\d/.test(w)) return null;
  const capitalized = /^\p{Lu}/u.test(bare) && !atStart;
  if (!capitalized && orthoEnglish(w) && !/-/.test(w)) return { en: w };
  return { ipa: applyVowels(tagalogG2P(w, { capitalized: /^\p{Lu}/u.test(bare) }), vowels) };
}

async function englishPhonemes(text) {
  const p = (await espeak(text, "en-us")).join(" ");
  // the same clean-up kokoro-js applies to eSpeak output
  return p.replace(/ʲ/g, "j").replace(/r/g, "ɹ").replace(/x/g, "k").replace(/ɬ/g, "l");
}

/** Tagalog prefix + English stem as ONE word (nag-download -> naɡˈdaʊnloʊd): prefix unstressed, ʔ before a vowel-initial stem. */
async function hyphenated(tok, vowels) {
  const [prefix, ...rest] = tok.split("-");
  const stem = rest.join("-");
  const sw = stem.toLowerCase();
  const stemEnglish = FIL_PRON.has(sw) || isEnglishWord(sw);
  if (!stemEnglish || !isHyphenPrefix(prefix.toLowerCase())) return null;
  const pre = prefix.toLowerCase() === "i" ? "ʔi" : tagalogG2P(prefix).replace("ˈ", "");
  let ipa = FIL_PRON.get(sw) ?? await englishPhonemes(sw);
  if (!ipa.includes("ˈ")) ipa = "ˈ" + ipa;
  return pre + (/^[aeiou]/.test(sw) && pre.at(-1) !== "ʔ" ? "ʔ" : "") + ipa;
}

/** Mixed Taglish sentence -> phoneme string for Kokoro's tokenizer. */
export async function taglishToPhonemes(text, { vowels = DEFAULT_VOWELS } = {}) {
  text = expandNumbers(text);
  const parts = [];
  let eng = [];
  const flush = async () => { if (eng.length) { parts.push(await englishPhonemes(eng.join(" "))); eng = []; } };
  const pushEnglishWords = async (words) => {
    for (const w of words) { const fp = FIL_PRON.get(w.toLowerCase()); if (fp) { await flush(); parts.push(fp); } else eng.push(w); }
  };
  const segments = text.split(new RegExp(`${SPAN_OPEN}([^${SPAN_CLOSE}]*)${SPAN_CLOSE}`));
  for (const [si, seg] of segments.entries()) {
    if (si % 2 === 1) { await pushEnglishWords(seg.split(" ")); continue; }   // numbers: one English chunk
    const tokens = seg.match(TOKEN) || [];
    if (si === segments.length - 1 && DOTTED_ACRONYM.test(tokens.at(-1) ?? "") && /\.\s*$/.test(seg)) tokens.push("."); // acronym ending the sentence
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (PUNCT.test(tok)) { await flush(); parts.push(tok); continue; }
      let n = 1;                                                                  // multi-word names: Metro Manila, Globe Telecom
      for (let k = Math.min(MAX_NAME_WORDS, tokens.length - i); k > 1; k--) {
        const g = tokens.slice(i, i + k);
        if (g.every((t) => !PUNCT.test(t)) && NAMES.has(g.join(" "))) { await flush(); parts.push(NAMES.get(g.join(" "))); n = k; break; }
      }
      if (n > 1) { i += n - 1; continue; }
      const hy = tok.includes("-") && !NAMES.has(tok) && !LEXICON.has(tok.toLowerCase()) ? await hyphenated(tok, vowels) : null;
      if (hy) { await flush(); parts.push(hy); continue; }
      if (/\d/.test(tok) && !NAMES.has(tok)) {                                   // 5G, GPT-4: digits read in English
        const pieces = tok.replace(/(\d+)/g, (d) => ` ${SPAN_OPEN}${englishNumber(+d)}${SPAN_CLOSE} `).split(/[\s-]+/).filter(Boolean);
        for (const p of pieces) {
          if (p.startsWith(SPAN_OPEN)) await pushEnglishWords(p.slice(1, -1).split(" "));
          else { const it = wordItem(p, vowels, false); if (it?.ipa) { await flush(); parts.push(it.ipa); } else eng.push(p); }
        }
        continue;
      }
      const it = wordItem(tok, vowels, i === 0);
      if (it.ipa !== undefined) { await flush(); parts.push(it.ipa); } else eng.push(it.en);
    }
  }
  await flush();
  return parts.join(" ").replace(/ ([,.;:!?—…])/g, "$1").replace(/\s+/g, " ").trim();
}
