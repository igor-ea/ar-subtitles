/**
 * Translation through a local Ollama model.
 *
 * Nothing leaves the machine, nothing is billed, and there is no network
 * round trip — which is most of what the hosted backends spend their time
 * on. The intended model is TranslateGemma, which is built for translation
 * rather than general chat and covers 55 languages including Italian and
 * Russian.
 *
 * General chat models of this size are not a substitute: llama3.2:3b, the
 * one already on this machine, rendered "three in the afternoon" as
 * "тридцать часов после полудня" and left whole English phrases untranslated.
 * Russian is not among its supported languages.
 */

const DEFAULT_URL = "http://127.0.0.1:11434";
const REQUEST_TIMEOUT_MS = 20000;

// One short phrase in, one short phrase out. Gemma 3 defaults to a huge
// context and Ollama sizes its KV cache to match, which pushed the 4B model
// to 6.3 GB — too big for a 4 GB card, so a third of it ran on the CPU.
// Capping the context is what makes it fit.
const CONTEXT_TOKENS = 1024;

// Ollama unloads an idle model after five minutes, and loading this one back
// takes about fifteen seconds. Mid-conversation that is a dead panel, so
// keep it resident.
const KEEP_ALIVE = "30m";

// Deepgram reports ISO codes; the prompt wants the language written out.
const LANGUAGE_NAMES = {
  en: "English",
  it: "Italian",
  es: "Spanish",
  fr: "French",
  de: "German",
  pt: "Portuguese",
  nl: "Dutch",
  ru: "Russian",
  uk: "Ukrainian",
  pl: "Polish",
  tr: "Turkish",
  ja: "Japanese",
  zh: "Chinese",
  hi: "Hindi",
  ar: "Arabic",
};

const TARGETS = {
  русский: { name: "Russian", code: "ru", region: "Russia" },
  английский: { name: "English", code: "en", region: "the United States" },
  italiano: { name: "Italian", code: "it", region: "Italy" },
};

/**
 * TranslateGemma wants this exact shape, including the two blank lines
 * before the text. Deviating from it costs noticeable quality.
 */
function buildPrompt({ sourceName, sourceCode, target, text }) {
  return (
    `You are a professional ${sourceName} (${sourceCode}) to ${target.name} ` +
    `(${target.code}) translator, tasked with providing translations suitable ` +
    `for use in ${target.region} (${target.code}). Your goal is to accurately ` +
    `convey the meaning and nuances of the original ${sourceName} text while ` +
    `adhering to ${target.name} grammar, vocabulary, and cultural ` +
    `sensitivities. Produce only the ${target.name} translation, without any ` +
    `additional explanations or commentary.\n` +
    `Please translate the following ${sourceName} text into ${target.name} ` +
    `(${target.code}):\n\n\n${text}`
  );
}

export class OllamaTranslator {
  constructor({
    url = DEFAULT_URL,
    model = "translategemma:4b",
    target = "русский",
    targetCode = null,
    defaultSource = "it",
  } = {}) {
    this.url = url.replace(/\/$/, "");
    this.model = model;
    this.targetCode = targetCode;
    this.target = TARGETS[target.toLowerCase()] ?? TARGETS["русский"];
    // Deepgram does not always report a language; assume the one this is
    // pointed at rather than refusing to translate.
    this.defaultSource = defaultSource;
    // Tokens can be handed over as they are generated, so the first words
    // reach the panel without waiting for the sentence to finish.
    this.streams = true;
    this.seq = 0;
    this.newest = 0;
    this.usage = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  }

  /** Load the model so the first phrase does not pay for it. */
  async start() {
    const res = await this.#post("/api/generate", {
      model: this.model,
      prompt: "ok",
      stream: false,
      keep_alive: KEEP_ALIVE,
      options: { num_predict: 1, num_ctx: CONTEXT_TOKENS },
    });
    if (res.error) throw new Error(`ollama: ${res.error}`);
  }

  /**
   * @param onDelta called with each new piece of translated text as it is
   *                generated. The full translation is still returned.
   */
  async translate(text, { language = null, remember = false, onDelta = null } = {}) {
    const mine = ++this.seq;

    if (this.targetCode && language === this.targetCode) {
      return { text, stale: false, skipped: true };
    }

    const code = language ?? this.defaultSource;
    const sourceName = LANGUAGE_NAMES[code] ?? "Italian";

    const body = {
      model: this.model,
      prompt: buildPrompt({
        sourceName,
        sourceCode: code,
        target: this.target,
        text,
      }),
      stream: Boolean(onDelta),
      keep_alive: KEEP_ALIVE,
      // Translation wants the likeliest reading, not a creative one.
      options: {
        temperature: 0,
        num_predict: 200,
        num_ctx: CONTEXT_TOKENS,
      },
    };

    const json = onDelta
      ? await this.#stream("/api/generate", body, onDelta)
      : await this.#post("/api/generate", body);
    if (json.error) throw new Error(`ollama: ${json.error}`);

    this.usage.calls++;
    this.usage.inputTokens += json.prompt_eval_count ?? 0;
    this.usage.outputTokens += json.eval_count ?? 0;

    const out = clean(json.response ?? "");
    if (mine < this.newest) return { text: out, stale: true, skipped: false };
    this.newest = mine;
    return { text: out, stale: false, skipped: false };
  }

  // Ollama streams newline-delimited JSON, one object per token batch, the
  // last carrying the timings and done:true.
  async #stream(path, body, onDelta) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const decoder = new TextDecoder();
      let buffered = "";
      let full = "";
      let last = {};

      for await (const chunk of res.body) {
        buffered += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, nl).trim();
          buffered = buffered.slice(nl + 1);
          if (!line) continue;
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }
          if (event.error) return event;
          if (event.response) {
            full += event.response;
            onDelta(event.response);
          }
          if (event.done) last = event;
        }
      }
      return { ...last, response: full };
    } catch (err) {
      if (err.name === "AbortError") throw new Error("ollama timed out");
      throw new Error(`ollama stream failed: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async #post(path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      return await res.json();
    } catch (err) {
      if (err.name === "AbortError") throw new Error("ollama timed out");
      throw new Error(
        `cannot reach ollama at ${this.url} — is the service running? ` +
          `(${err.message})`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async close() {}
}

// A translation model should return bare text, but a stray wrapping quote
// would look broken on a 25-column panel.
function clean(text) {
  let s = String(text).trim();
  if (s.length > 1 && /^["«“](.*)["»”]$/s.test(s)) {
    s = s.replace(/^["«“]/, "").replace(/["»”]$/, "").trim();
  }
  return s;
}
