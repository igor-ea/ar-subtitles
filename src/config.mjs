import "dotenv/config";

const str = (k, d = "") => (process.env[k] ?? d).trim();
const num = (k, d) => {
  const v = Number.parseInt(str(k), 10);
  return Number.isFinite(v) ? v : d;
};
const bool = (k, d) => {
  const v = str(k).toLowerCase();
  if (!v) return d;
  return v === "1" || v === "true" || v === "yes" || v === "on";
};

export const config = {
  stt: {
    apiKey: str("DEEPGRAM_API_KEY"),
    model: str("STT_MODEL", "nova-3"),
    language: str("STT_LANGUAGE", "multi"),
    // Deepgram closes a segment on a pause, so continuous speech produces
    // nothing until the speaker stops. Past this long mid-utterance, ask it
    // to close the segment anyway. 0 disables.
    forceFinalMs: num("STT_FORCE_FINAL_MS", 4000),
  },
  translate: {
    // "api" talks to the Anthropic API; "claude-code" drives the local CLI
    // and bills against the Claude Code subscription instead of a key;
    // "off" skips translation and shows the recognised speech as spoken.
    backend: str("TRANSLATE_BACKEND", "claude-code"),
    claudeCodeModel: str("CLAUDE_CODE_MODEL", "opus"),
    // Local Ollama: no network hop, no bill. TranslateGemma is built for
    // translation rather than general chat.
    ollamaUrl: str("OLLAMA_URL", "http://127.0.0.1:11434"),
    ollamaModel: str("OLLAMA_MODEL", "translategemma:4b"),
    claudeCodeEffort: str("CLAUDE_CODE_EFFORT", "low"),
    apiKey: str("ANTHROPIC_API_KEY"),
    // Only needed for an organization-level key. A workspace-scoped key
    // carries the workspace itself and needs nothing here.
    workspaceId: str("ANTHROPIC_WORKSPACE_ID"),
    model: str("TRANSLATE_MODEL", "claude-haiku-4-5"),
    target: str("TARGET_LANGUAGE", "русский"),
    interim: bool("TRANSLATE_INTERIM", false),
    interimThrottleMs: num("INTERIM_THROTTLE_MS", 900),
  },
  showSourceInterim: bool("SHOW_SOURCE_INTERIM", false),
  audio: {
    device: str("AUDIO_DEVICE", "default"),
    rate: 16000,
  },
  serial: {
    port: str("SERIAL_PORT") || null,
    baud: num("SERIAL_BAUD", 115200),
  },
  display: {
    // Characters per second released to the panel. Recognition settles whole
    // sentences at once and they scroll past unread, so text is metered out
    // instead. Subtitle guidance is roughly 15-20. Set 0 to send everything
    // the moment it arrives.
    cps: num("DISPLAY_CPS", 16),
    minLineMs: num("DISPLAY_MIN_LINE_MS", 900),
    lagChars: num("DISPLAY_LAG_CHARS", 200),
    // Low on purpose: catching up hard is what makes a delayed burst flick
    // past unread.
    maxCatchUp: Number(str("DISPLAY_CATCH_UP", "1.6")) || 1.6,
    maxBacklog: num("DISPLAY_MAX_BACKLOG", 600),
  },
  panel: {
    // Columns the optics actually deliver, measured with `--ruler`. The
    // firmware crops to the same window; this keeps the terminal mirror
    // honest about what the eye sees.
    cols: num("PANEL_COLS", 12),
    font: num("PANEL_FONT", 1),
    contrast: num("PANEL_CONTRAST", 255),
  },
};

// Target-language code for the "already in the target language, skip the
// translator" shortcut. Only the languages Deepgram actually reports.
export const TARGET_CODE = { русский: "ru", английский: "en", italiano: "it" }[
  config.translate.target.toLowerCase()
] ?? null;
