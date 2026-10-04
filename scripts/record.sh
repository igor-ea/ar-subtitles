#!/usr/bin/env bash
# Capture microphone audio for replaying through the pipeline.
#
# Comparing timing settings against live speech is hopeless, because the
# speech is different every time. Record once, then replay the same audio
# under each setting and the runs are actually comparable.
set -euo pipefail

SECONDS_TO_RECORD="${1:-60}"
OUT="${2:-recordings/$(date +%Y-%m-%d_%H-%M-%S).raw}"
DEVICE="${AUDIO_DEVICE:-default}"

mkdir -p "$(dirname "$OUT")"
echo "recording ${SECONDS_TO_RECORD}s from ${DEVICE} — speak now"
arecord -D "$DEVICE" -t raw -f S16_LE -r 16000 -c 1 -d "$SECONDS_TO_RECORD" > "$OUT" 2>/dev/null

BYTES=$(stat -c %s "$OUT")
echo "saved $OUT ($BYTES bytes, $((BYTES / 32000))s)"
echo
echo "replay it under different settings:"
echo "  npm start -- --audio $OUT --force-final 1500"
echo "  npm start -- --audio $OUT --force-final 3000"
echo "  npm run analyse -- logs/<first>.log logs/<second>.log"
