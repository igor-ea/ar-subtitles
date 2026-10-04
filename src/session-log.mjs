import fs from "node:fs";
import path from "node:path";

/**
 * A timestamped record of one session.
 *
 * Subtitles are hard to debug after the fact: by the time something looks
 * wrong on the panel, the words that caused it have scrolled away. This
 * writes every step with a timecode, so the shape of the traffic — long
 * silences, sudden bursts, how long a translation took, what actually
 * reached the panel — can be read back afterwards.
 *
 * One line per event, aligned, plain text. Elapsed seconds since the session
 * started, because what matters is the gaps between things.
 */
export class SessionLog {
  constructor({ dir = "logs", enabled = true } = {}) {
    this.enabled = enabled;
    this.start = Date.now();
    this.stream = null;
    this.path = null;
    if (!enabled) return;

    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      this.enabled = false;
      this.error = `cannot create ${dir}: ${err.message}`;
      return;
    }

    // Local time, not UTC: the name has to match the clock on the wall when
    // you go looking for the run you just did.
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, "0");
    const stamp =
      `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}` +
      `_${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}`;
    this.path = path.join(dir, `session-${stamp}.log`);
    try {
      this.stream = fs.createWriteStream(this.path, { flags: "a" });
    } catch (err) {
      this.enabled = false;
      this.error = `cannot write ${this.path}: ${err.message}`;
    }
  }

  /**
   * @param kind  short event name, padded so the file reads as columns
   * @param text  the payload, quoted when present
   * @param note  anything else worth seeing on the line
   */
  event(kind, text = "", note = "") {
    if (!this.enabled || !this.stream) return;
    const elapsed = (Date.now() - this.start) / 1000;
    const stamp = `+${elapsed.toFixed(3).padStart(9)}`;
    const body = text ? ` ${JSON.stringify(text)}` : "";
    const tail = note ? `  ${note}` : "";
    this.stream.write(`${stamp}  ${kind.padEnd(10)}${tail}${body}\n`);
  }

  close() {
    if (!this.stream) return;
    this.event("end");
    this.stream.end();
    this.stream = null;
  }
}
