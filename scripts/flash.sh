#!/usr/bin/env bash
# Build and upload the firmware.
#
# The port is resolved every time: a board that is unplugged and plugged back
# in comes back as a different /dev/ttyUSB number, and a hardcoded one then
# fails with "No such file or directory".
set -euo pipefail

FQBN="${FQBN:-arduino:avr:uno}"

# The AVR core buffers 64 bytes of serial input, which is one whole command.
# Pushing a frame to the panel blocks for about 12 ms, long enough for the
# next command to arrive with nowhere to go — the newline is lost, two
# commands splice together, and the command letter ends up inside the text.
# 128 bytes costs 64 bytes of RAM and removes the margin problem.
EXTRA_FLAGS="${EXTRA_FLAGS:--DSERIAL_RX_BUFFER_SIZE=128}"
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

# Resolve the symlink: avrdude wants the real device node.
PORT="$(readlink -f "$PORT")"

HOLDER="$(fuser "$PORT" 2>/dev/null || true)"
if [ -n "$HOLDER" ]; then
  echo "$PORT is open elsewhere (pid$HOLDER) — stop it first" >&2
  exit 1
fi

echo "flashing $FQBN on $PORT"
arduino-cli compile -b "$FQBN" -u -p "$PORT" \
  --build-property "build.extra_flags=$EXTRA_FLAGS" \
  "$SKETCH"
