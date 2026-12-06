"""Step 4: synthesise 30 held-out lines + 10 fresh paragraphs with af_heart / best blend / stage-0 voice; ECAPA cosine and Whisper CER."""
import csv
import pyloudnorm as pyln
from klib import *

ph = {x["id"]: x for x in json.load(open(OUT / "phonemes.json", encoding="utf8"))}
man = {r["id"]: r for r in csv.DictReader(open(DATA / "manifest.csv", encoding="utf8"))}
ev = [i for i, r in man.items() if r["split"] == "eval"]
paras = sorted(i for i in ph if i.startswith("P"))
z = np.load(OUT / "founder_emb.npz"); c = z["E"].mean(0); c /= np.linalg.norm(c); ct = torch.from_numpy(c).to(DEV)
packs = {"af_heart": load_voice("af_heart"), "blend": torch.load(OUT / "arq_blend.pt"), "stage0": torch.load(OUT / "arq_stage0.pt")}
m = load_kmodel()
meter = pyln.Meter(SR)
def lufs_norm(w, target=-23.0):
    x = w.astype("float64"); y = x * 10 ** ((target - meter.integrated_loudness(x)) / 20)
    return (y * min(1.0, 0.89 / max(1e-9, np.abs(y).max()))).astype("float32")

ref_text = lambda i: spoken_numbers(man[i]["text"] if i in man else ph[i]["text"])
lang_of = lambda i: "en" if ph[i]["lang"] == "en" else "tl"
real = {i: embed(read_wav(DATA / "wav" / f"{i}.wav")) for i in ev}
rows = []
(OUT / "eval_wavs").mkdir(exist_ok=True)
for name, pack in packs.items():
    pack = pack.to(DEV); (OUT / "eval_wavs" / name).mkdir(exist_ok=True)
    for i in ev + paras:
        with torch.no_grad(): w = synth_item(m, ph[i], pack)
        w = lufs_norm(w.cpu().numpy()); sf.write(OUT / "eval_wavs" / name / f"{i}.wav", w, SR, subtype="PCM_16")
        with torch.no_grad(): e = embed(torch.from_numpy(w).to(DEV))
        rows.append(dict(voice=name, id=i, kind="line" if i in man else "para", cat=man[i]["category"] if i in man else ph[i]["lang"],
                         cos_centroid=float(e @ ct), cos_paired=float(e @ real[i]) if i in real else None))
# Whisper CER (synthetic + real anchor)
for r in rows:
    w, _ = sf.read(OUT / "eval_wavs" / r["voice"] / f"{r['id']}.wav", dtype="float32")
    r["cer"] = cer(ref_text(r["id"]), transcribe(w, lang_of(r["id"])))
for i in ev:
    rows.append(dict(voice="real", id=i, kind="line", cat=man[i]["category"], cos_centroid=float(real[i] @ ct), cos_paired=1.0,
                     cer=cer(ref_text(i), transcribe(DATA / "wav" / f"{i}.wav", "en" if man[i]["category"] == "english" else "tl"))))
with open(OUT / "eval_metrics.csv", "w", newline="") as fh:
    w = csv.DictWriter(fh, fieldnames=list(rows[0])); w.writeheader(); w.writerows(rows)
def mean(vs, **f):
    xs = [r[vs] for r in rows if all(r[k] == v for k, v in f.items()) and r[vs] is not None]; return round(float(np.mean(xs)), 3) if xs else None
print(f"{'voice':10} {'cos_centroid(lines)':>20} {'cos_paired':>11} {'cos_centroid(paras)':>20} {'CER lines':>10} {'CER paras':>10}")
for v in ("af_heart", "blend", "stage0", "real"):
    print(f"{v:10} {mean('cos_centroid', voice=v, kind='line'):>20} {mean('cos_paired', voice=v, kind='line'):>11} {str(mean('cos_centroid', voice=v, kind='para')):>20} {mean('cer', voice=v, kind='line'):>10} {str(mean('cer', voice=v, kind='para')):>10}")
