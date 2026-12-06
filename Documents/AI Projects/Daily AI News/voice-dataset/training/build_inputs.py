"""Builds the phoneme-export input: every recorded line + 10 fresh news paragraphs (5 English, 5 Taglish)."""
import csv, json
from common import *

scripts = read_scripts()
items = [dict(id=i, text=t, lang=lang_mode(c)) for i, (t, c) in scripts.items()]

def stories(name):
    ep = json.loads((NEWS_OUT / name / "episode.json").read_text(encoding="utf8"))
    return [s["script"] for s in ep["stories"]], ep
en, en_ep = stories("haiku5-en")
tl, tl_ep = stories("haiku4-tl")
tl2, _ = stories("2026-12-06-dry")
tl_extra = [s for s in tl2 if s not in tl]
paras = [("en", s) for s in en] + [("en", en_ep["outro"])] + [("taglish", s) for s in tl] + [("taglish", (tl_extra or [tl_ep["outro"]])[0])]
for k, (lang, text) in enumerate(paras):
    items.append(dict(id=f"P{k+1:02d}", text=text, lang=lang))
(OUT / "phoneme_input.json").write_text(json.dumps(items, ensure_ascii=False), encoding="utf8")
print(len(items), "items;", len(paras), "paragraphs; avg words", sum(len(t.split()) for _, t in paras) // len(paras))
