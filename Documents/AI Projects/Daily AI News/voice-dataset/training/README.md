# Stage-0 voice experiment (scripts only)

Data, models and outputs live OUTSIDE the repo in `Documents/ARQ Voice Training/` (founder's voice: never commit, never share). `.gitignore` here blocks everything except scripts.

Run order (venv in `ARQ Voice Training/venv`, Python 3.14, torch cu128): `prep.py` -> `transcript_check.py` -> `flagged.py [thr]` -> `build_inputs.py` -> `node export_phonemes.mjs in.json out.json` -> `stage0_search.py` -> `stage0_blend.py` -> `stage0_optimize.py timbre|full [min]` -> `stage0_guard.py` -> `stage0_eval.py` -> `build_abtest.py`.
`test_voice_bin.mjs` proves a voice `.bin` loads in the production kokoro-js path.
Notes: PyAV 19 breaks faster-whisper's decoder, so audio is passed as arrays; keep Whisper and the gradient jobs off the GPU at the same time (6 GB).
