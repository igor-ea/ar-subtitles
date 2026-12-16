# AR Glasses — live subtitles

Live translated subtitles on a DIY birdbath AR display: speech in one
language, read in another, in front of your eye. Both languages are
settings — the author's is Italian and English into Russian, which is why
the examples below use them. Google Glass style: a small SSD1306 OLED, a Z-fold mirror path, a 45 mm lens
and a beam-splitter cube in front of one eye.

This repository is the software half: the firmware, a desktop host and an
Android app. The optics and the parts list are kept in private notes.

## Current stage

Two ways to drive the glasses, both speaking the same line protocol.

**From a phone, over Bluetooth.** The Android app in `app/` runs the whole
pipeline in a foreground service, so it keeps going with the phone in a
pocket:

```
phone microphone ─► Deepgram ─► Claude / Google / on-device Google ─► BLE ─► ESP32-C3 ─► 72×40 OLED
```

**From a PC, over USB.** The original prototype in `src/`, still the place
to measure and tune timing against recorded audio:

```
PC microphone ─► Deepgram (speech to text) ─► Claude (→ Russian) ─► USB serial ─► Arduino/ESP32 ─► SSD1306
```

The on-glasses microphone and the battery are later steps.

## Languages

Nothing here is tied to one pair.

- **Spoken language:** `STT_LANGUAGE` on the desktop, «Язык речи» in the
  app. `multi` lets Deepgram's nova-3 follow a conversation that switches
  between the major languages it supports; for anything else, give one
  language code (`de`, `es`, …).
- **Reading language:** `TARGET_LANGUAGE` on the desktop, «Переводить на» in
  the app. Claude takes a language name in any language; the two Google
  backends want a code (`ru`, `en`, `de`, …), and the on-device one fetches a
  model for each pair the first time it meets it.
- **What the panel can draw:** the firmware ships U8g2's Latin + Cyrillic
  fonts, so translations into those scripts display; Greek, Arabic or CJK
  would need other fonts, and an Uno has no flash to spare for them.

## Layout

| Path | What |
|---|---|
| `src/main.mjs` | the pipeline: mic → STT → translation → panel |
| `src/stt.mjs` | Deepgram streaming client, reconnects on its own |
| `src/translate.mjs` | Claude Haiku translator with rolling context |
| `src/glasses.mjs` | serial writer, the line protocol, port auto-detect |
| `src/preview.mjs` | 128×32 panel mirrored in the terminal |
| `src/say.mjs` | push text to the panel without the microphone |
| `firmware/ar_subtitles/` | the Arduino sketch: word-wrapped Cyrillic on the OLED |
| `firmware/ar_subtitles/ble_link.h` | the line protocol over Bluetooth LE (Nordic UART Service) |
| `firmware/ar_subtitles/panel_i2c.h` | hardware I²C that does not wait for an ACK, for the C3 board's panel |
| `app/` | the Android app: the same pipeline on a phone, talking BLE |

## Setup

### 1. Host

```bash
npm install
cp .env.example .env
$EDITOR .env          # DEEPGRAM_API_KEY
```

Speech recognition needs a Deepgram key from
[console.deepgram.com](https://console.deepgram.com); the free tier covers
roughly 45 minutes a month, which is enough to get this working.

Translation needs no key by default — it drives the local Claude Code CLI.
See the next section to switch it to the API.

Try the display logic before touching any hardware or spending anything:

```bash
npm run say -- --no-serial --demo
```

That draws the real panel geometry in the terminal — glyphs, word wrap,
hard-split of an unbreakable word, and the four-line scroll.

### 2. Wire the OLED

The SSD1306 module is I²C, address 0x3C, and runs happily on 3.3 V.

| OLED | Arduino Uno/Nano | ESP32 dev board | ESP32-S3 Mini |
|---|---|---|---|
| VCC | 3.3V | 3.3V | 3.3V |
| GND | GND | GND | GND |
| SCL | A5 | 22 | set `AR_I2C_SCL` |
| SDA | A4 | 21 | set `AR_I2C_SDA` |

S3 boards vary by vendor, so its pins are left to `firmware/ar_subtitles/config.h`
(the commented-out defines near the bottom; 8/9 is the common pair).

**Or skip the wiring:** the ESP32-C3 dev boards sold with a 0.42" OLED
already on them (72×40, panel on GPIO5/6) are picked up automatically — the
sketch selects that profile when it is compiled for the C3. Their panel is
bare glass with its acknowledge line unwired, so it never ACKs: the Arduino
`Wire` driver gives up on it at the first byte and the screen stays dark.
`panel_i2c.h` drives it on the hardware bus with ACK checking off, which is
also thirteen times faster than bit-banging and lets the scroll run at 60
frames a second.

### 3. Flash

```bash
npm run flash
```

The script finds the port and tells the boards apart by their USB name: an
Espressif device is built as `esp32:esp32:esp32c3:CDCOnBoot=cdc`, anything
else as `arduino:avr:uno`. Set `FQBN` to override. The sketch needs the
`U8g2` library, which carries the Cyrillic bitmap fonts:

```bash
arduino-cli lib install U8g2
```

On boot the panel shows the idle screen: a big `--:--` clock with signal
bars and an `AR` label. If that renders, the font, the bus and the address
are all correct.

### 4. Run

```bash
npm run ports                      # find the board
npm run say -- --demo              # same test, now on the real panel
npm start                          # live subtitles
```

## Phone app

`app/` is a Kotlin Android app (min Android 8, built against 15). It looks
for glasses advertising the Nordic UART Service, remembers them, and
reconnects on its own.

| Mode | What it does |
|---|---|
| Перевод | speech → translation → glasses |
| Субтитры | speech as recognised, no translation |
| Суфлёр | a pasted script, metered out at reading pace |
| Экран очков | font, brightness, scroll speed, text pace, maximum lag, orientation |

Translation is a choice of three: **Claude** through the Anthropic API (best
on idiom, needs API credit — a Claude.ai subscription does not cover the
API), **Google Cloud Translation** (needs a key), or **Google on-device**
through ML Kit (free, offline, weaker). The phone cannot run the Claude Code
CLI or Ollama, so those desktop backends stay on the PC.

Build and install with the Android SDK and a phone on USB debugging:

```bash
cd app
./gradlew :phone:installDebug
```

Keys are read from the repo's `.env` at build time as defaults
(`DEEPGRAM_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_TRANSLATE_API_KEY`), so
they end up inside the APK — keep a built APK to yourself. Each can be
changed in the app's settings.

Live speech arrives faster than a 14-column panel can be read. Rather than
fall ever further behind, the app drops the oldest queued words once the
panel would lag the speaker by more than a set time (6 s by default).

## Commands

```
npm start                          mic → Deepgram → Claude → glasses
npm start -- --no-serial           pipeline without a board attached
npm start -- --font 0              panel font 0..4
npm start -- --device plughw:1,0   pick an ALSA capture device
npm run say -- "Привет, мир"       push one phrase to the panel
npm run say -- --translate "ciao"  test the Claude path alone, no microphone
npm run ports                      list serial ports
```

## Translation backends

`TRANSLATE_BACKEND` chooses how Claude is reached.

**`claude-code`** (default) drives the `claude` CLI already installed on this
machine, billed against the Claude Code subscription. No API key, which is
the point: it works when the API account has no credit. One long-lived
`claude -p` process serves every phrase over the streaming JSON protocol,
because spawning a process per phrase costs five to nine seconds against
under two for a warm session. Note that the CLI emits nothing at all until
it receives its first message, not even its init event, so the session is
primed with a throwaway turn at startup.

Measured warm latency per phrase, at `--effort low`:

| `CLAUDE_CODE_MODEL` | Latency | Relative cost |
|---|---|---|
| `opus` (default) | ~1.5 s, steady | highest |
| `haiku` | ~2.5 s | about a tenth of opus |
| `sonnet` | 1.3–12 s, erratic | middle |

Every turn resends Claude Code's own system prompt, so this costs far more
per phrase than the plain API and eats into the subscription's usage
windows. The host prints how much of the window is used on exit, and warns
if a window passes 80%.

**`api`** talks to the Anthropic API with `ANTHROPIC_API_KEY`, on
`claude-haiku-4-5`. Cheaper and quicker per phrase; the right choice once
the account has credit.

**`ollama`** runs a local model. Nothing leaves the machine, nothing is
billed, and there is no network round trip, which is most of what the hosted
backends spend their time on.

```bash
sudo systemctl start ollama
ollama pull translategemma:4b
```

Use a model built for translation. TranslateGemma covers 55 languages
including Italian and Russian. A general chat model of the same size is not
a substitute — `llama3.2:3b`, measured on this machine, rendered "three in
the afternoon" as "тридцать часов после полудня" and left whole English
phrases untranslated, because Russian is not one of its supported languages.

Measured on a GTX 1050: first token about 650 ms, whole answer 1.3 to 2.1
seconds. That is no quicker than the hosted path, because the 4B model wants
6.3 GB and a 4 GB card leaves a third of it on the CPU. Gemma 3 carries a
vision tower that a translator never uses, and capping the context does not
claw that back. What the local path does buy is no quota, no network and no
bill.

Quality is usable but weaker on idiom: "Un secondo, la carne" came back as
"Во-вторых, мясо" when it means "just a second", and one answer gained a
word that was not in the source. Plain sentences were clean.

The model is pinned in memory for thirty minutes at a time. Ollama drops an
idle model after five, and loading this one back takes about fifteen seconds
— mid-conversation that is a dead panel.

**`off`**, or `npm start -- --no-translate`, skips translation entirely and
puts the recognised speech on the panel as spoken. The only delay left is
recognition settling a phrase, which is the way to judge how the rest of the
pipeline actually behaves.

### Why the panel sometimes went quiet for ten seconds

Deepgram closes a transcript segment on a pause. Talk without pausing and
nothing is ever final: the first session log showed eleven and a half
seconds with an empty panel, then 114 characters arriving at once.

So when an utterance has run `STT_FORCE_FINAL_MS` without producing a final,
the host sends Deepgram a `Finalize` control message, which makes the server
close the segment and return what it has. Speech with ordinary pauses never
reaches that timer — in practice finals arrive every two to five seconds on
their own — but a long unbroken sentence no longer blocks the panel until it
ends. `STT_FORCE_FINAL_MS=0` disables it.

### Why translation is a separate step

Deepgram transcribes but does not translate; its multilingual mode
recognises several languages in one stream and writes each down as spoken.
So a second round trip is unavoidable with this stack, and it costs a second
or more per phrase.

The way out is a service that does both in one stream. Azure speech
translation returns interim *translated* results as someone is still
speaking, so there is no second hop at all, and its Live Interpreter mode
identifies the spoken language without being told and handles switching
mid-session — which is the Italian-and-English case exactly. List price is
around $2.50 an hour against roughly a cent an hour for Deepgram plus Haiku.

## Panel protocol

Newline-framed UTF-8 over serial, 115200 8N1, or the same bytes written to
the Nordic UART Service over Bluetooth on an ESP32. Readable enough to drive
from a terminal by hand.

| Command | Effect |
|---|---|
| `t <text>` | append finalized text, drop any interim |
| `i <text>` | replace the in-progress tail |
| `c` | clear and blank |
| `b <0-255>` | panel contrast |
| `f <0-4>` | font index |
| `s <text>` | standby clock only |
| `h <clock>\|<label>\|<bars>` | the whole standby HUD |
| `x` | hold a geometry test pattern |
| `u` | hold a ruler, to read off which columns the optics let through |
| `w <x> <width>` | the window the eye can see, in pixels |
| `r <0\|2\|h\|v>` | upright, turned 180°, mirrored left-right, mirrored top-bottom |
| `k <1-120>` | scroll speed, pixels per second |
| `a <0\|1>` | a running waveform on the idle panel; any text stops it |
| `v <0\|1>` | report every change of what the panel shows |
| `d` | print the layout the renderer computes |
| `p <0\|1>` | power save off / on |
| `?` | print status back |

The firmware word-wraps in real glyph widths and never splits a multi-byte
character. Text is bottom-aligned: a new phrase lands on the bottom row and
older lines climb out of the top, so the panel reads as a feed rather than
redrawing in place. Twenty idle seconds later it drops to the standby
screen, so stale subtitles do not sit in your eye line.

Standby is a small HUD: a big clock across the middle, the translation model
on the right, and a three-step signal bar on the left for the speech
recognition link. The pipeline refreshes it every twenty seconds. Since this
is what the panel displays most of the time, the firmware draws it dim and
drifts the whole group a couple of pixels on a timer to spread OLED wear. If
it reads too faint through the optics, raise `AR_IDLE_CONTRAST` in
`firmware/ar_subtitles/config.h`.

`x` holds a test pattern — a frame at the panel's real edges, a block in
each corner and a line of text — which judges wiring, geometry and contrast
without involving any of the pipeline. `d` reports the metrics the renderer
derives from the active font, for when the panel stays dark but the
transcript is clearly present.

The board also reports its serial receive buffer in the boot banner, and the
host sizes commands to fit. This matters: an Uno buffers 64 bytes and a
redraw blocks its loop for over ten milliseconds, so longer commands used to
be clipped mid-word with no error anywhere.

### Reading pace

Speech recognition does not deliver a steady trickle. After a pause it
settles a whole sentence at once, and the panel holds only a few lines, so
sent straight through the text lands in one frame and scrolls past unread.

Output is queued and released about a line a second, `DISPLAY_CPS`
characters per second, with `DISPLAY_MIN_LINE_MS` as a hard floor on how
briefly a chunk can stand. The first chunk after a quiet spell goes out
immediately, so nothing is added to the latency that matters.
`DISPLAY_CPS=0` turns metering off.

A fixed rate falls steadily further behind a talkative speaker, so the rate
rises with the backlog — but only to `DISPLAY_CATCH_UP`, which is 1.6 and
deliberately low. Catching up hard is exactly what makes a burst delayed by
speech recognition flick past unread; arriving late but legible beats
arriving on time and unreadable. Past `DISPLAY_MAX_BACKLOG` characters the
oldest are dropped instead, being too stale to be worth reading, and the
drop is logged.

New text slides up into place over a few frames rather than snapping a whole
row at a time. `AR_SCROLL_STEP` in the firmware config sets how many pixels
each frame moves: smaller is smoother and slower.

Fonts on a 128×32 panel:

| Index | Font | Columns × rows |
|---|---|---|
| 0 | 4x6 | 32 × 5 |
| 1 | 5x8 | 25 × 4 (default) |
| 2 | 6x12 | 21 × 2 |
| 3 | 6x13 | 21 × 2 |
| 4 | 7x13 | 18 × 2 |

An Uno only has flash for the first two, and only RAM for about 120 bytes of
transcript — roughly two and a half rows of Cyrillic, since each character
is two bytes. Filling all four rows needs an ESP32. The cap is
`AR_HISTORY_CHARS`, and `?` reports free memory as `ram=` so the headroom is
visible; going past what fits makes Arduino `String` appends fail silently
rather than raise anything.

## Cost

Translation runs on `claude-haiku-4-5`. Only finished phrases are translated
by default, which is a few cents an hour of conversation; the host prints the
token count and an estimate on exit.

`TRANSLATE_INTERIM=true` also translates speech as it is being spoken. It cuts
latency noticeably and costs roughly a dollar an hour, because it fires a
request every `INTERIM_THROTTLE_MS` while someone is talking. Off by default.

With it off, `SHOW_SOURCE_INTERIM=true` shows the raw Italian or English while
a phrase is still being spoken, then replaces it with the Russian once the
phrase settles. That part is free.

## Session logs

Every run writes a timestamped record to `logs/`, because by the time
something looks wrong on the panel the words that caused it have scrolled
away. One line per event, elapsed seconds since the run started, so the
shape of the traffic is visible: silences, bursts, how long a translation
took, and what actually reached the panel.

```
+    1.112  final       lang=ru "Привет как дела сегодня в Палермо очень жарко"
+    1.112  queue       +45 chars, backlog 0
+    1.113  release     backlog 20 "Привет как дела сегодня в"
+    1.113  panel      "Привет как дела сегодня в"
+    2.480  release     backlog 0 "Палермо очень жарко"
```

The board reports what it actually draws, so both sides of the link appear
in one timeline and can be compared:

```
+    2.638  release     backlog 71 "Привет как дела сегодня в"
+    2.665  board      "shown | Привет как дела сегодня в"
+    3.790  release     backlog 49 "Палермо очень жарко а"
+    3.824  board      "shown | Привет как дела сегодня в | Палермо очень жарко а"
```

`npm start -- --no-log` turns both off.

## Troubleshooting

**`cannot open /dev/ttyUSB0: EACCES`** — `sudo usermod -aG dialout $USER`,
then log out and back in.

**`N serial devices present, refusing to guess`** — this machine has more
than one microcontroller attached and one of them may well be the 3D printer
board, so nothing is written until `SERIAL_PORT` names the right one.
`npm run ports` lists the candidates; `arduino-cli board list` adds whatever
the USB descriptors reveal. CH340 adapters report no model, so an Uno and a
Nano clone look identical from the host — check the silkscreen.

**Single words flash in and out** — that is speech recognition revising its
interim guesses. `SHOW_SOURCE_INTERIM=false` (the default) shows only
finished phrases, which scroll up cleanly.

**Text appears for a moment and vanishes** — something else has the serial
port open and the two are overwriting each other. Opening the port now
refuses outright and names the other process, so this should announce
itself rather than look like a display fault.

**The panel is blank, garbled, or flickers** — run `npm run say -- --pattern`
first. A clean frame with four corner blocks means wiring and geometry are
right and the problem is upstream. If the pattern itself is wrong, drop
`AR_I2C_CLOCK` in `firmware/ar_subtitles/config.h` to 100000 (jumper wires
are marginal at 400 kHz), and if the module is an SSD1315 or SSD1316 rather
than an SSD1306, uncomment `AR_PANEL_SSD1316` there.

**The mic meter is pinned at full** — capture gain is too high, which hurts
recognition accuracy. Turn it down in `alsamixer` (F4 for capture).

**The mic meter stays empty** — `arecord -L` lists the devices; set
`AUDIO_DEVICE` in `.env` or pass `--device`.

**Nothing on the panel, but the host looks fine** — `i2cdetect -y 1` should
show `3c`. Otherwise it is wiring, or a module strapped to 0x3D.

**`the Anthropic account has no credit`** — add credit under Plans & Billing
in the Console, or leave `TRANSLATE_BACKEND=claude-code`, which needs no
credit. Either way translation failures fall back to putting the recognised
speech on the panel untranslated, so the glasses still run as a live
transcriber.

**`claude: Credit balance is too low` from the `claude-code` backend** —
already handled, but worth knowing why: the CLI prefers an API key over the
claude.ai login whenever it finds one in the environment, and `.env` puts
`ANTHROPIC_API_KEY` there. The child process is spawned without either auth
variable so it falls back to the subscription. If you see this again, check
that nothing exports `ANTHROPIC_API_KEY` into the shell itself.

**`the claude CLI is not on PATH`** — `TRANSLATE_BACKEND=claude-code` shells
out to Claude Code. Install it, or switch to `TRANSLATE_BACKEND=api`.

**`this API key is organization-level`** — either set
`ANTHROPIC_WORKSPACE_ID` in `.env`, or issue a workspace-scoped key.

**Italian is transcribed as nonsense** — `STT_LANGUAGE=multi` needs
`STT_MODEL=nova-3`. For one known language, `nova-2` with `STT_LANGUAGE=it`
is a little more accurate.
