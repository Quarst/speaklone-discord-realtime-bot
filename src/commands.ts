import { SlashCommandBuilder } from "discord.js";

export const commandDefinitions = [
  new SlashCommandBuilder()
    .setName("join")
    .setDescription("Join your current voice channel.")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("leave")
    .setDescription("Disconnect from the voice channel.")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("say")
    .setDescription("Speak a line in the voice channel using Speaklone streaming TTS.")
    .addStringOption((opt) =>
      opt.setName("text").setDescription("What Speaklone should say.").setRequired(true).setMaxLength(1500),
    )
    .addStringOption((opt) =>
      opt
        .setName("voice")
        .setDescription("Voice id (defaults to the configured SPEAKLONE_DEFAULT_VOICE).")
        .setRequired(false),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Cancel the currently speaking line.")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("bench")
    .setDescription("Benchmark streaming vs one-shot TTS for the same text.")
    .addStringOption((opt) =>
      opt
        .setName("text")
        .setDescription("Text to benchmark.")
        .setRequired(true)
        .setMaxLength(1500),
    )
    .addStringOption((opt) =>
      opt.setName("voice").setDescription("Voice id (optional).").setRequired(false),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("listen")
    .setDescription("Start full-duplex agent mode: listen, transcribe, reply with Ollama + Speaklone.")
    .addStringOption((opt) =>
      opt.setName("voice").setDescription("Voice id for replies (optional).").setRequired(false),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("unlisten")
    .setDescription("Exit agent mode; bot stays in the voice channel and stops listening.")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("voice")
    .setDescription("Change the sticky voice for this server. Hot-swaps agent mode if active.")
    .addStringOption((opt) =>
      opt
        .setName("name")
        .setDescription("Voice id (type to autocomplete from Speaklone's voice list).")
        .setRequired(true)
        .setAutocomplete(true),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("voices")
    .setDescription("List voices available on the local Speaklone server.")
    .toJSON(),
] as const;

export type SupportedCommand =
  | "join"
  | "leave"
  | "say"
  | "stop"
  | "bench"
  | "listen"
  | "unlisten"
  | "voice"
  | "voices";
