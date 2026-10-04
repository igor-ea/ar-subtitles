import { EventEmitter } from "node:events";

/**
 * Meters text onto the panel at a readable rate.
 *
 * Speech recognition does not deliver a steady trickle. After a pause it can
 * settle a whole sentence at once, and translation backends add their own
 * lumps. Sent straight through, a paragraph lands in one frame and scrolls
 * past before it can be read.
 *
 * So text is queued and released a line at a time, each line dwelling for as
 * long as it takes to read. The catch is that a pure fixed rate falls
 * steadily further behind a talkative speaker, so the rate rises with the
 * backlog: a small queue reads comfortably, a large one catches up.
 *
 * Emits "line" with each chunk as it is released.
 */
export class Pacer extends EventEmitter {
  /**
   * @param cols       characters per panel line, the release granularity
   * @param cps        characters per second at rest; subtitle guidance is
   *                   roughly 15-20 for comfortable reading
   * @param minLineMs  floor on how briefly a chunk can be left standing
   * @param lagChars   backlog at which the rate has doubled
   * @param maxCatchUp ceiling on the speed-up, so it never simply dumps
   */
  constructor({
    cols = 25,
    cps = 16,
    minLineMs = 600,
    lagChars = 140,
    maxCatchUp = 4,
  } = {}) {
    super();
    this.cols = cols;
    this.cps = cps;
    this.minLineMs = minLineMs;
    this.lagChars = lagChars;
    this.maxCatchUp = maxCatchUp;
    this.pending = [];
    this.timer = null;
  }

  /** Characters still waiting to be shown. */
  get backlog() {
    return this.pending.reduce((n, w) => n + [...w].length + 1, 0);
  }

  get idle() {
    return this.pending.length === 0 && this.timer === null;
  }

  /** Queue finalized text. The first chunk after a quiet spell goes out at once. */
  push(text) {
    const words = String(text).split(/\s+/).filter(Boolean);
    if (!words.length) return;
    this.pending.push(...words);
    if (this.timer === null) this.#release();
  }

  /** Drop everything still queued. */
  clear() {
    this.pending.length = 0;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  stop() {
    this.clear();
  }

  /** Release what is left immediately, for shutdown. */
  drain() {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.pending.length) this.emit("line", this.#takeChunk());
  }

  #release() {
    if (!this.pending.length) {
      this.timer = null;
      return;
    }
    const chunk = this.#takeChunk();
    this.emit("line", chunk);

    const chars = [...chunk].length;
    const rate = this.cps * this.#catchUp();
    const dwell = Math.max(this.minLineMs, (chars / rate) * 1000);
    this.timer = setTimeout(() => this.#release(), dwell);
  }

  // A backlog of `lagChars` doubles the rate, and it keeps rising from there
  // up to the ceiling.
  #catchUp() {
    return Math.min(this.maxCatchUp, 1 + this.backlog / this.lagChars);
  }

  /** Take whole words up to one line's worth. */
  #takeChunk() {
    let chunk = "";
    while (this.pending.length) {
      const word = this.pending[0];
      const candidate = chunk ? `${chunk} ${word}` : word;
      if (chunk && [...candidate].length > this.cols) break;
      chunk = candidate;
      this.pending.shift();
      // A single word longer than the panel goes out alone; the firmware
      // hard-wraps it.
      if ([...chunk].length >= this.cols) break;
    }
    return chunk;
  }
}
