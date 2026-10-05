#pragma once

// ---------------------------------------------------------------------------
// AR Subtitles — display config
// ---------------------------------------------------------------------------

// Serial speed. Must match SERIAL_BAUD in the host app (.env).
#define AR_BAUD 115200

// Idle timeout: drop to the standby screen after this many ms with no new
// text, so stale subtitles do not sit in the eye line.
// How long the last phrase stays up once talking stops. Long: a pause in a
// conversation should not wipe what was just said.
#define AR_IDLE_BLANK_MS 120000UL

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

// Max redraw rate. A frame costs about 12 ms of blocked I2C, so 33 ms keeps
// the board free two thirds of the time to actually read its serial port.
// Thirty frames a second is more than enough for a scroll this slow.
#define AR_REDRAW_INTERVAL_MS 33UL

// Scrolling speed in pixels per second. Text creeps upward continuously
// like a teleprompter rather than jumping a line at a time: at 12 px/s an
// 8-pixel line takes about two thirds of a second to travel its own height.
// Lower is calmer, higher is more urgent.
#define AR_SCROLL_SPEED 12

// How hard to catch up when several lines arrive at once. The owed distance
// divided by this is added to the step, so a burst moves faster without the
// steady creep becoming a jump. Larger means gentler.
#define AR_SCROLL_CATCHUP 32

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

// Scratch space for one rendered line. The widest font gives 32 columns and
// Cyrillic is two bytes a character, so 72 covers it with room over.
#define AR_SCRATCH 72

// I2C address of the panel. 0x3C on every SSD1306 module seen so far;
// a few are strapped to 0x3D.
#define AR_I2C_ADDR 0x3C

// Bus speed. 400 kHz pushes a full frame in about 12 ms, which the scroll
// animation needs; at 100 kHz the same frame takes 46 ms and the loop is
// blocked for all of it. Drop to 100000 only if the panel garbles on long
// jumper wires.
#define AR_I2C_CLOCK 400000

// Usable window inside the panel, in pixels: where the optics actually let
// the eye see. Measured with the ruler (`u`), not guessed — on this build
// only columns A..L reach the eye, which is 60 px starting at the left
// edge. Command `w <x> <width>` moves it at runtime, so realigning the
// optics does not mean reflashing.
#define AR_VIEW_X 0
#define AR_VIEW_W 60

// Which way up the panel sits. In the Z-fold the mirrors flip the image, and
// the panel itself ends up mounted upside down in the housing, so the
// firmware turns it back. Command `r` changes it at runtime while you are
// looking through the optics, which beats reflashing to find out.
#define AR_ROTATE_180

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
// Four rows of 25 Cyrillic characters is about 200 bytes. That used to be
// out of reach on an Uno because wrapping allocated Strings for every word
// and line; now it allocates nothing, so the transcript buffer is the only
// claim on the heap and it is reserved once at boot. The receive buffer is
// sized from the 64-byte serial buffer the host writes into, so 96 is
// already generous.
#if defined(__AVR__)
  #undef AR_HISTORY_CHARS
  #define AR_HISTORY_CHARS 240
  #undef AR_RX_BUFFER
  #define AR_RX_BUFFER 96
#endif
