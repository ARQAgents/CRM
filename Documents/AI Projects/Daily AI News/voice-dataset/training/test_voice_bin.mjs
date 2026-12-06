// Checks that a custom voice .bin loads in the production kokoro-js path (generate_from_ids skips voice-name validation).
// usage: node test_voice_bin.mjs <voice.bin> <phonemes.json> <ITEM_ID> <out.wav>
import { readFileSync, writeFileSync, copyFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const ttsDir = new URL("../../tts/", import.meta.url);
process.chdir(fileURLToPath(ttsDir));
const [bin, phPath, id, out] = process.argv.slice(2);
const { loadModel } = await import(new URL("tts.mjs", ttsDir));
const voicesDir = fileURLToPath(new URL("node_modules/kokoro-js/voices/", ttsDir));
copyFileSync(bin, voicesDir + "arq_test.bin");     // kokoro-js reads <pkg>/voices/<name>.bin
try {
  const tts = await loadModel();
  const item = JSON.parse(readFileSync(phPath, "utf8")).find((x) => x.id === id);
  const seg = item.segs[0];
  const ids = tts.tokenizer(seg.phonemes, { truncation: true }).input_ids;
  const a = await tts.generate_from_ids(ids, { voice: "arq_test" });
  const pcm = Buffer.alloc(a.audio.length * 2);
  a.audio.forEach((v, i) => pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2));
  const h = Buffer.alloc(44); h.write("RIFF"); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(24000, 24); h.writeUInt32LE(48000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  writeFileSync(out, Buffer.concat([h, pcm]));
  console.log("ok", a.audio.length / 24000, "s");
} finally { unlinkSync(voicesDir + "arq_test.bin"); }
