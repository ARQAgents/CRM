# ARQ News TTS (free, local)

Kokoro-82M (ONNX, fp32, CPU — about 3× faster than q8 on CPU). No API cost. Model (~330 MB) downloads on first run.

```
npm install
node cli.mjs script.txt out/voice.mp3 --speed 1.0          # default voice: af_heart
node cli.mjs --samples samples        # one clip per candidate voice
node cli.mjs --say "PEZA approved ₱2 billion"   # pronunciation check
```

Outputs `voice.mp3` (+ `.wav`) and `voice.captions.json` (per-sentence start/end, written text) for the video captions.

- Script format: blank line = paragraph pause, `[pause]` / `[pause 1.5]` = extra pause.
- Pronunciation fixes: `lexicon.json` (ARQ → "Ark", acronyms, PH places). Captions keep the written text.
- Pace (measured): speed 1.0 ≈ 150 wpm incl. pauses → **~450 words = 3:00**.
- Render speed on the Acer i7 (fp32): ~0.4× real time (3 min audio ≈ 1–2 min). Output is loudness-normalized to -16 LUFS, -1.5 dBTP.
- On the G7 set `KOKORO_CACHE=D:\Server\models\kokoro` (C: is nearly full).
- `npm audit` flags `sharp` (image library pulled in by transformers.js). Not used here; no untrusted images are processed.
