#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -m venv .piper-venv
.piper-venv/bin/python -m pip install 'piper-tts==1.9.1'
mkdir -p piper-models
fetch() {
  local url="$1" target="$2"
  if [ ! -s "$target" ]; then
    curl --fail --location --retry 3 --output "$target.part" "$url"
    mv "$target.part" "$target"
  fi
}
ur=https://huggingface.co/mahwizzzz/piper-voice-ur-aegis-female/resolve/main
en=https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium
for extension in onnx onnx.json; do
  fetch "$ur/ur_PK-aegis_female-medium.$extension" "piper-models/ur_PK-aegis_female-medium.$extension"
  fetch "$en/en_US-lessac-medium.$extension" "piper-models/en_US-lessac-medium.$extension"
done
fetch "$ur/LICENSE" piper-models/Aegis-LICENSE
fetch "$en/MODEL_CARD" piper-models/Lessac-MODEL_CARD
echo 'Piper installed. Run: VOICE_TTS_PROVIDER=piper npm run check:voice'
