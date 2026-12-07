"""Whisper large-v3 CER on the 30 held-out eval lines + 50 dev lines (train-split lines never used for style-vector training).
usage: python tl_cer70.py <dir> [<dir> ...]   dirs under ARQ Voice Training/out/eval_wavs_tl/ ('real' = founder takes)
Cache: out/tl_cer70.json {dir: {id: {cer, hyp}}}. Prints mean CER per subset (eval-tl = tagalog+taglish+numbers-in-tagalog, eval-en, dev)."""
import json, sys, statistics as st
from common import *

lines = {x["id"]: x for x in json.load(open(OUT / "tl_all70.json", encoding="utf8"))}
EVAL = {x["id"] for x in json.load(open(OUT / "tl_eval_lines.json", encoding="utf8"))}
p = OUT / "tl_cer70.json"
res = json.load(open(p, encoding="utf8")) if p.exists() else {}
for d in sys.argv[1:]:
    base = DATA / "wav" if d == "real" else OUT / "eval_wavs_tl" / d
    r = res.setdefault(d, {})
    for i, it in lines.items():
        if i in r or not (base / f"{i}.wav").exists(): continue
        lang = "en" if it.get("cat") == "english" else "tl"
        hyp = transcribe(base / f"{i}.wav", lang)
        r[i] = dict(cer=cer(spoken_numbers(it["text"]), hyp), hyp=hyp)
    json.dump(res, open(p, "w", encoding="utf8"), ensure_ascii=False, indent=1)
def subset(i):
    if i in EVAL: return "eval-en" if lines[i]["cat"] == "english" else "eval-tl"
    return "dev"
print(f"{'':28}{'eval-tl':>9}{'eval-en':>9}{'dev':>8}{'tl-all':>8}")
for d, r in res.items():
    g = lambda k: [v["cer"] for i, v in r.items() if subset(i) == k]
    m = lambda x: f"{st.mean(x):.3f}" if x else "-"
    print(f"{d:28}{m(g('eval-tl')):>9}{m(g('eval-en')):>9}{m(g('dev')):>8}{m(g('eval-tl') + g('dev')):>8}  n={len(r)}")
