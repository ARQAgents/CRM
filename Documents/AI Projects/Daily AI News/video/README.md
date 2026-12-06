# ARQ Daily AI News: video template

Builds the day's 1920×1080 HyperFrames video from one `episode.json`. Voice is the local Kokoro TTS (`../tts`), so the whole thing costs ₱0 per day.

```
node build.mjs episode.json [outDir] [--render] [--skip-tts]
```

- Writes `out/<date>/`: a HyperFrames project (`index.html`, `compositions/*.html`, `assets/voice.wav`).
- `--render` runs `hyperframes check` and renders `arq-daily-ai-news-<date>.mp4`.
- `--skip-tts` reuses the existing voice (for layout tweaks only; the script must not have changed).
- Edit by hand: `cd out/<date> && npx hyperframes preview`.

## Episode format

See `episode.sample.json`. Per story: `region` (`global` | `ph`), `tag` (≤34 chars, for the rundown), `headline` (≤110), `script` (what the voice says, one paragraph), `figure` (`{value, label}` or `null`), `why` (≤120), `sources`. `sample: true` stamps "SAMPLE · NOT REAL NEWS" on every frame.

Length: about 150 spoken words per minute, so a 3:00 video needs about 450 words across intro, stories, bridge and outro.

## Scenes (timed to the voice)

| Scene | Shows |
|---|---|
| intro | Logo, date, "Daily AI News", rundown of today's stories |
| s1…sN | Region + number, headline (word reveal), sources, figure card with count-up, "Why it matters" / "The AI angle" |
| bridge | "Philippines" section card between global and local stories |
| outro | Logo, wordmark, "Back tomorrow, 7:00 AM", follow CTA |
| backdrop / chrome / captions | Grid + flag stripe; brand + date bar during stories; burned-in captions (≤6 words per group) |

Each scene starts 0.35 s before its first spoken word and ends where the next begins. Captions are timed per sentence from the TTS, split across groups by character count.

## Not yet included

- Music bed and sound effects (silent apart from the voice). Needs one licensed or locally generated bed, added once.
- Vertical (9:16) Reel cut.
