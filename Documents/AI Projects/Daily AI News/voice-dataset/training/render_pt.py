"""Fast GPU render of exported phonemes with the PyTorch Kokoro (same token ids as production) -- for front-end A/B and voice checks.
usage: python render_pt.py <phonemes.json> <voice .bin|.pt> <outdir>   (outdir under ARQ Voice Training/out/eval_wavs_tl/<name>)
Do not run at the same time as Whisper / training (6 GB GPU)."""
import sys
from klib import *

ph = json.load(open(sys.argv[1], encoding="utf8"))
v = sys.argv[2]
pack = (torch.load(v) if v.endswith(".pt") else torch.from_numpy(np.fromfile(v, dtype="<f4").reshape(510, 1, 256).copy())).to(DEV)
out = Path(sys.argv[3]); out.mkdir(parents=True, exist_ok=True)
m = load_kmodel()
for it in ph:
    with torch.no_grad(): w = synth_item(m, it, pack)
    save_wav(out / f"{it['id']}.wav", w)
print("rendered", len(ph), "->", out)
