#!/usr/bin/env node
// Build a day's HyperFrames project from an episode JSON:
//   node build.mjs episode.json [outDir] [--render] [--skip-tts]
// Steps: script -> local TTS (voice + sentence timings) -> scenes timed to the voice -> check -> (render).
import { readFileSync, writeFileSync, mkdirSync, cpSync, existsSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync, execFileSync } from "node:child_process";
import { validateEpisode } from "./validate.mjs";
import { MAX_HEAL, newestReport, planHeal, applyHeal, describeFailure } from "./heal.mjs";
import { W, H, introScene, storyScene, bridgeScene, outroScene, captionsScene, backdropScene, chromeScene } from "./templates.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// HyperFrames is a pinned local dependency (video/package.json); telemetry and update checks off.
const HF = `"${join(HERE, "node_modules", ".bin", process.platform === "win32" ? "hyperframes.cmd" : "hyperframes")}"`;
const HF_ENV = { ...process.env, HYPERFRAMES_NO_TELEMETRY: "1", HF_CLI_TELEMETRY_DISABLED: "1", HYPERFRAMES_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1" };
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const [epPath, outArg] = args.filter((a) => !a.startsWith("--"));
if (!epPath) { console.error("usage: node build.mjs episode.json [outDir] [--render] [--skip-tts]"); process.exit(1); }

const ep = JSON.parse(readFileSync(epPath, "utf8"));
validateEpisode(ep);
const OUT = resolve(outArg ?? join(HERE, "out", ep.date));
const VOICE_OFFSET = 0.8;   // intro animates a beat before the voice starts
const TAIL = 1.6;           // hold on the outro after the last word
const f = (n) => +(+n).toFixed(3);

// ---- 1. blocks -> script (one paragraph per block) ----
const global = ep.stories.filter((s) => s.region === "global");
const ph = ep.stories.filter((s) => s.region === "ph");
const ordered = [...global, ...ph];
const blocks = [{ kind: "intro", text: ep.intro }];
ordered.forEach((s, i) => {
  if (s.region === "ph" && i === global.length && ep.bridge) blocks.push({ kind: "bridge", text: `${ep.bridge} [pause 1.4]` }); // hold the section card
  // a spoken cue + a longer beat between stories, so the listener hears where the next one starts (owner feedback 2026-12-09);
  // not after the bridge, which is its own cue
  const afterBridge = s.region === "ph" && i === global.length && ep.bridge;
  const lead = i > 0 && !afterBridge ? `[pause 0.6] ${ep.lang === "taglish" ? "Next naman." : "Next story."} ` : "";
  blocks.push({ kind: "story", story: s, index: i, text: `${lead}${s.script}` });
});
blocks.push({ kind: "outro", text: ep.outro });
const script = blocks.map((b) => b.text.replace(/\s*\n+\s*/g, " ").trim()).join("\n\n");

mkdirSync(join(OUT, "assets", "fonts"), { recursive: true });
mkdirSync(join(OUT, "compositions"), { recursive: true });
cpSync(join(HERE, "assets", "fonts"), join(OUT, "assets", "fonts"), { recursive: true });
writeFileSync(join(OUT, "script.txt"), script);
writeFileSync(join(OUT, "episode.json"), JSON.stringify(ep, null, 2));

// ---- 2. voice ----
const voiceWav = join(OUT, "assets", "voice.wav");
let meta;
if (flags.has("--skip-tts") && existsSync(join(OUT, "assets", "voice.captions.json"))) {
  meta = JSON.parse(readFileSync(join(OUT, "assets", "voice.captions.json"), "utf8"));
} else if (!flags.has("--tts-only")) {
  // TTS runs in its own process so the ONNX model's memory is released before check/render start headless Chrome
  // (on the 8 GB G7 the two together ran out of commit memory: "Zone Allocation failed").
  execFileSync(process.execPath, [fileURLToPath(import.meta.url), ...args.filter((a) => a !== "--render" && a !== "--skip-tts"), "--tts-only"], { stdio: "inherit" });
  meta = JSON.parse(readFileSync(join(OUT, "assets", "voice.captions.json"), "utf8"));
} else {
  const { synthesize } = await import("../tts/tts.mjs");
  const t0 = Date.now();
  meta = await synthesize(script, voiceWav, { lang: ep.lang || "en", onProgress: (d, n) => process.stdout.write(`\r  voice ${d}/${n}`) });
  console.log(`\n  voice: ${meta.duration}s (${((Date.now() - t0) / 1000).toFixed(0)}s to render)`);
  process.exit(0);
}
const caps = meta.captions.map((c) => ({ ...c, start: c.start + VOICE_OFFSET, end: c.end + VOICE_OFFSET }));
if (Math.max(...caps.map((c) => c.p)) !== blocks.length - 1) throw new Error("paragraph count mismatch between script and voice");

// ---- 3. scene timing: each block runs from its first word (minus a lead) to the next block's ----
const TOTAL = f(VOICE_OFFSET + meta.duration + TAIL);
const firstStart = (p) => Math.min(...caps.filter((c) => c.p === p).map((c) => c.start));
const starts = blocks.map((_, p) => (p === 0 ? 0 : f(firstStart(p) - 0.35)));
blocks.forEach((b, p) => { b.start = starts[p]; b.dur = f((p + 1 < blocks.length ? starts[p + 1] : TOTAL) - starts[p]); b.id = b.kind === "story" ? `s${b.index + 1}` : b.kind; });

for (const b of blocks) {
  const html =
    b.kind === "intro" ? introScene({ id: b.id, dur: b.dur, date: ep.date, stories: ordered }) :
    b.kind === "bridge" ? bridgeScene({ id: b.id, dur: b.dur }) :
    b.kind === "outro" ? outroScene({ id: b.id, dur: b.dur }) :
    storyScene({ id: b.id, dur: b.dur, story: b.story, index: b.index, total: ordered.length });
  writeFileSync(join(OUT, "compositions", `${b.id}.html`), html);
}
writeFileSync(join(OUT, "compositions", "captions.html"), captionsScene({ id: "captions", dur: TOTAL, groups: captionGroups(caps) }));

// ---- 4. root ----
const storyBlocks = blocks.filter((b) => b.kind !== "intro" && b.kind !== "outro");
const chromeStart = storyBlocks[0].start, chromeEnd = blocks.at(-1).start;
const dateShort = new Date(ep.date + "T00:00:00+08:00").toLocaleDateString("en-US", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Manila" }).toUpperCase();
writeFileSync(join(OUT, "compositions", "backdrop.html"), backdropScene({ id: "backdrop", dur: TOTAL, sample: !!ep.sample }));
writeFileSync(join(OUT, "compositions", "chrome.html"), chromeScene({ id: "chrome", dur: f(chromeEnd - chromeStart), dateShort }));
const host = (id, start, dur, track, z, kind = "graphics") =>
  `      <div id="${id}" data-composition-id="${id}" data-composition-src="compositions/${id}.html" data-start="${start}" data-duration="${dur}" data-track-index="${track}" data-track-kind="${kind}" data-width="${W}" data-height="${H}" style="z-index:${z}"></div>`;
const hosts = [
  host("backdrop", 0, TOTAL, 0, 0),
  host("chrome", chromeStart, f(chromeEnd - chromeStart), 1, 4),
  ...blocks.map((b) => host(b.id, b.start, b.dur, 2, 3)),
  host("captions", 0, TOTAL, 3, 6, "captions"),
].join("\n");

writeFileSync(join(OUT, "index.html"), `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${W}, height=${H}" />
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: ${W}px; height: ${H}px; overflow: hidden; background: #0c0c0f; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${TOTAL}" data-width="${W}" data-height="${H}">
${hosts}
      <audio id="voice" class="clip" src="assets/voice.wav" data-start="${VOICE_OFFSET}" data-duration="${meta.duration}" data-track-index="4" data-volume="1"></audio>
    </div>
    <script>
      window.__timelines["main"] = gsap.timeline({ paused: true });
    </script>
  </body>
</html>
`);

const pkg = { name: `arq-news-${ep.date}`, private: true, type: "module", scripts: { dev: "npx --yes hyperframes@0.10.4 preview", check: "npx --yes hyperframes@0.10.4 check", render: "npx --yes hyperframes@0.10.4 render" } };
writeFileSync(join(OUT, "package.json"), JSON.stringify(pkg, null, 2));
writeFileSync(join(OUT, "hyperframes.json"), JSON.stringify({ $schema: "https://hyperframes.heygen.com/schema/hyperframes.json", paths: { blocks: "compositions", assets: "assets" }, media: { autoProxy: true }, authoringSkill: "hyperframes" }, null, 2));
writeFileSync(join(OUT, "meta.json"), JSON.stringify({ id: `arq-news-${ep.date}`, name: `ARQAgents Daily AI News ${ep.date}` }, null, 2));
console.log(`  project: ${OUT}  (${TOTAL}s, ${blocks.length} scenes, ${caps.length} sentences)`);

if (flags.has("--render")) {
  // Check, and heal what is safely healable (text overflowing its box) up to MAX_HEAL times. Exit 3 = the check itself failed
  // (check-failed.json says why); any other failure stays exit 1 so the gate can tell a bad composition from a flaky render.
  rmSync(join(OUT, "check-failed.json"), { force: true }); rmSync(join(OUT, "heal.json"), { force: true });
  const healed = [];
  for (let pass = 0; ; pass++) {
    const since = Date.now() - 1000;
    try { execSync(`${HF} check`, { cwd: OUT, stdio: "inherit", env: HF_ENV }); break; } catch (e) {
      const report = newestReport(OUT, since);
      if (!report) throw e; // no report: the tool itself died, not the composition
      const plan = pass < MAX_HEAL ? planHeal(report, OUT) : { ok: false, why: `still failing after ${MAX_HEAL} heal passes` };
      if (!plan.ok) {
        const summary = describeFailure(report);
        writeFileSync(join(OUT, "check-failed.json"), JSON.stringify({ summary, why: plan.why, healed }, null, 2));
        console.error(`  check failed: ${summary} (${plan.why})`);
        process.exit(3);
      }
      applyHeal(plan.fixes);
      healed.push(...plan.fixes.map(({ file, ...x }) => ({ ...x, pass: pass + 1 })));
      writeFileSync(join(OUT, "heal.json"), JSON.stringify({ fixes: healed }, null, 2));
      console.log(`  heal pass ${pass + 1}: ${plan.fixes.map((x) => `${x.selector} ${x.from ? `${x.from}->${x.to}px` : `zoom ${x.zoom}`}`).join(", ")}`);
    }
  }
  const raw = join(OUT, "render.raw.mp4"), final = join(OUT, `arq-daily-ai-news-${ep.date}.mp4`);
  execSync(`${HF} render --output "${raw}"`, { cwd: OUT, stdio: "inherit", env: HF_ENV });
  // The render mix lands around -19.5 LUFS; bring it to social loudness (-16 LUFS, -1.5 dBTP) without touching the picture.
  execSync(`ffmpeg -y -loglevel error -i "${raw}" -c:v copy -af loudnorm=I=-16:TP=-1.5:LRA=11 -ar 48000 -c:a aac -b:a 192k -movflags +faststart "${final}"`);
  rmSync(raw);
  console.log(`  video: ${final}`);
}

// ---------- helpers ----------
function captionGroups(sentences, maxWords = 6) {
  const out = [];
  for (const s of sentences) {
    const ws = s.text.split(/\s+/).filter(Boolean);
    const groups = [];
    let cur = [];
    for (const w of ws) {
      cur.push(w);
      if (cur.length >= maxWords || (cur.length >= 3 && /[,;:]$/.test(w))) { groups.push(cur); cur = []; }
    }
    if (cur.length) { if (cur.length <= 2 && groups.length) groups.at(-1).push(...cur); else groups.push(cur); }
    const chars = groups.map((g) => g.join(" ").length + 2);
    const total = chars.reduce((a, b) => a + b, 0);
    let t = s.start;
    groups.forEach((g, i) => {
      const d = (s.end - s.start) * (chars[i] / total);
      out.push({ text: g.join(" "), start: f(t), end: f(i === groups.length - 1 ? s.end + 0.15 : t + d) });
      t += d;
    });
  }
  // never overlap: a group ends where the next begins
  for (let i = 0; i + 1 < out.length; i++) out[i].end = Math.min(out[i].end, out[i + 1].start);
  return out;
}
