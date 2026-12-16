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

// Max redraw rate. On the Uno a frame costs about 12 ms of blocked I2C, so
// 33 ms keeps it free two thirds of the time to actually read its serial
// port. The ESP32 takes commands on another task and pushes its smaller
// frame faster, so it runs at 60: at 30 a scroll of 24 px/s moves 0.8 px a
// frame, which the eye reads as stepping rather than gliding.
#if defined(ESP32)
  #define AR_REDRAW_INTERVAL_MS 16UL
#else
  #define AR_REDRAW_INTERVAL_MS 33UL
#endif

// Scrolling speed in pixels per second. Text creeps upward continuously
// like a teleprompter rather than jumping a line at a time: at 12 px/s an
// 8-pixel line takes about two thirds of a second to travel its own height,
// which read as too slow on the C3 panel; 24 halves that.
// Lower is calmer, higher is more urgent. This is the boot value; `k`
// changes it at runtime.
#define AR_SCROLL_SPEED 24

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
// Cyrillic U8g2 fonts, smallest to largest. On a 128x32 panel / 72x40:
//   u8g2_font_4x6_t_cyrillic    32 x 5 lines / 18 x 6  (tiny)
//   u8g2_font_5x8_t_cyrillic    25 x 4 lines / 14 x 5  <- default
//   u8g2_font_6x12_t_cyrillic   21 x 2 lines / 12 x 3
//   u8g2_font_6x13_t_cyrillic   21 x 2 lines / 12 x 3
//   u8g2_font_7x13_t_cyrillic   18 x 2 lines / 10 x 3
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

// --- Board profile -------------------------------------------------------
// Picked by the chip being compiled for, so one sketch serves both builds
// and flashing the wrong profile onto a board cannot happen.
//
// ESP32-C3 Mini with a 0.42" panel soldered on: an SSD1306 driving 72x40
// pixels, a window in the middle of the controller's 128x64 memory that
// U8g2's "ER" setup already knows the offset of. The panel is wired to
// GPIO5/6 on the board itself, not to the C3's usual 8/9.
//
// That panel is bare glass, and the controller's acknowledge output is not
// wired back to the bus: it takes every byte and never says so. The ESP32
// I2C driver gives up at the first missing ACK, so nothing past the address
// ever reached it and the panel stayed dark on two boards whose factory demo
// drew fine. Bit-banged I2C does not wait for an ACK, so that is what this
// board uses, and there is no point probing for one.
//
// Everything else is the Uno on USB with the 0.91" 128x32 module.
#if defined(CONFIG_IDF_TARGET_ESP32C3)
  #define AR_PANEL_72X40
  #define AR_PANEL_NO_ACK
  // Checked by eye at 100 and 400 kHz; both draw. 400 pushes a frame in
  // 12 ms against 42, which is what lets the scroll run at 60 frames.
  #define AR_PANEL_BUS_HZ 400000
  #define AR_I2C_SDA 5
  #define AR_I2C_SCL 6
#endif

#if defined(AR_PANEL_72X40)
  #define AR_PANEL_W 72
  #define AR_PANEL_H 40
#else
  #define AR_PANEL_W 128
  #define AR_PANEL_H 32
#endif

// Usable window inside the panel, in pixels: where the optics actually let
// the eye see. Measured with the ruler (`u`), not guessed — on the 128x32
// build only columns A..L reach the eye, which is 60 px near the left edge.
// The 72x40 panel is barely wider than that window and has not been through
// the optics yet, so it starts with all of it. Command `w <x> <width>` moves
// it at runtime, so realigning the optics does not mean reflashing.
#if defined(AR_PANEL_72X40)
  #define AR_VIEW_X 0
  #define AR_VIEW_W AR_PANEL_W
#else
  #define AR_VIEW_X 10
  #define AR_VIEW_W 60
#endif

// Which way the image is drawn. In the Z-fold the mirrors flip it, and two
// mirrors flip it once more each, so which of these comes out readable is
// found by looking rather than by reasoning: U8G2_R0 upright, U8G2_R2
// turned 180 degrees, U8G2_MIRROR left-right, U8G2_MIRROR_VERTICAL
// top-bottom. Command `r` tries them at runtime while you look through the
// optics, which beats reflashing to find out.
#if defined(AR_PANEL_72X40)
  #define AR_ROTATION U8G2_R2   // chosen by eye on the C3 board
#else
  #define AR_ROTATION U8G2_MIRROR_VERTICAL
#endif

// Bluetooth LE: the same commands from a phone instead of the USB cable.
// The name is what shows up when the phone scans. Every ESP32 has the radio;
// the Uno has none, so it stays on USB alone.
#if defined(ESP32)
  #define AR_BLE_NAME "AR-Glasses"
#endif

// Panel controller. Modules sold as "0.91 inch 128x32" carry an SSD1306, an
// SSD1315 or an SSD1316. The first two usually accept the SSD1306 init;
// if the panel stays dark or garbled, switch this on — SSD1316 is the
// 128x32 sibling of the SSD1315 and U8g2 has no 128x32 SSD1315 setup.
// #define AR_PANEL_SSD1316

// --- I2C pins ------------------------------------------------------------
// Left undefined, U8g2 uses the board's default Wire pins:
//   Uno/Nano A4=SDA A5=SCL | ESP32 21/22 | ESP32-S3 varies by board.
// The C3 profile above sets its own.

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
