#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Use a managed Python 3.11, independent of Kali's rolling Python version.
python3 -m venv .indic-bootstrap
.indic-bootstrap/bin/python -m pip install uv
UV=.indic-bootstrap/bin/uv
"$UV" venv --python 3.11 .indic-venv
"$UV" pip install --python .indic-venv/bin/python \
  --index-url https://download.pytorch.org/whl/cpu 'torch==2.6.0' 'torchaudio==2.6.0'
"$UV" pip install --python .indic-venv/bin/python \
  'git+https://github.com/huggingface/parler-tts.git' 'numpy<2' sentencepiece
.indic-venv/bin/python scripts/indic-voice.py --download
echo 'Indic neural TTS installed. Run: VOICE_TTS_PROVIDER=indic npm run check:voice'
