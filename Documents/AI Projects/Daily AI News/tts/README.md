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

## Taglish (`--lang taglish`, or `"lang": "taglish"` in episode.json)

Kokoro has no Filipino voice, so `taglish.mjs` builds the phonemes itself and Kokoro speaks them with the same English voice:
- Each word is classed Tagalog or English: Tagalog override list → English word list (`an-array-of-english-words`) → unknown lowercase words are Tagalog, unknown capitalised words mid-sentence are names (English). PH place names always use Tagalog rules. Hyphenated words split (`mag-invest`, `i-follow`).
- English runs go through eSpeak en-us (as Kokoro does). Tagalog words use rule-based G2P: phonetic spelling, `ng`→ŋ, `mga`→maŋa, diphthongs (ay, aw, ai), and penultimate stress unless the word is in the `FINAL` list (ngayon, dahil, hindi…).
- To fix a misread word: add it to `TL`, `FORCE_EN`, `FINAL` or `EXCEPT` (raw phonemes) in `taglish.mjs`.
- Limits: the accent is still an American voice reading Tagalog phonemes; stress is guessed for words not in `FINAL`; no glottal stops.
