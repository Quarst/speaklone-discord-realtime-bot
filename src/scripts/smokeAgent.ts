/**
 * Offline smoke test for the agent path (no Discord). Exercises, end-to-end:
 *
 *   1. Speaklone TTS one-shot to synthesize a test prompt as WAV bytes
 *      (simulates what the bot would receive from a user via Discord voice).
 *   2. Speaklone ASR to transcribe those bytes back to text.
 *   3. Ollama streaming chat to generate a reply.
 *   4. Sentence chunker to validate phrase splitting.
 *
 * Verifies the whole non-Discord half of the full-duplex bot. Requires:
 *   - SPEAKLONE_BASE_URL + SPEAKLONE_API_TOKEN (Speaklone local API)
 *   - OLLAMA_BASE_URL + OLLAMA_MODEL (local Ollama)
 *
 * Usage:
 *   tsx src/scripts/smokeAgent.ts "Hello, what time is it?"
 */
import "dotenv/config";
import { performance } from "node:perf_hooks";
import { SpeakloneOpenAICompatibleProvider } from "../providers/speaklone.js";
import { SpeakloneASRProvider } from "../providers/asr.js";
import { OllamaProvider } from "../providers/llm.js";
import { SentenceChunker } from "../agent/chunker.js";

async function main(): Promise<void> {
  const prompt = process.argv.slice(2).join(" ").trim() || "Hello, what time is it?";
  const baseUrl = process.env.SPEAKLONE_BASE_URL ?? "http://127.0.0.1:7849";
  const token = process.env.SPEAKLONE_API_TOKEN;
  const voice = process.env.SPEAKLONE_DEFAULT_VOICE ?? "aiden";
  const ttsModel = process.env.SPEAKLONE_MODEL ?? "speaklone";
  const asrModel = process.env.SPEAKLONE_ASR_MODEL ?? "speaklone-asr";
  const ollamaBase = process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434";
  const ollamaModel = process.env.OLLAMA_MODEL ?? "gemma4:26b-mxfp8";
  if (!token) throw new Error("Set SPEAKLONE_API_TOKEN in env (or .env).");

  const tts = new SpeakloneOpenAICompatibleProvider({ baseUrl, token, model: ttsModel });
  const asr = new SpeakloneASRProvider({ baseUrl, token, model: asrModel });
  const llm = new OllamaProvider({ baseUrl: ollamaBase, model: ollamaModel });

  // --- Step 1: synth a WAV clip of the prompt (stands in for Discord-captured audio).
  console.log(`[agent-smoke] prompt: ${JSON.stringify(prompt)}`);
  const t0 = performance.now();
  const clip = await tts.oneShot({ text: prompt, voice, format: "wav" });
  console.log(
    `[agent-smoke] tts oneShot: ${ms(clip.totalMs)} (${clip.buffer.byteLength} bytes, ${clip.contentType})`,
  );

  // --- Step 2: transcribe the clip.
  const asrResult = await asr.transcribe({ audio: clip.buffer, mimeType: "audio/wav" });
  console.log(
    `[agent-smoke] asr: ${ms(asrResult.totalMs)} text=${JSON.stringify(asrResult.text)}`,
  );

  // --- Step 3: stream a reply from Ollama, phrase-chunked.
  const chunker = new SentenceChunker();
  const system =
    process.env.AGENT_SYSTEM_PROMPT ??
    "You are a concise voice assistant in a Discord voice channel. Answer in 1-2 short sentences. Use plain prose — no markdown, no code blocks, no lists.";

  const llmStart = performance.now();
  let firstTokenAt: number | null = null;
  const phrases: { phrase: string; elapsedMs: number }[] = [];
  let fullReply = "";

  for await (const { delta, done } of llm.chat({
    messages: [
      { role: "system", content: system },
      { role: "user", content: asrResult.text || prompt },
    ],
    onFirstToken: () => {
      firstTokenAt = performance.now() - llmStart;
      console.log(`[agent-smoke] ollama first token: ${ms(firstTokenAt)}`);
    },
  })) {
    if (delta) {
      fullReply += delta;
      for (const p of chunker.push(delta)) {
        phrases.push({ phrase: p, elapsedMs: performance.now() - llmStart });
      }
    }
    if (done) break;
  }
  for (const p of chunker.finish()) {
    phrases.push({ phrase: p, elapsedMs: performance.now() - llmStart });
  }
  const llmTotal = performance.now() - llmStart;
  console.log(`[agent-smoke] ollama stream complete: total=${ms(llmTotal)}`);
  console.log(`[agent-smoke] reply: ${JSON.stringify(fullReply.trim())}`);
  console.log(`[agent-smoke] phrases:`);
  for (const [i, p] of phrases.entries()) {
    console.log(`  [${i}] t+${ms(p.elapsedMs)}: ${JSON.stringify(p.phrase)}`);
  }

  const firstPhrase = phrases[0];
  const totalWall = performance.now() - t0;
  console.log(
    `[agent-smoke] summary: tts=${ms(clip.totalMs)} asr=${ms(asrResult.totalMs)} llm-first-token=${ms(firstTokenAt)} llm-first-phrase=${ms(firstPhrase?.elapsedMs)} llm-total=${ms(llmTotal)} wall=${ms(totalWall)}`,
  );
}

function ms(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "n/a";
  return `${v.toFixed(1)} ms`;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
