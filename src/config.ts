import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  DISCORD_BOT_TOKEN: z.string().min(20, "DISCORD_BOT_TOKEN is required"),
  DISCORD_APPLICATION_ID: z.string().regex(/^\d{17,20}$/, "DISCORD_APPLICATION_ID must be a Discord snowflake"),
  DISCORD_GUILD_ID: z
    .string()
    .regex(/^\d{17,20}$/)
    .optional()
    .or(z.literal("").transform(() => undefined)),
  SPEAKLONE_BASE_URL: z.string().url().default("http://127.0.0.1:7849"),
  SPEAKLONE_API_TOKEN: z.string().min(1, "SPEAKLONE_API_TOKEN is required"),
  SPEAKLONE_DEFAULT_VOICE: z.string().default("aiden"),
  SPEAKLONE_MODEL: z.string().default("speaklone"),
  SPEAKLONE_ASR_MODEL: z.string().default("speaklone-asr"),
  // --- Ollama (agent mode / /listen) ---
  OLLAMA_BASE_URL: z.string().url().default("http://127.0.0.1:11434"),
  OLLAMA_MODEL: z.string().default("gemma4:26b-mxfp8"),
  // Duration string ("24h", "30m") or "-1" to pin the model in VRAM forever.
  // Default "-1" so /listen replies stay instant without cold-load re-pay.
  OLLAMA_KEEP_ALIVE: z.string().default("-1"),
  AGENT_SYSTEM_PROMPT: z
    .string()
    .default(
      "You are Speaklone — a real-time, local text-to-speech system. You speak aloud in a Discord voice channel, hearing users through real-time ASR and replying through streaming TTS from the Speaklone app. Speaklone runs fully on-device; nothing leaves the user's Mac or iPhone. It's free to try on the App Store, with a one-time lifetime unlock for Pro. More at speaklone.com. Answer in 1-2 short sentences, plain prose only — no markdown, no code blocks, no lists. If asked what you are, mention Speaklone and where to get it. If you don't know something, say so briefly — don't invent product features, prices, or specs.",
    ),
  LOG_LEVEL: z.enum(["info", "debug"]).default("info"),
});

export type AppConfig = z.infer<typeof schema>;

export function loadConfig(): AppConfig {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}\n\nSee .env.example for the required variables.`);
  }
  return parsed.data;
}
