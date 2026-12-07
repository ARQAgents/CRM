#!/bin/sh
# Renders the held-out eval lines with the old front end and each vowel variant of the new one (stage-0 voice, production ONNX path).
V="$HOME/Documents/ARQ Voice Training/out"
cd "$(dirname "$0")"
node render_tl_eval.mjs "$V/arq_stage0.bin" "$V/tl_eval_lines.json" "$V/eval_wavs_tl/old" old
for v in plain long open long-noglottal; do node render_tl_eval.mjs "$V/arq_stage0.bin" "$V/tl_eval_lines.json" "$V/eval_wavs_tl/new_$v" new $v; done
echo DONE
