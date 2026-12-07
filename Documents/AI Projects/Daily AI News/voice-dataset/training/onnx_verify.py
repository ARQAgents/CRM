"""Parity check: fine-tuned ONNX (weight-swapped production graph) vs the PyTorch fine-tuned Kokoro on CPU, for a few held-out lines.
usage: python onnx_verify.py <ckpt.pt> <ft.onnx> <phonemes.json>   -> prints length ratio + waveform correlation (durations rounded identically => should be ~1.0)"""
import sys, os

import onnxruntime as ort
import klib; klib.DEV = "cpu"   # CPU only: the GPU belongs to the training job
from klib import *
ck = torch.load(sys.argv[1], map_location="cpu")
m = load_kmodel(); m.predictor.load_state_dict(ck["predictor"]); m.decoder.load_state_dict(ck["decoder"])
pack = load_voice("am_liam") + ck["delta"].view(1, 1, 256)
sess = ort.InferenceSession(sys.argv[2], providers=["CPUExecutionProvider"])
print([i.name for i in sess.get_inputs()])
ph = json.load(open(sys.argv[3], encoding="utf8"))
for it in [x for x in ph if x["id"] in ("S1-149", "S3-117", "S2-074")]:
    ids = it["segs"][0]["ids"]
    with torch.no_grad(): ref = synth_ids(m, ids, pack).cpu().numpy()
    out = sess.run(None, {"input_ids": np.array([ids], dtype=np.int64), "style": pack[min(len(ids) - 2, 509)].numpy(), "speed": np.array([1.0], dtype=np.float32)})[0].reshape(-1)
    n = min(len(ref), len(out)); c = float(np.corrcoef(ref[:n], out[:n])[0, 1])
    print(it["id"], "len torch/onnx", len(ref), len(out), "corr", round(c, 4))
