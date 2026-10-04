import Anthropic from "@anthropic-ai/sdk";

const CONTEXT_PAIRS = 3;

// Haiku 4.5 list pricing, USD per million tokens.
const PRICE_IN = 1.0;
const PRICE_OUT = 5.0;

const MAX_TOKENS = 512; // subtitles are one phrase long; a cap keeps latency down

const systemPrompt = (target) => `Ты — синхронный переводчик субтитров. Переводишь живую речь на ${target}.

Правила:
- Выводи ТОЛЬКО перевод. Никаких кавычек, пояснений, исходного текста или пометок.
- Сохраняй имена, числа, названия и единицы измерения.
- Разговорный регистр, короткие фразы: текст идёт субтитрами на крошечный экран.
- Текст приходит из распознавания речи — он может быть без заглавных букв, с ошибками или обрывочным. Переводи то, что явно имелось в виду, и ничего не додумывай.
- Если фраза оборвана на середине, так же оборванной её и переведи.
- Если переводить нечего (шум, одно слово-заполнитель), верни пустую строку.`;

export class Translator {
  constructor({ apiKey, model, target, targetCode = null, workspaceId = "" }) {
    this.client = new Anthropic({
      ...(apiKey ? { apiKey } : {}),
      // An org-level key has to name the workspace to bill against.
      ...(workspaceId ? { defaultHeaders: { "anthropic-workspace-id": workspaceId } } : {}),
    });
    this.model = model;
    this.target = target;
    this.targetCode = targetCode;
    this.system = systemPrompt(target);
    this.history = []; // recent { source, translation } pairs, for continuity
    this.seq = 0;
    this.newest = 0;
    this.usage = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  }

  /**
   * Translate one segment.
   *
   * Returns { text, stale, skipped }. `stale` means a newer segment was
   * requested while this one was in flight, so the caller should drop it —
   * cheaper and simpler than cancelling the HTTP request.
   */
  async translate(text, { language = null, remember = false } = {}) {
    const mine = ++this.seq;

    // Already in the target language — nothing to pay for.
    if (this.targetCode && language === this.targetCode) {
      return { text, stale: false, skipped: true };
    }

    const parts = [];
    if (this.history.length) {
      const ctx = this.history
        .map((h) => `${h.source} → ${h.translation}`)
        .join("\n");
      parts.push(`Предыдущие реплики (контекст, переводить не надо):\n${ctx}\n`);
    }
    parts.push(`Переведи:\n${text}`);

    let message;
    try {
      message = await this.client.messages.create({
        model: this.model,
        max_tokens: MAX_TOKENS,
        system: this.system,
        messages: [{ role: "user", content: parts.join("\n") }],
      });
    } catch (err) {
      throw describe(err);
    }

    this.usage.calls++;
    const inTokens = message.usage?.input_tokens ?? 0;
    const outTokens = message.usage?.output_tokens ?? 0;
    this.usage.inputTokens += inTokens;
    this.usage.outputTokens += outTokens;
    this.usage.costUsd += (inTokens * PRICE_IN + outTokens * PRICE_OUT) / 1e6;

    if (message.stop_reason === "refusal") {
      const why = message.stop_details?.category ?? "unspecified";
      throw new Error(`translation refused (${why})`);
    }

    const out = clean(
      message.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("")
    );

    if (mine < this.newest) return { text: out, stale: true, skipped: false };
    this.newest = mine;

    if (remember && out) {
      this.history.push({ source: text, translation: out });
      if (this.history.length > CONTEXT_PAIRS) this.history.shift();
    }

    return { text: out, stale: false, skipped: false };
  }
}

// The model is told to return bare text, but a stray wrapping quote would
// look broken on a 25-column panel.
function clean(text) {
  let s = text.trim();
  if (s.length > 1 && /^["«“](.*)["»”]$/s.test(s)) {
    s = s.replace(/^["«“]/, "").replace(/["»”]$/, "").trim();
  }
  return s;
}

// Most-specific first, so a 404 on a mistyped model name does not read as a
// generic outage.
function describe(err) {
  if (err instanceof Anthropic.NotFoundError) {
    return new Error(`model not found — check TRANSLATE_MODEL (${err.message})`);
  }
  if (err instanceof Anthropic.AuthenticationError) {
    return new Error("ANTHROPIC_API_KEY rejected");
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new Error("rate limited by the Anthropic API");
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new Error(`cannot reach the Anthropic API: ${err.message}`);
  }
  // Two 400s come up constantly during setup and the raw payload buries the
  // fix, so name it.
  if (err instanceof Anthropic.BadRequestError) {
    const text = String(err.message);
    if (text.includes("credit balance")) {
      return new Error(
        "the Anthropic account has no credit — top it up under Plans & Billing",
      );
    }
    if (text.includes("anthropic-workspace-id")) {
      return new Error(
        "this API key is organization-level: set ANTHROPIC_WORKSPACE_ID, " +
          "or use a workspace-scoped key",
      );
    }
  }
  if (err instanceof Anthropic.APIError) {
    return new Error(`Anthropic API error ${err.status ?? "?"}: ${err.message}`);
  }
  return err;
}

