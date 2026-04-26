import { performance } from "node:perf_hooks";
import { request, FormData, File } from "undici";

export interface ASRRequest {
  /** WAV (or any format Speaklone accepts) as a single Buffer. */
  audio: Buffer;
  /** Suggested mime type — only informs the multipart filename. */
  mimeType?: string;
  signal?: AbortSignal;
}

export interface ASRResult {
  text: string;
  /** Milliseconds from request_sent to response fully parsed. */
  totalMs: number;
}

export interface ASRProvider {
  readonly id: string;
  transcribe(req: ASRRequest): Promise<ASRResult>;
}

/**
 * SpeakloneASRProvider — hits the OpenAI-compatible `/v1/audio/transcriptions`
 * endpoint documented in docs/openai-compatible-local-api.md.
 *
 * The endpoint is multipart; Speaklone returns `{ text: string }` when
 * `response_format=json` (the default). We ask for `text` so the server
 * gives us a bare string with no parse overhead.
 */
export class SpeakloneASRProvider implements ASRProvider {
  readonly id = "speaklone-asr";

  constructor(
    private readonly opts: {
      baseUrl: string;
      token: string;
      model: string;
      language?: string;
    },
  ) {}

  async transcribe(req: ASRRequest): Promise<ASRResult> {
    const started = performance.now();
    const form = new FormData();
    const filename = req.mimeType === "audio/wav" ? "utterance.wav" : "utterance.bin";
    const contentType = req.mimeType ?? "application/octet-stream";
    // undici's FormData accepts its own File shim.
    form.append("file", new File([req.audio], filename, { type: contentType }));
    form.append("model", this.opts.model);
    form.append("response_format", "text");
    if (this.opts.language) form.append("language", this.opts.language);

    const res = await request(`${this.opts.baseUrl}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.opts.token}` },
      body: form,
      signal: req.signal,
      bodyTimeout: 0,
    });

    if (res.statusCode !== 200) {
      const errBody = await res.body.text().catch(() => "");
      throw new Error(`Speaklone /v1/audio/transcriptions ${res.statusCode}: ${errBody.slice(0, 200)}`);
    }

    const text = (await res.body.text()).trim();
    return { text, totalMs: round(performance.now() - started) };
  }
}

function round(x: number): number {
  return Math.round(x * 100) / 100;
}
