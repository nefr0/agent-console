#!/usr/bin/env bash
# Download the Kokoro v0.19 English int8 TTS model used by read aloud.
# Usage: scripts/voice-tts-models.sh   (AGENT_CONSOLE_VOICE_MODELS overrides ~/.cache/agent-console/models)
set -euo pipefail
name="kokoro-int8-en-v0_19"
root="${AGENT_CONSOLE_VOICE_MODELS:-$HOME/.cache/agent-console/models}"
url="https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/$name.tar.bz2"
if [ -f "$root/$name/model.onnx" ] && [ -f "$root/$name/voices.bin" ] && [ -f "$root/$name/tokens.txt" ] && [ -d "$root/$name/espeak-ng-data" ]; then
  echo "Model already present in $root/$name"
  exit 0
fi
mkdir -p "$root"
tmp="$(mktemp -d "$root/.download.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
curl -fL --retry 3 -o "$tmp/model.tar.bz2" "$url"
tar -xjf "$tmp/model.tar.bz2" -C "$tmp"
rm -rf "$root/$name"
mv "$tmp/$name" "$root/$name"
echo "Installed $name in $root"
