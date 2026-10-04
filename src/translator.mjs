import { config, TARGET_CODE } from "./config.mjs";
import { Translator } from "./translate.mjs";
import { ClaudeCodeTranslator } from "./translate-claude-code.mjs";

/**
 * Picks a translation backend.
 *
 * `api` goes straight to the Anthropic API and is both cheaper and faster
 * per phrase. `claude-code` drives the local CLI instead, which bills
 * against the Claude Code subscription — the way to run this without an API
 * key, at the cost of a second or so of extra latency per phrase.
 */
export function createTranslator() {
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

/** Short label for the status line. */
export function describeTranslator() {
  const t = config.translate;
  return t.backend === "claude-code"
    ? `claude code / ${t.claudeCodeModel} (effort ${t.claudeCodeEffort})`
    : t.model;
}

/** What the backend still needs before it can run. */
export function checkTranslator() {
  if (config.translate.backend === "claude-code") return null;
  if (config.translate.apiKey || process.env.ANTHROPIC_AUTH_TOKEN) return null;
  return (
    "ANTHROPIC_API_KEY is not set. Fill it in .env, or set " +
    "TRANSLATE_BACKEND=claude-code to translate through the Claude Code CLI."
  );
}
