/**
 * Monotonic timing helper. All stamps are captured with `performance.now()`
 * relative to the same clock so deltas are always correct even when wall-clock
 * jumps (NTP sync, daylight savings, etc.) happen mid-request.
 */
import { performance } from "node:perf_hooks";

export type Stage =
  | "request_sent"
  | "first_byte"
  | "first_pcm_frame"
  | "first_discord_frame"
  | "stream_ended"
  | "playback_finished";

export class Metrics {
  private stamps = new Map<Stage, number>();
  readonly createdAt = performance.now();

  mark(stage: Stage): void {
    if (this.stamps.has(stage)) return; // first wins; never overwrite
    this.stamps.set(stage, performance.now());
  }

  has(stage: Stage): boolean {
    return this.stamps.has(stage);
  }

  /** Milliseconds from request_sent (or metrics creation) to `stage`. */
  since(stage: Stage): number | null {
    const end = this.stamps.get(stage);
    if (end === undefined) return null;
    const start = this.stamps.get("request_sent") ?? this.createdAt;
    return roundMs(end - start);
  }

  delta(from: Stage, to: Stage): number | null {
    const a = this.stamps.get(from);
    const b = this.stamps.get(to);
    if (a === undefined || b === undefined) return null;
    return roundMs(b - a);
  }

  summary(): MetricsSummary {
    return {
      ttfb_ms: this.since("first_byte"),
      ttf_pcm_ms: this.since("first_pcm_frame"),
      ttf_discord_ms: this.since("first_discord_frame"),
      stream_end_ms: this.since("stream_ended"),
      playback_end_ms: this.since("playback_finished"),
      stream_to_playback_ms: this.delta("stream_ended", "playback_finished"),
    };
  }
}

export interface MetricsSummary {
  ttfb_ms: number | null;
  ttf_pcm_ms: number | null;
  ttf_discord_ms: number | null;
  stream_end_ms: number | null;
  playback_end_ms: number | null;
  stream_to_playback_ms: number | null;
}

function roundMs(x: number): number {
  return Math.round(x * 100) / 100;
}
