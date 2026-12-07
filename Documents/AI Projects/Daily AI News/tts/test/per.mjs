// Phoneme error rate of the front end vs Mayumi's target IPA (test/mayumi-testlines.json).
import { readFileSync } from "node:fs";
import { taglishToPhonemes } from "../taglish.mjs";
import { normalize } from "../tts.mjs";

export function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
export const testlines = JSON.parse(readFileSync(new URL("mayumi-testlines.json", import.meta.url), "utf8"));
const flat = (s) => [...s.replace(/[\s,.?!]/g, "")];
/** -> [{id, got, want, per}] */
export async function compareAll(opts) {
  const rows = [];
  for (const t of testlines) {
    const got = await taglishToPhonemes(normalize(t.text, "taglish"), opts), want = t.ipa;
    rows.push({ id: t.id, got, want, per: editDistance(flat(got), flat(want)) / flat(want).length });
  }
  return rows;
}
if (process.argv[1].endsWith("per.mjs")) {
  const rows = await compareAll({ vowels: process.argv[2] ?? "plain" });
  for (const r of rows) console.log(r.id, r.per.toFixed(3), r.per > 0 ? `\n  got  ${r.got}\n  want ${r.want}` : "");
  console.log("mean PER", (rows.reduce((a, r) => a + r.per, 0) / rows.length).toFixed(3));
}
