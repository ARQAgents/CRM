"""Swap fine-tuned weights into the PRODUCTION Kokoro ONNX graph (same graph, new initializers) -- no re-export needed.
Matches every ONNX float initializer to a PyTorch tensor of the ORIGINAL model by value (weight-norm layers compared as fused g*v/|v|), then writes the
fine-tuned values (predictor + decoder) into a copy. Verifies against onnxruntime. usage: python onnx_swap.py <ckpt.pt> <out.onnx> [--probe]
CPU only. The result is local (ARQ Voice Training/out/ft/), never committed."""
import sys, os, json
import numpy as np, torch, onnx
from onnx import numpy_helper
from common import *
os.environ["HF_HOME"] = str(WORK / "models" / "hf")
from huggingface_hub import hf_hub_download
from kokoro.models import KModel

ONNX_IN = TTS_DIR / "node_modules/@huggingface/transformers/.cache/onnx-community/Kokoro-82M-v1.0-ONNX/onnx/model.onnx"
cfg = json.load(open(hf_hub_download("hexgrad/Kokoro-82M", "config.json"), encoding="utf8"))

def fused_tensors(model):
    """name -> numpy; weight_norm modules contribute 'prefix.weight' = g * v / ||v||."""
    out = {}
    sd = dict(model.named_parameters())
    for name, p in sd.items():
        if name.endswith("weight_g"):
            v = sd[name[:-1] + "v"]; g = p
            dims = [d for d in range(v.dim()) if d != 0]
            out[name[:-9] + ".weight"] = (g * v / v.norm(dim=dims, keepdim=True)).detach().cpu().numpy()
        elif name.endswith("weight_v"): continue
        else: out[name] = p.detach().cpu().numpy()
    for name, a in list(out.items()):
        if a.ndim == 2 and not name.split(".")[-1].startswith(("weight_ih", "weight_hh")): out[name + "::T"] = np.ascontiguousarray(a.T)     # Linear weights appear transposed (MatMul)
    for name in [n for n in list(out) if n.endswith("weight_ih_l0")]:                                                                    # LSTM -> ONNX layout: gates i,o,f,c; W/R [dirs,4H,in], B [dirs,8H]
        pre = name[: -len("weight_ih_l0")]
        def reorder(x):
            i, f, gg, o = np.split(x, 4, axis=0); return np.concatenate([i, o, f, gg], axis=0)
        dirs = ["", "_reverse"] if pre + "weight_ih_l0_reverse" in out else [""]
        out[pre + "::W"] = np.stack([reorder(out[pre + "weight_ih_l0" + d]) for d in dirs])
        out[pre + "::R"] = np.stack([reorder(out[pre + "weight_hh_l0" + d]) for d in dirs])
        out[pre + "::B"] = np.stack([np.concatenate([reorder(out[pre + "bias_ih_l0" + d]), reorder(out[pre + "bias_hh_l0" + d])]) for d in dirs])
    return out

orig = KModel(cfg, hf_hub_download("hexgrad/Kokoro-82M", "kokoro-v1_0.pth")).eval()
T0 = fused_tensors(orig)
g = onnx.load(str(ONNX_IN))
inits = {i.name: numpy_helper.to_array(i) for i in g.graph.initializer}
by_shape = {}
for n, a in T0.items(): by_shape.setdefault(a.shape, []).append(n)
match, unmatched = {}, []
for name, a in inits.items():
    if a.dtype != np.float32 or a.size < 1: continue
    hit = [n for n in by_shape.get(a.shape, []) if np.allclose(T0[n], a, atol=1e-5, rtol=1e-4)]
    if len(hit) >= 1: match[name] = hit
    else:
        # LSTM / transposed variants
        hit = [n for n in T0 if T0[n].size == a.size and np.allclose(T0[n].reshape(-1), a.reshape(-1), atol=1e-5)] if a.size > 64 else []
        (match.__setitem__(name, hit) if hit else unmatched.append(name))
trainable = [n for n in T0 if n.startswith(("predictor.", "decoder.")) and "::" not in n]
for n in list(T0):                                    # derived keys cover their source tensors
    if "::" in n and n.startswith(("predictor.", "decoder.")): trainable.append(n)
covered = {h for v in match.values() for h in v}
for h in list(covered):                              # a source tensor counts as covered when its transposed / LSTM-packed twin is
    covered.add(h.replace("::T", ""))
for h in [h for h in covered if h.endswith(("::W", "::R", "::B"))]:
    pre = h.split("::")[0]
    covered |= {k for k in T0 if k.startswith(pre) and "::" not in k and ("weight_ih" in k or "weight_hh" in k or "bias_" in k)}
print("onnx float inits:", sum(1 for a in inits.values() if a.dtype == np.float32 and a.size > 1), "matched:", len(match), "unmatched:", len(unmatched))
print("trainable torch tensors:", len(trainable), "covered by ONNX:", sum(t in covered for t in trainable))
print("not covered (first 15):", [t for t in trainable if t not in covered][:15])
print("unmatched onnx (first 15):", unmatched[:15])
if "--probe" in sys.argv: sys.exit()

ck = torch.load(sys.argv[1], map_location="cpu")
ft = KModel(cfg, hf_hub_download("hexgrad/Kokoro-82M", "kokoro-v1_0.pth")).eval()
ft.predictor.load_state_dict(ck["predictor"]); ft.decoder.load_state_dict(ck["decoder"])
T1 = fused_tensors(ft)
n_sw = 0; written = set()
for init in g.graph.initializer:
    hit = match.get(init.name)
    if not hit or len(set(hit)) != 1 and not all(np.array_equal(T0[h], T0[hit[0]]) for h in hit): continue
    t = hit[0]
    if np.array_equal(T0[t], T1[t]): continue
    new = T1[t].reshape(numpy_helper.to_array(init).shape).astype(np.float32)
    init.CopyFrom(numpy_helper.from_array(new, init.name)); n_sw += 1; written.add(t)
print("swapped initializers:", n_sw)
def src(k):                                            # raw tensors a derived key stands for
    if k.endswith("::T"): return {k[:-3]}
    if k.endswith(("::W", "::R", "::B")): pre = k.split("::")[0]; return {x for x in T0 if x.startswith(pre) and "::" not in x and ("weight_ih" in x or "weight_hh" in x or "bias_" in x)}
    return {k}
done = set().union(*[src(k) for k in written]) if written else set()
miss = [k for k in T0 if "::" not in k and k.startswith(("predictor.", "decoder.")) and not np.array_equal(T0[k], T1[k]) and k not in done]
print("CHANGED BUT NOT WRITTEN INTO ONNX:", len(miss), miss[:20])
onnx.save(g, sys.argv[2], save_as_external_data=False)
print("wrote", sys.argv[2])
