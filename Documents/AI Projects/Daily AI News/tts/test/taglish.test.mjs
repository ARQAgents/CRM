import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { taglishToPhonemes, VOWEL_VARIANTS } from "../taglish.mjs";
import { tagalogG2P, rootClass } from "../tagalog-g2p.mjs";
import { LEXICON, NAMES, FIL_PRON, ACRONYMS } from "../lexicon-data.mjs";
import { expandNumbers, englishNumber, englishYear } from "../numbers.mjs";
import { normalize, segment, DEFAULTS } from "../tts.mjs";
import { compareAll } from "./per.mjs";

const VOCAB = new Set(JSON.parse(readFileSync(new URL("kokoro-vocab.json", import.meta.url), "utf8")));
const P = (t, o = { vowels: "plain" }) => taglishToPhonemes(normalize(t, "taglish"), o); // plain = Mayumi's reference IPA
const unspan = (s) => s.replace(/[\u0001\u0002]/g, "|");

test("routing: Tagalog by default; english-in-taglish words, acronyms and digits are English", async () => {
  // the five failing examples from the founder's blind rating
  assert.equal(await P("Nawala ang aking payong sa jeep kahapon."), "nawaˈla aŋ ˈakiŋ ˈpajoŋ sa dʒip kaˈhapon.");
  assert.match(await P("Sa Baguio, gumagamit ang mga hotel ng AI para sa translation ng reviews."), /^sa ˈbaɡjo, ɡumaˈɡamit aŋ maˈŋa hoˈtel naŋ ˌeɪˈaɪ ˈpaɾa sa tɾansˈleɪʃon naŋ ɾiˈvjus\.$/);
  // words the old English word list stole from Tagalog
  for (const w of ["aking", "tao", "lima", "ulan", "mura", "para", "mali", "amin", "akin", "noon", "gusto", "pulis", "daw", "rin", "din"]) {
    assert.doesNotMatch(await P(w), /[ɪɛʌəɑː]/, w);
  }
  // capitalised mid-sentence words are Tagalog, not eSpeak
  assert.equal(await P("Ang Pilipino ay nasa Lunes."), "aŋ piliˈpino aɪ ˈnasa ˈlunes.");
  // an unknown word is read with Tagalog rules
  assert.equal(await P("tipaluma"), "tipaˈluma");   // not in any lexicon: penult default
  assert.equal(await P("bulaklak"), "bulakˈlak"); // Wiktionary: final stress
});

test("default variant lp: length only on open non-final stressed vowels; glottal kept only between identical vowels", async () => {
  assert.equal(await P("Nawala ang aking payong sa jeep kahapon.", undefined), "nawaˈla aŋ ˈakiŋ ˈpajoŋ sa dʒip kaˈhapon.");
  assert.equal(await taglishToPhonemes("umuulan tuwing hapon"), "umuʔuˈlan tuˈwiŋ ˈhaːpon");
});

test("mga / ng / ang / nang are fixed", async () => {
  assert.equal(await P("mga"), "maˈŋa");
  assert.equal(await P("ng"), "naŋ");
  assert.equal(await P("ang"), "aŋ");
  assert.equal(await P("nang"), "naŋ");
});

test("Tagalog rules: plain vowels, no length marks, tap r, hard g, ai/au not diphthongs, glottal between vowels", () => {
  for (const w of ["balita", "gumagamit", "kumpanya", "mahirap", "ganda", "pagbabago"]) assert.doesNotMatch(tagalogG2P(w), /[ːɐɑɛɔɪʊə]/, w);
  assert.equal(tagalogG2P("kain"), "ˈkaʔin");
  assert.equal(tagalogG2P("bait"), "ˈbaʔit");
  assert.equal(tagalogG2P("saan"), "saˈʔan");
  assert.equal(tagalogG2P("babae"), "baˈbaʔe");
  assert.equal(tagalogG2P("bahay"), "ˈbahaɪ");
  assert.equal(tagalogG2P("araw"), "ˈaɾaʊ");
  assert.equal(tagalogG2P("gitna"), "ɡitˈna");   // Wiktionary: gitná
  assert.equal(tagalogG2P("probinsya"), "pɾoˈbinʃa");
});

test("stress comes from the ROOT (prefix, infix, linker, reduplication, suffix)", () => {
  assert.equal(rootClass("wala"), "final");
  assert.equal(tagalogG2P("nawala"), "nawaˈla");
  assert.equal(tagalogG2P("milyong"), "milˈjoŋ");
  assert.equal(tagalogG2P("umuulan"), "umuʔuˈlan");
  assert.equal(tagalogG2P("nagbabago"), "naɡbaˈbaɡo");
  assert.equal(tagalogG2P("pinagpawisan"), "pinaɡpaˈwisan");
});

test("hyphenated words are ONE phoneme word: no space, no pause", async () => {
  assert.equal(await P("labing-anim"), "labiŋˈʔanim");
  assert.equal(await P("mag-upskill"), "maɡʔˈapskil");
  assert.equal(await P("mag-aral"), "maɡʔaˈɾal");
  assert.equal(await P("nag-download"), "naɡˈdaʊnloʊd");
  assert.equal(await P("i-check"), "ʔiˈtʃek");
});

test("acronyms: IPA from the table, never dots in the phoneme string", async () => {
  assert.equal(await P("Ang AI"), "aŋ ˌeɪˈaɪ.");
  assert.equal(await P("Ang A.I. ay."), "aŋ ˌeɪˈaɪ aɪ.");
  const mid = await P("Ang A.I. at A.M. ay dumating, OTP, GPT.");
  assert.doesNotMatch(mid, /[a-zɪ]\.\s*[a-zˈˌ]/);        // no dot inside a sentence
  assert.equal(await P("Seven A.M., Philippine time."), "sˈɛvən ˌeɪˈem, ˈfilipin tˈaɪm.");
  assert.equal(await P("GPT"), "ˌdʒiˌpiˈti");
});

test("numbers: digits are spoken in English, in one eSpeak chunk", async () => {
  assert.equal(unspan(expandNumbers("Tumaas ng 8% sa 2026.")), "Tumaas ng |eight percent| sa |twenty twenty six|.");
  assert.equal(unspan(expandNumbers("₱350")), "|three hundred fifty pesos|");
  assert.equal(unspan(expandNumbers("₱1.2B")), "|one point two billion pesos|");
  assert.equal(expandNumbers("₱1"), "isang piso");
  assert.equal(unspan(expandNumbers("₱12.50")), "|twelve pesos and fifty centavos|");
  assert.equal(unspan(expandNumbers("3.2%")), "|three point two percent|");
  assert.equal(unspan(expandNumbers("5-10%")), "|five to ten percent|");
  assert.equal(unspan(expandNumbers("7:30")), "|seven thirty|");
  assert.equal(unspan(expandNumbers("0917")), "|zero nine one seven|");
  assert.equal(unspan(expandNumbers("1990s")), "|nineteen nineties|");
  assert.equal(englishNumber(350), "three hundred fifty");          // no "and"
  assert.equal(englishYear(2009), "two thousand nine");
  assert.equal(expandNumbers("Labing-anim na milyong Pilipino"), "Labing-anim na milyong Pilipino"); // Tagalog stays Tagalog
  assert.equal(expandNumbers("917Ventures at 5G"), "917Ventures at 5G");
  assert.equal(await P("Tumaas ng 8% ang benta."), "tumaˈʔas naŋ ˈeɪt peɾˈsent aŋ ˈbenta.");
  assert.equal(await P("Labing-anim na milyong Pilipino ang gumagamit ng online banking."), "labiŋˈʔanim na milˈjoŋ piliˈpino aŋ ɡumaˈɡamit naŋ ˈonlaɪn ˈbaŋkiŋ.");
});

test("names: multi-word and case-sensitive", async () => {
  assert.equal(await P("Metro Manila"), "ˈmetɾo maˈnila");
  assert.equal(await P("Baguio"), "ˈbaɡjo");
  assert.equal(await P("Si Juan M Dela Cruz"), "si hwan ˈem dela ˈkɾus");
});

test("every output symbol exists in Kokoro's vocab (nothing dropped silently), all vowel variants", async () => {
  // data files
  for (const [k, v] of [...LEXICON, ...NAMES, ...FIL_PRON, ...ACRONYMS]) {
    assert.deepEqual([...v].filter((c) => !VOCAB.has(c)), [], `${k} -> ${v}`);
  }
  const lines = [
    "Nawala ang aking payong sa jeep kahapon.", "Sa Baguio, gumagamit ang mga hotel ng AI para sa translation ng reviews.",
    "Labing-anim na milyong Pilipino ang gumagamit ng online banking.", "Tumaas ng 8% ang benta; ₱1,250 ang presyo sa 2027!",
    "Sabi ng IBPAP, kailangang mag-upskill ang mga manggagawa.", "Si Juan M. Dela Cruz ay taga-Quezon, Cebu, Davao at Maynila.",
    "Hindi kailanman hihingin ng bangko ang OTP mo sa text o tawag?", "Ang wika ay salamin ng kultura ng isang bayan — sabi niya...",
    "Ang 3.2 na pagtaas, 100 tao, 1,200,000 piso, at 5G ay nag-viral. Zubiri, Parañaque, kuwarto, GPT-4.",
  ];
  for (const line of lines) for (const vw of VOWEL_VARIANTS) {
    const p = await P(line, { vowels: vw });
    assert.deepEqual([...p].filter((c) => !VOCAB.has(c)), [], `${vw}: ${line} -> ${p}`);
  }
});

test("front end matches Mayumi's target IPA on her 23 test lines (note: her lexicon was built from these lines)", async () => {
  const rows = await compareAll({ vowels: "plain" });
  const bad = rows.filter((r) => r.per > 0.05);
  assert.deepEqual(bad.map((r) => `${r.id}\n ${r.got}\n ${r.want}`), []);
});

test("sentence splitting: middle initials are not sentence ends", () => {
  const texts = (s) => segment(s, DEFAULTS).map((x) => x.text);
  assert.deepEqual(texts("Nakipag-usap kahapon si Juan M. Dela Cruz sa opisina."), ["Nakipag-usap kahapon si Juan M. Dela Cruz sa opisina."]);
  assert.deepEqual(texts("Juan M. Dela Cruz ang pangalan niya."), ["Juan M. Dela Cruz ang pangalan niya."]);
  assert.deepEqual(texts("Nagkita sina Juan M. Cruz at Maria Leonor G. Robredo kahapon."), ["Nagkita sina Juan M. Cruz at Maria Leonor G. Robredo kahapon."]);
  assert.deepEqual(texts("Ito ay kay Juan M. Cruz. Sunod ang balita."), ["Ito ay kay Juan M. Cruz.", "Sunod ang balita."]);
  assert.deepEqual(texts("John F. Kennedy was the 35th president. He died in 1963."), ["John F. Kennedy was the 35th president.", "He died in 1963."]);
  assert.deepEqual(texts("Nasa Region V. Sunod ang balita."), ["Nasa Region V.", "Sunod ang balita."]);
  assert.deepEqual(texts("Gumagamit sila ng A.I. Sunod ang balita."), ["Gumagamit sila ng A.I.", "Sunod ang balita."]);
  assert.deepEqual(texts("Dr. Cruz arrived."), ["Dr. Cruz arrived."]);
  // no pause is added between the pieces of one name
  assert.equal(segment("Si Juan M. Cruz ay dumating.", DEFAULTS).length, 1);
});

test("normalize: initial period dropped; dotted acronyms lose their dots on the English path", () => {
  assert.equal(normalize("John F. Kennedy", "en"), "John F Kennedy");
  assert.equal(normalize("ni Juan M. Cruz", "taglish"), "ni Juan M Cruz");
  assert.equal(normalize("Maria Leonor G. Robredo", "en"), "Maria Leonor G Robredo");
  assert.equal(normalize("The AI model", "en"), "The A-I model");
  assert.equal(normalize("at 7 AM today", "en"), "at 7 A-M today");
  assert.equal(normalize("in the U.S. Navy", "en"), "in the U-S Navy");
  assert.equal(normalize("grew with AI.", "en"), "grew with A-I.");     // the sentence end stays
  assert.equal(normalize("up 5% to ₱3 million", "en"), "up 5 percent to 3 million pesos");
  assert.equal(normalize("up 5% to ₱3 million", "taglish"), "up 5% to ₱3 million");
});
