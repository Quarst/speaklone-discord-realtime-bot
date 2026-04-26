import type { AudioPlayer } from "@discordjs/voice";
import type { TTSProvider } from "../providers/types.js";
import type { ASRProvider } from "../providers/asr.js";
import type { LLMProvider, ChatMessage } from "../providers/llm.js";
import type { UtteranceListener, UtteranceResult } from "../audio/receive.js";
import { SentenceChunker } from "./chunker.js";
import { buildAudioResource, playAndAwait } from "../audio/pipeline.js";
import { Metrics } from "../metrics.js";
import { log } from "../log.js";

export interface AgentOptions {
  voice: string;
  systemPrompt: string;
  /** Persist this many prior messages as LLM context. Default 10 (roughly 5 back-and-forth turns). */
  historyTurns?: number;
  /** Ignore utterances shorter than this many seconds (probably coughs). Default 0.35s. */
  minUtteranceSec?: number;
}

/**
 * AgentLoop — wires an UtteranceListener (what the bot hears) to an LLM and
 * back out through the existing TTS pipeline. One active utterance at a
 * time: if a new utterance arrives while the prior response is still being
 * generated or spoken, we cancel the prior job ("barge-in").
 */
export class AgentLoop {
  private active: AbortController | null = null;
  private readonly history: ChatMessage[] = [];
  private stopped = false;

  constructor(
    private readonly deps: {
      listener: UtteranceListener;
      asr: ASRProvider;
      llm: LLMProvider;
      tts: TTSProvider;
      player: AudioPlayer;
    },
    private readonly opts: AgentOptions,
  ) {}

  setVoice(voice: string): void {
    this.opts.voice = voice;
  }

  start(): void {
    this.deps.listener.on("utterance", (u) => {
      if (this.stopped) return;
      this.handleUtterance(u).catch((err) => {
        log.error("agent_handle_error", { err: String(err) });
      });
    });
    this.deps.listener.on("speakingStart", (userId) => {
      // Barge-in: if someone starts talking while we're mid-response, stop
      // the response so the new utterance gets priority.
      if (this.active) {
        log.debug("barge_in", { userId });
        this.active.abort(new Error("barge-in"));
      }
    });
    this.deps.listener.start();
  }

  stop(): void {
    this.stopped = true;
    this.active?.abort(new Error("agent stopped"));
    this.deps.listener.stop();
  }

  private async handleUtterance(u: UtteranceResult): Promise<void> {
    // Supersede whatever came before.
    this.active?.abort(new Error("new utterance"));
    const controller = new AbortController();
    this.active = controller;

    let userText: string;
    try {
      const asr = await this.deps.asr.transcribe({
        audio: u.wav,
        mimeType: "audio/wav",
        signal: controller.signal,
      });
      userText = asr.text.trim();
      log.info("asr_result", {
        userId: u.userId,
        durationSec: round(u.durationSec),
        asrMs: asr.totalMs,
        text: userText,
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      log.error("asr_error", { err: String(err) });
      return;
    }

    if (!userText) {
      log.debug("asr_empty");
      if (this.active === controller) this.active = null;
      return;
    }

    this.history.push({ role: "user", content: userText });

    const messages: ChatMessage[] = [
      { role: "system", content: this.opts.systemPrompt },
      ...this.truncatedHistory(),
    ];

    const chunker = new SentenceChunker();
    const assistantBuf: string[] = [];
    const ttsQueue = new SerialTtsQueue(this.deps.tts, this.deps.player, this.opts.voice);

    try {
      for await (const { delta, done } of this.deps.llm.chat({
        messages,
        signal: controller.signal,
      })) {
        if (controller.signal.aborted) break;
        if (delta) {
          assistantBuf.push(delta);
          for (const phrase of chunker.push(delta)) {
            log.info("agent_phrase_enqueued", { phrase });
            ttsQueue.enqueue(phrase, controller.signal);
          }
        }
        if (done) break;
      }
      for (const phrase of chunker.finish()) {
        log.info("agent_phrase_enqueued", { phrase, tail: true });
        ttsQueue.enqueue(phrase, controller.signal);
      }
      await ttsQueue.drain();
    } catch (err) {
      if (!controller.signal.aborted) {
        log.error("agent_llm_error", { err: String(err) });
      }
      ttsQueue.cancel();
    }

    const assistantText = assistantBuf.join("").trim();
    if (assistantText) this.history.push({ role: "assistant", content: assistantText });
    if (this.active === controller) this.active = null;
  }

  private truncatedHistory(): ChatMessage[] {
    const maxTurns = this.opts.historyTurns ?? 10;
    if (this.history.length <= maxTurns) return [...this.history];
    return this.history.slice(this.history.length - maxTurns);
  }
}

/**
 * Speak phrases one at a time on the shared player. Each phrase must finish
 * (or abort) before the next starts — otherwise we'd trample Speaklone's
 * single-flight GenerationQueue AND the Discord player.
 */
class SerialTtsQueue {
  private tail: Promise<void> = Promise.resolve();
  private cancelled = false;

  constructor(
    private readonly tts: TTSProvider,
    private readonly player: AudioPlayer,
    private readonly voice: string,
  ) {}

  enqueue(phrase: string, signal: AbortSignal): void {
    if (this.cancelled) return;
    this.tail = this.tail.then(() => this.speakOne(phrase, signal));
  }

  async drain(): Promise<void> {
    await this.tail;
  }

  cancel(): void {
    this.cancelled = true;
  }

  private async speakOne(phrase: string, signal: AbortSignal): Promise<void> {
    if (this.cancelled || signal.aborted) return;
    const metrics = new Metrics();
    metrics.mark("request_sent");
    try {
      const stream = await this.tts.stream({
        text: phrase,
        voice: this.voice,
        signal,
        onFirstByte: () => metrics.mark("first_byte"),
      });
      const { resource, dispose } = buildAudioResource(stream, metrics);
      try {
        await playAndAwait(this.player, resource, metrics, { abortSignal: signal });
      } finally {
        dispose();
      }
      log.info("agent_tts_phrase", {
        phrase,
        ttfbMs: metrics.summary().ttfb_ms,
        ttfDiscordMs: metrics.summary().ttf_discord_ms,
      });
    } catch (err) {
      if (!signal.aborted) {
        log.warn("agent_tts_error", { phrase, err: String(err) });
      }
    }
  }
}

function round(x: number): number {
  return Math.round(x * 100) / 100;
}
