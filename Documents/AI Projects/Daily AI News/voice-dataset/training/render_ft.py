"""Render exported phonemes with a fine-tuned Kokoro (ft_train.py checkpoint). usage: python render_ft.py <phonemes.json> <ckpt.pt> <outdir>
Also writes <outdir>/../<name>.bin (voice pack = am_liam + learned delta) for the ONNX path. GPU; not alongside Whisper/training."""
import sys
from klib import *
ph = json.load(open(sys.argv[1], encoding="utf8")); ck = torch.load(sys.argv[2])
m = load_kmodel(); m.predictor.load_state_dict(ck["predictor"]); m.decoder.load_state_dict(ck["decoder"])
pack = (load_voice("am_liam") + ck["delta"].view(1, 1, 256)).to(DEV)
out = Path(sys.argv[3]); out.mkdir(parents=True, exist_ok=True)
for it in ph:
    with torch.no_grad(): w = synth_item(m, it, pack)
    save_wav(out / f"{it['id']}.wav", w)
print("rendered", len(ph), "->", out)
