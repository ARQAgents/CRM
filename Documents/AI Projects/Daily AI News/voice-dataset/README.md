# ARQAgents voice: recording guide

You'll record 604 short lines in three sessions: about 14 minutes of speech each (about 40 minutes in total), or 45–60 minutes in the chair per session with retakes and water breaks. The result trains a Taglish voice model that sounds like you and runs free on the G7.

| File | Lines | What's in it |
|---|---|---|
| `session-01.tsv` | 204 | The daily show phrases (intro, transitions, outro), then Taglish news |
| `session-02.tsv` | 200 | Taglish news, pure Tagalog, numbers and money |
| `session-03.tsv` | 200 | Taglish news, pure English tech, questions and emotion |

Each line is `ID<tab>text`. Lines starting with `#` are section notes; don't read them.

## Before you start

- **Room:** the quietest, most furnished room you have (a bedroom with curtains and a bed beats an empty room). Fans, aircon and ref off. Phones on silent. Avoid tricycle and rooster hours.
- **Mic:** a USB mic or a lapel mic on your phone is ideal. A phone alone works if it's 20–30 cm from your mouth, the same distance every time, off to one side so you don't puff into it.
- **Format:** WAV, mono, 44.1 or 48 kHz. No noise reduction, no music, no effects. If you use a phone app, choose "lossless/WAV", not "voice memo/AAC".
- **Same setup every session:** same room, same mic position, same time of day. Mixed setups make a muddier voice.

## How to read

- **Read it the way you'd say it on the show:** warm, clear, a bit slower than chatting. Like explaining the news to a friend who runs a business, not a TV anchor shouting.
- **Say exactly what's written.** Numbers are written the way to say them ("one point two billion pesos"). If you stumble, stop and redo the whole line; never patch half a line.
- **Same energy all the way.** If you get tired or hoarse, stop. A tired voice in the data becomes a tired model.
- **Half a second of silence** before and after each line. No breaths or "uhm" in the middle if you can help it.
- **Drink water** (room temperature) between blocks of 25 lines. Avoid milk and coffee right before.
- **Use the recording page** (below): it shows one line at a time, records lossless WAV with the browser's noise suppression and auto-gain turned off, and saves each take as `Documents/ARQ Voice Recordings/session-0N/<ID>.wav` in your user folder (outside the code, so it survives any cleanup; set `REC_DIR` to change it).

## After each session

The recording page saves them in `Documents/ARQ Voice Recordings/` automatically. I'll check every file for clipping, noise, wrong lines and length before training, and tell you which ones to redo.

## Privacy

This is a clone of **your** voice. Keep the recordings and the trained model private (G7 and your own drive only, never a public repo or shared link): anyone with the model can make "you" say anything. The model will only be used for ARQAgents content.

## Recording page

```
node recorder/server.mjs
```

Then open http://localhost:3210 in Chrome, click **Turn on microphone** and allow mic access.

| Key | Action |
|---|---|
| `Space` | Start / stop recording (it keeps 0.35 s before and after, so you don't have to rush) |
| `P` | Play back the current line |
| `R` | Redo the current line (the previous take is kept as `<ID>.prev.wav`) |
| `←` / `→` | Previous / next line |
| `J` | Jump to the first line not yet recorded |

- The page frames itself in red while recording.
- After each take it checks for clipping, low volume, a take that's too short or too long, and background noise. Clean takes auto-advance; flagged takes stay on the line so you can listen and redo.
- Record the **Room tone (10 s)** once at the start of each session: sit still and silent.
- Progress is saved as files, so you can close the page and resume anytime (`J` takes you to where you stopped).
- The server only listens on this computer (127.0.0.1).
