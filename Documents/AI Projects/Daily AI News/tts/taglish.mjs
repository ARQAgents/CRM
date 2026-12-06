// Taglish -> Kokoro phonemes. English words go through eSpeak (en-us), as Kokoro does itself;
// Tagalog words go through a rule-based Tagalog G2P (Tagalog spelling is close to phonetic).
import { createRequire } from "node:module";
import { phonemize as espeak } from "phonemizer";

const require = createRequire(import.meta.url);
const ENGLISH = new Set(require("an-array-of-english-words/index.json"));

// Always Tagalog, even when the same spelling is an English word (na, pa, may, lang, noon...).
const TL = new Set(`ang ng mga sa na ay at pa po ba may lang din rin daw raw kasi pero para naman talaga yung iyong ito iyan yan iyon yun dito diyan doon noon
ngayon bukas kahapon taon araw buwan linggo balita bansa pera trabaho manggagawa gobyerno presyo kuryente negosyo tao ano sino saan kailan bakit paano
kaya dahil kung kapag habang hanggang tungkol mula lahat bawat isa dalawa tatlo apat lima marami ilan konti mas pinaka sobra
siya sila tayo kami kayo ako ikaw ka ko mo niya nila natin namin ninyo atin amin inyo kanila kanya akin iyo
si ni kay kina sina nina ng'
hindi wala walang meron mayroon puwede pwede dapat gusto kailangan baka siguro sana muna pala nga kaya't
magandang maganda umaga hapon gabi salamat po opo oo naku grabe sige tara
pang mong nang o lunes martes miyerkules huwebes biyernes sabado linggo enero pebrero marso abril mayo hunyo hulyo agosto setyembre oktubre nobyembre disyembre
mag pag nag mang nang ma pa na i ika ipa naka pinaka ka`.split(/\s+/).filter(Boolean));

// One-syllable function words stay unstressed.
const UNSTRESSED = new Set("ang ng sa na ay at pa po ba ni si kay ka ko mo daw raw din rin lang nga mga mag nag pag mang nang i".split(" "));

// Common words stressed on the LAST syllable (mabilis / maragsa); everything else gets penultimate stress.
const FINAL = new Set(`ngayon ngayong lahat dahil ito iyan iyon doon dito diyan tatlo tatlong dalawa dalawang isa isang lima limang anim anim
marami maraming wala walang hindi ako ikaw sila kami kayo naman taon buwan bansa manggagawa malaki malaking maliit mataas mababa mahal
lungsod pamahalaan ba siya niya nila natin namin mabilis tunay tama mali libo milyon bilyon`.split(/\s+/).filter(Boolean));

// Philippine place names: read with Tagalog rules, not English.
const PH_NAMES = new Set("cebu iloilo davao pilipinas maynila luzon visayas mindanao quezon makati pasig taguig bulacan pampanga batangas cavite laguna bacolod cagayan baguio zamboanga tacloban palawan bohol leyte samar".split(" "));

const EXCEPT = { iloilo: "ilo.ˈiːlo", tinrain: "tɪnˈɹeɪnd", inaprubahan: "inɐpɾuˈbɑːhɐn", siya: "ʃɐ", niya: "ɲɐ", sila: "siˈlɐ", "kaya't": "ˈkɑːjɐt" };

// Tech/English words missing from the word list: always English.
const FORCE_EN = new Set("hyperscaler hyperscalers fintech edtech startups chatbots livestream deepfake deepfakes genai".split(" "));

const PUNCT = /^[,.;:!?—…"«»“”]+$/;

/** Classify each word as Tagalog or English. */
export function isTagalog(word, sentenceStart) {
  const w = word.toLowerCase();
  if (FORCE_EN.has(w)) return false;
  if (TL.has(w) || PH_NAMES.has(w)) return true;
  if (ENGLISH.has(w)) return false;
  if (/[^a-zñ']/i.test(w)) return false;                 // digits, acronyms with dots, symbols
  if (/^[A-Z]/.test(word) && !sentenceStart) return false; // names mid-sentence (Nvidia, Stanford)
  return true;
}

/** Rule-based Tagalog G2P with default penultimate stress. */
export function tagalogPhonemes(word) {
  const w = word.toLowerCase().replace(/'/g, "");
  if (w === "ng") return "nɐŋ";
  if (w === "mga") return "mɐŋˈɐ";
  if (EXCEPT[w]) return EXCEPT[w];
  const seg = []; // { p: phoneme, v: isVowelNucleus, base: vowel letter }
  for (let i = 0; i < w.length; ) {
    const two = w.slice(i, i + 2), c = w[i], next = w[i + 1];
    const atCoda = (j) => j + 1 >= w.length || !"aeiou".includes(w[j + 1]);
    if ("aeiou".includes(c)) {
      // diphthong: vowel + y/w closing the syllable
      const glide = next === "y" || next === "w" || (c === "a" && (next === "i" || next === "u") && i + 2 < w.length && !"aeiou".includes(w[i + 2]));
      if (glide && (next === "i" || next === "u" || atCoda(i + 1))) {
        const d = { ay: "aɪ", aw: "aʊ", oy: "ɔɪ", uy: "uɪ", iw: "iʊ", ey: "eɪ", ai: "aɪ", au: "aʊ" }[c + next];
        if (d) { seg.push({ p: d, v: true, base: c, diph: true }); i += 2; continue; }
      }
      seg.push({ p: c, v: true, base: c }); i += 1; continue;
    }
    if (two === "ng") { seg.push({ p: "ŋ" }); i += 2; continue; }
    if (two === "ts" || two === "ch") { seg.push({ p: "tʃ" }); i += 2; continue; }
    if (two === "sh") { seg.push({ p: "ʃ" }); i += 2; continue; }
    if (two === "ny") { seg.push({ p: "ɲ" }); i += 2; continue; }
    const map = { g: "ɡ", r: "ɾ", y: "j", j: "dʒ", c: "eiy".includes(next) ? "s" : "k", q: "k", x: "ks", ñ: "ɲ" };
    seg.push({ p: map[c] ?? c }); i += 1;
  }
  const nuclei = seg.map((s, i) => (s.v ? i : -1)).filter((i) => i >= 0);
  if (!nuclei.length) return seg.map((s) => s.p).join("");
  const stressed = nuclei.length === 1 ? (UNSTRESSED.has(w) ? -1 : nuclei[0]) : FINAL.has(w) ? nuclei.at(-1) : nuclei[nuclei.length - 2];
  const VOW = { a: ["ɐ", "ˈɑː"], e: ["ɛ", "ˈɛ"], i: ["i", "ˈiː"], o: ["o", "ˈoː"], u: ["u", "ˈuː"] };
  let out = "";
  seg.forEach((s, i) => {
    const isOnset = !s.v && i + 1 === stressed && i + 1 < seg.length;
    if (isOnset) out += "ˈ" + s.p;
    else if (s.v) {
      if (s.diph) out += (i === stressed && seg[i - 1]?.v !== false ? "ˈ" : "") + s.p;
      else out += i === stressed ? (seg[i - 1] && !seg[i - 1].v ? VOW[s.base][1].replace("ˈ", "") : VOW[s.base][1]) : VOW[s.base][0];
    } else out += s.p;
  });
  return out;
}

async function englishPhonemes(text) {
  const p = (await espeak(text, "en-us")).join(" ");
  // the same clean-up kokoro-js applies to eSpeak output
  return p.replace(/ʲ/g, "j").replace(/r/g, "ɹ").replace(/x/g, "k").replace(/ɬ/g, "l");
}

/** Mixed Taglish sentence -> phoneme string for Kokoro's tokenizer. */
export async function taglishToPhonemes(text) {
  const tokens = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’.,%$₱-]*[\p{L}\p{N}%]|[\p{L}\p{N}]|[,.;:!?—…"«»“”]+/gu) || [];
  const parts = [];
  let eng = [];
  const flush = async () => { if (eng.length) { parts.push(await englishPhonemes(eng.join(" "))); eng = []; } };
  let sentenceStart = true;
  for (const tok of tokens) {
    if (PUNCT.test(tok)) {
      await flush();
      parts.push(tok);
      if (/[.!?]/.test(tok)) sentenceStart = true;
      continue;
    }
    // hyphenated Taglish: mag-invest, i-post, nag-aaral
    const pieces = /^[\p{L}]+(-[\p{L}]+)+$/u.test(tok) ? tok.split("-") : [tok];
    for (const piece of pieces) {
      if (isTagalog(piece, sentenceStart)) { await flush(); parts.push(tagalogPhonemes(piece)); }
      else eng.push(piece);
      sentenceStart = false;
    }
  }
  await flush();
  return parts.join(" ").replace(/ ([,.;:!?—…])/g, "$1").replace(/\s+/g, " ").trim();
}
