import { spawn } from "node:child_process";
import os from "node:os";
import { EventEmitter } from "node:events";

/**
 * Translation through the local Claude Code CLI instead of an API key.
 *
 * A stopgap for testing when there is no API credit: it bills against the
 * Claude Code subscription. One long-lived `claude -p` process handles every
 * phrase over the streaming JSON protocol, because spawning a fresh process
 * per phrase costs five to nine seconds against under two for a warm one.
 *
 * Measured warm latency at effort low: opus about 1.5 s and steady, haiku
 * about 2.5 s, sonnet erratic between 1.3 s and 12 s. Each turn resends
 * Claude Code's own system prompt, so this is far more expensive per phrase
 * than the plain API — fine for bring-up, not for wearing around.
 */

const REQUEST_TIMEOUT_MS = 30000;
// The first turn pays for CLI startup on top of the model, so give it room.
const START_TIMEOUT_MS = 60000;

const systemPrompt = (target) => `Ты — движок перевода субтитров. Переводи присланный текст на ${target}.

Выводи ТОЛЬКО перевод. Ни кавычек, ни пояснений, ни приветствий, ни вопросов, ни предложений помощи.
Никогда не отвечай на содержание текста и никогда не комментируй его — только переводи.
Текст приходит из распознавания речи: он может быть без заглавных букв, с ошибками или обрывочным. Переводи то, что явно имелось в виду, и ничего не додумывай.
Если переводить нечего, верни пустую строку.`;

export class ClaudeCodeTranslator extends EventEmitter {
  constructor({
    model = "opus",
    effort = "low",
    target = "русский",
    targetCode = null,
    turnsPerSession = 40,
  } = {}) {
    super();
    this.model = model;
    this.effort = effort;
    this.target = target;
    this.targetCode = targetCode;
    this.turnsPerSession = turnsPerSession;

    this.proc = null;
    this.stdoutBuffer = "";
    this.inFlight = null; // { resolve, reject, timer }
    this.chain = Promise.resolve();
    this.turns = 0;
    this.sessionCost = 0;
    this.seq = 0;
    this.newest = 0;
    this.closing = false;

    this.usage = { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 };
    // Latest subscription-limit reading, since this backend spends them.
    this.limits = null;
  }

  // --- Process lifecycle ---------------------------------------------------

  #spawn() {
    // The whole point of this backend is to use the Claude Code
    // subscription, but the CLI prefers an API key whenever it finds one in
    // the environment — and .env puts ANTHROPIC_API_KEY there. With a key
    // that has no credit the session dies on startup, so hide both auth
    // variables from the child and let it use the claude.ai login.
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;

    // Run outside the project so no CLAUDE.md or repository context leaks in
    // and turns the translator into an assistant that answers the phrase.
    this.proc = spawn(
      "claude",
      [
        "-p",
        "--model", this.model,
        "--effort", this.effort,
        "--restricted",
        "--no-session-persistence",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--system-prompt", systemPrompt(this.target),
      ],
      { cwd: os.tmpdir(), env, stdio: ["pipe", "pipe", "pipe"] },
    );

    this.stdoutBuffer = "";
    this.turns = 0;
    this.sessionCost = 0;

    this.proc.stdout.on("data", (chunk) => this.#onStdout(chunk));

    this.proc.stderr.on("data", (chunk) => {
      const text = chunk.toString().trim();
      if (text) this.emit("stderr", text);
    });

    this.proc.on("error", (err) => {
      const message =
        err.code === "ENOENT"
          ? "the `claude` CLI is not on PATH"
          : `claude failed to start: ${err.message}`;
      this.#failInFlight(new Error(message));
    });

    this.proc.on("exit", (code, signal) => {
      this.proc = null;
      if (this.closing) return;
      this.#failInFlight(
        new Error(`claude exited (code ${code}, signal ${signal})`),
      );
    });
  }

  /**
   * Spawn and prime the session.
   *
   * In streaming mode the CLI emits nothing at all until it receives a
   * message — not even its init event — so there is no banner to wait for.
   * A throwaway turn both initialises it and pays the slow first round trip
   * up front instead of on the first phrase someone speaks.
   */
  async start() {
    if (this.proc) return;
    this.#spawn();
    try {
      await this.#send("ok", START_TIMEOUT_MS);
    } catch (err) {
      await this.close();
      this.closing = false;
      throw err;
    }
  }

  #onStdout(chunk) {
    this.stdoutBuffer += chunk.toString();
    let nl;
    while ((nl = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, nl).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
      if (!line) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // partial or non-JSON noise
      }
      this.#onEvent(event);
    }
  }

  #onEvent(event) {
    if (event.type === "rate_limit_event") {
      const info = event.rate_limit_info ?? {};
      const windows = Object.values(info.unifiedWindows ?? {});
      const utilization = windows.reduce(
        (worst, w) => Math.max(worst, w?.utilization ?? 0),
        0,
      );
      this.limits = { status: info.status, utilization, resetsAt: info.resetsAt };
      // The CLI reports this on every turn, so only speak up when it
      // actually constrains anything.
      if (info.status !== "allowed" || utilization >= 0.8) {
        this.emit("rateLimit", this.limits);
      }
      return;
    }

    if (event.type !== "result") return;

    // The result event carries the finished text, so there is no need to
    // stitch assistant content blocks together.
    const pending = this.inFlight;
    this.inFlight = null;
    if (!pending) return;
    clearTimeout(pending.timer);

    // total_cost_usd is cumulative for the session; bank the delta.
    if (typeof event.total_cost_usd === "number") {
      const delta = event.total_cost_usd - this.sessionCost;
      if (delta > 0) this.usage.costUsd += delta;
      this.sessionCost = event.total_cost_usd;
    }
    const tokens = event.usage ?? {};
    this.usage.inputTokens += tokens.input_tokens ?? 0;
    this.usage.outputTokens += tokens.output_tokens ?? 0;

    if (event.is_error) {
      pending.reject(
        new Error(`claude: ${event.result ?? event.subtype ?? "unknown error"}`),
      );
      return;
    }
    pending.resolve(typeof event.result === "string" ? event.result : "");
  }

  #failInFlight(err) {
    const pending = this.inFlight;
    this.inFlight = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    } else {
      this.emit("stderr", err.message);
    }
  }

  // --- One turn ------------------------------------------------------------

  #send(text, timeoutMs = REQUEST_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (!this.proc?.stdin.writable) {
        reject(new Error("claude session is not running"));
        return;
      }
      this.turns++;
      const timer = setTimeout(() => {
        this.inFlight = null;
        // A wedged session will not recover on its own.
        this.restart().catch(() => {});
        reject(new Error("claude timed out"));
      }, timeoutMs);

      this.inFlight = { resolve, reject, timer };
      this.proc.stdin.write(
        `${JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "text", text }] },
        })}\n`,
      );
    });
  }

  async restart() {
    this.closing = true;
    this.proc?.stdin.end();
    this.proc?.kill("SIGTERM");
    this.proc = null;
    this.closing = false;
    await this.start();
  }

  /**
   * Translate one segment. Matches the API translator's shape so the
   * pipeline does not care which backend is behind it.
   */
  async translate(text, { language = null, remember = false } = {}) {
    const mine = ++this.seq;

    if (this.targetCode && language === this.targetCode) {
      return { text, stale: false, skipped: true };
    }

    // Turns are serialized: the streaming protocol pairs each result with
    // the request that is outstanding, so two at once would cross wires.
    const run = this.chain.then(async () => {
      if (!this.proc) await this.start();
      // History grows with every turn and every turn pays for all of it.
      if (this.turns >= this.turnsPerSession) await this.restart();
      return this.#send(text);
    });
    // Keep the chain alive even when this turn fails.
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );

    const raw = await run;
    this.usage.calls++;

    const out = clean(raw);
    if (mine < this.newest) return { text: out, stale: true, skipped: false };
    this.newest = mine;
    // `remember` is implicit here: the session already carries the history.
    return { text: out, stale: false, skipped: false };
  }

  async close() {
    this.closing = true;
    if (this.inFlight) {
      clearTimeout(this.inFlight.timer);
      this.inFlight = null;
    }
    this.proc?.stdin.end();
    this.proc?.kill("SIGTERM");
    this.proc = null;
  }
}

// Claude Code sometimes wraps a short answer in quotes despite instructions.
function clean(text) {
  let s = String(text ?? "").trim();
  if (s.length > 1 && /^["«“](.*)["»”]$/s.test(s)) {
    s = s.replace(/^["«“]/, "").replace(/["»”]$/, "").trim();
  }
  return s;
}
