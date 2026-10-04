import { spawn } from "node:child_process";

// Raw 16 kHz mono PCM straight off the ALSA device. arecord is already on
// every desktop Linux box, which beats pulling in a native audio binding
// for a prototype.
export function openMic({ device = "default", rate = 16000 } = {}) {
  const proc = spawn(
    "arecord",
    [
      // No -q: it suppresses the reason a capture failed, which is the one
      // thing worth knowing when the meter stays empty.
      "-D", device,
      "-t", "raw",
      "-f", "S16_LE",
      "-r", String(rate),
      "-c", "1",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  // arecord announces the format on stderr before any audio; that line is
  // noise, anything else is a real complaint.
  let stderr = "";
  proc.stderr.on("data", (c) => {
    for (const line of c.toString().split("\n")) {
      if (line.trim() && !line.startsWith("Recording raw data")) {
        stderr += `${line}\n`;
      }
    }
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  });

  proc.on("error", (err) => {
    if (err.code === "ENOENT") {
      console.error("arecord not found — install alsa-utils");
    } else {
      console.error("mic failed:", err.message);
    }
    process.exitCode = 1;
  });

  // arecord quitting at all means the capture is over, so say so either
  // way; a silent exit 0 looks like the microphone simply went quiet.
  proc.on("exit", (code, signal) => {
    if (stopped) return;
    console.error(`arecord stopped unexpectedly (code ${code}, signal ${signal})`);
    if (stderr.trim()) console.error(stderr.trim());
  });

  let stopped = false;
  return {
    audio: proc.stdout,
    stop: () => {
      stopped = true;
      proc.kill("SIGTERM");
    },
  };
}

// Peak amplitude of a PCM16 chunk, 0..1. Drives the level meter so a dead
// or muted microphone is obvious before blaming the rest of the pipeline.
export function peakLevel(chunk) {
  let peak = 0;
  for (let i = 0; i + 1 < chunk.length; i += 2) {
    const s = Math.abs(chunk.readInt16LE(i));
    if (s > peak) peak = s;
  }
  return peak / 32768;
}
