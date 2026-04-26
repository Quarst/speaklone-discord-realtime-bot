import {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
} from "discord.js";
import { SpeakloneHttpError, SpeakloneOpenAICompatibleProvider } from "./providers/speaklone.js";
import { SpeakloneASRProvider } from "./providers/asr.js";
import { OllamaProvider } from "./providers/llm.js";
import type { AppConfig } from "./config.js";
import { SessionManager, UserFacingError, type BenchResult, type SayResult } from "./sessions.js";
import { log, setLogLevel } from "./log.js";

export interface Bot {
  client: Client;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createBot(cfg: AppConfig): Bot {
  setLogLevel(cfg.LOG_LEVEL);

  const tts = new SpeakloneOpenAICompatibleProvider({
    baseUrl: cfg.SPEAKLONE_BASE_URL,
    token: cfg.SPEAKLONE_API_TOKEN,
    model: cfg.SPEAKLONE_MODEL,
  });
  const asr = new SpeakloneASRProvider({
    baseUrl: cfg.SPEAKLONE_BASE_URL,
    token: cfg.SPEAKLONE_API_TOKEN,
    model: cfg.SPEAKLONE_ASR_MODEL,
  });
  const llm = new OllamaProvider({
    baseUrl: cfg.OLLAMA_BASE_URL,
    model: cfg.OLLAMA_MODEL,
    keepAlive: cfg.OLLAMA_KEEP_ALIVE,
  });
  const sessions = new SessionManager({
    tts,
    asr,
    llm,
    defaultVoice: cfg.SPEAKLONE_DEFAULT_VOICE,
    agentSystemPrompt: cfg.AGENT_SYSTEM_PROMPT,
  });

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  });

  client.once(Events.ClientReady, (c) => {
    log.info("ready", { user: c.user.tag, guilds: c.guilds.cache.size });
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (interaction.isAutocomplete()) {
      try {
        await handleAutocomplete(interaction, sessions);
      } catch (err) {
        log.warn("autocomplete_error", { cmd: interaction.commandName, err: String(err) });
        try {
          await interaction.respond([]);
        } catch {
          /* best effort */
        }
      }
      return;
    }
    if (!interaction.isChatInputCommand()) return;
    try {
      await dispatch(interaction, sessions);
    } catch (err) {
      log.error("command_error", {
        cmd: interaction.commandName,
        err: String(err),
      });
      await safeReply(interaction, formatError(err));
    }
  });

  return {
    client,
    async start() {
      await client.login(cfg.DISCORD_BOT_TOKEN);
    },
    async stop() {
      await sessions.destroyAll();
      await client.destroy();
    },
  };
}

// Cache the Speaklone voice list for autocomplete so fast typing doesn't
// hammer /v1/voices on every keystroke.
const VOICE_CACHE_TTL_MS = 30_000;
let voiceCache: { at: number; voices: string[] } | null = null;

async function getCachedVoices(sessions: SessionManager, guildId: string): Promise<string[]> {
  const now = Date.now();
  if (voiceCache && now - voiceCache.at < VOICE_CACHE_TTL_MS) return voiceCache.voices;
  const voices = await sessions.get(guildId).listVoices();
  voiceCache = { at: now, voices };
  return voices;
}

async function handleAutocomplete(
  interaction: AutocompleteInteraction,
  sessions: SessionManager,
): Promise<void> {
  if (interaction.commandName !== "voice") {
    await interaction.respond([]);
    return;
  }
  const focused = interaction.options.getFocused(true);
  if (focused.name !== "name" || !interaction.guildId) {
    await interaction.respond([]);
    return;
  }
  const voices = await getCachedVoices(sessions, interaction.guildId);
  const query = focused.value.toLowerCase();
  const matches = (query ? voices.filter((v) => v.toLowerCase().includes(query)) : voices).slice(
    0,
    25,
  );
  await interaction.respond(matches.map((v) => ({ name: v, value: v })));
}

async function dispatch(
  interaction: ChatInputCommandInteraction,
  sessions: SessionManager,
): Promise<void> {
  const { commandName, guildId } = interaction;
  if (!guildId) {
    await interaction.reply({
      content: "This bot only works inside a server.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const session = sessions.get(guildId);

  switch (commandName) {
    case "join": {
      const member = await interaction.guild!.members.fetch(interaction.user.id);
      const channel = member.voice.channel;
      if (!channel) {
        await interaction.reply({
          content: "Join a voice channel first, then run /join.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await session.join(channel);
      await interaction.editReply(`Connected to **${channel.name}**.`);
      return;
    }
    case "leave": {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await session.leave();
      await interaction.editReply("Disconnected.");
      return;
    }
    case "stop": {
      const cancelled = session.cancelActive("user /stop");
      await interaction.reply({
        content: cancelled ? "Stopped." : "Nothing is playing.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    case "say": {
      const text = interaction.options.getString("text", true);
      const voice = interaction.options.getString("voice", false) ?? undefined;
      await interaction.deferReply();
      const result = await session.say(text, voice);
      await interaction.editReply(renderSayReply(result, voice));
      return;
    }
    case "bench": {
      const text = interaction.options.getString("text", true);
      const voice = interaction.options.getString("voice", false) ?? undefined;
      await interaction.deferReply();
      const result = await session.bench(text, voice);
      await interaction.editReply(renderBenchReply(result));
      return;
    }
    case "listen": {
      const member = await interaction.guild!.members.fetch(interaction.user.id);
      const channel = member.voice.channel;
      if (!channel) {
        await interaction.reply({
          content: "Join a voice channel first, then run /listen.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const voice = interaction.options.getString("voice", false) ?? undefined;
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await session.listen(channel, voice);
      await interaction.editReply(
        `Listening in **${channel.name}**. Speak and I'll reply. Use \`/unlisten\` to turn it off.`,
      );
      return;
    }
    case "unlisten": {
      const stopped = session.stopListening();
      await interaction.reply({
        content: stopped ? "Stopped listening." : "Not in agent mode.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    case "voice": {
      const name = interaction.options.getString("name", true).trim();
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const voices = await session.listVoices();
      if (voices.length && !voices.includes(name)) {
        await interaction.editReply(
          `Voice \`${name}\` not found. Try \`/voices\` to see the full list.`,
        );
        return;
      }
      session.setVoice(name);
      const suffix = session.isListening() ? " (hot-swapped on active agent)" : "";
      await interaction.editReply(`Voice set to \`${name}\`${suffix}.`);
      return;
    }
    case "voices": {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const voices = await session.listVoices();
      if (!voices.length) {
        await interaction.editReply("No voices returned by Speaklone.");
        return;
      }
      const current = session.getVoice();
      const lines = voices.map((v) => (v === current ? `- **${v}** (current)` : `- ${v}`));
      await interaction.editReply(lines.join("\n").slice(0, 1900));
      return;
    }
    default:
      await interaction.reply({
        content: `Unknown command: ${commandName}`,
        flags: MessageFlags.Ephemeral,
      });
  }
}

function renderSayReply(result: SayResult, voiceArg: string | undefined): string {
  const m = result.metrics;
  return [
    `**Spoke ${result.textLength} chars** with voice \`${result.voice}\`${voiceArg ? "" : " (default)"}.`,
    `- time to first byte (Speaklone): \`${fmtMs(m.ttfb_ms)}\``,
    `- time to first audible frame (Discord): \`${fmtMs(m.ttf_discord_ms)}\``,
    `- stream end: \`${fmtMs(m.stream_end_ms)}\` / playback end: \`${fmtMs(m.playback_end_ms)}\``,
  ].join("\n");
}

function renderBenchReply(r: BenchResult): string {
  return [
    `**Bench** voice=\`${r.voice}\` chars=${r.textLength}`,
    `- one-shot: ttfb \`${fmtMs(r.oneShot.ttfbMs)}\`, total \`${fmtMs(r.oneShot.totalMs)}\` (${formatBytes(r.oneShot.bytes)}, ${r.oneShot.contentType})`,
    `- streaming: ttfb \`${fmtMs(r.streaming.ttfbMs)}\`, ttf-discord \`${fmtMs(r.streaming.ttfDiscordMs)}\`, stream-end \`${fmtMs(r.streaming.streamEndMs)}\`, playback-end \`${fmtMs(r.streaming.playbackEndMs)}\``,
    `- streaming saved \`${fmtMs(r.savings.ttfa_vs_oneshot_total_ms_saved)}\` before first audible frame vs one-shot total`,
  ].join("\n");
}

function fmtMs(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "n/a";
  return `${v.toFixed(1)} ms`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatError(err: unknown): string {
  if (err instanceof UserFacingError) return err.message;
  if (err instanceof SpeakloneHttpError) {
    if (err.status === 401 || err.status === 403) {
      return "Speaklone auth failed. Check SPEAKLONE_API_TOKEN.";
    }
    return `Speaklone returned ${err.status}: ${err.message}`;
  }
  if (err instanceof Error && err.message.includes("ECONNREFUSED")) {
    return `Could not reach Speaklone at its base URL. Is the local API running?`;
  }
  return `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
}

async function safeReply(interaction: ChatInputCommandInteraction, content: string): Promise<void> {
  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content });
    } else {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
  } catch (err) {
    log.warn("reply_failed", { err: String(err) });
  }
}
