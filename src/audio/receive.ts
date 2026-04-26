import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import {
  EndBehaviorType,
  type VoiceConnection,
  type AudioReceiveStream,
} from "@discordjs/voice";
import prism from "prism-media";
import { log } from "../log.js";

/**
 * Discord delivers 20ms Opus frames at 48 kHz stereo. We decode to
 * 48 kHz stereo s16le PCM, then downmix to 16 kHz mono s16le and wrap in a
 * 44-byte RIFF header so Speaklone's ASR endpoint sees a standard WAV.
 *
 * Why 16 kHz mono: Qwen3-ASR-class models work on 16k mono, and shipping
 * ~4x fewer bytes over the loopback multipart post is the difference
 * between a 30ms upload and 120ms on larger utterances.
 */
const DISCORD_SAMPLE_RATE = 48_000;
const DISCORD_CHANNELS = 2;
const TARGET_SAMPLE_RATE = 16_000;

/**
 * Per-user utterance pipeline: subscribes to one speaker, collects mono 16k
 * PCM until `@discordjs/voice` closes the subscription on silence, then
 * hands back a WAV buffer ready for multipart upload.
 */
export interface UtteranceResult {
  userId: string;
  wav: Buffer;
  /** Duration in seconds, from samples-received. */
  durationSec: number;
}

export interface UtteranceListenerOptions {
  /** ms of silence before closing a speaker's subscription. Default 700. */
  silenceMs?: number;
  /** Minimum utterance duration before we bother transcribing it. Default 0.35s. */
  minUtteranceSec?: number;
}

type Events = {
  utterance: [UtteranceResult];
  speakingStart: [string];
  error: [Error];
};

/**
 * Listens to a voice connection and emits full utterances per speaker.
 *
 * Usage:
 *   const listener = new UtteranceListener(connection);
 *   listener.on("utterance", ({ userId, wav }) => ...);
 *   listener.start();
 *   ...
 *   listener.stop();
 */
export class UtteranceListener extends EventEmitter<Events> {
  private readonly active = new Map<string, AudioReceiveStream>();
  private stopped = false;

  constructor(
    private readonly connection: VoiceConnection,
    private readonly opts: UtteranceListenerOptions = {},
  ) {
    super();
  }

  start(): void {
    const silenceMs = this.opts.silenceMs ?? 700;
    this.connection.receiver.speaking.on("start", (userId) => {
      if (this.stopped || this.active.has(userId)) return;
      this.emit("speakingStart", userId);
      const sub = this.connection.receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.AfterSilence, duration: silenceMs },
      });
      this.active.set(userId, sub);
      this.collectOne(userId, sub).catch((err) => {
        log.error("utterance_collect_error", { userId, err: String(err) });
        this.emit("error", err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  stop(): void {
    this.stopped = true;
    for (const sub of this.active.values()) {
      sub.destroy();
    }
    this.active.clear();
    this.connection.receiver.speaking.removeAllListeners("start");
  }

  private async collectOne(userId: string, sub: AudioReceiveStream): Promise<void> {
    // Opus -> 48k stereo s16le PCM
    const decoder = new prism.opus.Decoder({
      frameSize: 960,
      channels: DISCORD_CHANNELS,
      rate: DISCORD_SAMPLE_RATE,
    });
    const pcm48Stereo = sub.pipe(decoder);

    const pcm16Mono = new PassThrough();
    let totalInputSamples = 0;
    pcm48Stereo.on("data", (chunk: Buffer) => {
      const samples = chunk.length >> 2; // 2ch * 2 bytes per frame
      totalInputSamples += samples;
      pcm16Mono.write(downmix48StereoTo16Mono(chunk));
    });
    pcm48Stereo.once("end", () => pcm16Mono.end());
    pcm48Stereo.once("error", (err) => pcm16Mono.destroy(err));

    const chunks: Buffer[] = [];
    pcm16Mono.on("data", (b: Buffer) => chunks.push(b));

    await new Promise<void>((resolve, reject) => {
      pcm16Mono.once("end", resolve);
      pcm16Mono.once("error", reject);
    });

    this.active.delete(userId);
    if (this.stopped) return;

    const pcm = Buffer.concat(chunks);
    const durationSec = totalInputSamples / DISCORD_SAMPLE_RATE;
    const minSec = this.opts.minUtteranceSec ?? 0.35;
    if (durationSec < minSec) {
      log.debug("utterance_discarded_too_short", { userId, durationSec });
      return;
    }
    const wav = wrapPcm16MonoAsWav(pcm, TARGET_SAMPLE_RATE);
    this.emit("utterance", { userId, wav, durationSec });
  }
}

/**
 * Decimate 48 kHz stereo s16le PCM to 16 kHz mono s16le by averaging each
 * stereo pair and taking every 3rd frame. This is a 3:1 integer decimation,
 * which aliases slightly above 8 kHz — acceptable for speech ASR, and far
 * cheaper than a filtered decimator. Qwen3-ASR front-end will low-pass again.
 */
function downmix48StereoTo16Mono(input: Buffer): Buffer {
  // 4 bytes per 48k stereo frame; we output 2 bytes per 16k mono sample.
  // Every 3rd stereo frame becomes one mono sample.
  const inputFrames = input.length >> 2;
  const outputSamples = Math.floor(inputFrames / 3);
  const out = Buffer.alloc(outputSamples * 2);
  let off = 0;
  for (let i = 0; i < outputSamples; i++) {
    const srcOff = i * 3 * 4;
    const l = input.readInt16LE(srcOff);
    const r = input.readInt16LE(srcOff + 2);
    const mono = (l + r) >> 1;
    out.writeInt16LE(mono, off);
    off += 2;
  }
  return out;
}

function wrapPcm16MonoAsWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
