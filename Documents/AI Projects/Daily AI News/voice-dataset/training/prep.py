"""Step 1: normalise the raw takes (-20 LUFS, trim to ~150 ms, 24 kHz mono) -> data/wav, pick eval holdout, write manifest.csv."""
import csv, random
import numpy as np, soundfile as sf, pyloudnorm as pyln
from scipy.signal import resample_poly
from common import *

scripts = read_scripts()
(DATA / "wav").mkdir(exist_ok=True)
PAD = int(0.150 * SR)
rows = []
for n in (1, 2, 3):
    for f in sorted((REC / f"session-0{n}").glob("S?-???.wav")):
        if f.stem not in scripts: continue
        x, sr = sf.read(f, dtype="float64")
        if x.ndim > 1: x = x.mean(1)
        meter = pyln.Meter(sr)
        lufs = meter.integrated_loudness(x)
        gain_db = -20.0 - lufs
        y = x * 10 ** (gain_db / 20)
        # true peak (4x oversampled) must stay <= -1 dBTP: lower the gain if needed
        tp = np.abs(resample_poly(y, 4, 1)).max()
        lim = 10 ** (-1 / 20)
        if tp > lim: y *= lim / tp; gain_db += 20 * np.log10(lim / tp)
        # trim: frames (10 ms) above -55 dBFS RMS are speech (mic noise gate leaves pauses digitally quiet)
        fr = sr // 100
        m = len(y) // fr
        rms = np.sqrt((y[: m * fr].reshape(m, fr) ** 2).mean(1)) + 1e-12
        act = np.where(20 * np.log10(rms) > -55)[0]
        a, b = (act[0] * fr, (act[-1] + 1) * fr) if len(act) else (0, len(y))
        y = y[a:b]
        y = resample_poly(y, SR, sr)
        y = np.concatenate([np.zeros(PAD), y, np.zeros(PAD)])
        sf.write(DATA / "wav" / f"{f.stem}.wav", y.astype(np.float32), SR, subtype="PCM_16")
        text, cat = scripts[f.stem]
        rows.append(dict(id=f.stem, category=cat, text=text, dur=round(len(y) / SR, 2), gain_db=round(gain_db, 1), split=""))

rng = random.Random(20261207)
quota = {"taglish": 8, "tagalog": 7, "english": 7, "numbers": 8}
ev = set()
for cat, q in quota.items():
    pool = [r["id"] for r in rows if r["category"] == cat and not (r["id"].startswith("S1-") and int(r["id"][3:]) <= 27)]  # daily show phrases stay in training
    ev |= set(rng.sample(sorted(pool), q))
for r in rows: r["split"] = "eval" if r["id"] in ev else "train"
with open(DATA / "manifest.csv", "w", newline="", encoding="utf8") as fh:
    w = csv.DictWriter(fh, fieldnames=list(rows[0])); w.writeheader(); w.writerows(rows)
tr = [r for r in rows if r["split"] == "train"]
print(len(rows), "takes;", len(tr), "train;", len(ev), "eval;", f"train minutes {sum(r['dur'] for r in tr)/60:.1f}")
