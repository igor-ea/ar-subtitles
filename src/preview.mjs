const ESC = "[";

// Geometry of the real panel, per font index in firmware/ar_subtitles/config.h.
// These are fixed-width bitmap fonts on a 128x32 display, so wrapping by
// character count here matches the firmware's wrapping by pixel width.
const FONTS = [
  { name: "4x6", cols: 32, rows: 5 },
  { name: "5x8", cols: 25, rows: 4 },
  { name: "6x12", cols: 21, rows: 2 },
  { name: "6x13", cols: 21, rows: 2 },
  { name: "7x13", cols: 18, rows: 2 },
];

export function fontGeometry(index) {
  return FONTS[index] ?? FONTS[1];
}

/** Greedy word wrap, the same rule the firmware applies. */
export function wrap(text, cols) {
  const lines = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const candidate = line ? `${line} ${word}` : word;
    if ([...candidate].length <= cols) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    let rest = [...word];
    while (rest.length > cols) {
      lines.push(rest.slice(0, cols).join(""));
      rest = rest.slice(cols);
    }
    line = rest.join("");
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Terminal mirror of the glasses display, plus a status line.
 *
 * Owns the bottom of the screen: log output is printed above the panel so
 * the panel always stays in one place instead of scrolling away.
 */
export class Screen {
  constructor({ font = 1, tty = process.stdout } = {}) {
    this.tty = tty;
    this.font = font;
    this.committed = "";
    this.interim = "";
    this.status = "starting…";
    this.level = 0;
    this.drawnLines = 0;
    // In-place redraw needs cursor control. Without a TTY (piped output,
    // logs) the panel is appended instead, so it stays readable.
    this.ansi = Boolean(tty.isTTY);
  }

  setFont(index) {
    this.font = index;
    this.render();
  }

  log(message) {
    this.#erase();
    this.tty.write(`${message}\n`);
    this.#draw();
  }

  setStatus(text) {
    this.status = text;
    this.render();
  }

  setLevel(value) {
    this.level = value;
  }

  setText({ committed, interim }) {
    if (committed !== undefined) this.committed = committed;
    if (interim !== undefined) this.interim = interim;
    this.render();
  }

  render() {
    this.#erase();
    this.#draw();
  }

  #erase() {
    if (this.drawnLines === 0) return;
    if (this.ansi) this.tty.write(`${ESC}${this.drawnLines}A${ESC}0J`);
    this.drawnLines = 0;
  }

  #panelLines() {
    const { cols, rows } = fontGeometry(this.font);
    const full = [this.committed, this.interim].filter(Boolean).join(" ");
    const wrapped = wrap(full, cols);
    const visible = wrapped.slice(-rows);
    // Pad above, not below: the panel is bottom-aligned, so text rises out
    // of the last row instead of growing down from the first.
    while (visible.length < rows) visible.unshift("");
    return visible.map((l) => l.padEnd(cols, " "));
  }

  #draw() {
    const { cols, rows, name } = fontGeometry(this.font);
    const lines = this.#panelLines();
    const meter = bar(this.level, 12);

    const out = [
      `┌${"─".repeat(cols)}┐  128x32 · ${name} · ${cols}x${rows}`,
      ...lines.map((l) => `│${l}│`),
      `└${"─".repeat(cols)}┘  mic ${meter}`,
      this.status,
    ];
    this.tty.write(`${out.join("\n")}\n`);
    this.drawnLines = out.length;
  }

  /** Release the cursor so the shell prompt lands below the panel. */
  finish() {
    if (this.ansi && this.drawnLines) this.tty.write("\n");
    this.drawnLines = 0;
  }
}

function bar(level, width) {
  const filled = Math.max(0, Math.min(width, Math.round(level * width)));
  return `${"█".repeat(filled)}${"·".repeat(width - filled)}`;
}
