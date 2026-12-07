"""Builds ARQ Voice Training/listen-tl.html: founder's take / OLD stage-0 render / NEW stage-0 render per line. Local, no network, relative paths.
usage: python build_listen_tl.py <winning-variant>   (new wavs from out/eval_wavs_tl/new_<variant>/)"""
import html, json, sys
from common import *

variant = sys.argv[1]
lines = json.load(open(OUT / "tl_eval_lines.json", encoding="utf8"))
MINE = "S2-073 S3-117 S2-074 S2-075 S1-145 S1-149 S2-042 S1-080 S1-101 S3-194 S1-132 S2-108 S2-106 S3-179 S3-182 S1-168 S1-173 S3-038 S3-058 S3-064".split()
by = {x["id"]: x for x in lines}
order = {"tagalog": 0, "taglish": 0, "numbers": 1, "english": 2}
rows = []
for i in sorted(MINE, key=lambda i: (order[by[i]["cat"]], i)):
    it = by[i]
    old = f"out/eval_wavs/stage0/{i}.wav" if (OUT / "eval_wavs" / "stage0" / f"{i}.wav").exists() else f"out/eval_wavs_tl/old/{i}.wav"
    a = lambda src: f'<audio controls preload="none" src="{src}"></audio>'
    rows.append(f"<tr><td>{i}<br><small>{it['cat']}</small></td><td class=t>{html.escape(it['text'])}</td>"
                f"<td>{a(f'data/wav/{i}.wav')}</td><td>{a(old)}</td><td>{a(f'out/eval_wavs_tl/new_{variant}/{i}.wav')}</td></tr>")
page = f"""<!doctype html><meta charset="utf-8"><title>Tagalog listening set</title>
<style>body{{font:15px system-ui;margin:24px;max-width:1200px}}table{{border-collapse:collapse;width:100%}}td,th{{border-bottom:1px solid #ddd;padding:8px;vertical-align:top;text-align:left}}.t{{width:34%}}audio{{width:230px}}small{{color:#777}}</style>
<h2>Tagalog / Taglish pronunciation: before vs after</h2>
<p>Same stage-0 voice. Only the pronunciation front end changed. Not blind: left to right is your real take, OLD, NEW. Local files, nothing is uploaded.</p>
<table><tr><th>Line</th><th>Text</th><th>Your take</th><th>OLD</th><th>NEW</th></tr>
{chr(10).join(rows)}</table>"""
(WORK / "listen-tl.html").write_text(page, encoding="utf8")
print("wrote", WORK / "listen-tl.html", len(rows), "rows")
