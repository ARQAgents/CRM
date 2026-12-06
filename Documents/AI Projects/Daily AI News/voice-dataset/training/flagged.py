"""Re-score transcripts.csv (script vs Whisper text) with the final CER function and write flagged.csv (worst first). usage: flagged.py [threshold]"""
import csv, re, sys
from common import *
th = float(sys.argv[1]) if len(sys.argv) > 1 else 0.25
rows = list(csv.DictReader(open(DATA / "transcripts.csv", encoding="utf8")))
for r in rows:
    r["cer"] = round(cer(r["script"], r["whisper"]), 3)
    # Whisper writes digits where the script spells numbers out; English-word conversion cannot match Tagalog number words
    r["note"] = "digits-vs-words (likely not a read error)" if re.search(r"\d|%", r["whisper"]) and not re.search(r"\d", r["script"]) else ""
rows.sort(key=lambda r: -r["cer"])
for name, rs in (("transcripts.csv", rows), ("flagged.csv", [r for r in rows if r["cer"] > th])):
    with open(DATA / name, "w", newline="", encoding="utf8") as fh:
        w = csv.DictWriter(fh, fieldnames=["id", "category", "lang", "script", "whisper", "cer", "note"]); w.writeheader(); w.writerows(rs)
import statistics
print("mean", round(statistics.mean(r["cer"] for r in rows), 3), "median", round(statistics.median(r["cer"] for r in rows), 3), "flagged>", th, sum(r["cer"] > th for r in rows))
for c in ("taglish", "tagalog", "numbers", "english"):
    print(c, round(statistics.mean(r["cer"] for r in rows if r["category"] == c), 3))
