"""ECAPA similarity of rendered dirs (out/eval_wavs_tl/<dir>) to the founder: paired (same line, his take) and centroid, on the 30 held-out eval lines + 50 dev lines.
usage: python eval_sim.py <dir> [<dir> ...]"""
import sys
from klib import *
z = np.load(OUT / "founder_emb.npz"); emb = dict(zip(z["ids"], z["E"]))
ev = {x["id"]: x for x in json.load(open(OUT / "tl_eval_lines.json", encoding="utf8"))}
dev = {x["id"] for x in json.load(open(OUT / "tl_dev_lines.json", encoding="utf8"))}
c = np.mean([emb[i] for i in emb if i not in ev and i not in dev], 0); c /= np.linalg.norm(c)
for d in sys.argv[1:]:
    rows = {}
    for i in list(ev) + sorted(dev):
        p = OUT / "eval_wavs_tl" / d / f"{i}.wav"
        if not p.exists(): continue
        with torch.no_grad(): e = embed(read_wav(p)).cpu().numpy()
        if i not in emb:                                    # held-out lines have no cached embedding: embed his real take
            with torch.no_grad(): emb[i] = embed(read_wav(DATA / "wav" / f"{i}.wav")).cpu().numpy()
        grp = "eval-en" if i in ev and ev[i]["cat"] == "english" else "eval-tl" if i in ev else "dev"
        rows.setdefault(grp, []).append((float(e @ c), float(e @ emb[i])))
    print(f"{d:22}" + "  ".join(f"{g}: centroid {np.mean([a for a,_ in v]):.3f} paired {np.mean([b for _,b in v]):.3f}" for g, v in sorted(rows.items())))
