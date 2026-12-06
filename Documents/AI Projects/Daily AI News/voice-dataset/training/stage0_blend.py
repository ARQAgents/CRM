"""Stage 0 (c, round 2): the NNLS blend failed (embedding space is not linear in the style vector), so fit blend weights by gradient:
softmax weights over the top-10 single voices, maximise ECAPA cosine to the founder centroid; keep the blend only if it beats the best single voice on held-out probe lines."""
import csv, random
from klib import *

S = json.load(open(OUT / "search.json")); ph = {x["id"]: x for x in json.load(open(OUT / "phonemes.json", encoding="utf8"))}
man = list(csv.DictReader(open(DATA / "manifest.csv", encoding="utf8")))
z = np.load(OUT / "founder_emb.npz"); c = z["E"].mean(0); c /= np.linalg.norm(c); ct = torch.from_numpy(c).to(DEV)
cat = {r["id"]: r["category"] for r in man}; train = [r["id"] for r in man if r["split"] == "train"]
ok = [i for i in train if sum(len(s["ids"]) for s in ph[i]["segs"]) <= 130]
rng = random.Random(21)
fit = []; hold = []
for k in ("taglish", "tagalog", "numbers", "english"):
    pool = rng.sample([i for i in ok if cat[i] == k], 30); fit += pool[:20]; hold += pool[20:]
names = list(S["single_scores"])[:10]
V = torch.stack([load_voice(v) for v in names]).to(DEV)           # [10,510,1,256]
m = load_kmodel()
w0 = torch.full((10,), 0.4 / 9); w0[0] = 0.6
logits = torch.log(w0).to(DEV).requires_grad_(True)
opt = torch.optim.Adam([logits], lr=0.08)
pk = lambda l: (torch.softmax(l, 0).view(-1, 1, 1, 1) * V).sum(0)
def held(l):
    with torch.no_grad(): e = torch.stack([embed(synth_item(m, ph[i], pk(l))) for i in hold]); e = e.mean(0)
    return float(e @ ct / e.norm())
print("hold sim: single", round(held(torch.log(torch.tensor([1.0] + [1e-6] * 9)).to(DEV)), 4), "init blend", round(held(logits), 4), flush=True)
best, best_l = -1, None
for step in range(1, 91):
    opt.zero_grad()
    for i in rng.sample(fit, 4): (-(embed(synth_item(m, ph[i], pk(logits))) @ ct) / 4).backward()
    opt.step()
    if step % 15 == 0:
        h = held(logits); print(step, round(h, 4), [round(float(x), 2) for x in torch.softmax(logits, 0)], flush=True)
        if h > best: best, best_l = h, logits.detach().clone()
single = held(torch.log(torch.tensor([1.0] + [1e-6] * 9)).to(DEV))
if best > single + 0.005:
    w = torch.softmax(best_l, 0); save_pack(pk(best_l), str(OUT / "arq_blend")); kind = "blend"
else:
    w = torch.eye(10)[0]; save_pack(V[0], str(OUT / "arq_blend")); kind = "single (blend did not beat it)"
json.dump(dict(kind=kind, names=names, weights=[float(x) for x in w], hold_blend=best, hold_single=single), open(OUT / "blend.json", "w"), indent=1)
print(kind, {n: round(float(x), 3) for n, x in zip(names, w)}, "hold", best, "vs single", single)
