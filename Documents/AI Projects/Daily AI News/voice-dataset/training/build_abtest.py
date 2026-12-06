"""Blind A/B listening kit -> ARQ Voice Training/abtest/ (audio with random names, key.json private, index.html fully offline)."""
import random, shutil, string
from common import *

ph = {x["id"]: x for x in json.loads((OUT / "phonemes.json").read_text(encoding="utf8"))}
EW = OUT / "eval_wavs"
items = sorted(p.stem for p in (EW / "stage0").glob("*.wav"))
ab = WORK / "abtest"
shutil.rmtree(ab, ignore_errors=True); (ab / "audio").mkdir(parents=True)
rng = random.Random(99)
used = set()
def rname():
    while True:
        n = "".join(rng.choices(string.ascii_lowercase + string.digits, k=10))
        if n not in used: used.add(n); return n
pairs, key = [], []
plan = [("stage0", "af_heart", items), ("stage0", "blend", items[::2])]   # stage-0 vs default voice (all 40); stage-0 vs best built-in (20)
for x, y, its in plan:
    for i in its:
        pair = [x, y]; rng.shuffle(pair)
        files = []
        for v in pair:
            f = rname() + ".wav"; shutil.copy(EW / v / f"{i}.wav", ab / "audio" / f); files.append(f)
        pairs.append(dict(n=0, item=i, text=ph[i]["text"], a=files[0], b=files[1])); key.append(dict(item=i, a=pair[0], b=pair[1]))
order = list(range(len(pairs))); rng.shuffle(order)
pairs = [pairs[k] for k in order]; key = [key[k] for k in order]
for n, p in enumerate(pairs, 1): p["n"] = n
for n, k in enumerate(key, 1): k["n"] = n
(ab / "key.json").write_text(json.dumps(key, indent=1))   # PRIVATE: do not open before rating
HTML = r"""<!doctype html><meta charset=utf-8><title>ARQ voice A/B</title>
<style>body{font:16px system-ui;max-width:760px;margin:24px auto;padding:0 12px}h1{font-size:20px}.t{background:#f4f4f4;padding:10px;border-radius:6px}
table{border-collapse:collapse;width:100%}td,th{padding:6px;border-bottom:1px solid #ddd;text-align:center}td:first-child{text-align:left}
button{padding:8px 14px;margin:4px}audio{width:100%}.col{display:inline-block;width:48%;vertical-align:top}</style>
<h1>ARQ voice blind A/B <span id=prog></span></h1>
<p>Listen to A and B (any order, as often as you like), then rate each 1 (bad) to 5 (great). Ratings save in this browser automatically; press Download when done. No network is used.</p>
<div class=t id=txt></div>
<div><div class=col><b>A</b><audio id=aa controls></audio></div><div class=col><b>B</b><audio id=bb controls></audio></div></div>
<table id=tb></table>
<p><button onclick=go(-1)>Back</button><button onclick=go(1)>Next</button><button onclick=dl()>Download ratings (JSON)</button></p>
<script>
const PAIRS=__PAIRS__, CRIT=[["nat","Naturalness"],["pron","Pronunciation"],["like","Sounds like me"]];
let i=+localStorage.arqIdx||0, R=JSON.parse(localStorage.arqRatings||"{}");
function draw(){const p=PAIRS[i];document.getElementById("prog").textContent=`(${i+1}/${PAIRS.length})`;
 document.getElementById("txt").textContent=p.text;aa.src="audio/"+p.a;bb.src="audio/"+p.b;
 const r=R[p.n]||{};let h="<tr><th></th><th>A</th><th>B</th></tr>";
 for(const [k,l] of CRIT){h+=`<tr><td>${l}</td>`;for(const s of ["a","b"]){h+="<td>";for(let v=1;v<=5;v++)h+=`<label><input type=radio name=${k}${s} ${r[k+s]==v?"checked":""} onchange="set('${k}${s}',${v})">${v}</label> `;h+="</td>"}h+="</tr>"}
 tb.innerHTML=h;localStorage.arqIdx=i}
function set(k,v){const n=PAIRS[i].n;(R[n]=R[n]||{})[k]=v;localStorage.arqRatings=JSON.stringify(R)}
function go(d){i=Math.max(0,Math.min(PAIRS.length-1,i+d));draw()}
function dl(){const b=new Blob([JSON.stringify({ratings:R,done:Object.keys(R).length,total:PAIRS.length},null,1)],{type:"application/json"});const a=document.createElement("a");a.href=URL.createObjectURL(b);a.download="arq-ab-ratings.json";a.click()}
draw();
</script>"""
(ab / "index.html").write_text(HTML.replace("__PAIRS__", json.dumps(pairs, ensure_ascii=False)), encoding="utf8")
print(len(pairs), "pairs ->", ab)
