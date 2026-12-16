#!/usr/bin/env bash
# Build and upload the firmware.
#
# The port is resolved every time: a board that is unplugged and plugged back
# in comes back as a different /dev/ttyUSB number, and a hardcoded one then
# fails with "No such file or directory".
set -euo pipefail

SKETCH="$(dirname "$0")/../firmware/ar_subtitles"

PORT="${SERIAL_PORT:-}"
if [ -z "$PORT" ]; then
  PORT="$(ls -1 /dev/serial/by-id/* 2>/dev/null | head -1 || true)"
fi
if [ -z "$PORT" ]; then
  PORT="$(ls -1 /dev/ttyUSB* /dev/ttyACM* 2>/dev/null | head -1 || true)"
fi
if [ -z "$PORT" ]; then
  echo "no serial port found — plug the board in" >&2
  exit 1
fi

# Which board this is, from the name the USB device gives itself, before the
# symlink is resolved away. The ESP32-C3 talks through its own USB block and
# calls itself Espressif; anything else is taken to be the Uno.
if [ -z "${FQBN:-}" ]; then
  case "$PORT" in
    *Espressif*) FQBN="esp32:esp32:esp32c3:CDCOnBoot=cdc" ;;
    *)           FQBN="arduino:avr:uno" ;;
  esac
fi

# The AVR core buffers 64 bytes of serial input, which is one whole command.
# Pushing a frame to the panel blocks for about 12 ms, long enough for the
# next command to arrive with nowhere to go — the newline is lost, two
# commands splice together, and the command letter ends up inside the text.
# 128 bytes costs 64 bytes of RAM and removes the margin problem.
#
# Only for AVR. The ESP32 core puts its USB settings in build.extra_flags
# itself, and overriding it would compile Serial away from the USB port —
# the board would run and never answer.
FLAGS=()
if [[ "$FQBN" == arduino:avr:* ]]; then
  FLAGS=(--build-property "build.extra_flags=${EXTRA_FLAGS:--DSERIAL_RX_BUFFER_SIZE=128}")
fi

# Resolve the symlink: avrdude wants the real device node.
PORT="$(readlink -f "$PORT")"

HOLDER="$(fuser "$PORT" 2>/dev/null || true)"
if [ -n "$HOLDER" ]; then
  echo "$PORT is open elsewhere (pid$HOLDER) — stop it first" >&2
  exit 1
fi

echo "flashing $FQBN on $PORT"
arduino-cli compile -b "$FQBN" -u -p "$PORT" "${FLAGS[@]}" "$SKETCH"
