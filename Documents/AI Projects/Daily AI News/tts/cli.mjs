#!/usr/bin/env node
// Usage:
//   node cli.mjs <script.txt> <out.wav|out.mp3> [--voice am_michael] [--speed 1.0]
//   node cli.mjs --samples [outDir]     one clip per candidate voice, for picking the page's voice
//   node cli.mjs --say "text" [out.wav] quick check of a phrase / pronunciation
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { synthesize, normalize, DEFAULTS } from "./tts.mjs";

const args = process.argv.slice(2);
const flag = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args.splice(i, 2)[1] : def; };
const voice = flag("voice", DEFAULTS.voice);
const speed = parseFloat(flag("speed", DEFAULTS.speed));
const lang = flag("lang", DEFAULTS.lang); // en | taglish
const progress = (d, n) => process.stdout.write(`\r  ${d}/${n} sentences`);

const SAMPLE = `Good morning, this is Ark Agents Daily AI News for Monday. [pause]
OpenAI and Nvidia announced a $40 billion data center deal overnight, while the DICT says the Philippines will spend ₱1.2 billion on AI training for 50,000 BPO workers.

In local news, PEZA approved 3 new economic zones in Cebu and Iloilo, a 15% jump that could attract hyperscale data centers.`;

const CANDIDATES = ["am_michael", "am_puck", "am_fenrir", "af_heart", "af_bella", "af_nicole", "bm_george", "bf_emma"];

if (args[0] === "--samples") {
  const dir = args[1] ?? "samples";
  mkdirSync(dir, { recursive: true });
  for (const v of CANDIDATES) {
    const t0 = Date.now();
    const m = await synthesize(SAMPLE, join(dir, `${v}.mp3`), { voice: v, speed, lang });
    console.log(`${v.padEnd(11)} ${m.duration}s  ${m.wpm} wpm  (${((Date.now() - t0) / 1000).toFixed(1)}s to render)`);
  }
} else if (args[0] === "--say") {
  console.log("spoken as:", normalize(args[1], lang));
  const m = await synthesize(args[1], args[2] ?? "say.wav", { voice, speed, lang });
  console.log(`${m.duration}s -> ${args[2] ?? "say.wav"}`);
} else if (args.length >= 2) {
  const t0 = Date.now();
  const m = await synthesize(readFileSync(args[0], "utf8"), args[1], { voice, speed, lang, onProgress: progress });
  console.log(`\n${args[1]}: ${m.duration}s, ${m.words} words, ${m.wpm} wpm, rendered in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
} else {
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 5).join("\n"));
  process.exit(1);
}
