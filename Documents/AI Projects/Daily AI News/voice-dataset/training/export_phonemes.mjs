// Exports the exact phoneme strings + Kokoro token ids the production pipeline (tts/tts.mjs) would use.
// usage: node export_phonemes.mjs in.json out.json   (in: [{id, text, lang: "taglish"|"en"}])
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const ttsDir = new URL("../../tts/", import.meta.url);
process.chdir(fileURLToPath(ttsDir)); // model cache and node_modules resolve relative to tts/
const { loadModel, normalize, segment, DEFAULTS } = await import(new URL("tts.mjs", ttsDir));
const { taglishToPhonemes } = await import(new URL("taglish.mjs", ttsDir));

const [inPath, outPath, vowels] = process.argv.slice(2);   // vowels: optional front-end variant (default = production default)
const items = JSON.parse(readFileSync(inPath, "utf8"));
const tts = await loadModel();
const idsOf = (t) => Array.from(t.data, Number);
const out = [];
for (const it of items) {
  const segs = [];
  for (const seg of segment(it.text, DEFAULTS)) {
    const spoken = normalize(seg.text, it.lang);
    let phonemes, ids;
    if (it.lang === "taglish") {
      phonemes = await taglishToPhonemes(spoken, vowels ? { vowels } : undefined);
      ids = idsOf(tts.tokenizer(phonemes, { truncation: true }).input_ids);
    } else {
      // English path: let kokoro-js phonemize, capture the ids it would feed the model.
      const orig = tts.generate_from_ids;
      tts.generate_from_ids = async (inp) => { ids = idsOf(inp); return { audio: new Float32Array(0), sampling_rate: 24000 }; };
      await tts.generate(spoken, { voice: "af_heart" });
      tts.generate_from_ids = orig;
      phonemes = tts.tokenizer.decode(ids, { skip_special_tokens: true }).replace(/\s+/g, " ").trim();
    }
    segs.push({ text: seg.text, spoken, phonemes, ids, pauseAfter: seg.pauseAfter });
  }
  out.push({ id: it.id, lang: it.lang, text: it.text, segs });
}
writeFileSync(outPath, JSON.stringify(out));
console.log(`exported ${out.length} items`);
