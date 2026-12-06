"""Shared paths/helpers for the stage-0 voice experiment. No data lives in the repo."""
import os, re, json
from pathlib import Path

HOME = Path.home() / "Documents"
REC = HOME / "ARQ Voice Recordings"            # READ ONLY
WORK = HOME / "ARQ Voice Training"
DATA = WORK / "data"
OUT = WORK / "out"
HERE = Path(__file__).resolve().parent
DATASET = HERE.parent                           # voice-dataset/
NEWS_OUT = DATASET.parent / "news" / "out"
TTS_DIR = DATASET.parent / "tts"
VOICES_DIR = TTS_DIR / "node_modules" / "kokoro-js" / "voices"
SR = 24000
for d in (DATA, OUT):
    d.mkdir(parents=True, exist_ok=True)

def setup_cuda_dlls():
    """ctranslate2 needs cuBLAS/cuDNN 12; torch's cu128 wheel ships them."""
    import torch
    lib = Path(torch.__file__).parent / "lib"
    if hasattr(os, "add_dll_directory"):
        os.add_dll_directory(str(lib))
    os.environ["PATH"] = str(lib) + os.pathsep + os.environ["PATH"]

def category(section):
    s = section.lower()
    if "pure tagalog" in s: return "tagalog"
    if "pure english" in s or "english tech" in s: return "english"
    if "numbers" in s: return "numbers"
    return "taglish"

def read_scripts():
    """-> {ID: (text, category)}"""
    out = {}
    for n in (1, 2, 3):
        section = ""
        for line in (DATASET / f"session-0{n}.tsv").read_text(encoding="utf8").splitlines():
            if line.startswith("#"): section = line; continue
            if "\t" not in line: continue
            i, t = line.split("\t", 1)
            out[i.strip()] = (t.strip(), category(section))
    return out

def lang_mode(cat):
    return "en" if cat == "english" else "taglish"

def norm_text(s):
    """CER normalisation: lowercase, strip punctuation and spaces, spoken-form oddities ignored."""
    s = s.lower().replace("₱", "").replace("%", " percent ")
    s = re.sub(r"[^\w\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()

def spoken_numbers(s):
    """Whisper writes digits; scripts spell numbers out. Convert digits/symbols to English words before CER."""
    from num2words import num2words
    s = re.sub(r"₱\s?([\d,.]+)\s*(trillion|billion|million|thousand)?", lambda m: f"{m.group(1)} {m.group(2) or ''} pesos", s, flags=re.I)
    s = re.sub(r"\$\s?([\d,.]+)\s*(trillion|billion|million|thousand)?", lambda m: f"{m.group(1)} {m.group(2) or ''} dollars", s, flags=re.I)
    s = s.replace("%", " percent")
    def num(m):
        t = m.group(0).replace(",", "")
        try:
            if "." in t:
                a, b = t.split(".", 1)
                return f"{num2words(int(a or 0))} point " + " ".join(num2words(int(d)) for d in b)
            return num2words(int(t), to="year") if (len(t) == 4 and 1950 <= int(t) <= 2039) else num2words(int(t))
        except Exception:
            return t
    return re.sub(r"\d[\d,]*(?:\.\d+)?", num, s)

def cer(ref, hyp):
    import jiwer
    r, h = norm_text(ref).replace(" ", ""), norm_text(spoken_numbers(hyp)).replace(" ", "")  # space-insensitive: "A.I." vs "AI"
    return jiwer.cer(r, h) if r else 0.0

_wm = None
def whisper_model():
    global _wm
    if _wm is None:
        setup_cuda_dlls()
        from faster_whisper import WhisperModel
        try:
            _wm = WhisperModel("Systran/faster-whisper-large-v3", device="cuda", compute_type="int8_float16", download_root=str(WORK / "models" / "whisper"))
        except Exception as e:
            print("whisper GPU failed, CPU fallback:", e)
            _wm = WhisperModel("Systran/faster-whisper-large-v3", device="cpu", compute_type="int8", download_root=str(WORK / "models" / "whisper"))
    return _wm

def transcribe(audio, lang):
    """audio: path to a 24 kHz wav, or a 24 kHz float array. (Decoded here: PyAV 19 breaks faster-whisper's own decoder.)"""
    import numpy as np, soundfile as sf
    from scipy.signal import resample_poly
    if isinstance(audio, (str, os.PathLike)): audio, _ = sf.read(audio, dtype="float32")
    a16 = resample_poly(np.asarray(audio, dtype="float32"), 2, 3).astype("float32")
    segs, _ = whisper_model().transcribe(a16, language=lang, beam_size=5, condition_on_previous_text=False)
    return " ".join(s.text.strip() for s in segs).strip()
