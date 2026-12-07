"""OFFLINE: precompute {surface word -> root} with andrianllmm/tagalog-stemmer (MIT; cloned into ARQ Voice Training/mayumi/sources/, installed only in the voice venv).
Output tts/lexicon/stems.json is the ONLY artefact production uses (no Python, no stemmer at runtime). ~75% accurate, so tagalog-g2p.mjs consults it only for words
that are NOT in the lexicon, and only when the root has a lexicon stress. Words: stemmer wordlist + Wiktionary headwords + words of the recordings and news scripts.
usage: python build_stem_map.py"""
import sys, json, re, csv
from pathlib import Path
HOME = Path.home() / "Documents"; SRC = HOME / "ARQ Voice Training" / "mayumi" / "sources"
sys.path.insert(0, str(SRC / "tagalog-stemmer" / "src"))
from tglstemmer.stemmer import get_stem
from tglstemmer.helpers.words import get_words
TTS = Path(__file__).resolve().parents[2] / "tts"; NEWS = Path(__file__).resolve().parents[2] / "news" / "out"
hand = {k: v for k, v in json.load(open(TTS / "lexicon" / "lexicon.json", encoding="utf8")).items() if k[0] != "_"}
wikt = json.load(open(TTS / "lexicon" / "wiktionary-tl.json", encoding="utf8"))
known = {**wikt, **hand}
valid = get_words(); vset = set(valid)
words = set(valid) | {w for w in (json.loads(l)["word"] for l in open(SRC / "kaikki-tagalog.jsonl", encoding="utf8")) if re.fullmatch(r"[a-z]+", w)}
texts = [r["text"] for r in csv.DictReader(open(HOME / "ARQ Voice Training" / "data" / "manifest.csv", encoding="utf8"))]
for p in NEWS.glob("*/episode.json"):
    try:
        e = json.load(open(p, encoding="utf8")); texts += [s.get("script", "") for s in e.get("stories", [])] + [e.get("outro", "") or ""]
    except Exception: pass
for t in texts: words |= set(re.findall(r"[a-zñ]+", t.lower()))
out = {}
for w in sorted(words):
    if w in known or len(w) < 4: continue
    try: st = str(get_stem(w, vset))
    except Exception: continue
    if st != w and st in known: out[w] = st                      # keep only when the root has a lexicon stress
json.dump(out, open(TTS / "lexicon" / "stems.json", "w", encoding="utf8"), ensure_ascii=False, separators=(",\n", ":"))
print("words considered", len(words), "stem map", len(out))
