import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";

// Keep each command well under the firmware's receive buffer, which is only
// 192 bytes on an Uno. Cyrillic is two bytes a character, so 160 bytes is
// about 80 characters — already more than the panel can show at once.
const MAX_PAYLOAD = 160;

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
      this.fd = fs.openSync(path, "r+");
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
          setTimeout(tick, 50);
          return;
        }
        if (count > 0) {
          this.rxBuffer += buf.subarray(0, count).toString("utf8");
          let nl;
          while ((nl = this.rxBuffer.indexOf("\n")) >= 0) {
            const line = this.rxBuffer.slice(0, nl).trim();
            this.rxBuffer = this.rxBuffer.slice(nl + 1);
            if (line) this.emit("line", line);
          }
        }
        setImmediate(tick);
      });
    };
    tick();
  }

  #write(line) {
    if (this.fd === null) return;
    try {
      fs.writeSync(this.fd, `${line}\n`);
    } catch (err) {
      this.emit("error", err);
    }
  }

  /** Finalized text. Long phrases become several appends. */
  final(text) {
    for (const part of chunkWords(sanitize(text), MAX_PAYLOAD)) {
      this.#write(`t ${part}`);
    }
  }

  /** In-progress text. Only the tail matters, so keep that and drop the head. */
  interim(text) {
    const clean = sanitize(text);
    if (!clean) return;
    this.#write(`i ${tailWords(clean, MAX_PAYLOAD)}`);
  }

  clear() { this.#write("c"); }
  setFont(index) { this.#write(`f ${index}`); }
  setContrast(value) { this.#write(`b ${value}`); }
  status() { this.#write("?"); }

  close() {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    try { fs.closeSync(fd); } catch { /* already gone */ }
  }
}

/** Stand-in for when no board is connected — everything still runs. */
export class NullGlasses extends EventEmitter {
  open() { return "(no serial)"; }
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
