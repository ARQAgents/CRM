// Renders held-out lines through the production synthesize() path (kokoro-js ONNX) with a custom voice .bin.
// usage: node render_tl_eval.mjs <voice.bin> <lines.json> <outdir> <new|old> [es|it|en]
//   lines.json: [{id, text, lang: "taglish"|"en"}]   "old" needs tts/out/taglish-old.mjs (git show of the pre-fix taglish.mjs)
import { readFileSync, mkdirSync, copyFileSync, unlinkSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
const ttsDir = new URL("../../tts/", import.meta.url);
const [bin, linesPath, outDir, front, vowels = "es"] = process.argv.slice(2);
const [binAbs, linesAbs, outAbs] = [resolve(bin), resolve(linesPath), resolve(outDir)];
process.chdir(fileURLToPath(ttsDir));
const { loadModel, synthesize } = await import(new URL("tts.mjs", ttsDir));
const phonemizer = front === "old"
  ? (await import(new URL("out/taglish-old.mjs", ttsDir))).taglishToPhonemes
  : (await import(new URL("taglish.mjs", ttsDir))).taglishToPhonemes;
const phonemize = (t) => phonemizer(t, { vowels });
const voicesDir = fileURLToPath(new URL("node_modules/kokoro-js/voices/", ttsDir));
copyFileSync(binAbs, voicesDir + "arq_eval.bin"); // kokoro-js reads <pkg>/voices/<name>.bin
mkdirSync(outAbs, { recursive: true });
try {
  const tts = await loadModel();
  tts._validate_voice = (v) => v.at(0); // English path (tts.generate) otherwise rejects the custom voice name
  for (const it of JSON.parse(readFileSync(linesAbs, "utf8"))) {
    const wav = `${outAbs}/${it.id}.wav`;
    await synthesize(it.text, wav, { voice: "arq_eval", lang: it.lang, phonemize });
    for (const f of [".captions.json"]) unlinkSync(wav.replace(/\.wav$/, f));
    console.log("rendered", it.id);
  }
} finally { unlinkSync(voicesDir + "arq_eval.bin"); }
