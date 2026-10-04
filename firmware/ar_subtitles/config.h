#pragma once

// ---------------------------------------------------------------------------
// AR Subtitles — display config
// ---------------------------------------------------------------------------

// Serial speed. Must match SERIAL_BAUD in the host app (.env).
#define AR_BAUD 115200

// Idle timeout: drop to the standby screen after this many ms with no new
// text, so stale subtitles do not sit in the eye line.
// Long enough to finish reading the last phrase on screen.
#define AR_IDLE_BLANK_MS 20000UL

// Standby screen. Shows a short line the host keeps fresh (the clock), so
// the display proves it is alive instead of going black.
//
// Two concessions to OLED burn-in, since this is what the panel shows most
// of the time: it is drawn dim, and it hops between the four corners.
// Dim, but the birdbath optics only pass about 43% of the panel to the eye,
// so too low reads as a dead display. Raise toward 255 if it is still faint.
#define AR_IDLE_CONTRAST 120
#define AR_IDLE_SHIFT_MS 20000UL
#define AR_IDLE_REDRAW_MS 2000UL

// Max redraw rate. Low enough to animate the scroll smoothly, high enough
// that a frame always finishes before the next one is due.
#define AR_REDRAW_INTERVAL_MS 25UL

// Smooth scrolling. New text slides up into place instead of snapping a
// whole line at a time. Pixels per frame: smaller is smoother and slower.
#define AR_SCROLL_STEP 2

// How much committed (finalized) text to keep. Only the tail is ever
// visible, so this just needs to cover a few lines of wrap.
#define AR_HISTORY_CHARS 220

// Longest single line accepted from the host, in bytes.
#define AR_RX_BUFFER 512

// --- Font ----------------------------------------------------------------
// Cyrillic U8g2 fonts, smallest to largest. On a 128x32 panel:
//   u8g2_font_4x6_t_cyrillic    32 chars x 5 lines  (tiny)
//   u8g2_font_5x8_t_cyrillic    25 chars x 4 lines  <- default
//   u8g2_font_6x12_t_cyrillic   21 chars x 2 lines
//   u8g2_font_6x13_t_cyrillic   21 chars x 2 lines
//   u8g2_font_7x13_t_cyrillic   18 chars x 2 lines
// Changeable at runtime with the `f` command (0..4).
#define AR_DEFAULT_FONT 1

// I2C address of the panel. 0x3C on every SSD1306 module seen so far;
// a few are strapped to 0x3D.
#define AR_I2C_ADDR 0x3C

// Bus speed. 400 kHz pushes a full frame in about 12 ms, which the scroll
// animation needs; at 100 kHz the same frame takes 46 ms and the loop is
// blocked for all of it. Drop to 100000 only if the panel garbles on long
// jumper wires.
#define AR_I2C_CLOCK 400000

// Panel controller. Modules sold as "0.91 inch 128x32" carry an SSD1306, an
// SSD1315 or an SSD1316. The first two usually accept the SSD1306 init;
// if the panel stays dark or garbled, switch this on — SSD1316 is the
// 128x32 sibling of the SSD1315 and U8g2 has no 128x32 SSD1315 setup.
// #define AR_PANEL_SSD1316

// --- I2C pins ------------------------------------------------------------
// Left undefined, U8g2 uses the board's default Wire pins:
//   Uno/Nano A4=SDA A5=SCL | ESP32 21/22 | ESP32-S3 varies by board.
// Uncomment and set for ESP32-S3 Mini style boards:
// #define AR_I2C_SDA 8
// #define AR_I2C_SCL 9

// --- Small-RAM boards ----------------------------------------------------
// An Uno/Nano has 2 KB of SRAM and the 128x32 frame buffer already takes
// 512 B of it. Shrink the text buffers so String churn cannot exhaust the
// heap mid-sentence.
// Filling all four rows with Cyrillic needs about 200 bytes of history, and
// an Uno cannot reach that: the wrap buffers take the rest of its 2 KB and
// String growth then fails silently. 120 bytes is what fits, which is
// roughly two and a half rows. An ESP32 has no such limit and fills the
// panel. The receive buffer is sized from the 64-byte serial buffer the
// host writes into, so 96 is already generous.
#if defined(__AVR__)
  #undef AR_HISTORY_CHARS
  #define AR_HISTORY_CHARS 120
  #undef AR_RX_BUFFER
  #define AR_RX_BUFFER 96
#endif
