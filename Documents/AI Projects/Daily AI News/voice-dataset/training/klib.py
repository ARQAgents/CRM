"""Kokoro (PyTorch) synthesis from production token ids + ECAPA speaker embeddings. Differentiable wrt the voice pack."""
import os, json
from pathlib import Path
from common import *
os.environ["HF_HOME"] = str(WORK / "models" / "hf")
os.environ["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"
import numpy as np, soundfile as sf, torch
import torchaudio.functional as AF

DEV = "cuda" if torch.cuda.is_available() else "cpu"

def load_kmodel():
    from huggingface_hub import hf_hub_download
    from kokoro.models import KModel
    cfg = json.load(open(hf_hub_download("hexgrad/Kokoro-82M", "config.json"), encoding="utf8"))
    m = KModel(cfg, hf_hub_download("hexgrad/Kokoro-82M", "kokoro-v1_0.pth")).eval().to(DEV)
    for p in m.parameters(): p.requires_grad_(False)
    for mod in m.modules():  # cuDNN RNN backward needs train mode; dropout is off at inference anyway, so output is unchanged
        if isinstance(mod, torch.nn.LSTM): mod.dropout = 0.0; mod.train()
    return m

def load_voice(name):
    """kokoro-js voice .bin (raw float32 [510,1,256]) -> tensor"""
    f = VOICES_DIR / f"{name}.bin"
    return torch.from_numpy(np.fromfile(f, dtype="<f4").reshape(510, 1, 256).copy())

EN_VOICES = sorted(p.stem for p in VOICES_DIR.glob("[ab][fm]_*.bin"))

def synth_ids(m, ids, pack, speed=1.0):
    """ids: production ids incl. the two 0 pads. pack: [510,1,256] on DEV. Returns 1-D waveform tensor (24 kHz), grads flow to pack."""
    core = ids[1:-1]
    ref_s = pack[min(len(core), 509)]            # kokoro-js row choice
    x = torch.LongTensor([[0, *core, 0]]).to(DEV)
    n = torch.LongTensor([x.shape[-1]]).to(DEV)
    mask = m.length_to_mask(n).to(DEV)
    d_en = m.bert_encoder(m.bert(x, attention_mask=(~mask).int())).transpose(-1, -2)
    s = ref_s[:, 128:]
    d = m.predictor.text_encoder(d_en, s, n, mask)
    h, _ = m.predictor.lstm(d)
    dur = (torch.sigmoid(m.predictor.duration_proj(h)).sum(-1) / speed).round().clamp(min=1).long()[0]
    aln = torch.repeat_interleave(torch.eye(len(dur), device=DEV), dur, dim=0).T.unsqueeze(0)  # [1, T_text, T_frames]
    en = d.transpose(-1, -2) @ aln
    f0, nn_ = m.predictor.F0Ntrain(en, s)
    asr = m.text_encoder(x, n, mask) @ aln
    return m.decoder(asr, f0, nn_, ref_s[:, :128]).squeeze()

def trim(w, thresh=0.004, pad=720):
    idx = (w.abs() >= thresh).nonzero()
    if len(idx) == 0: return w
    return w[max(0, idx[0].item() - pad): idx[-1].item() + 1 + pad]

def synth_item(m, item, pack, speed=1.0):
    """item: entry of phonemes.json. Concatenates segments the way tts.mjs does (per-segment trim + pauses). 24 kHz 1-D tensor."""
    chunks = []
    for k, seg in enumerate(item["segs"]):
        chunks.append(trim(synth_ids(m, seg["ids"], pack, speed)))
        if k < len(item["segs"]) - 1:
            chunks.append(torch.zeros(int(seg["pauseAfter"] * SR), device=DEV))
    return torch.cat(chunks)

_ecapa = None
def ecapa():
    global _ecapa
    if _ecapa is None:
        from speechbrain.inference.speaker import EncoderClassifier
        from speechbrain.utils.fetching import LocalStrategy
        _ecapa = EncoderClassifier.from_hparams(source="speechbrain/spkrec-ecapa-voxceleb", savedir=str(WORK / "models" / "ecapa"),
                                                run_opts={"device": DEV}, local_strategy=LocalStrategy.COPY)
        for p in _ecapa.mods.parameters(): p.requires_grad_(False)
    return _ecapa

def embed(w24):
    """24 kHz 1-D tensor -> L2-normalised ECAPA embedding [192] (differentiable)."""
    w16 = AF.resample(w24.unsqueeze(0), SR, 16000)
    e = ecapa().encode_batch(w16).reshape(-1)
    return e / e.norm()

def read_wav(path):
    x, sr = sf.read(path, dtype="float32")
    assert sr == SR
    return torch.from_numpy(x).to(DEV)

def save_wav(path, w):
    sf.write(path, w.detach().float().cpu().numpy(), SR, subtype="PCM_16")

def save_pack(pack, stem):
    """Kokoro voice pack as .pt (tensor [510,1,256]) and raw float32 .bin (what kokoro-js loads from voices/)."""
    p = pack.detach().cpu().float().contiguous()
    torch.save(p, f"{stem}.pt")
    p.numpy().astype("<f4").tofile(f"{stem}.bin")
