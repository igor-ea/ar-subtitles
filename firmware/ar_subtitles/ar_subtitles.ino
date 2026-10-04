// ---------------------------------------------------------------------------
// AR Subtitles — SSD1306 128x32 subtitle renderer
//
// Listens on the USB serial port for newline-framed commands and renders
// word-wrapped Cyrillic text on the OLED that feeds the birdbath optics.
//
//   t <text>   append finalized text, drop any interim
//   i <text>   replace the interim (in-progress) tail
//   c          clear and blank the panel
//   b <0-255>  panel contrast
//   f <0-4>    font index, see config.h
//   s <text>   standby line, shown when no subtitles are active
//   p <0|1>    power save off / on
//   ?          print status back over serial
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
#include "config.h"

#if defined(AR_I2C_SDA) && defined(AR_I2C_SCL)
U8G2_SSD1306_128X32_UNIVISION_F_HW_I2C u8g2(U8G2_R0, U8X8_PIN_NONE, AR_I2C_SCL, AR_I2C_SDA);
#else
U8G2_SSD1306_128X32_UNIVISION_F_HW_I2C u8g2(U8G2_R0, U8X8_PIN_NONE);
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

static const uint8_t PANEL_W = 128;
static const uint8_t PANEL_H = 32;
static const uint8_t MAX_LINES = 5;  // 4x6 is the smallest font: 32/6 rows

// Wrapped output. A ring, because only the last few lines are ever drawn.
static String ring[MAX_LINES];
static uint16_t ringTotal = 0;

static String committed;  // finalized transcript tail
static String interim;    // in-flight words, replaced as they firm up
static String standby;    // what to show when idle; the host pushes the clock

static char rx[AR_RX_BUFFER];
static uint16_t rxLen = 0;

static bool panelPresent = false;
static uint8_t fontIndex = AR_DEFAULT_FONT;
static uint8_t contrast = 255;
static bool blanked = true;
static bool dirty = true;
static unsigned long lastText = 0;
static unsigned long lastDraw = 0;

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

static void ringPush(const String &s) {
  ring[ringTotal % MAX_LINES] = s;
  ringTotal++;
}

// Greedy word wrap measured in real glyph widths for the active font.
static void wrapText(const String &text, uint8_t maxW) {
  ringTotal = 0;
  String line;
  uint16_t i = 0;
  const uint16_t n = text.length();

  while (i < n) {
    while (i < n && text[i] == ' ') i++;
    if (i >= n) break;

    const uint16_t start = i;
    while (i < n && text[i] != ' ') i += utf8Len((uint8_t)text[i]);
    if (i > n) i = n;
    String word = text.substring(start, i);

    String cand = line.length() ? line + ' ' + word : word;
    if (u8g2.getUTF8Width(cand.c_str()) <= maxW) {
      line = cand;
      continue;
    }

    if (line.length()) ringPush(line);

    // A single word longer than the panel: hard-split it, but only ever on
    // a character boundary.
    while (u8g2.getUTF8Width(word.c_str()) > maxW) {
      String part;
      uint16_t j = 0;
      while (j < word.length()) {
        const uint8_t l = utf8Len((uint8_t)word[j]);
        String next = part + word.substring(j, j + l);
        if (u8g2.getUTF8Width(next.c_str()) > maxW) break;
        part = next;
        j += l;
      }
      if (!part.length()) break;  // font cannot fit even one glyph
      ringPush(part);
      word = word.substring(j);
    }
    line = word;
  }

  if (line.length()) ringPush(line);
}

// --- Rendering -------------------------------------------------------------

static void render() {
  u8g2.clearBuffer();

  if (blanked) {
    // Hop between corners so no run of pixels carries the standby line for
    // hours on end.
    if (standby.length()) {
      const uint8_t slot = (millis() / AR_IDLE_SHIFT_MS) & 0x03;
      const int16_t w = u8g2.getUTF8Width(standby.c_str());
      const int16_t x = (slot & 1) ? (PANEL_W - w - 1) : 1;
      const int16_t y = (slot & 2) ? (PANEL_H - 1) : u8g2.getAscent();
      u8g2.drawUTF8(x, y, standby.c_str());
    }
  } else {
    String full = committed;
    if (interim.length()) {
      if (full.length()) full += ' ';
      full += interim;
    }
    wrapText(full, PANEL_W);

    const uint8_t pitch = u8g2.getMaxCharHeight();
    uint8_t visible = pitch ? PANEL_H / pitch : 1;
    if (!visible) visible = 1;
    if (visible > MAX_LINES) visible = MAX_LINES;

    const uint16_t have = ringTotal < visible ? ringTotal : visible;
    const uint16_t first = ringTotal - have;

    // Bottom-aligned: the newest line always sits on the bottom row and
    // older ones climb out of the top. Growing downward from the top
    // instead makes short phrases hang in mid-air and jump when the panel
    // finally fills.
    int16_t y = (int16_t)(PANEL_H - 1) - (int16_t)pitch * (int16_t)(have - 1);
    for (uint16_t k = 0; k < have; k++) {
      u8g2.drawUTF8(0, y, ring[(first + k) % MAX_LINES].c_str());
      y += pitch;
    }
  }

  u8g2.sendBuffer();
  lastDraw = millis();
  dirty = false;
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
static void trimHistory() {
  if (committed.length() <= AR_HISTORY_CHARS) return;
  uint16_t cut = committed.length() - AR_HISTORY_CHARS;
  while (cut < committed.length() && isContinuation((uint8_t)committed[cut])) cut++;
  committed.remove(0, cut);
}

static void touch() {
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
        if (committed.length()) committed += ' ';
        committed += arg;
        trimHistory();
      }
      interim = "";
      touch();
      break;

    case 'i':
      interim = arg;
      touch();
      break;

    case 'c':
      committed = "";
      interim = "";
      blanked = true;
      applyContrast();
      dirty = true;
      break;

    case 's':
      standby = arg;
      if (blanked) dirty = true;
      break;

    case 'b':
      contrast = (uint8_t)atoi(arg);
      applyContrast();
      break;

    case 'f':
      fontIndex = (uint8_t)atoi(arg);
      applyFont();
      dirty = true;
      break;

    case 'p':
      u8g2.setPowerSave(atoi(arg) ? 1 : 0);
      break;

    case '?':
      Serial.print(F("ok panel="));
      Serial.print(panelPresent ? 1 : 0);
      Serial.print(F(" font="));
      Serial.print(fontIndex);
      Serial.print(F(" contrast="));
      Serial.print(contrast);
      Serial.print(F(" blanked="));
      Serial.print(blanked ? 1 : 0);
      Serial.print(F(" rx="));
      Serial.print((unsigned)AR_RX_CAPACITY);
      Serial.print(F(" chars="));
      Serial.print(committed.length() + interim.length());
      Serial.print(F(" ram="));
      Serial.println(freeRam());
      break;

    default:
      break;  // ignore noise so a stray keystroke cannot wedge us
  }
}

static void pumpSerial() {
  while (Serial.available()) {
    const char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (rxLen) {
        rx[rxLen] = '\0';
        handleLine(rx);
        rxLen = 0;
      }
      continue;
    }
    if (rxLen < AR_RX_BUFFER - 1) {
      rx[rxLen++] = c;
    } else {
      rxLen = 0;  // overlong line, resync on the next newline
    }
  }
}

// --- Arduino entry points --------------------------------------------------

void setup() {
  Serial.begin(AR_BAUD);

  // Probe the bus before handing it to U8g2: begin() always reports success,
  // so an unplugged panel would otherwise look identical to a working one.
#if defined(AR_I2C_SDA) && defined(AR_I2C_SCL)
  Wire.begin(AR_I2C_SDA, AR_I2C_SCL);
#else
  Wire.begin();
#endif
  Wire.beginTransmission(AR_I2C_ADDR);
  panelPresent = (Wire.endTransmission() == 0);

  u8g2.begin();
  u8g2.setBusClock(400000);
  applyFont();
  // Reserve now, before the wrap buffers fragment the heap: a String that
  // never has to grow can never fail to grow.
  committed.reserve(AR_HISTORY_CHARS + 8);
  standby = F("AR");
  applyContrast();

  committed = F("AR субтитры готовы");
  touch();
  render();

  Serial.print(F("ready panel="));
  Serial.print(panelPresent ? 1 : 0);
  Serial.print(F(" rx="));
  Serial.println((unsigned)AR_RX_CAPACITY);
  if (!panelPresent) {
    Serial.println(F("warn no ACK on I2C, check wiring and address"));
  }
}

void loop() {
  pumpSerial();

  if (!blanked && millis() - lastText > AR_IDLE_BLANK_MS) {
    blanked = true;
    applyContrast();
    dirty = true;
  }

  // The standby line moves on a timer, so idle still needs the odd redraw.
  if (blanked && millis() - lastDraw >= AR_IDLE_REDRAW_MS) dirty = true;

  if (dirty && millis() - lastDraw >= AR_REDRAW_INTERVAL_MS) render();
}
