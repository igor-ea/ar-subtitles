import { EventEmitter } from "node:events";
import WebSocket from "ws";

const KEEPALIVE_MS = 7000;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 15000;

/**
 * Deepgram streaming transcription.
 *
 * Emits:
 *   "interim" { text, language }  words still being revised
 *   "final"   { text, language }  a settled phrase
 *   "open" | "close" | "error"
 *
 * Reconnects on its own: Deepgram drops idle sockets, and a prototype that
 * dies after the first silent minute is useless.
 */
export class SpeechToText extends EventEmitter {
  constructor({ apiKey, model, language, rate = 16000 }) {
    super();
    this.apiKey = apiKey;
    this.model = model;
    this.language = language;
    this.rate = rate;
    this.ws = null;
    this.keepalive = null;
    this.retryDelay = RECONNECT_MIN_MS;
    this.closing = false;
  }

  #url() {
    const q = new URLSearchParams({
      model: this.model,
      encoding: "linear16",
      sample_rate: String(this.rate),
      channels: "1",
      interim_results: "true",
      punctuate: "true",
      smart_format: "true",
      endpointing: "300",
      utterance_end_ms: "1000",
    });
    // nova-3's multilingual mode is selected by language=multi; a plain code
    // like "it" pins a single language instead.
    if (this.language) q.set("language", this.language);
    return `wss://api.deepgram.com/v1/listen?${q}`;
  }

  connect() {
    if (this.closing) return;

    this.ws = new WebSocket(this.#url(), {
      headers: { Authorization: `Token ${this.apiKey}` },
    });

    this.ws.on("open", () => {
      this.retryDelay = RECONNECT_MIN_MS;
      this.keepalive = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: "KeepAlive" }));
        }
      }, KEEPALIVE_MS);
      this.emit("open");
    });

    this.ws.on("message", (raw) => this.#onMessage(raw));

    this.ws.on("error", (err) => this.emit("error", err));

    this.ws.on("close", (code, reason) => {
      clearInterval(this.keepalive);
      this.keepalive = null;
      this.ws = null;
      if (this.closing) {
        this.emit("close", code, String(reason));
        return;
      }
      // 1008 is Deepgram's "bad credentials / bad params" — retrying that
      // just loops forever, so surface it instead.
      if (code === 1008) {
        this.emit("error", new Error(`Deepgram rejected the stream: ${reason}`));
        return;
      }
      this.emit("close", code, String(reason));
      setTimeout(() => this.connect(), this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, RECONNECT_MAX_MS);
    });
  }

  #onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type !== "Results") return;

    const alt = msg.channel?.alternatives?.[0];
    const text = alt?.transcript?.trim();
    if (!text) return;

    // In multilingual mode Deepgram tags each alternative with what it heard.
    const language = alt.languages?.[0] ?? msg.channel?.detected_language ?? null;
    this.emit(msg.is_final ? "final" : "interim", { text, language });
  }

  send(chunk) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(chunk);
  }

  async close() {
    this.closing = true;
    clearInterval(this.keepalive);
    if (this.ws?.readyState === WebSocket.OPEN) {
      // Tells Deepgram to flush whatever is buffered before hanging up.
      this.ws.send(JSON.stringify({ type: "CloseStream" }));
      await new Promise((r) => setTimeout(r, 150));
    }
    this.ws?.close();
  }
}
