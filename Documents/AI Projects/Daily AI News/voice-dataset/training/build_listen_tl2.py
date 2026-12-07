"""Builds ARQ Voice Training/listen-tl2.html: 12 held-out lines (8 Tagalog/Taglish, 2 numbers, 2 English).
Columns: founder's take | CURRENT (the version he rejected: eval_wavs_tl/new_long-noglottal) | FIXED (eval_wavs_tl/<fixed-dir>).
usage: python build_listen_tl2.py <fixed-dir>     Local files, relative paths, nothing uploaded."""
import html, json, sys
from common import *

fixed = sys.argv[1]
lines = {x["id"]: x for x in json.load(open(OUT / "tl_eval_lines.json", encoding="utf8"))}
PICK = [("tl", "S1-107"), ("tl", "S1-149"), ("tl", "S1-145"), ("tl", "S2-042"), ("tl", "S2-074"), ("tl", "S3-117"),
        ("tl", "S3-175"), ("tl", "S3-194"), ("num", "S1-132"), ("num", "S3-182"), ("en", "S1-168"), ("en", "S3-058")]
LABEL = {"tl": "Tagalog / Taglish", "num": "Numbers", "en": "English"}
a = lambda src: f'<audio controls preload="none" src="{src}"></audio>'
rows = []
for n, (k, i) in enumerate(PICK, 1):
    assert (OUT / "eval_wavs_tl" / fixed / f"{i}.wav").exists(), i
    rows.append(f"<tr><td>{n}<br><small>{LABEL[k]}</small></td><td class=t>{html.escape(lines[i]['text'])}</td>"
                f"<td>{a(f'data/wav/{i}.wav')}</td><td>{a(f'out/eval_wavs_tl/new_long-noglottal/{i}.wav')}</td>"
                f"<td>{a(f'out/eval_wavs_tl/{fixed}/{i}.wav')}</td></tr>")
page = f"""<!doctype html><meta charset="utf-8"><title>Tagalog listening set 2</title>
<style>body{{font:15px system-ui;margin:24px;max-width:1200px}}table{{border-collapse:collapse;width:100%}}td,th{{border-bottom:1px solid #ddd;padding:8px;vertical-align:top;text-align:left}}.t{{width:32%}}audio{{width:220px}}small{{color:#777}}</style>
<h2>Tagalog / Taglish: current vs fixed (12 lines, about 5 minutes)</h2>
<p>None of these lines were used to train the voice. Left to right: your real take, CURRENT (the version you rejected), FIXED (new). Rate each line 1-5 for how Tagalog it sounds (5 = sounds like you). Local files, nothing is uploaded.</p>
<table><tr><th>#</th><th>Text</th><th>Your take</th><th>CURRENT</th><th>FIXED</th></tr>
{chr(10).join(rows)}</table>"""
(WORK / "listen-tl2.html").write_text(page, encoding="utf8")
print("wrote", WORK / "listen-tl2.html", len(rows), "rows")
