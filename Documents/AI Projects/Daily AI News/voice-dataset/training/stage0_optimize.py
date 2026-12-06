"""Stage 0 (d): freeze Kokoro, optimise a shared offset on the blend voice pack to maximise ECAPA similarity to the founder.
usage: stage0_optimize.py {timbre|full} [max_minutes]   (timbre = decoder half only, 128 dims; full = 256 dims incl. prosody half)"""
import csv, random, sys, time
from klib import *

variant = sys.argv[1]; budget = 60 * float(sys.argv[2]) if len(sys.argv) > 2 else 1800
LAM, LR, BATCH, EVAL_EVERY, PATIENCE = 0.1, 0.003, 4, 50, 3
ph = {x["id"]: x for x in json.load(open(OUT / "phonemes.json", encoding="utf8"))}
man = list(csv.DictReader(open(DATA / "manifest.csv", encoding="utf8")))
z = np.load(OUT / "founder_emb.npz"); emb = dict(zip(z["ids"], z["E"]))
lines = [r["id"] for r in man if r["split"] == "train" and sum(len(s["ids"]) for s in ph[r["id"]]["segs"]) <= 140]
rng = random.Random(11); rng.shuffle(lines)
val, opt = lines[:40], lines[40:]
c = np.mean([emb[i] for i in opt], 0); c /= np.linalg.norm(c); ct = torch.from_numpy(c).to(DEV)
real_val = {i: torch.from_numpy(emb[i]).to(DEV) for i in val}
m = load_kmodel()
init = torch.load(OUT / "arq_blend.pt").to(DEV)
mask = torch.zeros(256, device=DEV); mask[: 128 if variant == "timbre" else 256] = 1
delta = torch.zeros(256, device=DEV, requires_grad=True)
mk = lambda d: init + (d * mask).view(1, 1, 256)
optm = torch.optim.Adam([delta], lr=LR)

def val_sim(d):
    with torch.no_grad():
        pk = mk(d); es = [embed(synth_item(m, ph[i], pk)) for i in val]
    return float(torch.stack(es).mean(0) @ ct / torch.stack(es).mean(0).norm()), float(np.mean([float(e @ real_val[i]) for e, i in zip(es, val)]))

s0 = val_sim(delta); print(f"[{variant}] init val sim: centroid {s0[0]:.4f} paired {s0[1]:.4f}", flush=True)
best, best_d, bad, t0, log = s0[0], delta.detach().clone(), 0, time.time(), []
step = 0
while time.time() - t0 < budget:
    step += 1
    optm.zero_grad(); tot = 0.0
    for i in rng.sample(opt, BATCH):
        sim = embed(synth_item(m, ph[i], mk(delta))) @ ct
        (-(sim) / BATCH).backward(); tot += float(sim) / BATCH
    reg = LAM * (delta * mask).pow(2).sum(); reg.backward()
    optm.step()
    if step % EVAL_EVERY == 0:
        v = val_sim(delta); n = float((delta * mask).norm())
        print(f"step {step} train sim {tot:.3f} val centroid {v[0]:.4f} paired {v[1]:.4f} |delta| {n:.3f} {int(time.time()-t0)}s", flush=True)
        log.append((step, tot, v[0], v[1], n))
        if v[0] > best + 1e-4: best, best_d, bad = v[0], delta.detach().clone(), 0
        else:
            bad += 1
            if bad >= PATIENCE: print("early stop"); break
torch.save(best_d.cpu(), OUT / f"delta_{variant}.pt"); save_pack(mk(best_d), str(OUT / f"arq_opt_{variant}"))
json.dump(dict(variant=variant, val=val, init=s0, best_val_centroid=best, steps=step, log=log, lam=LAM, lr=LR), open(OUT / f"opt_{variant}.json", "w"))
print(f"[{variant}] done: val centroid {s0[0]:.4f} -> {best:.4f}")
