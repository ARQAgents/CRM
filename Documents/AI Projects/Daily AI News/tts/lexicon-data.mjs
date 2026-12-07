// Loads Mayumi's Tagalog pronunciation reference (tts/lexicon/*.json) into lookup tables.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXTRA_ENGLISH } from "./english-in-taglish.mjs";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "lexicon");
const load = (f) => JSON.parse(readFileSync(join(DIR, f), "utf8"));
const lexicon = load("lexicon.json");
const wiktionary = load("wiktionary-tl.json");   // CC BY-SA 4.0 (Wiktionary via kaikki.org), see lexicon/README.md; hand entries override it
const stems = load("stems.json");               // {surface: root}, precomputed offline with tagalog-stemmer (MIT); only used for words missing from the lexicon
const english = load("english-in-taglish.json");
const names = { ...load("places-names.json"), ...load("companies.json") };
delete names._note;

/** Tagalog word (lowercase) -> IPA. */
export const LEXICON = new Map([...Object.entries(wiktionary), ...Object.entries(lexicon).filter(([k]) => k !== "_note")]);
/** Hand-written entries only (these win over Wiktionary). */
export const HAND_LEXICON = new Map(Object.entries(lexicon).filter(([k]) => k !== "_note"));
/** surface word -> root (offline stemmer), for stress of words that are not in LEXICON. */
export const STEMS = new Map(Object.entries(stems));
/** Case-sensitive places, people, companies (also multi-word: "Metro Manila") -> IPA. */
export const NAMES = new Map(Object.entries(names).map(([k, v]) => [k, v.ipa]));
export const MAX_NAME_WORDS = Math.max(...[...NAMES.keys()].map((k) => k.split(" ").length));
/** English words with a Manila-anchor reading (override eSpeak). */
export const FIL_PRON = new Map(Object.entries(english.filipino_pronunciation));
/** English words read by eSpeak. */
export const KEEP_ENGLISH = new Set([...english.keep_english.map((w) => w.toLowerCase()), ...FIL_PRON.keys(), ...EXTRA_ENGLISH]);
/** Acronyms -> IPA, keyed without dots (A.M. -> AM). Exact case. */
export const ACRONYMS = new Map(Object.entries(english.acronyms).map(([k, v]) => [k.replace(/\./g, ""), v]));
export const LETTER_NAMES = english.letter_names;
