"""Whisper large-v3 CER (language=tl; en for English lines) of rendered dirs vs the manifest script.
usage: python tl_eval_cer.py <dir> [<dir> ...]   dirs under ARQ Voice Training/out/eval_wavs_tl/ ; 'real' = founder takes; 'old_pt' = out/eval_wavs/stage0 (PyTorch render)
Writes out/tl_eval_cer.json {dir: {id: {cer, hyp}}}; prints mean CER per category for the founder-style 20-line set and Mayumi's 23 test lines."""
import json, sys, statistics as st
from common import *

lines = {x["id"]: x for x in json.load(open(OUT / "tl_eval_lines.json", encoding="utf8"))}
MINE = "S2-073 S3-117 S2-074 S2-075 S1-145 S1-149 S2-042 S1-080 S1-101 S3-194 S1-132 S2-108 S2-106 S3-179 S3-182 S1-168 S1-173 S3-038 S3-058 S3-064".split()
MAYUMI = [x["id"] for x in json.load(open(TTS_DIR / "test" / "mayumi-testlines.json", encoding="utf8"))]
res_path = OUT / "tl_eval_cer.json"
res = json.load(open(res_path, encoding="utf8")) if res_path.exists() else {}
for d in sys.argv[1:]:
    base = DATA / "wav" if d == "real" else OUT / "eval_wavs" / "stage0" if d == "old_pt" else OUT / "eval_wavs_tl" / d
    res[d] = {}
    for i, it in lines.items():
        if not (base / f"{i}.wav").exists(): continue
        hyp = transcribe(base / f"{i}.wav", "en" if it["lang"] == "en" else "tl")
        res[d][i] = dict(cer=cer(spoken_numbers(it["text"]), hyp), hyp=hyp)
    json.dump(res, open(res_path, "w", encoding="utf8"), ensure_ascii=False, indent=1)
def cat(i): return "tl+taglish" if lines[i]["cat"] in ("tagalog", "taglish") else lines[i]["cat"]
for name, ids in (("20-line set (10 tl/taglish, 5 numbers, 5 english)", MINE), ("Mayumi's 23 test lines", MAYUMI)):
    print(name)
    cats = sorted({cat(i) for i in ids})
    print(f"{'':10}" + "".join(f"{c:>12}" for c in cats) + f"{'all':>8}")
    for d, r in res.items():
        rows = [(cat(i), r[i]["cer"]) for i in ids if i in r]
        print(f"{d:10}" + "".join(f"{st.mean(v for c, v in rows if c == k):12.3f}" if any(c == k for c, _ in rows) else f"{'-':>12}" for k in cats) + f"{st.mean(v for _, v in rows):8.3f}")
