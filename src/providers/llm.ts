import { performance } from "node:perf_hooks";
import { request } from "undici";
import { log } from "../log.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLMStreamRequest {
  messages: ChatMessage[];
  signal?: AbortSignal;
  onFirstToken?: () => void;
}

export interface LLMStreamChunk {
  /** Token text (may be empty between whitespace-only deltas). */
  delta: string;
  /** True for the final NDJSON record (Ollama sets `done: true`). */
  done: boolean;
}

export interface LLMProvider {
  readonly id: string;
  /** Returns an async iterable of per-token deltas. */
  chat(req: LLMStreamRequest): AsyncIterable<LLMStreamChunk>;
}

/**
 * OllamaProvider — streams NDJSON from `POST /api/chat` on a local Ollama
 * install. Each line is a JSON object; terminal line has `done: true` and
 * no message content.
 *
 *   https://github.com/ollama/ollama/blob/main/docs/api.md#generate-a-chat-completion
 */
/**
 * Ollama accepts `keep_alive` as either a Go duration string ("24h", "30m")
 * or an integer number of seconds. Bare `-1` means "keep forever" but only
 * when sent as a number — the string "-1" fails `time.ParseDuration` and
 * bounces with HTTP 400. Coerce anything that parses cleanly as a number.
 */
function normalizeKeepAlive(v: string | number): string | number {
  if (typeof v === "number") return v;
  const n = Number(v);
  if (!Number.isNaN(n) && Number.isFinite(n)) return n;
  return v;
}

export class OllamaProvider implements LLMProvider {
  readonly id = "ollama";

  constructor(
    private readonly opts: {
      baseUrl: string;
      model: string;
      /**
       * Disable chain-of-thought on thinking-capable models (gemma4, qwen3,
       * deepseek-r1, etc.) so first-token latency isn't padded by a hidden
       * reasoning pass. Default true for this voice agent.
       */
      disableThinking?: boolean;
      /**
       * Forwarded to Ollama as `keep_alive`. Accepts a duration string ("24h",
       * "30m") or "-1" / -1 to keep the model resident indefinitely. Default
       * undefined — Ollama's own default (5 minutes) applies.
       */
      keepAlive?: string | number;
      /** Ollama-specific knobs forwarded verbatim as the `options` map. */
      options?: Record<string, unknown>;
    },
  ) {}

  async *chat(req: LLMStreamRequest): AsyncIterable<LLMStreamChunk> {
    const started = performance.now();
    const url = `${this.opts.baseUrl}/api/chat`;
    log.info("llm_request", { url, model: this.opts.model, messages: req.messages.length });
    let res;
    try {
      res = await request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.opts.model,
          messages: req.messages,
          stream: true,
          think: this.opts.disableThinking === false,
          ...(this.opts.keepAlive !== undefined
            ? { keep_alive: normalizeKeepAlive(this.opts.keepAlive) }
            : {}),
          ...(this.opts.options ? { options: this.opts.options } : {}),
        }),
        signal: req.signal,
        headersTimeout: 60_000,
        bodyTimeout: 0,
      });
    } catch (err) {
      log.error("llm_request_failed", { url, model: this.opts.model, err: String(err) });
      throw err;
    }
    if (res.statusCode !== 200) {
      const errBody = await res.body.text().catch(() => "");
      throw new Error(`Ollama /api/chat ${res.statusCode}: ${errBody.slice(0, 300)}`);
    }

    let firstTokenFired = false;
    let tokenCount = 0;
    let carry = "";
    for await (const chunk of res.body) {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      carry += text;
      // NDJSON: one JSON object per newline-terminated line.
      let nl: number;
      while ((nl = carry.indexOf("\n")) >= 0) {
        const line = carry.slice(0, nl).trim();
        carry = carry.slice(nl + 1);
        if (!line) continue;
        let parsed: any;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue; // tolerate partial-line noise
        }
        if (parsed.error) {
          throw new Error(`Ollama error: ${parsed.error}`);
        }
        const delta: string = parsed.message?.content ?? "";
        const done: boolean = !!parsed.done;
        if (delta) tokenCount++;
        if (delta && !firstTokenFired) {
          firstTokenFired = true;
          req.onFirstToken?.();
          log.info("llm_first_token", {
            firstTokenMs: Math.round(performance.now() - started),
          });
        }
        yield { delta, done };
        if (done) {
          log.info("llm_done", {
            totalMs: Math.round(performance.now() - started),
            tokens: tokenCount,
          });
          return;
        }
      }
    }
  }
}
