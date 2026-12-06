"""Step 2: Whisper large-v3 transcript check of every take vs the script -> flagged.csv (worst first). A flagger, not ground truth."""
import csv, sys
from common import *

THRESH = float(sys.argv[1]) if len(sys.argv) > 1 else 0.25
scripts = read_scripts()
rows = list(csv.DictReader(open(DATA / "manifest.csv", encoding="utf8")))
res = []
for k, r in enumerate(rows):
    text, cat = scripts[r["id"]]
    p = str(DATA / "wav" / f"{r['id']}.wav")
    tl = transcribe(p, "tl")
    best, lang = tl, "tl"
    if cat == "english":
        en = transcribe(p, "en")
        if cer(text, en) <= cer(text, tl): best, lang = en, "en"
    res.append(dict(id=r["id"], category=cat, lang=lang, script=text, whisper=best, cer=round(cer(text, best), 3)))
    if k % 50 == 0: print(k, flush=True)
res.sort(key=lambda x: -x["cer"])
for name, rs in (("transcripts.csv", res), ("flagged.csv", [x for x in res if x["cer"] > THRESH])):
    with open(DATA / name, "w", newline="", encoding="utf8") as fh:
        w = csv.DictWriter(fh, fieldnames=["id", "category", "lang", "script", "whisper", "cer"]); w.writeheader(); w.writerows(rs)
import statistics
print("mean CER", round(statistics.mean(x["cer"] for x in res), 3), "median", round(statistics.median(x["cer"] for x in res), 3), "flagged", sum(x["cer"] > THRESH for x in res))
