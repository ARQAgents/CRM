"""Kokoro predictor + decoder fine-tune on the founder's takes with CORRECTED Tagalog phonemes (phase 2).
Frozen: ALBERT (bert, bert_encoder) and the acoustic text_encoder (as agreed). Trained: prosody predictor (duration, F0, N), decoder/generator,
and the shared 256-d style offset (starts from the current stage-0 offset). fp16 autocast + GradScaler, one item per micro-step.
Targets per take (single-segment lines only): word spans from MMS forced alignment (ft_prep.py) spread over each word's phonemes in proportion to
the ORIGINAL model's predicted durations; torchcrepe F0; his waveform for the same region (multi-resolution log-STFT + log-mel L1).
English takes are mixed in (replay) so English keeps working; the 80 dev/eval lines are never trained on.
usage: python ft_train.py <minutes> [lr] [tag]     -> out/ft/<tag>_best.pt (predictor+decoder+delta state), <tag>_last.pt, <tag>_log.json
Local only: checkpoints and audio never leave ARQ Voice Training/."""
import os
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
import csv, math, random, sys, time
import torch.nn.functional as F
import torchaudio
from klib import *

MIN = float(sys.argv[1]); LR = float(sys.argv[2]) if len(sys.argv) > 2 else 5e-5; TAG = sys.argv[3] if len(sys.argv) > 3 else "ft"
INIT = sys.argv[4] if len(sys.argv) > 4 else None     # resume from a checkpoint (predictor/decoder/delta)
FT = OUT / "ft"; FPS = 40; HOP = 600
ph = {x["id"]: x for x in json.load(open(OUT / "phonemes_v2.json", encoding="utf8"))}
align = json.load(open(FT / "align.json"))
man = {r["id"]: r for r in csv.DictReader(open(DATA / "manifest.csv", encoding="utf8"))}
held = {x["id"] for x in json.load(open(OUT / "tl_all70.json", encoding="utf8"))}      # 30 eval + 50 dev: never trained on
ids_all = [i for i in man if i in ph and i in align and i not in held and len(ph[i]["segs"]) == 1 and len(ph[i]["segs"][0]["ids"]) <= 140
           and float(man[i]["dur"]) <= 8.0 and man[i]["split"] == "train"]
rng = random.Random(7); rng.shuffle(ids_all)
val_ids = ids_all[:24]; train_ids = ids_all[24:]
print(len(train_ids), "train items,", len(val_ids), "val; english:", sum(man[i]["category"] == "english" for i in train_ids), flush=True)

m = load_kmodel()
base = load_voice("am_liam").to(DEV)
cur = torch.load(OUT / "arq_stage0.pt").to(DEV)
delta = (cur - base).mean((0, 1)).clone().requires_grad_(True)
for mod in (m.predictor, m.decoder):
    for p in mod.parameters(): p.requires_grad_(True)
params = [p for mod in (m.predictor, m.decoder) for p in mod.parameters()]
opt = torch.optim.AdamW([dict(params=params, lr=LR), dict(params=[delta], lr=5e-4, weight_decay=0)], weight_decay=0.0, betas=(0.8, 0.99))
scaler = torch.amp.GradScaler()

def forward_dur(ids, pack_row):
    """-> d (text_encoder feats), float durations, sizes. grads flow to predictor + style."""
    x = torch.LongTensor([ids]).to(DEV); n = torch.LongTensor([len(ids)]).to(DEV); mask = m.length_to_mask(n).to(DEV)
    with torch.no_grad(): d_en = m.bert_encoder(m.bert(x, attention_mask=(~mask).int())).transpose(-1, -2)
    s = pack_row[:, 128:]
    d = m.predictor.text_encoder(d_en, s, n, mask)
    h, _ = m.predictor.lstm(d)
    return x, n, mask, d, s, h

# original-model durations (float) per item: the proportional split inside each word
orig_dur = {}
with torch.no_grad():
    for i in ids_all:
        ids = ph[i]["segs"][0]["ids"]; row = cur[min(len(ids) - 2, 509)]
        x, n, mask, d, s, h = forward_dur(ids, row)
        orig_dur[i] = torch.sigmoid(m.predictor.duration_proj(h)).sum(-1)[0].float().cpu().numpy()

if INIT:                                                       # after orig_dur: word splits always use the ORIGINAL model's proportions
    ck = torch.load(INIT); m.predictor.load_state_dict(ck["predictor"]); m.decoder.load_state_dict(ck["decoder"]); delta.data.copy_(ck["delta"].to(DEV))

def targets(i):
    """integer durations per token (len(ids)), region start (s), F0 target (2F), wav target (F*600) -- or None if the alignment is unusable."""
    ids = ph[i]["segs"][0]["ids"]; core = ids[1:-1]; w = align[i]["words"]
    spaces = [k for k, t in enumerate(core) if t == 16]
    nwords = len(spaces) + 1
    if nwords != align[i]["n_words"]: return None
    pred = np.maximum(orig_dur[i], 1.0)
    t0 = max(0.0, w[0][0] - 0.05); bounds = [t0] + [w[k][0] for k in range(1, nwords)] + [w[-1][1] + 0.08]
    dur = np.zeros(len(ids), dtype=np.int64); dur[0] = dur[-1] = 1
    a = 0
    for k in range(nwords):
        b = spaces[k] + 1 if k < nwords - 1 else len(core)      # word tokens + its trailing space
        idx = np.arange(a, b) + 1                                # +1: leading pad
        tot = max(len(idx), int(round((bounds[k + 1] - bounds[k]) * FPS)))
        wt = pred[idx] / pred[idx].sum() * (tot - len(idx))      # 1 frame each + proportional rest
        base_i = np.floor(wt).astype(int); rem = tot - len(idx) - base_i.sum()
        for j in np.argsort(-(wt - base_i))[:rem]: base_i[j] += 1
        dur[idx] = base_i + 1; a = b
    F_ = int(dur.sum())
    s0 = int(round((t0 - 1.0 / FPS) * SR)) if t0 >= 1.0 / FPS else 0
    wav = read_wav(DATA / "wav" / f"{i}.wav")
    seg = wav[max(0, s0): max(0, s0) + F_ * HOP]
    if len(seg) < F_ * HOP: seg = F.pad(seg, (0, F_ * HOP - len(seg)))
    f0src = np.load(FT / "f0" / f"{i}.npy"); ts = (max(0, s0) / SR) + (np.arange(2 * F_) + 0.5) / (2 * FPS)
    f0 = f0src[np.clip(np.round(ts * 100).astype(int), 0, len(f0src) - 1)]
    return torch.from_numpy(dur).to(DEV), torch.from_numpy(f0).float().to(DEV), seg

cache = {}
def get(i):
    if i not in cache: cache[i] = targets(i)
    return cache[i]
usable = lambda L: [i for i in L if get(i) is not None]
train_ids, val_ids = usable(train_ids), usable(val_ids)
print("usable:", len(train_ids), len(val_ids), flush=True)

mel = torchaudio.transforms.MelSpectrogram(SR, n_fft=1024, hop_length=256, n_mels=80).to(DEV)
def spec_loss(y, t):
    L = F.l1_loss(torch.log(mel(y) + 1e-5), torch.log(mel(t) + 1e-5))
    for n in (512, 1024, 2048):
        win = torch.hann_window(n, device=DEV)
        Y = torch.stft(y, n, n // 4, window=win, return_complex=True).abs(); T = torch.stft(t, n, n // 4, window=win, return_complex=True).abs()
        L = L + F.l1_loss(torch.log(Y + 1e-5), torch.log(T + 1e-5)) / 3
    return L

def step_loss(i, train=True):
    ids = ph[i]["segs"][0]["ids"]; dur_t, f0_t, wav_t = get(i)
    row = (base + delta.view(1, 1, 256))[min(len(ids) - 2, 509)]
    with torch.autocast("cuda", dtype=torch.float16):
        x, n, mask, d, s, h = forward_dur(ids, row)
        logit = m.predictor.duration_proj(h)
        dpred = torch.sigmoid(logit.float()).sum(-1)[0]
        ordinal = (torch.arange(logit.shape[-1], device=DEV)[None, :] < dur_t[:, None]).float()
        l_dur = F.l1_loss(dpred, dur_t.float()) + 0.1 * F.binary_cross_entropy_with_logits(logit[0].float(), ordinal)
        aln = torch.repeat_interleave(torch.eye(len(dur_t), device=DEV), dur_t, dim=0).T.unsqueeze(0)
        en = d.transpose(-1, -2) @ aln
        f0p, nn_ = m.predictor.F0Ntrain(en, s)
        l_f0 = F.l1_loss(f0p[0].float() / 100, f0_t / 100)
        with torch.no_grad(): asr = m.text_encoder(x, n, mask) @ aln
        y = m.decoder(asr, f0_t.unsqueeze(0), nn_, row[:, :128]).squeeze()
    y = y.float(); L = min(len(y), len(wav_t))
    l_aud = spec_loss(y[:L], wav_t[:L])
    return l_aud + 0.2 * l_dur + 2.0 * l_f0, (float(l_aud), float(l_dur), float(l_f0))

def val():
    tot = np.zeros(3)
    with torch.no_grad():
        for i in val_ids: tot += np.array(step_loss(i, False)[1])
    return tot / len(val_ids)

v0 = val(); print("val before:", v0, flush=True)
best, bad, log, t0, step, ACC = v0.sum(), 0, [], time.time(), 0, 4
trainable_state = lambda: dict(predictor=m.predictor.state_dict(), decoder=m.decoder.state_dict(), delta=delta.detach().cpu())
while time.time() - t0 < MIN * 60:
    step += 1; opt.zero_grad(); run = np.zeros(3)
    batch = [rng.choice(train_ids) for _ in range(ACC)]
    for i in batch:
        try:
            loss, parts = step_loss(i); scaler.scale(loss / ACC).backward(); run += np.array(parts) / ACC
        except (torch.OutOfMemoryError, RuntimeError) as e:       # AcceleratorError "CUDA error: out of memory" surfaces from backward
            if "out of memory" not in str(e): raise
            print("OOM on", i, "- skipped", flush=True); torch.cuda.empty_cache()
    scaler.unscale_(opt); torch.nn.utils.clip_grad_norm_(params, 1.0); scaler.step(opt); scaler.update()
    if step % 40 == 0:
        v = val(); log.append(dict(step=step, train=run.tolist(), val=v.tolist(), sec=int(time.time() - t0)))
        print(f"step {step} train aud/dur/f0 {run.round(3)} val {v.round(3)} sum {v.sum():.3f} {int(time.time()-t0)}s", flush=True)
        torch.save(trainable_state(), FT / f"{TAG}_last.pt")
        if v.sum() < best - 1e-3: best, bad = v.sum(), 0; torch.save(trainable_state(), FT / f"{TAG}_best.pt")
        else:
            bad += 1
            if bad >= 5: print("early stop (val not improving)"); break
        json.dump(dict(log=log, v0=v0.tolist(), lr=LR), open(FT / f"{TAG}_log.json", "w"))
print("done; best val sum", best, "from", v0.sum())
