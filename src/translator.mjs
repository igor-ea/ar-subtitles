import { config, TARGET_CODE } from "./config.mjs";
import { Translator } from "./translate.mjs";
import { ClaudeCodeTranslator } from "./translate-claude-code.mjs";
import { OllamaTranslator } from "./translate-ollama.mjs";

/**
 * No translation at all: recognised speech goes to the panel as spoken.
 *
 * Translation costs a second or more per phrase, which hides how the rest of
 * the pipeline actually behaves. With this backend the only delay left is
 * speech recognition settling a phrase, so the display can be judged on its
 * own.
 */
class PassthroughTranslator {
  constructor() {
    this.usage = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  }

  async translate(text) {
    return { text, stale: false, skipped: true };
  }
}

/**
 * Picks a translation backend.
 *
 * `api` goes straight to the Anthropic API and is both cheaper and faster
 * per phrase. `claude-code` drives the local CLI instead, which bills
 * against the Claude Code subscription — the way to run this without an API
 * key, at the cost of a second or so of extra latency per phrase.
 */
export function createTranslator() {
  if (isOff()) return new PassthroughTranslator();

  if (config.translate.backend === "ollama") {
    return new OllamaTranslator({
      url: config.translate.ollamaUrl,
      model: config.translate.ollamaModel,
      target: config.translate.target,
      targetCode: TARGET_CODE,
      defaultSource: config.stt.language === "multi" ? "it" : config.stt.language,
    });
  }

  if (config.translate.backend === "claude-code") {
    return new ClaudeCodeTranslator({
      model: config.translate.claudeCodeModel,
      effort: config.translate.claudeCodeEffort,
      target: config.translate.target,
      targetCode: TARGET_CODE,
    });
  }

  return new Translator({
    apiKey: config.translate.apiKey || undefined,
    model: config.translate.model,
    target: config.translate.target,
    targetCode: TARGET_CODE,
    workspaceId: config.translate.workspaceId,
  });
}

/** True when translation is switched off entirely. */
export function isOff() {
  const b = config.translate.backend;
  return b === "off" || b === "none" || b === "";
}

/** Short label for the status line. */
export function describeTranslator() {
  const t = config.translate;
  if (isOff()) return "off — transcription only";
  if (t.backend === "ollama") return `ollama / ${t.ollamaModel} (local)`;
  return t.backend === "claude-code"
    ? `claude code / ${t.claudeCodeModel} (effort ${t.claudeCodeEffort})`
    : t.model;
}

/** Two or three characters for the panel HUD. */
export function translatorBadge() {
  const t = config.translate;
  if (isOff()) return "raw";
  if (t.backend === "ollama") return "local";
  return t.backend === "claude-code" ? t.claudeCodeModel : "api";
}

/** What the backend still needs before it can run. */
export function checkTranslator() {
  if (isOff()) return null;
  if (config.translate.backend === "ollama") return null;
  if (config.translate.backend === "claude-code") return null;
  if (config.translate.apiKey || process.env.ANTHROPIC_AUTH_TOKEN) return null;
  return (
    "ANTHROPIC_API_KEY is not set. Fill it in .env, or set " +
    "TRANSLATE_BACKEND=claude-code to translate through the Claude Code CLI."
  );
}
