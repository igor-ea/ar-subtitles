import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";

// A command has to fit the board's serial receive buffer whole. An AVR
// buffers only 64 bytes and a redraw blocks its loop for over ten
// milliseconds, so anything longer is silently clipped mid-word. The board
// reports its real capacity on boot; until then assume the small one.
const DEFAULT_PAYLOAD = 48;

// Headroom subtracted from the reported buffer, covering the command prefix
// and whatever is still draining from the previous line.
const PAYLOAD_MARGIN = 16;

// And a ceiling regardless of how much the board can hold. A bigger buffer
// should become headroom, not longer commands: the panel shows about a
// hundred characters, so nothing is gained by filling the buffer, and a
// command that nearly fills it leaves no room for the next one to arrive
// while a frame is being pushed.
const MAX_PAYLOAD = 64;

// Breathing room after each command. The board can be blocked for a frame
// (about 12 ms) plus a report of what it drew, so anything tighter than this
// risks the next command landing with nowhere to go. At roughly a command a
// second this costs nothing.
const SETTLE_MS = 50;

/**
 * Serial ports that look like a plugged-in board, one entry per physical
 * device. A board shows up both as /dev/ttyUSB0 and under
 * /dev/serial/by-id, so entries are keyed by the resolved device and the
 * stable by-id name wins — it survives a replug.
 */
export function listPorts() {
  const byDevice = new Map();

  const add = (path, label) => {
    let device = path;
    try {
      device = fs.realpathSync(path);
    } catch {
      // not a symlink, or vanished between readdir and here
    }
    const seen = byDevice.get(device);
    const stable = path.includes("/by-id/");
    if (!seen || (stable && !seen.path.includes("/by-id/"))) {
      byDevice.set(device, { path, device, label });
    }
  };

  try {
    for (const name of fs.readdirSync("/dev/serial/by-id")) {
      add(`/dev/serial/by-id/${name}`, name);
    }
  } catch {
    // no /dev/serial/by-id on this box, fall through to raw tty names
  }
  try {
    for (const name of fs.readdirSync("/dev")) {
      if (/^tty(USB|ACM)[0-9]+$/.test(name)) add(`/dev/${name}`, name);
    }
  } catch {
    // nothing to scan
  }

  return [...byDevice.values()];
}

/**
 * Processes already holding this device open.
 *
 * Two writers on one port garble the panel: each one's clear wipes the
 * other's text, which looks exactly like a display fault. Linux happily
 * allows it, so check before opening.
 */
export function portHolders(device) {
  const holders = [];
  let pids;
  try {
    pids = fs.readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name));
  } catch {
    return holders; // not Linux, or /proc unavailable
  }

  for (const pid of pids) {
    if (pid === String(process.pid)) continue;
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue; // another user's process, or it exited
    }
    for (const fd of fds) {
      let target;
      try {
        target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      if (target !== device) continue;
      let cmd = "";
      try {
        cmd = fs
          .readFileSync(`/proc/${pid}/cmdline`, "utf8")
          .split("\0")
          .filter(Boolean)
          .join(" ");
      } catch {
        // cmdline is unreadable for kernel threads
      }
      holders.push({ pid: Number(pid), cmd: cmd || "unknown" });
      break;
    }
  }
  return holders;
}

/**
 * The OLED on the glasses, driven over USB serial.
 *
 * Mirrors the firmware's line protocol. Text is split on word boundaries so
 * a long phrase arrives as several `t` commands instead of being truncated.
 */
export class Glasses extends EventEmitter {
  constructor({ port = null, baud = 115200 } = {}) {
    super();
    this.port = port;
    this.baud = baud;
    this.fd = null;
    this.rxBuffer = "";
    // A read can land mid-character: Cyrillic is two bytes and arrives in
    // whatever chunks the port gives us. Decoding each chunk on its own turns
    // the split character into a pair of replacement marks, so the decoder
    // has to carry the incomplete tail across reads.
    this.decoder = new StringDecoder("utf8");
    this.payloadLimit = DEFAULT_PAYLOAD;
    this.queue = [];
    this.draining = false;
  }

  open() {
    let path = this.port;
    if (!path) {
      const ports = listPorts();
      if (!ports.length) {
        throw new Error(
          "no serial port found — plug the board in, or set SERIAL_PORT",
        );
      }
      // Other microcontrollers live on this machine too — a 3D printer board,
      // for one. Writing subtitles into the wrong MCU is not worth a guess.
      if (ports.length > 1) {
        const list = ports.map((p) => `  ${p.path}`).join("\n");
        throw new Error(
          `${ports.length} serial devices present, refusing to guess.\n` +
            `Set SERIAL_PORT (or pass --port) to one of:\n${list}`,
        );
      }
      path = ports[0].path;
    }

    let device = path;
    try {
      device = fs.realpathSync(path);
    } catch {
      // already a real device node
    }

    const holders = portHolders(device);
    if (holders.length) {
      const who = holders.map((h) => `  pid ${h.pid}: ${h.cmd}`).join("\n");
      throw new Error(
        `${device} is already open elsewhere — stop that first, or the two ` +
          `will fight over the panel:\n${who}`,
      );
    }

    // Opening the tty resets most boards, so configure the line first and
    // then open exactly once.
    try {
      execFileSync("stty", [
        "-F", path,
        String(this.baud),
        "raw", "-echo", "-echoe", "-echok",
        "clocal", "-crtscts", "-hupcl",
      ]);
    } catch (err) {
      throw new Error(`cannot configure ${path}: ${err.message}`);
    }

    try {
      // O_NONBLOCK matters on close: a read left outstanding on a blocking
      // tty makes closeSync hang, which would wedge Ctrl+C. Non-blocking
      // reads return EAGAIN instead, and the read loop retries.
      this.fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    } catch (err) {
      const hint =
        err.code === "EACCES"
          ? " — add yourself to the `dialout` group and log back in"
          : "";
      throw new Error(`cannot open ${path}: ${err.message}${hint}`);
    }

    this.path = path;
    this.#readLoop();
    return path;
  }

  // One shared fd, read with plain fs.read: stream objects want a file
  // position, which a character device does not have.
  #readLoop() {
    const buf = Buffer.alloc(256);
    const tick = () => {
      if (this.fd === null) return;
      fs.read(this.fd, buf, 0, buf.length, null, (err, count) => {
        if (this.fd === null) return;
        if (err) {
          if (err.code !== "EAGAIN") this.emit("error", err);
          // A longer gap here loses the head of replies. The syscall is
          // cheap and the board sends almost nothing, so poll tightly.
          setTimeout(tick, 2);
          return;
        }
        if (count > 0) {
          this.rxBuffer += this.decoder.write(buf.subarray(0, count));
          let nl;
          while ((nl = this.rxBuffer.indexOf("\n")) >= 0) {
            const line = this.rxBuffer.slice(0, nl).trim();
            this.rxBuffer = this.rxBuffer.slice(nl + 1);
            if (line) {
              // Reading a tty through fs.read occasionally drops the head of
              // a line, so a message is only trusted once it starts with
              // something the firmware actually says. Fragments would
              // otherwise poison the capacity probe and clutter the log.
              if (/^(ready|ok |warn|dbg |shown|hb )/.test(line)) {
                this.#learnCapacity(line);
                this.emit("line", line);
              } else {
                this.emit("garbled", line);
              }
            }
          }
        }
        setImmediate(tick);
      });
    };
    tick();
  }

  // The board announces its serial buffer in the boot banner and in every
  // status reply, so commands get sized to the hardware actually present
  // instead of the cautious default.
  #learnCapacity(line) {
    const match = /\brx=(\d+)\b/.exec(line);
    if (!match) return;
    const capacity = Number.parseInt(match[1], 10);
    if (!Number.isFinite(capacity) || capacity < 32) return;
    this.payloadLimit = Math.min(MAX_PAYLOAD, Math.max(24, capacity - PAYLOAD_MARGIN));
  }

  /**
   * Commands leave one at a time, with a pause long enough for the board to
   * clear the line and redraw. Writing them back to back overruns a 64-byte
   * AVR buffer while it is busy pushing pixels over I2C.
   */
  #enqueue(line) {
    this.queue.push(line);
    if (!this.draining) this.#drain();
  }

  async #drain() {
    this.draining = true;
    while (this.queue.length && this.fd !== null) {
      const line = this.queue.shift();
      this.#writeNow(line);
      await sleep(this.#pacing(line));
    }
    this.draining = false;
  }

  // 8N1 is ten bits on the wire per byte.
  #pacing(line) {
    const wireMs = ((Buffer.byteLength(line, "utf8") + 1) * 10 * 1000) / this.baud;
    return Math.ceil(wireMs) + SETTLE_MS;
  }

  // A non-blocking fd can accept a partial write, or refuse one outright
  // when the kernel tty buffer is full. It drains at 115200 baud, so a
  // retry or two is always enough in practice.
  #writeNow(line) {
    if (this.fd === null) return;
    const buf = Buffer.from(`${line}\n`, "utf8");
    let written = 0;
    let retries = 0;
    while (written < buf.length) {
      try {
        written += fs.writeSync(this.fd, buf, written, buf.length - written);
      } catch (err) {
        if (err.code === "EAGAIN" && retries++ < 200) continue;
        this.emit("error", err);
        return;
      }
    }
  }

  /** Finalized text. Long phrases become several appends. */
  final(text) {
    for (const part of chunkWords(sanitize(text), this.payloadLimit)) {
      this.#enqueue(`t ${part}`);
    }
  }

  /**
   * In-progress text. Only the tail matters, so keep that and drop the head,
   * and discard any interim still waiting in the queue — it is already out
   * of date.
   */
  interim(text) {
    const clean = sanitize(text);
    if (!clean) return;
    this.queue = this.queue.filter((line) => !line.startsWith("i "));
    this.#enqueue(`i ${tailWords(clean, this.payloadLimit)}`);
  }

  /**
   * Wait until the board is listening.
   *
   * Opening the port drops DTR, which resets most boards, and the bootloader
   * swallows anything sent during the second or so that follows. Without
   * this the opening font and contrast commands are simply lost.
   *
   * Accepts the boot banner, or a status reply for a board that did not
   * reset. Resolves false on timeout, which is not fatal: the caller can
   * carry on and the panel just keeps its previous settings.
   */
  waitForReady(timeoutMs = 5000) {
    if (this.fd === null) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        clearInterval(prod);
        this.off("line", onLine);
        // Probes still queued would arrive as a burst of replies the board
        // cannot interleave cleanly.
        this.queue = this.queue.filter((line) => line !== "?");
        resolve(value);
      };
      const onLine = (line) => {
        if (line.startsWith("ready") || line.startsWith("ok ")) done(true);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      // Prod it, in case it was already running and will never say "ready".
      const prod = setInterval(() => {
        if (!this.queue.includes("?")) this.status();
      }, 600);
      this.on("line", onLine);
    });
  }

  /**
   * The standby line, shown whenever no subtitles are active. The host keeps
   * it fresh so a quiet panel still proves the link is alive.
   */
  standby(text) {
    const clean = sanitize(text);
    if (!clean) return;
    this.queue = this.queue.filter((line) => !line.startsWith("s "));
    this.#enqueue(`s ${tailWords(clean, this.payloadLimit)}`);
  }

  /**
   * The standby HUD: a big clock, a short right-hand label, and a 0-3 bar
   * for the speech-recognition link. This is what the panel shows whenever
   * nobody is talking, so the host keeps it current.
   */
  hud({ clock = "", label = "", bars = 0 } = {}) {
    const safe = (v) => sanitize(String(v)).replace(/\|/g, " ");
    this.queue = this.queue.filter((line) => !line.startsWith("h "));
    this.#enqueue(`h ${safe(clock)}|${safe(label)}|${Math.max(0, Math.min(3, bars))}`);
  }

  /**
   * Have the board report what it actually displays, each time the content
   * changes. The session log can then be read against what the eye saw.
   */
  verbose(on = true) { this.#enqueue(`v ${on ? 1 : 0}`); }

  /**
   * Orient the image for the optics: "0" upright, "2" turned 180°, "h"
   * mirrored left-right, "v" mirrored top-bottom. Each mirror in the light
   * path flips it, so which one reads correctly is found by looking.
   */
  rotate(mode = "2") {
    const m = String(mode);
    this.#enqueue(`r ${["0", "2", "h", "v"].includes(m) ? m : "0"}`);
  }

  /** A running waveform for an idle panel. Real text switches it off. */
  animate(on = true) { this.#enqueue(`a ${on ? 1 : 0}`); }

  /** How fast text creeps up the panel, in pixels per second. */
  scrollSpeed(pxPerSecond) { this.#enqueue(`k ${Math.round(pxPerSecond)}`); }

  /**
   * The part of the panel the eye can actually see, in pixels. Measured with
   * the ruler rather than guessed: the optics on this build only deliver a
   * window, and drawing outside it wastes half the text.
   */
  view(x, width) { this.#enqueue(`w ${Math.round(x)} ${Math.round(width)}`); }

  /**
   * Hold a ruler: every text column labelled A, B, C… on the top and bottom
   * rows, with a pixel scale between them. Looking through the optics, read
   * off the first and last letter you can see — that is the usable width,
   * already in the units the wrap uses.
   */
  ruler() { this.#enqueue("u"); }

  /** Hold a geometry test pattern, to judge the panel without any text. */
  testPattern() { this.#enqueue("x"); }

  /** Ask the firmware what layout it computes, for a panel that stays dark. */
  diagnose() { this.#enqueue("d"); }

  clear() {
    // Pending text is about to be irrelevant.
    this.queue = this.queue.filter((line) => !/^[ti] /.test(line));
    this.#enqueue("c");
  }

  setFont(index) { this.#enqueue(`f ${index}`); }
  setContrast(value) { this.#enqueue(`b ${value}`); }
  status() { this.#enqueue("?"); }

  /** Resolves once every queued command has gone out. */
  async flush() {
    while (this.draining && this.fd !== null) await sleep(5);
  }

  close() {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    this.queue = [];
    try { fs.closeSync(fd); } catch { /* already gone */ }
  }
}

/** Stand-in for when no board is connected — everything still runs. */
export class NullGlasses extends EventEmitter {
  open() { return "(no serial)"; }
  waitForReady() { return Promise.resolve(true); }
  flush() { return Promise.resolve(); }
  standby() {}
  hud() {}
  testPattern() {}
  diagnose() {}
  verbose() {}
  rotate() {}
  ruler() {}
  view() {}
  animate() {}
  scrollSpeed() {}
  final() {}
  interim() {}
  clear() {}
  setFont() {}
  setContrast() {}
  status() {}
  close() {}
}

// A newline would frame a bogus command and other control characters would
// confuse the parser, so collapse every one of them into a space.
function sanitize(text) {
  let out = "";
  for (const ch of text) {
    out += ch.codePointAt(0) < 0x20 ? " " : ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const bytes = (s) => Buffer.byteLength(s, "utf8");

/** Split on spaces so no chunk exceeds `limit` bytes. */
function chunkWords(text, limit) {
  if (!text) return [];
  if (bytes(text) <= limit) return [text];

  const out = [];
  let line = "";
  for (const word of text.split(" ")) {
    const candidate = line ? `${line} ${word}` : word;
    if (bytes(candidate) <= limit) {
      line = candidate;
      continue;
    }
    if (line) out.push(line);
    // A single word over the limit goes out whole and the firmware
    // hard-wraps it; truncating mid-word would read worse than overflowing.
    line = bytes(word) > limit ? "" : word;
    if (!line) out.push(word);
  }
  if (line) out.push(line);
  return out;
}

/** Keep the last whole words that fit in `limit` bytes. */
function tailWords(text, limit) {
  if (bytes(text) <= limit) return text;
  const words = text.split(" ");
  let tail = "";
  for (let i = words.length - 1; i >= 0; i--) {
    const candidate = tail ? `${words[i]} ${tail}` : words[i];
    if (bytes(candidate) > limit) break;
    tail = candidate;
  }
  return tail || words[words.length - 1];
}

// `npm run ports`
if (process.argv[2] === "--list") {
  const ports = listPorts();
  if (!ports.length) {
    console.log("no serial ports found");
  } else {
    for (const p of ports) console.log(`${p.path}\t${p.label}`);
  }
}
