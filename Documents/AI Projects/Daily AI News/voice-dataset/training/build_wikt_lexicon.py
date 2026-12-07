"""Wiktionary (via kaikki.org JSONL) -> tts/lexicon/wiktionary-tl.json  {word: Kokoro-safe IPA}.   CC BY-SA 4.0 data: see tts/lexicon/README.md.
Rules: lowercase single-word headwords with a Standard-Tagalog phonemic /.../ IPA; words with two different readings are skipped (homographs: batas);
English words the pipeline already routes (KEEP_ENGLISH / FIL_PRON / acronyms) are skipped. The hand lexicon is NOT touched here (it wins at load time);
conflicts with it are written to ARQ Voice Training/mayumi/sources/wikt_conflicts.json for review.
usage: python build_wikt_lexicon.py"""
import json, re, collections, sys
from pathlib import Path
HOME = Path.home() / "Documents"
SRC = HOME / "ARQ Voice Training" / "mayumi" / "sources"
TTS = Path(__file__).resolve().parents[2] / "tts"
vocab = set(json.load(open(TTS / "test" / "kokoro-vocab.json", encoding="utf8")))
hand = json.load(open(TTS / "lexicon" / "lexicon.json", encoding="utf8"))
eng = json.load(open(TTS / "lexicon" / "english-in-taglish.json", encoding="utf8"))
skip_en = {w.lower() for w in eng["keep_english"]} | set(eng["filipino_pronunciation"]) | {k.lower() for k in eng["acronyms"]}
DIPH = {"aj": "aɪ", "aw": "aʊ", "oj": "oɪ", "uj": "uɪ", "iw": "iʊ", "ej": "eɪ", "ew": "eʊ"}

def norm(ipa):
    s = ipa.strip("/[] ").replace(".", "").replace("ˌ", "").replace("g", "ɡ").replace("r", "ɾ").replace("ɛ", "e").replace("ɔ", "o").replace("ɪ", "i").replace("ʊ", "u")
    s = s.replace("ɐ", "a").replace("ə", "a").replace("ɑ", "a").replace("ʲ", "").replace("ʰ", "").replace("̯", "").replace("̃", "").replace("ː", "").replace("t͡ʃ", "tʃ").replace("d͡ʒ", "dʒ")
    s = re.sub(r"^ʔ", "", s); s = re.sub(r"ʔ$", "", s); s = re.sub(r"ʔ(?=ˈ?$)", "", s)      # no word-initial / word-final glottal (malumi: stress stays on the penult)
    s = re.sub(r"([aeiou])([jw])(?![aeiouˈ])", lambda m: DIPH.get(m.group(1) + m.group(2), m.group(0)), s)   # ay aw oy ... before a consonant / word end
    return s

def key(s): return s.replace("ˈ", "").replace("ʔ", "").replace("ɪ", "").replace("ʊ", "")
cands = collections.defaultdict(set)
for line in open(SRC / "kaikki-tagalog.jsonl", encoding="utf8"):
    d = json.loads(line); w = d["word"]
    if w != w.lower() or not re.fullmatch(r"[a-zñ]+(?:-[a-zñ]+)*", w) or w in skip_en: continue
    for s in d.get("sounds", []):
        ipa = s.get("ipa", "")
        if not ipa.startswith("/") or "Standard-Tagalog" not in s.get("tags", []): continue
        n = norm(ipa)
        if n and all(c in vocab for c in n) and len(n) <= 40: cands[w].add(n)
out, ambiguous, bad = {}, 0, 0
for w, s in cands.items():
    if len(s) == 1: out[w] = next(iter(s))
    else:
        ambiguous += 1                                                    # homograph or variant reading: leave to hand lexicon / rules
def syl(v): return len(re.findall(r"[aeiou]", re.sub(r"[aeo][ɪʊ]", "x", v)))
for w in list(out):
    if syl(out[w]) <= 1: out[w] = out[w].replace("ˈ", "")           # monosyllables carry no stress mark (function-word-like, no lengthening)
conflicts = []
stress = lambda v: v.replace("ʔ", "").replace("ɪ", "").replace("ʊ", "").find("ˈ")
for w, v in out.items():
    if w in hand and (key(hand[w]) != key(v) or stress(hand[w]) != stress(v)): conflicts.append(dict(word=w, hand=hand[w], wikt=v))
json.dump(dict(sorted(out.items())), open(TTS / "lexicon" / "wiktionary-tl.json", "w", encoding="utf8"), ensure_ascii=False, separators=(",\n", ":"))
json.dump(conflicts, open(SRC / "wikt_conflicts.json", "w", encoding="utf8"), ensure_ascii=False, indent=1)
print("entries", len(out), "ambiguous skipped", ambiguous, "hand entries", len(hand) - 1, "overlap with hand", sum(w in hand for w in out), "conflicts", len(conflicts))
