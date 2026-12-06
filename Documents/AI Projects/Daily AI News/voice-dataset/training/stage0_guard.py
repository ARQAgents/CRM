"""Stage 0 intelligibility guard: pick the largest step along each optimised delta whose Whisper CER does not degrade (> +0.02 abs vs the blend init); write the final stage-0 voice."""
import csv
from klib import *

ph = {x["id"]: x for x in json.load(open(OUT / "phonemes.json", encoding="utf8"))}
man = {r["id"]: r for r in csv.DictReader(open(DATA / "manifest.csv", encoding="utf8"))}
z = np.load(OUT / "founder_emb.npz"); emb = dict(zip(z["ids"], z["E"]))
variants = [v for v in ("timbre", "full") if (OUT / f"opt_{v}.json").exists()]
val = json.load(open(OUT / f"opt_{variants[0]}.json"))["val"]
c = np.mean([emb[i] for i in emb if i not in val], 0); c /= np.linalg.norm(c); ct = torch.from_numpy(c).to(DEV)
m = load_kmodel(); init = torch.load(OUT / "arq_blend.pt").to(DEV)

def run(pack):
    sims, wavs = [], {}
    with torch.no_grad():
        for i in val:
            w = synth_item(m, ph[i], pack); wavs[i] = w.cpu().numpy(); sims.append(float(embed(w) @ ct))
    cers = [cer(man[i]["text"], transcribe(wavs[i], "en" if man[i]["category"] == "english" else "tl")) for i in val]
    return float(np.mean(sims)), float(np.mean(cers))

base = run(init); print("init (blend)", base, flush=True)
rows = [("init", 0, *base)]
for v in variants:
    d = torch.load(OUT / f"delta_{v}.pt").to(DEV)
    mask = torch.zeros(256, device=DEV); mask[: 128 if v == "timbre" else 256] = 1
    for a in (1.0, 0.75, 0.5, 0.25):
        r = run(init + (a * d * mask).view(1, 1, 256)); rows.append((v, a, *r)); print(v, a, r, flush=True)
ok = [r for r in rows if r[0] != "init" and r[3] <= base[1] + 0.02]
pick = max(ok, key=lambda r: r[2]) if ok else rows[0]
print("picked:", pick)
if pick[0] == "init": final = init
else:
    d = torch.load(OUT / f"delta_{pick[0]}.pt").to(DEV); mask = torch.zeros(256, device=DEV); mask[: 128 if pick[0] == "timbre" else 256] = 1
    final = init + (pick[1] * d * mask).view(1, 1, 256)
save_pack(final, str(OUT / "arq_stage0"))
json.dump(dict(rows=rows, picked=pick), open(OUT / "guard.json", "w"), indent=1)
