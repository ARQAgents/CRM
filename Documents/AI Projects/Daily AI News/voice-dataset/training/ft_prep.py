"""Fine-tune prep: word-level forced alignment (torchaudio MMS_FA, romanised chars) + F0 (torchcrepe) for every founder take.
Writes out/ft/align.json {id: {words:[[start_s,end_s],...], n_words}} and out/ft/f0/<id>.npy (100 fps, 0 = unvoiced).
Everything stays local (founder's data). Run alone on the GPU."""
import csv, re, unicodedata
from klib import *
import torchaudio, torchcrepe
from torchaudio.pipelines import MMS_FA as bundle

FT = OUT / "ft"; (FT / "f0").mkdir(parents=True, exist_ok=True)
man = list(csv.DictReader(open(DATA / "manifest.csv", encoding="utf8")))
model = bundle.get_model(with_star=False).to(DEV).eval()
tok = bundle.get_tokenizer(); aligner = bundle.get_aligner()
DICT = bundle.get_dict(star=None)

def words_of(text):
    t = unicodedata.normalize("NFKD", spoken_numbers(text).lower().replace("-", " "))
    t = "".join(c for c in t if not unicodedata.combining(c))
    return [w for w in (re.sub(r"[^a-z']", "", w) for w in t.split()) if w]

align = json.load(open(FT / "align.json")) if (FT / "align.json").exists() else {}
for r in man:
    i = r["id"]
    if i in align and (FT / "f0" / f"{i}.npy").exists(): continue
    wav24 = read_wav(DATA / "wav" / f"{i}.wav")
    w16 = AF.resample(wav24.unsqueeze(0), SR, 16000)
    ws = words_of(r["text"])
    try:
        with torch.inference_mode():
            em, _ = model(w16)
            spans = aligner(em[0], tok(ws))
        fr = w16.shape[1] / em.shape[1] / 16000       # seconds per emission frame
        words = [[s[0].start * fr, s[-1].end * fr] for s in spans]
        align[i] = dict(words=words, n_words=len(ws))
    except Exception as e:
        print("align failed", i, str(e)[:80]); continue
    with torch.inference_mode():
        f0, per = torchcrepe.predict(w16, 16000, hop_length=160, fmin=60, fmax=400, model="full", batch_size=512, device=DEV, return_periodicity=True)
        per = torchcrepe.filter.median(per, 3); f0 = torchcrepe.filter.mean(f0, 3)
        f0 = torchcrepe.threshold.At(0.21)(f0, per)
    f0 = torch.nan_to_num(f0[0], nan=0.0).cpu().numpy()
    np.save(FT / "f0" / f"{i}.npy", f0.astype("float32"))
    if len(align) % 50 == 0: print(len(align), flush=True); json.dump(align, open(FT / "align.json", "w"))
json.dump(align, open(FT / "align.json", "w"))
print("aligned", len(align), "of", len(man))
