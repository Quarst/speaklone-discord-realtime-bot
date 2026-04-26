import {
  AudioPlayer,
  NoSubscriberBehavior,
  VoiceConnection,
  VoiceConnectionStatus,
  createAudioPlayer,
  entersState,
  joinVoiceChannel,
} from "@discordjs/voice";
import type { VoiceBasedChannel } from "discord.js";
import type { TTSProvider } from "./providers/types.js";
import type { ASRProvider } from "./providers/asr.js";
import type { LLMProvider } from "./providers/llm.js";
import { Metrics, type MetricsSummary } from "./metrics.js";
import { buildAudioResource, playAndAwait } from "./audio/pipeline.js";
import { UtteranceListener } from "./audio/receive.js";
import { AgentLoop } from "./agent/loop.js";
import { log } from "./log.js";

export interface SayResult {
  metrics: MetricsSummary;
  voice: string;
  textLength: number;
}

interface ActiveJob {
  id: string;
  controller: AbortController;
  kind: "say" | "bench";
  startedAt: number;
}

export interface SessionDeps {
  tts: TTSProvider;
  asr: ASRProvider;
  llm: LLMProvider;
  defaultVoice: string;
  agentSystemPrompt: string;
}

export class GuildSession {
  private connection: VoiceConnection | null = null;
  private player: AudioPlayer;
  private active: ActiveJob | null = null;
  private jobCounter = 0;
  private agent: AgentLoop | null = null;
  private listener: UtteranceListener | null = null;
  private selfDeafCurrent = true;
  private currentVoice: string | null = null;

  constructor(
    readonly guildId: string,
    private readonly deps: SessionDeps,
  ) {
    this.player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
    });
    this.player.on("error", (err) => {
      log.error("audio_player_error", { guildId, err: String(err) });
    });
  }

  isConnected(): boolean {
    return this.connection?.state.status === VoiceConnectionStatus.Ready;
  }

  isListening(): boolean {
    return this.agent !== null;
  }

  /** Current sticky voice for this session (falls back to the configured default). */
  getVoice(): string {
    return this.currentVoice ?? this.deps.defaultVoice;
  }

  /** Set a sticky voice for this session. If the agent is running, hot-swap it. */
  setVoice(voice: string): void {
    this.currentVoice = voice;
    this.agent?.setVoice(voice);
  }

  listVoices(): Promise<string[]> {
    return this.deps.tts.listVoices();
  }

  async join(channel: VoiceBasedChannel, opts: { selfDeaf?: boolean } = {}): Promise<void> {
    const selfDeaf = opts.selfDeaf ?? true;
    // If we're already in this channel and Ready with the right deaf state, no-op.
    if (
      this.connection &&
      this.connection.joinConfig.channelId === channel.id &&
      this.connection.state.status === VoiceConnectionStatus.Ready &&
      this.selfDeafCurrent === selfDeaf
    ) {
      return;
    }

    this.teardownConnection();

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf,
      selfMute: false,
    });
    this.selfDeafCurrent = selfDeaf;

    connection.on("stateChange", (oldState, newState) => {
      log.debug("voice_state", {
        guildId: this.guildId,
        from: oldState.status,
        to: newState.status,
      });
    });
    connection.on("error", (err) => {
      log.error("voice_connection_error", { guildId: this.guildId, err: String(err) });
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        this.teardownConnection();
      }
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
    } catch (err) {
      connection.destroy();
      throw new Error(`Failed to join voice channel within 15s: ${String(err)}`);
    }

    connection.subscribe(this.player);
    this.connection = connection;
  }

  async leave(): Promise<void> {
    this.stopAgent();
    this.cancelActive("leave");
    this.teardownConnection();
  }

  /** Cancel any in-flight job. Returns true if something was cancelled. */
  cancelActive(reason: string): boolean {
    if (!this.active) return false;
    const job = this.active;
    this.active = null;
    job.controller.abort(new Error(`cancelled: ${reason}`));
    this.player.stop(true);
    log.debug("cancelled_job", { guildId: this.guildId, jobId: job.id, reason });
    return true;
  }

  async say(text: string, voice?: string | null): Promise<SayResult> {
    if (!this.connection || this.connection.state.status !== VoiceConnectionStatus.Ready) {
      throw new UserFacingError("Bot is not connected to a voice channel. Use /join first.");
    }
    // /say takes over the channel: stop agent mode if it's running.
    this.stopAgent();
    // Supersede any previous /say.
    this.cancelActive("new say");

    const chosenVoice = voice?.trim() || this.getVoice();
    const metrics = new Metrics();
    const controller = new AbortController();
    const job: ActiveJob = {
      id: `say-${++this.jobCounter}`,
      controller,
      kind: "say",
      startedAt: Date.now(),
    };
    this.active = job;

    metrics.mark("request_sent");
    let stream;
    try {
      stream = await this.deps.tts.stream({
        text,
        voice: chosenVoice,
        signal: controller.signal,
        onFirstByte: () => metrics.mark("first_byte"),
      });
    } catch (err) {
      this.active = null;
      throw err;
    }

    const { resource, dispose } = buildAudioResource(stream, metrics);
    try {
      await playAndAwait(this.player, resource, metrics, { abortSignal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted) {
        // Expected: someone cancelled us. Swallow so we still return metrics.
      } else {
        throw err;
      }
    } finally {
      dispose();
      if (this.active?.id === job.id) this.active = null;
    }

    return {
      metrics: metrics.summary(),
      voice: chosenVoice,
      textLength: text.length,
    };
  }

  async bench(text: string, voice?: string | null): Promise<BenchResult> {
    if (!this.connection || this.connection.state.status !== VoiceConnectionStatus.Ready) {
      throw new UserFacingError("Bot is not connected to a voice channel. Use /join first.");
    }
    this.stopAgent();
    this.cancelActive("new bench");

    const chosenVoice = voice?.trim() || this.getVoice();

    // --- One-shot pass ---
    const oneShot = await this.deps.tts.oneShot({ text, voice: chosenVoice, format: "wav" });

    // --- Streaming pass (actually played to channel so users hear the win) ---
    const streamResult = await this.say(text, chosenVoice);

    const streamTtfb = streamResult.metrics.ttfb_ms ?? Number.NaN;
    const streamTtfa = streamResult.metrics.ttf_discord_ms ?? Number.NaN;

    return {
      voice: chosenVoice,
      textLength: text.length,
      oneShot: {
        ttfbMs: oneShot.ttfbMs,
        totalMs: oneShot.totalMs,
        bytes: oneShot.buffer.byteLength,
        contentType: oneShot.contentType,
      },
      streaming: {
        ttfbMs: streamTtfb,
        ttfDiscordMs: streamTtfa,
        playbackEndMs: streamResult.metrics.playback_end_ms,
        streamEndMs: streamResult.metrics.stream_end_ms,
      },
      savings: {
        ttfb_ms_saved: finiteOrNull(oneShot.ttfbMs - streamTtfb),
        ttfa_vs_oneshot_total_ms_saved: finiteOrNull(oneShot.totalMs - streamTtfa),
      },
    };
  }

  /**
   * Flip into full-duplex agent mode: listen for speech in the voice
   * channel, transcribe with Speaklone ASR, generate a reply with the local
   * LLM provider, stream it back through Speaklone TTS.
   */
  async listen(channel: VoiceBasedChannel, voice?: string | null): Promise<void> {
    // Need to not be self-deafened — re-join if necessary.
    await this.join(channel, { selfDeaf: false });
    if (!this.connection) throw new Error("no connection after join");

    this.cancelActive("listen");
    this.stopAgent();

    const chosenVoice = voice?.trim() || this.getVoice();

    const listener = new UtteranceListener(this.connection, {
      silenceMs: 700,
      minUtteranceSec: 0.35,
    });
    const agent = new AgentLoop(
      {
        listener,
        asr: this.deps.asr,
        llm: this.deps.llm,
        tts: this.deps.tts,
        player: this.player,
      },
      {
        voice: chosenVoice,
        systemPrompt: this.deps.agentSystemPrompt,
      },
    );
    agent.start();
    this.listener = listener;
    this.agent = agent;
    log.info("agent_started", { guildId: this.guildId, voice: chosenVoice });
  }

  /** Stop agent mode but keep the voice connection. */
  stopListening(): boolean {
    if (!this.agent) return false;
    this.stopAgent();
    return true;
  }

  private stopAgent(): void {
    if (!this.agent) return;
    try {
      this.agent.stop();
    } catch (err) {
      log.warn("agent_stop_error", { err: String(err) });
    }
    this.agent = null;
    this.listener = null;
  }

  private teardownConnection(): void {
    if (!this.connection) return;
    try {
      this.connection.destroy();
    } catch (err) {
      log.warn("teardown_error", { guildId: this.guildId, err: String(err) });
    }
    this.connection = null;
  }
}

export interface BenchResult {
  voice: string;
  textLength: number;
  oneShot: {
    ttfbMs: number;
    totalMs: number;
    bytes: number;
    contentType: string;
  };
  streaming: {
    ttfbMs: number;
    ttfDiscordMs: number;
    playbackEndMs: number | null;
    streamEndMs: number | null;
  };
  savings: {
    ttfb_ms_saved: number | null;
    ttfa_vs_oneshot_total_ms_saved: number | null;
  };
}

function finiteOrNull(x: number): number | null {
  return Number.isFinite(x) ? Math.round(x * 100) / 100 : null;
}

export class UserFacingError extends Error {}

export class SessionManager {
  private sessions = new Map<string, GuildSession>();

  constructor(private readonly deps: SessionDeps) {}

  get(guildId: string): GuildSession {
    let session = this.sessions.get(guildId);
    if (!session) {
      session = new GuildSession(guildId, this.deps);
      this.sessions.set(guildId, session);
    }
    return session;
  }

  async destroyAll(): Promise<void> {
    for (const s of this.sessions.values()) {
      try {
        await s.leave();
      } catch {
        /* best effort */
      }
    }
    this.sessions.clear();
  }
}
