import { config } from "./config.mjs";
import { openMic, openFile, peakLevel } from "./mic.mjs";
import { SpeechToText } from "./stt.mjs";
import {
  createTranslator,
  describeTranslator,
  checkTranslator,
  translatorBadge,
} from "./translator.mjs";
import { Glasses, NullGlasses } from "./glasses.mjs";
import { Screen, fontGeometry } from "./preview.mjs";
import { Pacer } from "./pacer.mjs";
import { SessionLog } from "./session-log.mjs";

// Mirror of what the firmware keeps, so the terminal panel and the real
// panel show the same thing.
const HISTORY_CHARS = 240;

const args = parseArgs(process.argv.slice(2));

// Honour the overrides before anything reads the settings. These exist so
// the timing can be compared across runs without editing .env between them.
if (args.noTranslate) config.translate.backend = "off";
if (args.backend) config.translate.backend = args.backend;
if (Number.isFinite(args.forceFinal)) config.stt.forceFinalMs = args.forceFinal;
if (Number.isFinite(args.cps)) config.display.cps = args.cps;
if (Number.isFinite(args.minLine)) config.display.minLineMs = args.minLine;

if (args.help) {
  usage();
  process.exit(0);
}

if (!config.stt.apiKey) {
  console.error("DEEPGRAM_API_KEY is not set.");
  console.error("Copy .env.example to .env and fill it in.");
  process.exit(1);
}

const translatorProblem = checkTranslator();
if (translatorProblem) {
  console.error(translatorProblem);
  process.exit(1);
}

const font = args.font ?? config.panel.font;
const screen = new Screen({ font });

// Every step gets a timecode. By the time something looks wrong on the
// panel the words that caused it have scrolled away, so the shape of the
// traffic has to be readable afterwards.
const log = new SessionLog({ enabled: !args.noLog });
if (log.error) screen.log(`session log: ${log.error}`);
log.event(
  "start",
  args.audio ?? "",
  `stt=${config.stt.model}/${config.stt.language} font=${font} ` +
    `force_final=${config.stt.forceFinalMs}ms cps=${config.display.cps} ` +
    `min_line=${config.display.minLineMs}ms backend=${config.translate.backend}`,
);

// --- Output: the glasses, or nothing if no board is attached --------------

let glasses;
if (args.noSerial) {
  glasses = new NullGlasses();
  glasses.open();
  screen.log("serial disabled — terminal preview only");
} else {
  glasses = new Glasses({
    port: args.port ?? config.serial.port,
    baud: config.serial.baud,
  });
  try {
    const path = glasses.open();
    screen.log(`glasses on ${path} @ ${config.serial.baud}`);
  } catch (err) {
    screen.log(`${err.message}`);
    screen.log("continuing with the terminal preview only");
    glasses = new NullGlasses();
    glasses.open();
  }
}

glasses.on?.("line", (line) => {
  screen.log(`board: ${line}`);
  log.event("board", line);
});
glasses.on?.("error", (err) => {
  screen.log(`serial: ${err.message}`);
  log.event("serial", err.message);
});

if (!(await glasses.waitForReady())) {
  screen.log("board did not answer — carrying on, the panel keeps its settings");
}

glasses.setFont(font);
glasses.setContrast(config.panel.contrast);
// With a session log running, have the board say what it actually shows so
// the two timelines can be compared.
glasses.verbose(!args.noLog);
glasses.clear();

// --- Standby HUD ---------------------------------------------------------
// A dark panel gives no sign of whether anything is running. Idle shows a
// big clock, the translation model on the right, and a signal bar for the
// speech-recognition link — the only status available once the thing is on
// your face. The firmware dims it and drifts it to spare the OLED.

let sttLive = false;

function pushHud() {
  const clock = new Date().toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
  });
  glasses.hud({
    clock,
    label: hudLabel(),
    bars: sttLive ? 3 : 0,
  });
}

function hudLabel() {
  return translatorBadge();
}

pushHud();
const standbyTimer = setInterval(pushHud, 20000);

// --- Translation ----------------------------------------------------------

const translator = createTranslator();
translator.on?.("stderr", (text) => screen.log(`claude: ${text}`));
translator.on?.("rateLimit", ({ status, utilization }) =>
  screen.log(
    `claude usage: ${Math.round(utilization * 100)}% of the limit window (${status})`,
  ),
);

// The CLI backend holds a child process; pay its startup now rather than on
// the first phrase someone speaks.
if (translator.start) {
  try {
    await translator.start();
    screen.log(`translator ready: ${describeTranslator()}`);
  } catch (err) {
    screen.log(`translator failed to start: ${err.message}`);
    process.exit(1);
  }
}

let committed = "";
let interimInFlight = false;
let lastInterimAt = 0;
let lastInterimSource = "";

// --- Paced output --------------------------------------------------------
// Recognition can settle a whole sentence at once, and the panel only holds
// a few lines, so an unmetered dump scrolls past before it can be read.

const paced = config.display.cps > 0;
const pacer = new Pacer({
  cols: config.panel.cols || fontGeometry(font).cols,
  cps: config.display.cps,
  minLineMs: config.display.minLineMs,
  lagChars: config.display.lagChars,
  maxCatchUp: config.display.maxCatchUp,
  maxBacklog: config.display.maxBacklog,
});

pacer.on("dropped", (chars) => {
  screen.log(`dropped ${chars} characters, too far behind to read`);
  log.event("dropped", "", `${chars} chars`);
});

function show(text) {
  appendCommitted(text);
  glasses.final(text);
  log.event("panel", text);
}

pacer.on("line", (chunk) => {
  log.event("release", chunk, `backlog ${pacer.backlog}`);
  show(chunk);
});

function appendCommitted(text) {
  committed = committed ? `${committed} ${text}` : text;
  const chars = [...committed];
  if (chars.length > HISTORY_CHARS) {
    committed = chars.slice(-HISTORY_CHARS).join("");
  }
  screen.setText({ committed, interim: "" });
}

// --- Speech to text -------------------------------------------------------

const stt = new SpeechToText({
  apiKey: config.stt.apiKey,
  model: config.stt.model,
  language: config.stt.language,
  rate: config.audio.rate,
  forceFinalMs: config.stt.forceFinalMs,
});

stt.on("forceFinal", () =>
  log.event("force", "", `no final for ${config.stt.forceFinalMs}ms, asking Deepgram to close the segment`),
);

stt.on("open", () => {
  log.event("stt", "", "connected");
  sttLive = true;
  pushHud();
  screen.setStatus(
    `listening · ${config.stt.model}/${config.stt.language} → ${describeTranslator()}`,
  );
});

stt.on("close", (code) => {
  log.event("stt", "", `disconnected code=${code}`);
  sttLive = false;
  pushHud();
  screen.setStatus(`stt disconnected (${code}), retrying…`);
});

stt.on("error", (err) => {
  screen.log(`stt: ${err.message}`);
  screen.setStatus("stt error");
});

stt.on("interim", ({ text }) => {
  log.event("interim", text);
  if (config.translate.interim) {
    maybeTranslateInterim(text);
  } else if (
    config.showSourceInterim &&
    text.split(" ").length >= 2 &&
    pacer.idle // live words would fight whatever is still being metered out
  ) {
    // Untranslated, but it costs nothing and proves the mic is live. A
    // single word is withheld: recognition revises those constantly and the
    // panel just flickers.
    screen.setText({ interim: text });
    glasses.interim(text);
  }
});

// Finals are handled one at a time. Two phrases can arrive closer together
// than a translation takes, and showing them out of order reads as nonsense.
let finalQueue = Promise.resolve();

stt.on("final", ({ text, language, forced }) => {
  log.event("final", text, `lang=${language ?? "?"}${forced ? " forced" : ""}`);
  finalQueue = finalQueue.then(() => handleFinal(text, language));
});

async function handleFinal(text, language) {
  const started = Date.now();

  // A backend that streams hands over words as they are generated, so the
  // first of them reaches the panel without waiting for the sentence to
  // finish. Only whole words are forwarded: the pacer splits on spaces and
  // half a word would be released as if it were one.
  let streamed = "";
  let partial = "";
  const onDelta =
    paced && translator.streams
      ? (delta) => {
          partial += delta;
          const cut = partial.lastIndexOf(" ");
          if (cut <= 0) return;
          const ready = partial.slice(0, cut).trim();
          partial = partial.slice(cut + 1);
          if (!ready) return;
          streamed += `${streamed ? " " : ""}${ready}`;
          pacer.push(ready);
          log.event("stream", ready, `${Date.now() - started}ms`);
        }
      : null;

  try {
    const { text: translated, skipped } = await translator.translate(text, {
      language,
      remember: true,
      onDelta,
    });
    log.event(
      skipped ? "skip" : "translate",
      skipped ? "" : translated,
      `${Date.now() - started}ms`,
    );
    const out = translated || (skipped ? text : "");
    if (!out) return;
    if (!paced) {
      show(out);
    } else if (streamed) {
      // Most of it already went out as it was generated; release only the
      // tail that the word boundary held back.
      const tail = partial.trim();
      if (tail) pacer.push(tail);
      log.event("queue", "", `streamed, tail ${[...tail].length} chars`);
    } else {
      pacer.push(out);
      log.event("queue", "", `+${[...out].length} chars, backlog ${pacer.backlog}`);
    }
    screen.log(`${language ?? "??"}: ${text}\n→ ${out}`);
  } catch (err) {
    screen.log(`translate: ${err.message}`);
    log.event("error", err.message, `${Date.now() - started}ms`);
    // Better a line of Italian on the panel than a gap.
    if (paced) pacer.push(text);
    else show(text);
  }
}

/**
 * Translate in-progress speech, rate limited. Each call is a billed request,
 * so only fire when enough time has passed and the words actually moved on.
 */
async function maybeTranslateInterim(text) {
  const now = Date.now();
  if (interimInFlight) return;
  if (now - lastInterimAt < config.translate.interimThrottleMs) return;
  if (text === lastInterimSource) return;
  if (Math.abs(text.length - lastInterimSource.length) < 4) return;

  interimInFlight = true;
  lastInterimAt = now;
  lastInterimSource = text;
  try {
    const { text: translated, stale } = await translator.translate(text);
    if (!stale && translated) {
      screen.setText({ interim: translated });
      glasses.interim(translated);
    }
  } catch (err) {
    screen.log(`translate (interim): ${err.message}`);
  } finally {
    interimInFlight = false;
  }
}

// --- Microphone -----------------------------------------------------------

// A recording replays at its real rate, so recognition behaves as it would
// live and two runs over the same audio are actually comparable.
const mic = args.audio
  ? openFile({ path: args.audio, rate: config.audio.rate })
  : openMic({ device: args.device ?? config.audio.device, rate: config.audio.rate });

if (args.audio) screen.log(`replaying ${args.audio}`);

mic.audio.on("error", (err) => {
  screen.log(err.message);
  log.event("error", err.message);
  shutdown();
});

let levelTick = 0;
mic.audio.on("data", (chunk) => {
  stt.send(chunk);
  // The meter only needs to be eye-accurate, so sample it cheaply.
  if (++levelTick % 4 === 0) {
    screen.setLevel(peakLevel(chunk));
    // Only worth redrawing when the panel can be updated in place.
    if (screen.ansi) screen.render();
  }
});

mic.audio.on("end", () => {
  screen.log(args.audio ? "recording finished" : "microphone stream ended");
  // Let the tail of the pipeline drain before tearing it down.
  if (args.audio) setTimeout(shutdown, 6000);
});

screen.setStatus("connecting…");
stt.connect();

// --- Shutdown -------------------------------------------------------------

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  clearInterval(standbyTimer);
  pacer.stop();
  log.close();
  mic.stop();
  await stt.close();
  await translator.close?.();
  glasses.clear();
  await glasses.flush();   // commands are queued; do not drop them on close
  glasses.close();
  screen.finish();

  const { calls, inputTokens, outputTokens, costUsd } = translator.usage;
  if (calls) {
    let summary =
      `\n${calls} translation${calls === 1 ? "" : "s"} · ` +
      `${inputTokens} in / ${outputTokens} out tokens · ~$${costUsd.toFixed(4)}`;
    if (translator.limits) {
      summary += ` · subscription window ${Math.round(translator.limits.utilization * 100)}% used`;
    }
    console.log(summary);
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// --- CLI ------------------------------------------------------------------

function parseArgs(argv) {
  const out = { noSerial: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-serial") out.noSerial = true;
    else if (a === "--no-translate") out.noTranslate = true;
    else if (a === "--no-log") out.noLog = true;
    else if (a === "--audio") out.audio = argv[++i];
    else if (a === "--backend") out.backend = argv[++i];
    else if (a === "--force-final") out.forceFinal = Number.parseInt(argv[++i], 10);
    else if (a === "--cps") out.cps = Number.parseInt(argv[++i], 10);
    else if (a === "--min-line") out.minLine = Number.parseInt(argv[++i], 10);
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--font") out.font = Number.parseInt(argv[++i], 10);
    else if (a === "--port") out.port = argv[++i];
    else if (a === "--device") out.device = argv[++i];
    else console.error(`unknown argument: ${a}`);
  }
  return out;
}

function usage() {
  console.log(`Live subtitles for the AR glasses.

  npm start                     microphone → Deepgram → Claude → glasses
  npm start -- --no-serial      no board attached, terminal preview only
  npm start -- --no-translate   skip translation, show the speech as spoken
  npm start -- --no-log         do not record the session to logs/

Comparing timing settings, all over the same recording:
  npm run record -- 60                  capture 60s of microphone to a file
  npm start -- --audio rec.raw --force-final 1500
  npm start -- --audio rec.raw --force-final 3000 --cps 20
  npm run analyse                       read back the newest session log

  --backend off|ollama|claude-code|api  translation backend for this run
  --force-final <ms>  how long to wait before closing a segment
  --cps <n>           characters per second released to the panel
  --min-line <ms>     floor on how briefly a chunk can stand
  npm start -- --font 0         panel font index (0..4, see config.h)
  npm start -- --port /dev/ttyUSB0
  npm start -- --device plughw:1,0    ALSA capture device (arecord -L)

  npm run ports                 list serial ports
  npm run say -- "ciao mondo"   push text to the panel without the microphone

Settings live in .env — see .env.example.`);
}
