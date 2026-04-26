/**
 * Offline smoke test for the upstream-of-Discord audio path: Speaklone raw
 * PCM stream -> in-process 24kMono-to-48kStereoPCM transform. Requires only
 * SPEAKLONE_BASE_URL and SPEAKLONE_API_TOKEN in the environment.
 *
 * Usage:
 *   tsx src/scripts/smokeStream.ts "Hello from Speaklone."
 */
import "dotenv/config";
import { performance } from "node:perf_hooks";
import { SpeakloneOpenAICompatibleProvider } from "../providers/speaklone.js";
import { SpeakloneStreamToDiscordPcm } from "../audio/pipeline.js";

async function main(): Promise<void> {
  const text = process.argv.slice(2).join(" ").trim() || "Hello from Speaklone streaming TTS.";
  const baseUrl = process.env.SPEAKLONE_BASE_URL ?? "http://127.0.0.1:7849";
  const token = process.env.SPEAKLONE_API_TOKEN;
  const voice = process.env.SPEAKLONE_DEFAULT_VOICE ?? "aiden";
  const model = process.env.SPEAKLONE_MODEL ?? "speaklone";
  if (!token) throw new Error("Set SPEAKLONE_API_TOKEN in env (or .env).");

  const provider = new SpeakloneOpenAICompatibleProvider({ baseUrl, token, model });

  console.log(`[smoke] text=${JSON.stringify(text)} voice=${voice}`);
  const t0 = performance.now();

  let tFirstByte: number | null = null;
  let tFirstPcm: number | null = null;
  const stream = await provider.stream({
    text,
    voice,
    onFirstByte: () => {
      tFirstByte = performance.now();
      console.log(`[smoke] first byte from Speaklone: ${ms(tFirstByte - t0)}`);
    },
  });

  const transform = new SpeakloneStreamToDiscordPcm(() => {
    tFirstPcm = performance.now();
    console.log(`[smoke] first 48k stereo PCM frame: ${ms(tFirstPcm - t0)}`);
  });

  let totalPcmBytes = 0;
  transform.on("data", (chunk: Buffer) => {
    totalPcmBytes += chunk.length;
  });

  stream.audio.pipe(transform);

  await new Promise<void>((resolve, reject) => {
    transform.once("end", resolve);
    transform.once("error", reject);
    stream.audio.once("error", reject);
  });

  const t1 = performance.now();
  const durationSec = totalPcmBytes / (48000 * 2 * 2); // 48 kHz * 2 channels * 2 bytes/sample
  console.log(
    `[smoke] stream complete: total=${ms(t1 - t0)}, pcm bytes=${totalPcmBytes}, audio duration=${durationSec.toFixed(2)}s`,
  );
  if (tFirstByte != null && tFirstPcm != null) {
    console.log(`[smoke] ttfb=${ms(tFirstByte - t0)} ttfa-pcm=${ms(tFirstPcm - t0)} total=${ms(t1 - t0)}`);
  }
}

function ms(v: number): string {
  return `${v.toFixed(1)} ms`;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
