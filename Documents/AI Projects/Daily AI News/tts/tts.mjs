// Local, free TTS for the ARQAgents Daily AI News video (Kokoro-82M via ONNX, CPU only).
// synthesize(script) -> WAV/MP3 + captions.json (per-sentence timings for the video).
import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { env, Tensor, RawAudio } from "@huggingface/transformers";
import { KokoroTTS } from "kokoro-js";
import { taglishToPhonemes } from "./taglish.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
if (process.env.KOKORO_CACHE) env.cacheDir = process.env.KOKORO_CACHE; // put the model on D: on the G7

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
// The founder's cloned voice: a private Kokoro style vector (.bin, float32 [510,256]) kept OUTSIDE the repo.
// Looked up at ARQ_VOICE_FILE, else <KOKORO_CACHE>/voices/arq.bin (the gate already passes KOKORO_CACHE to the render).
export const CUSTOM_VOICE = "arq";
export function customVoiceFile() {
  const f = process.env.ARQ_VOICE_FILE || (process.env.KOKORO_CACHE ? join(process.env.KOKORO_CACHE, "voices", "arq.bin") : null);
  return f && existsSync(f) ? f : null;
}
let customStyle = null;
function loadCustomStyle() {
  if (customStyle) return customStyle;
  const f = customVoiceFile();
  if (!f) throw new Error(`voice "${CUSTOM_VOICE}" requested but no voice file (set ARQ_VOICE_FILE or put voices/arq.bin under KOKORO_CACHE)`);
  const b = readFileSync(f);
  if (b.length !== 510 * 256 * 4) throw new Error(`${f} is ${b.length} bytes, expected ${510 * 256 * 4} (float32 [510,256])`);
  return (customStyle = new Float32Array(b.buffer, b.byteOffset, b.length / 4).slice());
}
// kokoro-js only knows its built-in voice names; teach this instance one more, mirroring its own generate_from_ids.
function addCustomVoice(tts) {
  const validate = tts._validate_voice.bind(tts), fromIds = tts.generate_from_ids.bind(tts);
  tts._validate_voice = (v) => (v === CUSTOM_VOICE ? "a" : validate(v)); // "a" = American English phonemes
  tts.generate_from_ids = async (ids, o = {}) => {
    if (o.voice !== CUSTOM_VOICE) return fromIds(ids, o);
    const off = 256 * Math.min(Math.max(ids.dims.at(-1) - 2, 0), 509);
    const { waveform } = await tts.model({ input_ids: ids, style: new Tensor("float32", loadCustomStyle().slice(off, off + 256), [1, 256]), speed: new Tensor("float32", [o.speed ?? 1], [1]) });
    return new RawAudio(waveform.data, 24000);
  };
  return tts;
}

export const DEFAULTS = { voice: "am_liam", speed: 1.0, lang: "en", dtype: "fp32", sentencePause: 0.28, paragraphPause: 0.7 };

const ABBREV = new Set(["Mr.", "Mrs.", "Ms.", "Dr.", "Jr.", "Sr.", "St.", "vs.", "Inc.", "Corp.", "Co.", "U.S.", "U.K.", "No.", "e.g.", "i.e."]);

// "Mr." or a middle initial ("Juan M. Cruz") does not end a sentence. I, V, X are left out so "sa Region V." still can.
const INITIAL = /^[A-HJ-UW-Z]\.$/;
function endsInNonTerminalPeriod(piece) {
  const toks = piece.split(" ");
  const last = toks.at(-1);
  return ABBREV.has(last) || (INITIAL.test(last) && /^[A-Z][\p{L}'’.-]*$/u.test(toks.at(-2) ?? ""));
}

let lexicon = null;
function loadLexicon() {
  if (!lexicon) {
    const raw = JSON.parse(readFileSync(join(HERE, "lexicon.json"), "utf8"));
    delete raw._note;
    // longest keys first so "ARQAgents" wins over "ARQ"
    lexicon = Object.entries(raw).sort((a, b) => b[0].length - a[0].length);
  }
  return lexicon;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Written text -> what the voice should say.
// lang "taglish" skips English respellings of PH place names (the Tagalog reader handles those).
const TAGLISH_SKIP = new Set(["Cebu", "Iloilo"]);
export function normalize(text, lang = "en") {
  let t = text
    .replace(/https?:\/\/\S+/g, "")
    // PH press writes pesos as P1-trillion / Php500: make it ₱ so it is read "1 trillion pesos", not the letter P. P2P stays.
    .replace(/(?<![\p{L}\d])(?:P|Php|PHP)\s?(?=\d[\d,.]*(?:[KMBT](?![\p{L}\d])|-?\s?(?:trillion|billion|million|thousand)|(?![\p{L}\d])))/gu, "₱")
    .replace(/(\d)-(trillion|billion|million|thousand)\b/gi, "$1 $2")
    .replace(/(\d),(?=\d{3}\b)/g, "$1")                      // 1,200 -> 1200
    .replace(/₱\s?(\d[\d.]*)(?:\s*(trillion|billion|million|thousand))?/gi, (_, n, u) => `${n}${u ? " " + u : ""} pesos`)
    .replace(/\bPHP\s?(\d[\d.]*)(?:\s*(trillion|billion|million|thousand))?/g, (_, n, u) => `${n}${u ? " " + u : ""} pesos`)
    .replace(/\$\s?(\d[\d.]*)(?:\s*(trillion|billion|million|thousand))?/gi, (_, n, u) => `${n}${u ? " " + u : ""} dollars`)
    .replace(/(\d)\s?%/g, "$1 percent")
    .replace(/(\d)\s?(GW|MW)\b/g, (_, d, u) => `${d} ${u === "GW" ? "gigawatts" : "megawatts"}`)
    .replace(/(\d)\s?(AM|PM)\b/g, (_, d, p) => `${d} ${p[0]}.M.`)
    .replace(/(?<=^|\s)([A-HJ-UW-Z])\.(?=\s+[A-Z])/g, "$1")  // middle initial "Juan M. Cruz": no period, read as a letter
    .replace(/\s&\s/g, " and ")
    .replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  for (const [from, to] of loadLexicon()) {
    if (lang === "taglish" && TAGLISH_SKIP.has(from)) continue;
    t = t.replace(new RegExp(`(?<![\\w.])${esc(from)}(?![\\w])`, "g"), to);
  }
  return t.replace(/(?<!\.)\.\.(?!\.)/g, ".");
}

// Script -> [{ text, pauseAfter }]. Blank line = paragraph; "[pause]" or "[pause 1.5]" = explicit pause.
export function segment(script, opts = DEFAULTS) {
  const out = [];
  const paragraphs = script.replace(/\r/g, "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  for (const [p, para] of paragraphs.entries()) {
    const parts = para.split(/(\[pause(?:\s+[\d.]+)?\])/i);
    for (const part of parts) {
      const m = part.match(/^\[pause(?:\s+([\d.]+))?\]$/i);
      if (m) { if (out.length) out.at(-1).pauseAfter += m[1] ? parseFloat(m[1]) : 0.6; continue; }
      for (const s of splitSentences(part.replace(/\s+/g, " ").trim())) out.push({ p, text: s, pauseAfter: opts.sentencePause });
    }
    if (out.length) out.at(-1).pauseAfter = Math.max(out.at(-1).pauseAfter, opts.paragraphPause);
  }
  if (out.length) out.at(-1).pauseAfter = 0.4;
  return out;
}

function splitSentences(text) {
  if (!text) return [];
  const raw = text.split(/(?<=[.!?]["']?)\s+(?=["'(]?[A-Z0-9₱$])/);
  const merged = [];
  for (const piece of raw) {
    const last = merged.at(-1);
    if (last && endsInNonTerminalPeriod(last)) merged[merged.length - 1] = `${last} ${piece}`;
    else merged.push(piece);
  }
  // Kokoro caps input at ~510 tokens; break very long sentences at commas/semicolons.
  return merged.flatMap((s) => (s.length <= 350 ? [s] : s.split(/(?<=[,;:])\s+/).reduce((acc, c) => {
    if (acc.length && (acc.at(-1) + " " + c).length <= 350) acc[acc.length - 1] += " " + c; else acc.push(c);
    return acc;
  }, [])));
}

let ttsPromise = null;
export function loadModel(dtype = DEFAULTS.dtype) {
  ttsPromise ??= KokoroTTS.from_pretrained(MODEL_ID, { dtype, device: "cpu" }).then(addCustomVoice);
  return ttsPromise;
}

export async function synthesize(script, outPath, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  // English uses the founder's cloned voice when its file is installed; Taglish keeps the stock voice until it passes his ear.
  if (!options.voice && opts.lang === "en" && customVoiceFile()) opts.voice = CUSTOM_VOICE;
  const tts = await loadModel(opts.dtype);
  const segs = segment(script, opts);
  const chunks = [];
  const captions = [];
  let rate = 24000, t = 0;
  for (const [i, seg] of segs.entries()) {
    const spoken = normalize(seg.text, opts.lang);
    const audio = opts.lang === "taglish"
      ? await tts.generate_from_ids(tts.tokenizer(await taglishToPhonemes(spoken), { truncation: true }).input_ids, { voice: opts.voice, speed: opts.speed })
      : await tts.generate(spoken, { voice: opts.voice, speed: opts.speed });
    rate = audio.sampling_rate;
    const samples = trimSilence(audio.audio, rate);
    captions.push({ i, p: seg.p, start: +t.toFixed(3), end: +(t + samples.length / rate).toFixed(3), text: seg.text });
    t += samples.length / rate + seg.pauseAfter;
    chunks.push(samples, new Float32Array(Math.round(seg.pauseAfter * rate)));
    opts.onProgress?.(i + 1, segs.length);
  }
  const pcm = peakNormalize(concat(chunks), 0.89); // about -1 dBFS
  const wavPath = outPath.replace(/\.mp3$/i, ".wav");
  writeFileSync(wavPath, encodeWav(pcm, rate));
  // Social-video loudness: -16 LUFS integrated, true peak <= -1.5 dBTP (keeps the 24 kHz rate and duration)
  const tmp = wavPath.replace(/\.wav$/i, ".raw.wav");
  renameSync(wavPath, tmp);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", tmp, "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-ar", String(rate), "-ac", "1", wavPath]);
  unlinkSync(tmp);
  if (/\.mp3$/i.test(outPath)) {
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", wavPath, "-codec:a", "libmp3lame", "-b:a", "160k", outPath]);
  }
  const words = script.split(/\s+/).filter((w) => w && !/^\[pause/i.test(w)).length;
  const meta = { voice: opts.voice, speed: opts.speed, duration: +(pcm.length / rate).toFixed(2), words, wpm: Math.round(words / (pcm.length / rate / 60)), captions };
  writeFileSync(outPath.replace(/\.(wav|mp3)$/i, ".captions.json"), JSON.stringify(meta, null, 2));
  return meta;
}

function trimSilence(a, rate, thresh = 0.004) {
  let s = 0, e = a.length - 1;
  while (s < e && Math.abs(a[s]) < thresh) s++;
  while (e > s && Math.abs(a[e]) < thresh) e--;
  const pad = Math.round(0.03 * rate);
  return a.subarray(Math.max(0, s - pad), Math.min(a.length, e + pad));
}

function concat(chunks) {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function peakNormalize(a, target) {
  let peak = 0;
  for (const v of a) peak = Math.max(peak, Math.abs(v));
  if (peak > 0) { const g = target / peak; for (let i = 0; i < a.length; i++) a[i] *= g; }
  return a;
}

function encodeWav(samples, rate) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  return buf;
}
