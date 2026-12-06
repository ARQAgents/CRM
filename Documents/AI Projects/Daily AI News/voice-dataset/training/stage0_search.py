"""Stage 0 (a-c): founder ECAPA centroid; af_heart vs every built-in English voice; best single voice; best blend (NNLS in embedding space, verified by real synthesis)."""
import csv, random, itertools
from scipy.optimize import nnls
from klib import *

ph = {x["id"]: x for x in json.load(open(OUT / "phonemes.json", encoding="utf8"))}
man = list(csv.DictReader(open(DATA / "manifest.csv", encoding="utf8")))
train = [r["id"] for r in man if r["split"] == "train"]

# 1. founder embeddings (training audio only)
emb_path = OUT / "founder_emb.npz"
if emb_path.exists():
    z = np.load(emb_path); ids, E = list(z["ids"]), z["E"]
else:
    with torch.no_grad(): E = np.stack([embed(read_wav(DATA / "wav" / f"{i}.wav")).cpu().numpy() for i in train])
    ids = train; np.savez(emb_path, ids=np.array(ids), E=E)
c = E.mean(0); c /= np.linalg.norm(c)
print("founder: mean cos(utt, centroid) =", round(float((E @ c).mean()), 3), " (real-vs-real level)")
ct = torch.from_numpy(c).to(DEV)

# 2. probe lines: short, mixed categories (training lines only)
cat = {r["id"]: r["category"] for r in man}
rng = random.Random(7)
ok = [i for i in train if sum(len(s["ids"]) for s in ph[i]["segs"]) <= 130]
probe = []
for k in ("taglish", "tagalog", "numbers", "english"):
    pool = [i for i in ok if cat[i] == k]; probe += rng.sample(pool, 12 if k == "taglish" else 8)
rng.shuffle(probe)
A, B = probe[:18], probe[18:]          # A: fit blend, B: pick between candidate blends
m = load_kmodel()

def mean_emb(pack, lines):
    with torch.no_grad(): e = torch.stack([embed(synth_item(m, ph[i], pack)) for i in lines]).mean(0)
    return (e / e.norm())

voices = {v: load_voice(v).to(DEV) for v in EN_VOICES}
res = {}
for v, pk in voices.items():
    ea = mean_emb(pk, A); res[v] = (ea.cpu().numpy(), float(ea @ ct))
ranked = sorted(res, key=lambda v: -res[v][1])
print("single voices by cos to founder:", [(v, round(res[v][1], 3)) for v in ranked[:8]], "| af_heart", round(res["af_heart"][1], 3))
best_single = ranked[0]

# 3. blend: weights w>=0, sum 1 minimising || sum w_i e_i - c ||  (NNLS with a heavy sum-to-1 row)
M = np.stack([res[v][0] for v in EN_VOICES], 1)
lam = 10.0
w, _ = nnls(np.vstack([M, lam * np.ones((1, len(EN_VOICES)))]), np.concatenate([c, [lam]]))
w /= w.sum()
top = np.argsort(-w)[:6]; print("NNLS weights:", [(EN_VOICES[i], round(float(w[i]), 2)) for i in top if w[i] > 0.01])

def blend(ws):
    return sum(float(wt) * voices[v] for v, wt in ws.items()) / sum(ws.values())
cands = {"best_single": {best_single: 1.0},
         "nnls": {EN_VOICES[i]: float(w[i]) for i in range(len(w)) if w[i] > 0.02},
         "top2": {v: 1 for v in ranked[:2]}, "top3": {v: 1 for v in ranked[:3]}, "top5": {v: 1 for v in ranked[:5]}}
scores = {}
for name, ws in cands.items():
    scores[name] = float(mean_emb(blend(ws), B) @ ct); print(f"candidate {name}: cos(B)={scores[name]:.3f}", {k: round(v, 2) for k, v in ws.items()})
best_name = max(scores, key=scores.get)
pack = blend(cands[best_name])
save_pack(pack, str(OUT / "arq_blend")); save_pack(voices[best_single], str(OUT / "arq_single"))
json.dump(dict(best_single=best_single, blend_name=best_name, blend=cands[best_name], scores=scores, single_scores={v: res[v][1] for v in ranked},
               af_heart_cos=res["af_heart"][1], real_vs_real=float((E @ c).mean())), open(OUT / "search.json", "w"), indent=1)
print("best blend:", best_name, scores[best_name], "| af_heart (A set):", round(res["af_heart"][1], 3), "| best single:", best_single)
