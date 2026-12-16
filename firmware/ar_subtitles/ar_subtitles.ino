// ---------------------------------------------------------------------------
// AR Subtitles — SSD1306 subtitle renderer, 128x32 or 72x40
//
// Listens on the USB serial port for newline-framed commands and renders
// word-wrapped Cyrillic text on the OLED that feeds the birdbath optics.
//
//   t <text>   append finalized text, drop any interim
//   i <text>   replace the interim (in-progress) tail
//   c          clear and blank the panel
//   b <0-255>  panel contrast
//   f <0-4>    font index, see config.h
//   s <text>   standby clock only
//   h <clock>|<label>|<bars>
//              the whole standby HUD: big clock, a short right-hand label,
//              and a 0-3 signal bar for the speech-recognition link
//   p <0|1>    power save off / on
//   ?          print status back over serial
//   d          print the computed layout, for diagnosing a blank panel
//   x          hold a test pattern, to judge the panel without any text
//   r <0|2|h|v>
//              0 upright, 2 turned 180 degrees, h mirrored left-right,
//              v mirrored top-bottom
//   u          hold a ruler, to report which part of the panel is visible
//   a <0|1>    a running waveform on the idle panel; any text stops it
//   k <1-120>  scroll speed in pixels per second
//   w <x> <w>  usable window in pixels, where the optics let the eye see
//   v <0|1>    report every change of what is actually on the panel, so the
//              host log can be compared against what the eye saw
//
// On boot it reports whether the panel actually answered on the I2C bus,
// so a dark display can be told apart from a miswired one, and how big its
// serial receive buffer is, so the host can size commands to fit. An AVR
// only buffers 64 bytes, and a redraw blocks the loop long enough to
// overrun that mid-command.
//
// Everything is UTF-8. Wrapping never splits a multi-byte character.
// ---------------------------------------------------------------------------

#include <U8g2lib.h>
#include <Wire.h>
#include <string.h>
#include "config.h"

// Where replies go. With Bluetooth, everything printed reaches both the USB
// port and a connected phone; without it, just the port.
#if defined(AR_BLE_NAME)
  #include "ble_link.h"
  static ble::Tee out;
#else
  #define out Serial
#endif

#if defined(AR_PANEL_72X40) && defined(AR_PANEL_NO_ACK)
  #include "panel_i2c.h"
  #define AR_PANEL_CLASS U8G2_SSD1306_72X40_ER_F_NOACK_I2C
#elif defined(AR_PANEL_72X40)
  #define AR_PANEL_CLASS U8G2_SSD1306_72X40_ER_F_HW_I2C
#elif defined(AR_PANEL_SSD1316)
  #define AR_PANEL_CLASS U8G2_SSD1316_128X32_F_HW_I2C
#else
  #define AR_PANEL_CLASS U8G2_SSD1306_128X32_UNIVISION_F_HW_I2C
#endif

#if defined(AR_PANEL_NO_ACK)
// Pins come from config.h inside the bus driver.
AR_PANEL_CLASS u8g2(AR_ROTATION);
#elif defined(AR_I2C_SDA) && defined(AR_I2C_SCL)
AR_PANEL_CLASS u8g2(AR_ROTATION, U8X8_PIN_NONE, AR_I2C_SCL, AR_I2C_SDA);
#else
AR_PANEL_CLASS u8g2(AR_ROTATION, U8X8_PIN_NONE);
#endif

// Each Cyrillic face costs 3-5 KB of flash, which an Uno cannot spare, so
// AVR builds ship only the two sizes that actually suit a 128x32 panel.
#if defined(__AVR__)
static const uint8_t *const FONTS[] = {
    u8g2_font_4x6_t_cyrillic,
    u8g2_font_5x8_t_cyrillic,
};
#else
static const uint8_t *const FONTS[] = {
    u8g2_font_4x6_t_cyrillic,
    u8g2_font_5x8_t_cyrillic,
    u8g2_font_6x12_t_cyrillic,
    u8g2_font_6x13_t_cyrillic,
    u8g2_font_7x13_t_cyrillic,
};
#endif
static const uint8_t FONT_COUNT = sizeof(FONTS) / sizeof(FONTS[0]);

// Whatever HardwareSerial buffers for us. The AVR core exposes the macro;
// the ESP32 core rings 256 bytes by default.
#if defined(SERIAL_RX_BUFFER_SIZE)
  #define AR_RX_CAPACITY SERIAL_RX_BUFFER_SIZE
#else
  #define AR_RX_CAPACITY 256
#endif

static const uint8_t PANEL_W = AR_PANEL_W;
static const uint8_t PANEL_H = AR_PANEL_H;
static const uint8_t MAX_LINES = PANEL_H / 6;  // 4x6 is the smallest font

// Wrapped output, held as byte offsets into the text rather than as copies.
// A ring, because only the last few lines are ever drawn.
static uint16_t lineStart[MAX_LINES];
static uint16_t lineStop[MAX_LINES];
static uint16_t ringTotal = 0;
static char scratch[AR_SCRATCH];

static String committed;  // finalized transcript tail
static String interim;    // in-flight words, replaced as they firm up
// Standby HUD. The panel shows this far longer than it shows subtitles, so
// the host keeps the clock fresh and the firmware drifts the whole group a
// couple of pixels to spread OLED wear.
static String hudClock;
static String hudLabel;
static uint8_t hudBars = 0;

// One line being assembled per source. Kept apart so half a command from
// the cable can never splice into one arriving over the air.
struct LineReader {
  char buf[AR_RX_BUFFER];
  uint16_t len;
};
static LineReader usbRx = {{0}, 0};
#if defined(AR_BLE_NAME)
static LineReader bleRx = {{0}, 0};
#endif

static bool panelPresent = false;

// '1' or '0' from the bus probe, '-' where the panel cannot acknowledge and
// so there is nothing to probe.
static char panelMark() {
#if defined(AR_PANEL_NO_ACK)
  return '-';
#else
  return panelPresent ? '1' : '0';
#endif
}
static bool testPattern = false;
static bool ruler = false;
// A running waveform in place of the standby clock. It says the link is up
// and listening more plainly than a clock does, and it never holds still
// long enough to burn in.
static bool wave = false;
static uint16_t wavePhase = 0;

// The part of the panel the eye can actually see. Everything that is meant
// to be read is drawn inside it; the diagnostics deliberately are not.
static uint8_t viewX = AR_VIEW_X;
static uint8_t viewW = AR_VIEW_W;

// Report what the panel is showing whenever it changes. Scroll frames do not
// count: the content is the same, only its position moves.
static bool reportShown = false;
static unsigned long lastBeat = 0;
// A checksum of the visible layout, not just its size: the same number of
// characters wrapped differently is a different screen, and comparing
// lengths alone hid most changes.
static uint16_t reportedMark = 0xFFFF;

// Teleprompter scroll. Holds how far the view is still displaced downward,
// in eighths of a pixel — whole pixels are too coarse a step to move
// smoothly at a readable speed.
static uint16_t scroll8 = 0;
static uint16_t shownLines = 0;

// Wrapping is the expensive part of a frame and it only changes when the
// text does. A scroll frame moves the same lines, so re-wrapping on every
// one of them starved the serial parser and commands arrived spliced
// together, with the command letter embedded in the text.
static bool textDirty = true;
static uint8_t fontIndex = AR_DEFAULT_FONT;
static uint8_t contrast = 255;
// Teleprompter creep in pixels per second. Set at runtime with `k`, since how
// fast is comfortable is found by reading, not by reflashing.
static uint8_t scrollSpeed = AR_SCROLL_SPEED;
static bool blanked = true;
static bool dirty = true;
static unsigned long lastText = 0;
static unsigned long lastDraw = 0;
// How long the last frame took to push to the panel, in microseconds. The
// frame rate a scroll can have is bounded by it.
static unsigned long frameMicros = 0;

// --- UTF-8 helpers ---------------------------------------------------------

// Byte length of the sequence starting with `c`. Malformed input consumes
// one byte so a bad stream cannot stall the parser.
static uint8_t utf8Len(uint8_t c) {
  if (c < 0x80) return 1;
  if ((c & 0xE0) == 0xC0) return 2;
  if ((c & 0xF0) == 0xE0) return 3;
  if ((c & 0xF8) == 0xF0) return 4;
  return 1;
}

static bool isContinuation(uint8_t c) { return (c & 0xC0) == 0x80; }

// --- Free memory ----------------------------------------------------------
// String operations fail silently when the heap runs dry, so the headroom is
// worth reporting.
#if defined(__AVR__)
extern char *__brkval;
extern char __heap_start;
static int freeRam() {
  char top;
  return __brkval ? &top - __brkval : &top - &__heap_start;
}
#elif defined(ESP32) || defined(ESP8266)
static int freeRam() { return (int)ESP.getFreeHeap(); }
#else
static int freeRam() { return -1; }
#endif

// --- Line ring -------------------------------------------------------------
//
// Wrapping used to build Strings for every word, candidate line and wrapped
// line. On a 2 KB board the heap ran dry mid-sentence, and a failed String
// allocation returns an empty string with no error: the accumulated line was
// silently wiped, the wrap collapsed to one line, and the panel appeared to
// erase itself and start over.
//
// So nothing here allocates. Every font in the table is fixed width, so
// wrapping counts characters instead of measuring pixels, and lines are kept
// as offsets into the text that is already in memory.

static void ringPush(uint16_t start, uint16_t stop) {
  lineStart[ringTotal % MAX_LINES] = start;
  lineStop[ringTotal % MAX_LINES] = stop;
  ringTotal++;
}

// The visible text is committed + ' ' + interim, read without building it.
static uint16_t textLen() {
  return committed.length() + (interim.length() ? 1 + interim.length() : 0);
}

static char textAt(uint16_t i) {
  const uint16_t c = committed.length();
  if (i < c) return committed[i];
  if (i == c) return ' ';
  return interim[i - c - 1];
}

static uint16_t glyphCount(uint16_t start, uint16_t stop) {
  uint16_t n = 0;
  for (uint16_t i = start; i < stop; i += utf8Len((uint8_t)textAt(i))) n++;
  return n;
}

// Greedy word wrap, in characters.
static void wrapText(uint8_t cols) {
  ringTotal = 0;
  if (!cols) return;

  const uint16_t n = textLen();
  uint16_t i = 0;
  uint16_t ls = 0, le = 0, lineGlyphs = 0;
  bool open = false;

  while (i < n) {
    while (i < n && textAt(i) == ' ') i++;
    if (i >= n) break;

    uint16_t ws = i;
    while (i < n && textAt(i) != ' ') i += utf8Len((uint8_t)textAt(i));
    if (i > n) i = n;
    const uint16_t we = i;

    uint16_t wg = glyphCount(ws, we);

    // A word wider than the panel, broken on character boundaries.
    while (wg > cols) {
      if (open) {
        ringPush(ls, le);
        open = false;
      }
      uint16_t cut = ws, taken = 0;
      while (taken < cols && cut < we) {
        cut += utf8Len((uint8_t)textAt(cut));
        taken++;
      }
      ringPush(ws, cut);
      ws = cut;
      wg = glyphCount(ws, we);
    }
    if (!wg) continue;

    if (!open) {
      ls = ws;
      le = we;
      lineGlyphs = wg;
      open = true;
    } else if (lineGlyphs + 1 + wg <= cols) {
      le = we;
      lineGlyphs += 1 + wg;
    } else {
      ringPush(ls, le);
      ls = ws;
      le = we;
      lineGlyphs = wg;
    }
  }

  if (open) ringPush(ls, le);
}

// Copy one span into the scratch buffer, NUL-terminated.
static void loadSpan(uint16_t start, uint16_t stop) {
  uint16_t k = 0;
  for (uint16_t i = start; i < stop && k < AR_SCRATCH - 1; i++) {
    scratch[k++] = textAt(i);
  }
  scratch[k] = '\0';
}

// Copy one span into the scratch buffer and draw it.
static void drawSpan(uint16_t start, uint16_t stop, int16_t y) {
  loadSpan(start, stop);
  u8g2.drawUTF8(viewX, y, scratch);
}

static void pumpSerial();

// --- Rendering -------------------------------------------------------------

// Signal bars, a right-hand label and a big clock. The whole group drifts a
// few pixels on a timer so a static layout cannot burn into the panel.
static void drawHud() {
  const int8_t dx = (int8_t)((millis() / AR_IDLE_SHIFT_MS) & 0x03) - 1;

  for (uint8_t i = 0; i < 3; i++) {
    const uint8_t h = 2 + i * 2;
    const int16_t x = viewX + 2 + dx + i * 4;
    const int16_t y = 7 - h;
    if (i < hudBars) {
      u8g2.drawBox(x, y, 3, h);
    } else {
      u8g2.drawFrame(x, y, 3, h);
    }
  }

  u8g2.setFont(u8g2_font_4x6_t_cyrillic);
  if (hudLabel.length()) {
    const int16_t w = u8g2.getUTF8Width(hudLabel.c_str());
    u8g2.drawUTF8(viewX + viewW - w - 2 + dx, 6, hudLabel.c_str());
  }

  if (hudClock.length()) {
    u8g2.setFont(u8g2_font_logisoso16_tn);
    const int16_t w = u8g2.getUTF8Width(hudClock.c_str());
    u8g2.drawUTF8(viewX + (viewW - w) / 2 + dx, PANEL_H - 1, hudClock.c_str());
  }

  applyFont();  // put the subtitle font back
}

// One period of a sine, 0..15 around 8, in 32 steps. A table rather than
// sin(): neither chip has a float unit, and this is redrawn every frame.
static const int8_t SINE[32] = {
    0,  2,  3,  4,  6,  7,  7,  8,  8,  8,  7,  7,  6,  4,  3,  2,
    0, -2, -3, -4, -6, -7, -7, -8, -8, -8, -7, -7, -6, -4, -3, -2,
};

// Two sines at different speeds and pitches. One alone is a screensaver;
// two beating against each other read as a signal.
static void drawWave() {
  const int16_t mid = PANEL_H / 2;
  int16_t prevY = mid;
  for (uint8_t i = 0; i < viewW; i++) {
    const int16_t a = SINE[(i * 2 + wavePhase) & 31];
    const int16_t b = SINE[(i * 5 - wavePhase * 3) & 31];
    const int16_t y = mid + (a * (PANEL_H / 2 - 4)) / 8 / 2 + (b * (PANEL_H / 2 - 4)) / 8 / 3;
    if (i) u8g2.drawLine(viewX + i - 1, prevY, viewX + i, y);
    prevY = y;
  }
  wavePhase++;
}

static void render() {
  u8g2.clearBuffer();

  if (ruler) {
    // Columns are labelled in the same units as text, so an answer like
    // "I see from C to U" converts straight into a usable width. Both the
    // top and bottom rows are labelled, to catch a panel cut vertically.
    u8g2.setFont(u8g2_font_5x8_t_cyrillic);
    const uint8_t cw = u8g2.getMaxCharWidth();
    const uint8_t cols = cw ? (uint8_t)(PANEL_W / cw) : 25;
    char cell[2] = {0, 0};
    for (uint8_t i = 0; i < cols; i++) {
      cell[0] = (char)('A' + i);
      u8g2.drawUTF8(i * cw, 6, cell);
      u8g2.drawUTF8(i * cw, PANEL_H - 1, cell);
    }

    // Pixel scale down the middle: tall ticks every 20, short every 10.
    for (uint8_t x = 0; x < PANEL_W; x += 10) {
      const uint8_t h = (x % 20 == 0) ? 5 : 3;
      u8g2.drawBox(x, 12, 1, h);
    }
    u8g2.drawBox(0, 18, PANEL_W, 1);          // a full-width line to find the real edge
    u8g2.drawBox(0, 20, 2, 4);                 // left end marker
    u8g2.drawBox(PANEL_W - 2, 20, 2, 4);       // right end marker

    u8g2.sendBuffer();
    applyFont();
    lastDraw = millis();
    dirty = false;
    return;
  }

  if (testPattern) {
    // A frame proves the panel is addressed to its real edges, the corner
    // blocks show whether rows are offset, and the text proves glyphs draw.
    u8g2.drawFrame(0, 0, PANEL_W, PANEL_H);
    u8g2.drawBox(2, 2, 8, 8);
    u8g2.drawBox(PANEL_W - 10, 2, 8, 8);
    u8g2.drawBox(2, PANEL_H - 10, 8, 8);
    u8g2.drawBox(PANEL_W - 10, PANEL_H - 10, 8, 8);
    char label[16];
    snprintf(label, sizeof(label), "%ux%u ЖЯ", PANEL_W, PANEL_H);
    u8g2.drawUTF8(12, PANEL_H / 2 + 4, label);
    u8g2.sendBuffer();
    lastDraw = millis();
    dirty = false;
    return;
  }

  if (blanked && wave) {
    drawWave();
  } else if (blanked) {
    drawHud();
  } else {
    // No temporary copy of the text: wrapText reads committed and interim
    // in place, which is the whole point of the offset-based wrap.
    const uint8_t charW = u8g2.getMaxCharWidth();
    const uint8_t cols = charW ? (uint8_t)(viewW / charW) : 20;
    if (textDirty) {
      wrapText(cols);
      textDirty = false;
    }

    const uint8_t pitch = u8g2.getMaxCharHeight();
    uint8_t visible = pitch ? PANEL_H / pitch : 1;
    if (!visible) visible = 1;
    if (visible > MAX_LINES) visible = MAX_LINES;

    // Each new line adds the distance it has to travel. Accumulating rather
    // than overwriting means a burst keeps the text moving instead of
    // restarting the slide from a single line's worth.
    if (ringTotal > shownLines && shownLines > 0) {
      uint16_t grew = ringTotal - shownLines;
      if (grew > visible) grew = visible;
      const uint32_t owed = (uint32_t)scroll8 + (uint32_t)grew * pitch * 8;
      const uint32_t ceiling = (uint32_t)PANEL_H * 8;
      scroll8 = owed > ceiling ? (uint16_t)ceiling : (uint16_t)owed;
    }
    shownLines = ringTotal;

    const uint8_t scrollPx = (uint8_t)(scroll8 / 8);

    // While sliding, one extra line is drawn so the top edge does not open
    // up a gap as everything moves down.
    uint16_t want = visible + (scroll8 ? 1 : 0);
    if (want > MAX_LINES) want = MAX_LINES;
    const uint16_t have = ringTotal < want ? ringTotal : want;
    const uint16_t first = ringTotal - have;

    // Bottom-aligned: the newest line always sits on the bottom row and
    // older ones climb out of the top. Growing downward from the top
    // instead makes short phrases hang in mid-air and jump when the panel
    // finally fills.
    // The baseline sits a descender's height off the bottom edge. Pinning it
    // to the last row instead pushed the tails of д, у and р off the panel,
    // which reads as a bottom line cut in half.
    const int16_t bottom = (int16_t)(PANEL_H - 1) + u8g2.getDescent();
    int16_t y = bottom + (int16_t)scrollPx
              - (int16_t)pitch * (int16_t)(have - 1);
    for (uint16_t k = 0; k < have; k++) {
      const uint16_t idx = (first + k) % MAX_LINES;
      drawSpan(lineStart[idx], lineStop[idx], y);
      y += pitch;
    }

    if (scroll8) {
      // A steady creep, plus a gentle proportional catch-up so a burst of
      // text does not take forever to settle.
      uint16_t step =
          (uint16_t)((scrollSpeed * 8UL * AR_REDRAW_INTERVAL_MS) / 1000UL);
      if (step < 1) step = 1;
      // Scaled by the frame interval, so the catch-up per second stays the
      // same whatever the frame rate.
      const uint16_t catchUp =
          (uint16_t)((uint32_t)scroll8 * AR_REDRAW_INTERVAL_MS / (AR_SCROLL_CATCHUP * 33UL));
      if (catchUp > step) step = catchUp;
      scroll8 = scroll8 > step ? scroll8 - step : 0;
    }

    uint16_t mark = ringTotal * 31u + textLen();
    for (uint16_t k = 0; k < have; k++) {
      const uint16_t idx = (first + k) % MAX_LINES;
      mark = mark * 31u + lineStart[idx] * 7u + lineStop[idx];
    }
    if (reportShown && mark != reportedMark) {
      reportedMark = mark;
      // Report only the rows that are actually readable. While scrolling an
      // extra line is drawn, but it is on its way off the panel and listing
      // it would overstate what the eye could see.
      const uint16_t visibleNow = have > visible ? visible : have;
      out.print(F("shown"));
      for (uint16_t k = have - visibleNow; k < have; k++) {
        const uint16_t idx = (first + k) % MAX_LINES;
        loadSpan(lineStart[idx], lineStop[idx]);
        out.print(F(" | "));
        out.print(scratch);
      }
      out.println();
    }
  }

  // Pushing the frame blocks for about 12 ms at 400 kHz, which is long
  // enough to overrun a 64-byte receive buffer. Take whatever has arrived
  // before and after rather than only between frames.
  pumpSerial();
  const unsigned long pushStart = micros();
  u8g2.sendBuffer();
  frameMicros = micros() - pushStart;
  pumpSerial();
  lastDraw = millis();
  // One more frame is owed while the scroll is still settling, and always
  // while the waveform runs.
  dirty = scroll8 > 0 || (blanked && wave);
}

// Standby is dimmed: it is on screen far longer than any subtitle.
static void applyContrast() {
  uint8_t target = contrast;
  if (blanked && target > AR_IDLE_CONTRAST) target = AR_IDLE_CONTRAST;
  u8g2.setContrast(target);
}

static void applyFont() {
  if (fontIndex >= FONT_COUNT) fontIndex = FONT_COUNT - 1;
  u8g2.setFont(FONTS[fontIndex]);
  u8g2.setFontPosBaseline();
}

// Keep only the tail of the transcript, cutting on a character boundary.
//
// remove() shifts in place. substring() would allocate a second buffer as
// large as the text already held, which an Uno cannot spare — the String
// then silently came back empty and the whole transcript vanished.
static void trimTo(uint16_t maxBytes) {
  if (committed.length() <= maxBytes) return;
  uint16_t cut = committed.length() - maxBytes;
  while (cut < committed.length() && isContinuation((uint8_t)committed[cut])) cut++;
  committed.remove(0, cut);
}

static void touch() {
  testPattern = false;
  ruler = false;
  wave = false;
  textDirty = true;
  lastText = millis();
  if (blanked) {
    blanked = false;
    applyContrast();
  }
  dirty = true;
}

// --- Command handling ------------------------------------------------------

static void handleLine(char *line) {
  const char op = line[0];
  char *arg = line + 1;
  while (*arg == ' ') arg++;

  switch (op) {
    case 't':
      if (*arg) {
        // Trim before appending, never after. Growing past the capacity
        // reserved at boot needs a reallocation, and a failed one silently
        // does nothing: the panel would freeze while the host carried on
        // sending. Making room first means the buffer never has to grow.
        const uint16_t add = strlen(arg);
        trimTo(AR_HISTORY_CHARS > add + 1
                   ? (uint16_t)(AR_HISTORY_CHARS - add - 1)
                   : 0);
        if (committed.length()) committed += ' ';
        committed += arg;
      }
      interim = "";
      touch();
      break;

    case 'i':
      interim = arg;
      touch();
      break;

    case 'v':
      reportShown = atoi(arg) != 0;
      reportedMark = 0xFFFF;  // force one report of the current state
      dirty = true;
      break;

    case 'r':
      // Which one is readable depends on how many mirrors the light passes,
      // so all four are on offer rather than only the turn.
      switch (*arg) {
        case '2': u8g2.setDisplayRotation(U8G2_R2); break;
        case 'h': u8g2.setDisplayRotation(U8G2_MIRROR); break;
        case 'v': u8g2.setDisplayRotation(U8G2_MIRROR_VERTICAL); break;
        default:  u8g2.setDisplayRotation(U8G2_R0); break;
      }
      applyFont();      // rotation resets the font state
      textDirty = true;
      dirty = true;
      break;

    case 'w': {
      char *second = strchr(arg, ' ');
      const int x = atoi(arg);
      const int w = second ? atoi(second + 1) : PANEL_W;
      viewX = (uint8_t)(x < 0 ? 0 : (x > PANEL_W - 8 ? PANEL_W - 8 : x));
      viewW = (uint8_t)(w < 8 ? 8 : (viewX + w > PANEL_W ? PANEL_W - viewX : w));
      textDirty = true;  // a narrower window wraps differently
      dirty = true;
      break;
    }

    case 'k': {
      const int v = atoi(arg);
      scrollSpeed = (uint8_t)(v < 1 ? 1 : (v > 120 ? 120 : v));
      break;
    }

    case 'u':
      ruler = true;
      dirty = true;
      break;

    case 'a':
      // Shown only on an idle panel; text turns it off, and it stays off
      // until asked for again.
      wave = atoi(arg) != 0;
      dirty = true;
      break;

    case 'x':
      ruler = false;
      testPattern = true;
      dirty = true;
      break;

    case 'c':
      testPattern = false;
      ruler = false;
      textDirty = true;
      scroll8 = 0;
      shownLines = 0;
      committed = "";
      interim = "";
      blanked = true;
      applyContrast();
      dirty = true;
      break;

    case 's':
      hudClock = arg;
      if (blanked) dirty = true;
      break;

    case 'h': {
      // clock|label|bars — split in place, the buffer is ours.
      char *cut = strchr(arg, '|');
      if (cut) *cut++ = '\0';
      hudClock = arg;
      if (cut) {
        char *cut2 = strchr(cut, '|');
        if (cut2) *cut2++ = '\0';
        hudLabel = cut;
        hudBars = cut2 ? (uint8_t)atoi(cut2) : 0;
        if (hudBars > 3) hudBars = 3;
      }
      if (blanked) dirty = true;
      break;
    }

    case 'b':
      contrast = (uint8_t)atoi(arg);
      applyContrast();
      break;

    case 'f':
      fontIndex = (uint8_t)atoi(arg);
      applyFont();
      textDirty = true;  // a different font wraps differently
      dirty = true;
      break;

    case 'p':
      u8g2.setPowerSave(atoi(arg) ? 1 : 0);
      break;

    case 'd': {
      // What the renderer actually computes. A panel that stays dark while
      // the transcript is clearly present is a geometry problem, and these
      // are the numbers that show it.
      const uint8_t pitch = u8g2.getMaxCharHeight();
      const uint8_t cw = u8g2.getMaxCharWidth();
      uint8_t visible = pitch ? PANEL_H / pitch : 1;
      if (!visible) visible = 1;
      if (visible > MAX_LINES) visible = MAX_LINES;
      out.print(F("dbg charW="));
      out.print(cw);
      out.print(F(" charH="));
      out.print(pitch);
      out.print(F(" ascent="));
      out.print(u8g2.getAscent());
      out.print(F(" descent="));
      out.print(u8g2.getDescent());
      out.print(F(" rows="));
      out.print(visible);
      out.print(F(" wrapped="));
      out.print(ringTotal);
      out.print(F(" topY="));
      const uint16_t have = ringTotal < visible ? ringTotal : visible;
      const int16_t bottom = (int16_t)(PANEL_H - 1) + u8g2.getDescent();
      out.print(have ? bottom - (int16_t)pitch * (int16_t)(have - 1) : -1);
      out.print(F(" line0="));
      if (have) {
        const uint16_t idx = (ringTotal - have) % MAX_LINES;
        uint16_t k = 0;
        for (uint16_t i = lineStart[idx]; i < lineStop[idx] && k < AR_SCRATCH - 1; i++) {
          scratch[k++] = textAt(i);
        }
        scratch[k] = '\0';
        out.println(scratch);
      } else {
        out.println('-');
      }
      break;
    }

    case '?':
      out.print(F("ok panel="));
      out.print(panelMark());
      out.print(F(" font="));
      out.print(fontIndex);
      out.print(F(" speed="));
      out.print(scrollSpeed);
      out.print(F(" contrast="));
      out.print(contrast);
      out.print(F(" blanked="));
      out.print(blanked ? 1 : 0);
      out.print(F(" view="));
      out.print(viewX);
      out.print('+');
      out.print(viewW);
      out.print(F(" rx="));
      out.print((unsigned)AR_RX_CAPACITY);
      out.print(F(" chars="));
      out.print(committed.length() + interim.length());
      out.print(F(" frame="));
      out.print(frameMicros);
#if defined(AR_PANEL_NO_ACK)
      out.print(F(" bus="));
      out.print((int)panel_i2c::initErr);
      out.print('/');
      out.print((int)panel_i2c::lastErr);
      out.print('x');
      out.print(panel_i2c::failures);
#endif
      out.print(F(" ram="));
      out.println(freeRam());
      break;

    default:
      break;  // ignore noise so a stray keystroke cannot wedge us
  }
}

static void feed(LineReader &r, char c) {
  if (c == '\n' || c == '\r') {
    if (r.len) {
      r.buf[r.len] = '\0';
      handleLine(r.buf);
      r.len = 0;
    }
    return;
  }
  if (r.len < AR_RX_BUFFER - 1) {
    r.buf[r.len++] = c;
  } else {
    r.len = 0;  // overlong line, resync on the next newline
  }
}

// Called between and around frame pushes, so both sources are drained while
// the panel is busy, not only once per loop.
static void pumpSerial() {
  while (Serial.available()) feed(usbRx, (char)Serial.read());
#if defined(AR_BLE_NAME)
  char chunk[64];
  size_t n;
  while ((n = ble::read(chunk, sizeof(chunk))) > 0) {
    for (size_t i = 0; i < n; i++) feed(bleRx, chunk[i]);
  }
#endif
}

// --- Arduino entry points --------------------------------------------------

void setup() {
  Serial.begin(AR_BAUD);
#if ARDUINO_USB_CDC_ON_BOOT && ARDUINO_USB_MODE
  // With no cable attached, the C3's USB port would otherwise wait 100 ms on
  // every write for a host that is not there, and on battery that is always.
  Serial.setTxTimeoutMs(0);
#endif

  // U8g2 brings the bus up itself, on the pins it was given. Bringing it up
  // here first and probing a silent panel left the ESP32 core wedged inside
  // u8g2.begin(), so the board never even printed its banner.
  u8g2.begin();

  // Probe afterwards: begin() always reports success, so an unplugged panel
  // would otherwise look identical to a working one.
#if !defined(AR_PANEL_NO_ACK)
  Wire.beginTransmission(AR_I2C_ADDR);
  panelPresent = (Wire.endTransmission() == 0);
#endif

  u8g2.setBusClock(AR_I2C_CLOCK);
  applyFont();
  // Reserve now, before the wrap buffers fragment the heap: a String that
  // never has to grow can never fail to grow.
  committed.reserve(AR_HISTORY_CHARS + 8);
  interim.reserve(AR_RX_BUFFER);
  hudClock = F("--:--");
  hudLabel = F("AR");
  applyContrast();

  blanked = true;
  applyContrast();
  dirty = true;
  render();

  out.print(F("ready panel="));
  out.print(panelMark());
  out.print(F(" rx="));
  out.println((unsigned)AR_RX_CAPACITY);
  if (panelMark() == '0') {
    out.println(F("warn no ACK on I2C, check wiring and address"));
  }

#if defined(AR_BLE_NAME)
  // Last, so the panel is already up and the banner already out if the
  // radio takes its time.
  ble::begin(AR_BLE_NAME);
#endif
}

void loop() {
  pumpSerial();

  if (!testPattern && !ruler && !blanked && millis() - lastText > AR_IDLE_BLANK_MS) {
    blanked = true;
    applyContrast();
    dirty = true;
  }

  // The standby line moves on a timer, so idle still needs the odd redraw.
  if (!testPattern && !ruler && blanked && millis() - lastDraw >= AR_IDLE_REDRAW_MS) dirty = true;

  if (dirty && millis() - lastDraw >= AR_REDRAW_INTERVAL_MS) render();

  // Heartbeat, so a hang shows exactly when it happened and what memory and
  // the render loop were doing at the time.
  if (reportShown && millis() - lastBeat >= 1000) {
    lastBeat = millis();
    out.print(F("hb t="));
    out.print(millis() / 1000);
    out.print(F(" ram="));
    out.print(freeRam());
    out.print(F(" chars="));
    out.print(committed.length() + interim.length());
    out.print(F(" lines="));
    out.print(ringTotal);
    out.print(F(" scroll="));
    out.println(scroll8);
  }
}
