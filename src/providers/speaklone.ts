import { PassThrough, Readable } from "node:stream";
import { performance } from "node:perf_hooks";
import { request } from "undici";
import type {
  TTSProvider,
  StreamRequest,
  StreamResult,
  OneShotRequest,
  OneShotResult,
} from "./types.js";

/**
 * Some Speaklone 1.2.x builds hold the HTTP response socket open after the
 * final audio bytes have been written instead of emitting the `0\r\n\r\n`
 * chunked terminator. If the client waited for a clean EOF the `/say` promise
 * would only resolve after a multi-second tail timeout. This is the gap we
 * treat as "stream is effectively done".
 */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 600;

/**
 * SpeakloneOpenAICompatibleProvider — talks to the Speaklone local API
 * (OpenAI-compatible audio routes). See docs/openai-compatible-local-api.md
 * in the main repo for the wire contract.
 */
export class SpeakloneOpenAICompatibleProvider implements TTSProvider {
  readonly id = "speaklone-openai-compatible";

  constructor(
    private readonly opts: {
      baseUrl: string;
      token: string;
      model: string;
    },
  ) {}

  private get authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.opts.token}`,
      "Content-Type": "application/json",
    };
  }

  async listVoices(): Promise<string[]> {
    const res = await request(`${this.opts.baseUrl}/v1/voices`, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.opts.token}` },
    });
    if (res.statusCode !== 200) {
      const body = await res.body.text().catch(() => "");
      throw new Error(`Speaklone /v1/voices failed: ${res.statusCode} ${body}`);
    }
    const data = (await res.body.json()) as unknown;
    // OpenAI-compatible voice list — try a few shapes gracefully.
    if (Array.isArray(data)) {
      return data.map((v) => (typeof v === "string" ? v : (v as { id?: string }).id ?? String(v)));
    }
    if (data && typeof data === "object" && "data" in data && Array.isArray((data as any).data)) {
      return (data as any).data.map((v: unknown) =>
        typeof v === "string" ? v : (v as { id?: string }).id ?? String(v),
      );
    }
    return [];
  }

  async stream(req: StreamRequest): Promise<StreamResult> {
    const body = JSON.stringify({
      model: this.opts.model,
      voice: req.voice,
      input: req.text,
      response_format: "pcm",
      stream: true,
      // stream_format omitted -> default "audio" -> raw chunked PCM bytes
    });

    const controller = new AbortController();
    // Bridge outer signal to our controller so `close()` and outer cancel both work.
    if (req.signal) {
      if (req.signal.aborted) controller.abort(req.signal.reason);
      else req.signal.addEventListener("abort", () => controller.abort(req.signal?.reason), { once: true });
    }

    const started = performance.now();
    const res = await request(`${this.opts.baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: this.authHeaders,
      body,
      signal: controller.signal,
      // Don't let undici sniff a content-length — this is a chunked stream.
      headersTimeout: 15_000,
      bodyTimeout: 0,
    });

    if (res.statusCode !== 200) {
      const errBody = await res.body.text().catch(() => "");
      throw new SpeakloneHttpError(res.statusCode, errBody);
    }

    req.onFirstByte?.();
    void started; // metrics owned by caller; we only fire the callback

    const contentType = (res.headers["content-type"] ?? "").toString();
    if (!contentType.toLowerCase().includes("audio/l16")) {
      // The caller asked for raw PCM — anything else is a contract break we surface loudly.
      const preview = await res.body.text().catch(() => "");
      throw new Error(
        `Unexpected stream content-type "${contentType}" from Speaklone (expected audio/l16). body preview: ${preview.slice(0, 200)}`,
      );
    }
    const sampleRateHz = parseL16SampleRate(contentType) ?? 24000;
    if (sampleRateHz !== 24000) {
      throw new Error(
        `Speaklone streamed an unexpected sample rate (${sampleRateHz} Hz); the Discord pipeline expects 24000 Hz.`,
      );
    }

    const upstream = res.body as unknown as Readable;
    const idleMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    const out = new PassThrough();
    let idleTimer: NodeJS.Timeout | null = null;
    let finished = false;

    const finish = (source: "upstream-end" | "idle" | "error", err?: Error) => {
      if (finished) return;
      finished = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (err) out.destroy(err);
      else out.end();
      // Tell the server to stop generating — nothing we do client-side will
      // stop the stall on its end, but aborting at least releases the fetch.
      if (source !== "upstream-end") controller.abort(new Error(`stream ${source}`));
      upstream.destroy?.();
    };

    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish("idle"), idleMs);
    };

    upstream.on("data", (chunk: Buffer) => {
      armIdleTimer();
      out.write(chunk);
    });
    upstream.once("end", () => finish("upstream-end"));
    upstream.once("error", (err) => finish("error", err));
    armIdleTimer();

    return {
      audio: out,
      hintedSampleRateHz: sampleRateHz,
      close: () => finish("error", new Error("stream closed by caller")),
    };
  }

  async oneShot(req: OneShotRequest): Promise<OneShotResult> {
    const format = req.format ?? "wav";
    const body = JSON.stringify({
      model: this.opts.model,
      voice: req.voice,
      input: req.text,
      response_format: format,
    });

    const started = performance.now();
    const res = await request(`${this.opts.baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: this.authHeaders,
      body,
      signal: req.signal,
      bodyTimeout: 0,
    });
    const ttfb = performance.now() - started;

    if (res.statusCode !== 200) {
      const errBody = await res.body.text().catch(() => "");
      throw new SpeakloneHttpError(res.statusCode, errBody);
    }
    const buffer = Buffer.from(await res.body.arrayBuffer());
    const total = performance.now() - started;
    return {
      buffer,
      contentType: (res.headers["content-type"] ?? "application/octet-stream").toString(),
      ttfbMs: round(ttfb),
      totalMs: round(total),
    };
  }
}

export class SpeakloneHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
  ) {
    super(`Speaklone HTTP ${status}: ${extractErrorMessage(body) ?? body.slice(0, 200)}`);
    this.name = "SpeakloneHttpError";
  }
}

function extractErrorMessage(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body);
    return parsed?.error?.message;
  } catch {
    return undefined;
  }
}

function round(x: number): number {
  return Math.round(x * 100) / 100;
}

function parseL16SampleRate(contentType: string): number | null {
  const m = /rate\s*=\s*(\d+)/i.exec(contentType);
  return m ? Number(m[1]) : null;
}
