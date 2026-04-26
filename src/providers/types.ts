import type { Readable } from "node:stream";

export interface StreamRequest {
  text: string;
  voice?: string;
  /** Abort the fetch + generation server-side on cancel. */
  signal?: AbortSignal;
  /** Called as soon as headers arrive — useful for TTFB metrics. */
  onFirstByte?: () => void;
}

export interface StreamResult {
  /** Node Readable yielding raw WAV bytes (one valid WAV stream). */
  audio: Readable;
  /** Server-reported sample rate when available. */
  hintedSampleRateHz?: number;
  /** Explicit close — cancels server-side generation. */
  close(): void;
}

export interface OneShotRequest {
  text: string;
  voice?: string;
  format?: "wav" | "m4a" | "opus";
  signal?: AbortSignal;
}

export interface OneShotResult {
  buffer: Buffer;
  contentType: string;
  /** Milliseconds from request_sent to response headers (TTFB). */
  ttfbMs: number;
  /** Milliseconds from request_sent to full buffer materialized. */
  totalMs: number;
}

export interface TTSProvider {
  readonly id: string;
  listVoices(): Promise<string[]>;
  stream(req: StreamRequest): Promise<StreamResult>;
  oneShot(req: OneShotRequest): Promise<OneShotResult>;
}
