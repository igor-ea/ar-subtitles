import { config } from "./config.mjs";
import { Glasses, NullGlasses } from "./glasses.mjs";
import { createTranslator, describeTranslator, checkTranslator } from "./translator.mjs";
import { Screen } from "./preview.mjs";

// Bring-up tool: push text at the panel without involving the microphone or
// Deepgram. Checks wiring, Cyrillic glyphs, wrapping and the font choice,
// and with --translate it exercises the Claude path on its own.

const DEMO = [
  "Привет! Это тест субтитров.",
  "Короткая строка.",
  "Длинная фраза, которая заведомо не влезает в одну строку и должна аккуратно перенестись по словам без разрыва букв.",
  "Числа и имена: 42, Palermo, Wi-Fi, ESP32-S3.",
  "Непереносимоедлинноесловобезпробеловкотороепридётсярезатьжёстко",
];

const argv = process.argv.slice(2);
const flags = new Set();
const words = [];
let fontArg = null;

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--font") fontArg = Number.parseInt(argv[++i], 10);
  else if (a.startsWith("--")) flags.add(a);
  else words.push(a);
}

if (
  flags.has("--help") ||
  (!words.length &&
    !flags.has("--demo") &&
    !flags.has("--pattern") &&
    !flags.has("--ruler") &&
    !flags.has("--view") &&
    !flags.has("--wave") &&
    !flags.has("--rotate"))
) {
  console.log(`Push text to the glasses panel.

  npm run say -- "Привет, мир"
  npm run say -- --demo               canned wrapping / glyph test
  npm run say -- --translate "ciao, come stai?"
  npm run say -- --font 2 "текст"
  npm run say -- --ruler             линейка: какие колонки видно через оптику
  npm run say -- --view 0 60         обрезать вывод под видимое окно, в пикселях
  npm run say -- --wave              осциллограмма на простаивающем экране
  npm run say -- --rotate 2          повернуть на 180°; h, v отразить; 0 вернуть
  npm run say -- --pattern            panel test pattern: frame, corners, text
  npm run say -- --no-serial --demo   terminal preview only`);
  process.exit(0);
}

const font = Number.isFinite(fontArg) ? fontArg : config.panel.font;
const phrases = flags.has("--demo") ? DEMO : [words.join(" ")];

const screen = new Screen({ font });

let glasses;
if (flags.has("--no-serial")) {
  glasses = new NullGlasses();
  screen.log("serial disabled — terminal preview only");
} else {
  glasses = new Glasses({ port: config.serial.port, baud: config.serial.baud });
  try {
    screen.log(`glasses on ${glasses.open()}`);
  } catch (err) {
    screen.log(err.message);
    screen.log("continuing with the terminal preview only");
    glasses = new NullGlasses();
  }
}

glasses.on?.("line", (line) => screen.log(`board: ${line}`));

if (!(await glasses.waitForReady())) {
  screen.log("board did not answer — carrying on, the panel keeps its settings");
}

if (flags.has("--wave")) {
  glasses.animate(words[0] !== "0");
  await glasses.flush();
  screen.log(words[0] === "0" ? "осциллограмма выключена" : "осциллограмма бежит, любой текст её погасит");
  screen.finish();
  glasses.close();
  process.exit(0);
}

if (flags.has("--view")) {
  const x = Number.parseInt(words[0] ?? "0", 10);
  const w = Number.parseInt(words[1] ?? "128", 10);
  glasses.view(x, w);
  await glasses.flush();
  screen.log(`окно: ${x}..${x + w} px, то есть ${Math.floor(w / 5)} колонок шрифтом 5×8`);
  screen.finish();
  glasses.close();
  process.exit(0);
}

if (flags.has("--ruler")) {
  // Columns labelled in text units, so the answer converts straight into a
  // usable width rather than into a pixel count nobody can act on.
  glasses.ruler();
  await glasses.flush();
  screen.log("линейка на панели: прочти первую и последнюю видимую букву");
  screen.log("сверху и снизу — одни и те же колонки, A..Y слева направо");
  screen.finish();
  glasses.close();
  process.exit(0);
}

if (flags.has("--rotate")) {
  const mode = words[0] ?? "2";
  glasses.rotate(mode);
  await glasses.flush();
  screen.log(
    {
      2: "повернул на 180°",
      h: "отразил слева направо",
      v: "отразил сверху вниз",
    }[mode] ?? "вернул обычную ориентацию",
  );
  screen.finish();
  glasses.close();
  process.exit(0);
}

if (flags.has("--pattern")) {
  // Judge the panel on its own: wiring, geometry and contrast, no pipeline.
  glasses.testPattern();
  glasses.diagnose();
  await glasses.flush();
  await sleep(1500);
  screen.log("test pattern held — a clean frame with four corner blocks is correct");
  screen.finish();
  glasses.close();
  process.exit(0);
}

glasses.setFont(font);
glasses.setContrast(config.panel.contrast);
glasses.standby(
  new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }),
);
glasses.clear();

let translator = null;
if (flags.has("--translate")) {
  const problem = checkTranslator();
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  translator = createTranslator();
  translator.on?.("stderr", (text) => screen.log(`claude: ${text}`));
  if (translator.start) {
    try {
      await translator.start();
      screen.log(`translator: ${describeTranslator()}`);
    } catch (err) {
      console.error(`translator failed to start: ${err.message}`);
      process.exit(1);
    }
  }
}

let committed = "";

for (const phrase of phrases) {
  if (!phrase) continue;

  let out = phrase;
  if (translator) {
    try {
      const result = await translator.translate(phrase, { remember: true });
      out = result.text || phrase;
      screen.log(`${phrase}\n→ ${out}`);
    } catch (err) {
      screen.log(`translate: ${err.message}`);
    }
  }

  committed = committed ? `${committed} ${out}` : out;
  screen.setText({ committed });
  glasses.final(out);

  if (phrases.length > 1) await sleep(2500);
}

screen.setStatus("done — the panel blanks itself after a few idle seconds");
screen.render();
screen.finish();
await glasses.flush();
glasses.close();
await translator?.close?.();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
