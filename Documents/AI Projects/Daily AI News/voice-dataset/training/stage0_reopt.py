"""Stage 0 re-optimisation with the CORRECTED Tagalog front end (phase 2).
Same objective as stage0_optimize.py (ECAPA similarity to the founder centroid, 256-d shared offset on the am_liam pack), but:
  - phonemes come from out/phonemes_v2.json (re-exported with the new front end), not the old phonemes.json;
  - the offset starts at the current stage-0 offset and is L2-anchored to it (small steps, no re-learning from zero);
  - batches are 3 Tagalog/Taglish/numbers lines + 1 English line (English guard: English similarity is trained too, and
    the result is accepted only if held-out English CER does not regress -- checked by tl_cer70.py afterwards);
  - the 50 dev lines and the 30 held-out eval lines are NEVER trained on.
usage: python stage0_reopt.py [max_minutes] [lam_anchor]    -> out/arq_reopt.bin/.pt, out/reopt.json"""
import csv, random, sys, time
from klib import *

budget = 60 * float(sys.argv[1]) if len(sys.argv) > 1 else 900
ANCHOR = float(sys.argv[2]) if len(sys.argv) > 2 else 0.05
LR, EVAL_EVERY, PATIENCE = 0.002, 25, 4
ph = {x["id"]: x for x in json.load(open(OUT / "phonemes_v2.json", encoding="utf8"))}
man = list(csv.DictReader(open(DATA / "manifest.csv", encoding="utf8")))
z = np.load(OUT / "founder_emb.npz"); emb = dict(zip(z["ids"], z["E"]))
dev = {x["id"] for x in json.load(open(OUT / "tl_dev_lines.json", encoding="utf8"))}
short = lambda i: sum(len(s["ids"]) for s in ph[i]["segs"]) <= 140
train = [r for r in man if r["split"] == "train" and r["id"] not in dev and short(r["id"])]
tl = [r["id"] for r in train if r["category"] != "english"]
en = [r["id"] for r in train if r["category"] == "english"]
rng = random.Random(23); rng.shuffle(tl); rng.shuffle(en)
val = tl[:30] + en[:10]; tl, en = tl[30:], en[10:]          # validation lines are carved out of train, also not optimised on
c = np.mean([emb[i] for i in tl + en], 0); c /= np.linalg.norm(c); ct = torch.from_numpy(c).to(DEV)
real_val = {i: torch.from_numpy(emb[i]).to(DEV) for i in val}
m = load_kmodel()
base = load_voice("am_liam").to(DEV)
cur = torch.load(OUT / "arq_stage0.pt").to(DEV)
d0 = (cur - base)                                            # current stage-0 offset (per row; rows differ, mean is the shared part)
delta0 = d0.mean((0, 1))                                     # the shared 256-d offset the optimiser works on
mk = lambda d: base + d.view(1, 1, 256)
delta = delta0.clone().requires_grad_(True)
optm = torch.optim.Adam([delta], lr=LR)

def val_sim(d):
    with torch.no_grad():
        pk = mk(d); es = [embed(synth_item(m, ph[i], pk)) for i in val]
    e = torch.stack(es).mean(0)
    return float(e @ ct / e.norm()), float(np.mean([float(x @ real_val[i]) for x, i in zip(es, val)]))

s0 = val_sim(delta0); print(f"init (current stage-0 offset, NEW phonemes): val centroid {s0[0]:.4f} paired {s0[1]:.4f}", flush=True)
best, best_d, bad, t0, log, step = s0[0], delta0.clone(), 0, time.time(), [], 0
while time.time() - t0 < budget:
    step += 1
    optm.zero_grad(); tot = 0.0
    for i in rng.sample(tl, 3) + rng.sample(en, 1):
        sim = embed(synth_item(m, ph[i], mk(delta))) @ ct
        (-(sim) / 4).backward(); tot += float(sim) / 4
    (ANCHOR * (delta - delta0).pow(2).sum()).backward()
    optm.step()
    if step % EVAL_EVERY == 0:
        v = val_sim(delta); n = float((delta - delta0).norm())
        print(f"step {step} train sim {tot:.3f} val centroid {v[0]:.4f} paired {v[1]:.4f} |d-d0| {n:.3f} {int(time.time()-t0)}s", flush=True)
        log.append((step, tot, v[0], v[1], n))
        if v[0] > best + 1e-4: best, best_d, bad = v[0], delta.detach().clone(), 0
        else:
            bad += 1
            if bad >= PATIENCE: print("early stop"); break
save_pack(mk(best_d), str(OUT / "arq_reopt"))
json.dump(dict(val=val, init=s0, best_val_centroid=best, steps=step, log=log, anchor=ANCHOR, lr=LR, n_train=len(tl) + len(en)), open(OUT / "reopt.json", "w"))
print(f"done: val centroid {s0[0]:.4f} -> {best:.4f}")
