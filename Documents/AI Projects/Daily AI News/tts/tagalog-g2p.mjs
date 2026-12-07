// Rule-based Tagalog G2P for words that are not in the lexicon (Mayumi's rules.md): plain a e i o u, tap r, ʔ between
// vowels, ˈ only. Stress is penultimate unless the ROOT is final-stressed: prefixes, infixes, reduplication, linkers and
// the suffixes -an/-han/-in/-hin never change the root's penult/final class.
import { LEXICON, STEMS } from "./lexicon-data.mjs";

const VOW = "aeiou";
const isV = (c) => c !== undefined && VOW.includes(c);

// Longest first. Tagalog affixes that do not move the root's stress.
const PREFIXES = ["pinakamaka", "napakaka", "pinaka", "napaka", "pinagpa", "nakaka", "magpa", "nagpa", "pinag", "maka", "naka", "maki", "naki", "paki", "ipag", "mag", "nag", "pag", "mang", "nang", "pang", "ipa", "taga", "ma", "na", "ka", "pa", "i", "tag"];
const HYPHEN_PREFIXES = new Set(["mag", "nag", "pag", "ma", "na", "i", "ipa", "pa", "naka", "maka", "maki", "ka", "pinag", "taga", "tag", "labing", "napaka", "pinaka"]);
export const isHyphenPrefix = (p) => HYPHEN_PREFIXES.has(p);

/** "final" if the lexicon IPA stresses its last syllable, "penult" otherwise, null if unmarked. */
function classFromIpa(ipa) {
  const i = ipa.indexOf("ˈ");
  if (i < 0) return null;
  return ([...ipa.slice(i + 1)].filter((c) => VOW.includes(c)).length <= 1) ? "final" : "penult";
}

function* candidates(w) {
  if (w.endsWith("ng")) { yield w.slice(0, -1); yield w.slice(0, -2); }
  if (w.endsWith("g") && !w.endsWith("ng")) yield w.slice(0, -1);
  for (const p of PREFIXES) if (w.startsWith(p) && w.length > p.length + 2) yield w.slice(p.length);
  const m = w.match(/^([^aeiou]?)(um|in)(.+)/);
  if (m) yield m[1] + m[3];
  for (let n = 1; n <= 3; n++) if (w.length > 2 * n && w.slice(0, n) === w.slice(n, 2 * n) && isV(w[n - 1])) yield w.slice(n);
  const s = w.match(/^(.{2,}?)(han|hin|an|in)$/);
  if (s) { yield s[1]; for (const v of VOW) yield s[1] + v; yield s[1].slice(0, -1); }
}

/** Stress class of the word's root: "final" | "penult" | null (unknown). */
export function rootClass(w, depth = 0) {
  const ipa = LEXICON.get(w);
  if (ipa) return classFromIpa(ipa);
  if (depth > 3) return null;
  const root = STEMS.get(w);                               // offline stemmer result (word not in the lexicon)
  if (root) { const k = rootClass(root, depth + 1); if (k) return k; }
  for (const c of candidates(w)) { const k = rootClass(c, depth + 1); if (k) return k; }
  return null;
}

const SPANISH_FINAL = /(syon|dad|al|ar|or|ista)$/; // solusyon, kapasidad, lokal, militar, senador
const DOUBLE_VOWEL_END = /([aeiou])[^aeiou]+$/;  // saan, doon, mataas: the final syllable starts with ʔ and is stressed
const CLUSTER = /^[pbtdkgfv][lr]$/;

/** word: lowercase letters, hyphens allowed ("mag-aral"). capitalized: proper noun (Spanish c/z/v rules). */
export function tagalogG2P(word, { capitalized = false } = {}) {
  let w = word.toLowerCase().replace(/[’']/g, "'");
  const clitic = w.endsWith("'t");           // kaya't, dalawampu't = word + t
  w = w.replace(/'/g, "");
  if (clitic) w = w.slice(0, -1);
  const root = w.split("-").pop();
  const cls = rootClass(root) ?? (SPANISH_FINAL.test(root) || DOUBLE_VOWEL_END.test(root) ? "final" : "penult");
  const u = []; // units: { p, v: nucleus, c: consonant letter (for clusters) }
  for (let i = 0; i < w.length; ) {
    const c = w[i], n = w[i + 1], two = c + (n ?? "");
    if (c === "-") { if (isV(n)) u.push({ p: "ʔ" }); i++; continue; }
    if (isV(c)) {
      if (u.at(-1)?.v) u.push({ p: "ʔ" }); // vowel + vowel: glottal stop between (tao, saan, kain)
      if ((n === "y" || n === "w") && !isV(w[i + 2]) && "ayoweiu".includes(c)) {
        const d = { ay: "aɪ", aw: "aʊ", oy: "oɪ", uy: "uɪ", iw: "iʊ", ey: "eɪ", ew: "eʊ", ow: "oʊ", iy: "iɪ", uw: "uʊ" }[two];
        if (d) { u.push({ p: d, v: true }); i += 2; continue; }
      }
      u.push({ p: c, v: true }); i++; continue;
    }
    if (two === "ng") { u.push({ p: "ŋ" }); i += 2; continue; }
    if (two === "ts" || two === "ch") { u.push({ p: "tʃ" }); i += 2; continue; }
    if (two === "sh") { u.push({ p: "ʃ" }); i += 2; continue; }
    if (two === "ny") { u.push({ p: "ɲ" }); i += 2; continue; }
    if (two === "qu") { u.push({ p: "k" }); i += 2; continue; }
    if (isV(w[i + 2]) && (two === "sy" || two === "ty" || two === "dy")) { u.push({ p: { sy: "ʃ", ty: "tʃ", dy: "dʒ" }[two] }); i += 2; continue; }
    const map = { g: "ɡ", r: "ɾ", y: "j", j: "dʒ", q: "k", x: "ks", ñ: "ɲ", z: "s", c: "eiy".includes(n ?? "") ? "s" : "k", v: capitalized ? "b" : "v" };
    u.push({ p: map[c] ?? c, c }); i++;
  }
  const nuclei = u.flatMap((x, i) => (x.v ? [i] : []));
  if (nuclei.length < 2) return u.map((x) => x.p).join("") + (clitic ? "t" : "");
  const start = nuclei.map((n, k) => {          // onset index of each syllable
    if (k === 0) return 0;
    const gap = n - nuclei[k - 1] - 1;
    if (gap <= 1) return n - gap;
    if (n - 2 === 2 && /^(mag|nag|pag)/.test(w)) return n - 1;   // mag-luto, pag-lipat: the g closes the prefix, it is not a gl cluster
    return CLUSTER.test((u[n - 2].c ?? "") + (u[n - 1].c ?? "")) ? n - 2 : n - 1;
  });
  const stressed = cls === "final" ? nuclei.length - 1 : nuclei.length - 2;
  return u.map((x, i) => (i === start[stressed] ? "ˈ" : "") + x.p).join("") + (clitic ? "t" : "");
}
