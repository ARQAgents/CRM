# Stage-0 voice experiment (scripts only)

Data, models and outputs live OUTSIDE the repo in `Documents/ARQ Voice Training/` (founder's voice: never commit, never share). `.gitignore` here blocks everything except scripts.

Run order (venv in `ARQ Voice Training/venv`, Python 3.14, torch cu128): `prep.py` -> `transcript_check.py` -> `flagged.py [thr]` -> `build_inputs.py` -> `node export_phonemes.mjs in.json out.json` -> `stage0_search.py` -> `stage0_blend.py` -> `stage0_optimize.py timbre|full [min]` -> `stage0_guard.py` -> `stage0_eval.py` -> `build_abtest.py`.
`test_voice_bin.mjs` proves a voice `.bin` loads in the production kokoro-js path.
Notes: PyAV 19 breaks faster-whisper's decoder, so audio is passed as arrays; keep Whisper and the gradient jobs off the GPU at the same time (6 GB).

Tagalog front-end A/B (no training): `run_tl_renders.sh` (renders held-out lines with `render_tl_eval.mjs`, old vs new front end and vowel variants) -> `tl_eval_cer.py <dirs>` (Whisper CER) -> `build_listen_tl.py <variant>` (writes `listen-tl.html` for the founder). The "old" render needs the pre-fix `taglish.mjs` saved as `tts/out/taglish-old.mjs` (`git show c6ef789:...taglish.mjs`).

## Phase 2: corrected front end + predictor/decoder fine-tune
- A/B without Node renders (fast, GPU): `ab.sh <voice.bin> name:variant ...` = export phonemes with that front-end variant (`export_phonemes.mjs in out [variant]`), `render_pt.py`, then `tl_cer70.py` (Whisper CER on 30 held-out eval + 50 dev lines; neither set is ever trained on). `eval_sim.py` = ECAPA similarity.
- `stage0_reopt.py`: style-vector re-fit on the corrected phonemes (anchored to the current offset, English guard).
- Fine-tune: `ft_prep.py` (MMS forced alignment + torchcrepe F0, local) -> `ft_train.py <min> <lr> <tag> [init.pt]` (ALBERT + text encoder frozen; predictor + decoder + style offset trained; fp16; English takes mixed in) -> `render_ft.py` (PyTorch render of a checkpoint) -> `onnx_swap.py` (writes the fine-tuned weights into the production ONNX graph, no re-export) -> `onnx_verify.py`. In `tts/`, `KOKORO_MODEL_DIR=<dir with config.json, tokenizer*.json, onnx/model.onnx>` makes the production path load that model.
- Checkpoints, ONNX files and audio stay in `ARQ Voice Training/` (never committed).
