import { Transform, type TransformCallback } from "node:stream";
import {
  AudioPlayer,
  AudioPlayerStatus,
  AudioResource,
  createAudioResource,
  StreamType,
  entersState,
} from "@discordjs/voice";
import type { StreamResult } from "../providers/types.js";
import type { Metrics } from "../metrics.js";
import { log } from "../log.js";

/**
 * Turn Speaklone's streaming raw 24 kHz mono s16le PCM into the 48 kHz stereo
 * s16le PCM that @discordjs/voice's Opus encoder expects via `StreamType.Raw`.
 *
 * Speaklone is asked for `response_format=pcm` and emits raw signed-16
 * little-endian samples with `Content-Type: audio/l16; rate=24000; channels=1`
 * — no RIFF container to strip. The provider asserts the sample rate before
 * we ever see a byte here, so this transform commits to the 24 kHz mono case:
 *   • 24 kHz → 48 kHz is an exact integer ratio, so a two-tap linear
 *     interpolator is enough — no polyphase filter, no FFT.
 *   • Mono → stereo is just duplicating the sample into both channels.
 *   • A trailing odd byte (s16le is two bytes per sample) is carried into
 *     the next chunk to keep frame alignment.
 */
class SpeakloneStreamToDiscordPcm extends Transform {
  private oddByte: number | null = null; // carry over odd trailing byte between chunks
  private prevSample: number | null = null; // last input sample, kept for linear interp across chunks
  private firstFrameEmitted = false;

  constructor(private readonly onFirstFrame?: () => void) {
    super();
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    try {
      this.processPcm(chunk);
      cb();
    } catch (err) {
      cb(err instanceof Error ? err : new Error(String(err)));
    }
  }

  override _flush(cb: TransformCallback): void {
    // Emit a final frame for the last input sample, using the sample itself
    // as its own "next" for the trailing interp.
    if (this.prevSample !== null) {
      const tail = Buffer.alloc(4);
      tail.writeInt16LE(this.prevSample, 0);
      tail.writeInt16LE(this.prevSample, 2);
      this.push(tail);
    }
    cb();
  }

  private emit48kStereo(buf: Buffer): void {
    if (buf.length === 0) return;
    if (!this.firstFrameEmitted) {
      this.firstFrameEmitted = true;
      this.onFirstFrame?.();
    }
    this.push(buf);
  }

  private processPcm(chunk: Buffer): void {
    let input = chunk;
    if (this.oddByte !== null) {
      input = Buffer.concat([Buffer.from([this.oddByte]), chunk]);
      this.oddByte = null;
    }
    if (input.length % 2 === 1) {
      this.oddByte = input[input.length - 1]!;
      input = input.subarray(0, input.length - 1);
    }
    if (input.length === 0) return;

    this.emit48kStereo(this.upsampleMono24ToStereo48(input));
  }

  private upsampleMono24ToStereo48(input: Buffer): Buffer {
    const numSamples = input.length >> 1;
    const hasPrev = this.prevSample !== null;
    // Each input sample becomes two stereo output frames (interp + at-sample = 8 bytes),
    // except the very first sample ever, which has no prior to interp against (4 bytes).
    const outSize = (hasPrev ? numSamples : numSamples - 1) * 8 + (hasPrev ? 0 : 4);
    const out = Buffer.alloc(outSize);
    let off = 0;

    let i = 0;
    if (!hasPrev) {
      const s0 = input.readInt16LE(0);
      out.writeInt16LE(s0, off); off += 2;
      out.writeInt16LE(s0, off); off += 2;
      this.prevSample = s0;
      i = 1;
    }

    for (; i < numSamples; i++) {
      const curr = input.readInt16LE(i * 2);
      // Linear interp: average, biased toward 0 by the arithmetic shift — fine for 16-bit voice.
      const mid = (this.prevSample! + curr) >> 1;
      out.writeInt16LE(mid, off); off += 2;
      out.writeInt16LE(mid, off); off += 2;
      out.writeInt16LE(curr, off); off += 2;
      out.writeInt16LE(curr, off); off += 2;
      this.prevSample = curr;
    }
    return out;
  }
}

/**
 * Wrap a Speaklone PCM byte stream into a Discord AudioResource by piping it
 * through the in-process 24kMono-to-48kStereoPCM converter above.
 */
export function buildAudioResource(
  stream: StreamResult,
  metrics: Metrics,
): { resource: AudioResource; dispose: () => void } {
  const transform = new SpeakloneStreamToDiscordPcm(() => metrics.mark("first_pcm_frame"));

  transform.on("error", (err) => log.error("pcm_transform_error", { err: String(err) }));
  stream.audio.once("end", () => metrics.mark("stream_ended"));
  stream.audio.once("error", (err) => {
    log.error("speaklone_stream_error", { err: String(err) });
    transform.destroy(err);
  });

  stream.audio.pipe(transform);

  const resource = createAudioResource(transform, {
    inputType: StreamType.Raw,
    inlineVolume: false,
  });

  return {
    resource,
    dispose: () => {
      try {
        stream.close();
      } catch {
        /* ignore */
      }
      transform.destroy();
    },
  };
}

/**
 * Play a resource on the given player, fire metrics at the right transitions,
 * and resolve once the player returns to Idle.
 */
export async function playAndAwait(
  player: AudioPlayer,
  resource: AudioResource,
  metrics: Metrics,
  opts: { abortSignal?: AbortSignal; enterPlayingTimeoutMs?: number } = {},
): Promise<void> {
  const onStateChange = (_oldState: unknown, newState: { status: AudioPlayerStatus }) => {
    if (newState.status === AudioPlayerStatus.Playing && !metrics.has("first_discord_frame")) {
      metrics.mark("first_discord_frame");
    }
  };
  player.on("stateChange", onStateChange);

  try {
    player.play(resource);

    await entersState(player, AudioPlayerStatus.Playing, opts.enterPlayingTimeoutMs ?? 10_000).catch(() => {
      /* fine — finish-wait below still triggers on Idle */
    });

    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        player.off("stateChange", finishListener);
        opts.abortSignal?.removeEventListener("abort", abortListener);
      };
      const finishListener = (_o: unknown, newState: { status: AudioPlayerStatus }) => {
        if (newState.status === AudioPlayerStatus.Idle) {
          cleanup();
          metrics.mark("playback_finished");
          resolve();
        }
      };
      const abortListener = () => {
        cleanup();
        player.stop(true);
        reject(new Error("playback aborted"));
      };
      player.on("stateChange", finishListener);
      if (opts.abortSignal?.aborted) abortListener();
      else opts.abortSignal?.addEventListener("abort", abortListener, { once: true });
    });
  } finally {
    player.off("stateChange", onStateChange);
  }
}

export { SpeakloneStreamToDiscordPcm };
