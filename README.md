# Speaklone Discord Realtime Demo Bot (prototype)

A small Discord bot that demonstrates **low-latency streaming TTS** from the
[Speaklone](https://speaklone.app) local API directly into a Discord voice
channel. The goal is to make "audio starts before the full synthesis finishes"
obvious and measurable to demo viewers.

Unlike tools that deliver TTS as voice-note attachments, this bot:

- opens a `POST /v1/audio/speech` stream against the Speaklone local API
  (`stream=true`, `response_format=pcm`, raw chunked `audio/l16`),
- feeds those bytes through a ~100-line in-process Node `Transform`
  that upsamples 24 kHz → 48 kHz with linear interpolation, and upmixes
  mono → stereo,
- hands the resulting 48 kHz stereo PCM to `@discordjs/voice` via
  `StreamType.Raw`, which Opus-encodes and starts sending frames to
  Discord as soon as the player's initial buffer (≈100 ms of audio)
  is ready.

No ffmpeg, no subprocess, no native media dependency — just pure JS
sitting between Speaklone and `@discordjs/opus`.

The `/bench` command quantifies the win vs a traditional "wait for the whole
file" one-shot.

---

## Prerequisites

- Node.js **22+** (Node 23 is fine). The project is ESM.
- A Mac running Speaklone with the **Local API** enabled in Settings.
- A Discord application with a bot user. See "Discord setup" below.

## One-time setup

```bash
cd prototypes/discord-realtime-bot
cp .env.example .env
# edit .env with your DISCORD_BOT_TOKEN, DISCORD_APPLICATION_ID, SPEAKLONE_API_TOKEN
npm install
```

## Discord setup

1. Go to https://discord.com/developers/applications → **New Application**.
2. Under **Bot**: reset token, copy into `DISCORD_BOT_TOKEN`. Leave "message
   content intent" **off**; this bot only uses slash commands and voice.
3. Copy the application's "Application ID" into `DISCORD_APPLICATION_ID`.
4. Under **OAuth2 → URL Generator**, tick scopes `bot` + `applications.commands`,
   and bot permissions: `Connect`, `Speak`, `Use Slash Commands`. Open the
   resulting URL and invite the bot into your test server.
5. (Optional) Copy your test server ID into `DISCORD_GUILD_ID` so registered
   slash commands appear instantly (global commands take up to an hour).

## Speaklone setup

1. Open the Speaklone app.
2. **Settings → Local API → Enable**.
3. Copy the bearer token into `SPEAKLONE_API_TOKEN`.
4. Confirm `SPEAKLONE_BASE_URL` matches (default: `http://127.0.0.1:7849`).
5. Verify reachability: `curl http://127.0.0.1:7849/status` should return
   `{"status":"ok",...}`.

## Run

```bash
# 1. Register slash commands (once, or after commands.ts changes)
npm run register

# 2. Start the bot
npm start
```

Then in Discord:

```
/join                    # joins your current voice channel
/say text:"Hello from Speaklone streaming." voice:aiden
/stop                    # cancels current playback
/bench text:"The quick brown fox jumps over the lazy dog."
/listen voice:aiden      # full-duplex agent: hears you, replies with Ollama + Speaklone
/unlisten                # exit agent mode (stay in channel)
/voices                  # list available Speaklone voices
/voice name:maeve        # set the sticky voice for this server (hot-swaps /listen)
/leave
```

## Changing voices

- `/voices` lists everything Speaklone's local `/v1/voices` endpoint returns and
  marks the one currently in use.
- `/voice name:<id>` sets a **sticky session voice** — `/say` and `/listen`
  calls with no `voice:` arg will use it. If `/listen` is active, the voice
  hot-swaps on the running agent without tearing anything down. The `name`
  option autocompletes against the live voice list.

## Full-duplex agent mode (`/listen`)

`/listen` flips the bot into a local voice assistant:

1. Speaklone ASR transcribes each utterance it hears in the voice channel.
2. A local Ollama model (default `gemma4:26b-mxfp8`) generates a reply.
3. Each complete sentence is streamed back through Speaklone TTS as it arrives,
   so the bot starts talking before the model has finished writing.

New environment variables (already in `.env.example`):

```
SPEAKLONE_ASR_MODEL=speaklone-asr
OLLAMA_BASE_URL=http://127.0.0.1:11434
OLLAMA_MODEL=gemma4:26b-mxfp8
# AGENT_SYSTEM_PROMPT=...   # override the default "brief voice assistant" prompt
```

Barge-in is handled automatically: if someone starts talking while the bot is
still mid-reply, the current response is cancelled and the new utterance gets
priority. `/say` and `/bench` exit agent mode for the duration of the call.

Ollama is invoked with `think: false` so thinking-capable models (gemma4,
qwen3, deepseek-r1) skip their chain-of-thought pass — first-token latency
otherwise includes the hidden reasoning phase, which was adding ~2 s to
replies in testing.

**Conversation memory.** The agent keeps a sliding window of the last
**10 messages** (roughly 5 back-and-forth turns) and prepends the system
prompt on every request. History lives per-`/listen` session on the
`AgentLoop` instance and is discarded by `/unlisten`, `/leave`, or bot
restart. Tune via `historyTurns` in `AgentOptions` — longer windows mean
more context but larger prompts and slower first-token latency.

## Smoke test (no Discord needed)

Validates the Speaklone → raw PCM → 48kStereoPCM path end-to-end on your
machine, without spinning up the Discord client. Useful for debugging
before you wire up credentials:

```bash
npm run smoke:stream -- "Streaming hello from Speaklone."
```

### Agent path smoke test

Validates the non-Discord half of the `/listen` flow — synthesizes a prompt,
transcribes it back, and streams an Ollama reply through the sentence chunker.
Requires a running Ollama with `OLLAMA_MODEL` pulled.

```bash
npm run smoke:agent -- "What's two plus two?"
```

Expected output (timings will vary):

```
[smoke] text="Streaming hello from Speaklone." voice=aiden
[smoke] first byte from Speaklone: 618.3 ms
[smoke] first 48k stereo PCM frame: 622.5 ms
[smoke] stream complete: total=2110.8 ms, pcm bytes=491520, audio duration=2.56s
```

## Architecture

```
Discord client
   ▼ (slash commands)
src/bot.ts          — command router + reply formatting
   ▼
src/sessions.ts     — one GuildSession per guild: voice connection, AudioPlayer,
                      active-job AbortController, supersede/cancel rules
   ▼
src/audio/pipeline.ts — SpeakloneStreamToDiscordPcm (Node Transform):
                        24k→48k linear interp, mono→stereo. Input is raw
                        signed-16 PCM straight off the wire (no WAV header
                        to strip). Output handed to createAudioResource
                        as StreamType.Raw.
   ▼
src/providers/speaklone.ts — SpeakloneOpenAICompatibleProvider:
                             POST /v1/audio/speech with stream=true
                             (falls back to oneShot for /bench)
   ▼
Speaklone local API
```

`src/providers/types.ts` defines the `TTSProvider` interface so you can swap
in a different backend (e.g. OpenAI, ElevenLabs) while reusing every Discord
wire-level concern. Both `stream()` and `oneShot()` are exposed on the
interface because `/bench` needs to compare them head-to-head.

### Metrics stages

All timestamps come from `performance.now()` so deltas remain correct if the
wall clock jumps. `Metrics` tracks:

| Stage | Meaning |
|---|---|
| `request_sent` | `t0` — moment the POST goes on the wire |
| `first_byte` | first byte of the response body (TTFB) |
| `first_pcm_frame` | first chunk out of the Speaklone audio/l16 PCM stream |
| `first_discord_frame` | `AudioPlayer` transitioned to `Playing` (Opus frame sent) |
| `stream_ended` | Speaklone closed the response body |
| `playback_finished` | `AudioPlayer` returned to `Idle` |

## Robustness

- **Single-flight per guild.** A new `/say` (or `/bench`) cancels any prior
  in-flight TTS for that guild by aborting the fetch and stopping the player.
- **`/stop`** cancels the active job. The Speaklone server cancels generation
  when it sees the client disconnect mid-stream.
- **`/leave` / Discord disconnect** cancels any active job before tearing
  down the voice connection.
- **Auth / connectivity errors** are surfaced as plain ephemeral replies
  (e.g. "Speaklone auth failed. Check SPEAKLONE_API_TOKEN.").

## Troubleshooting

- **`Speaklone HTTP 401/403`** — Your `SPEAKLONE_API_TOKEN` is wrong or the
  local API is disabled. Open Speaklone → Settings → Local API.
- **`Could not reach Speaklone at its base URL`** — The app is not running or
  is bound to a different host. `curl $SPEAKLONE_BASE_URL/status` should work.
- **Bot joins but stays silent** — Confirm the bot role has `Connect` and
  `Speak` on the voice channel. Watch the bot logs for `audio_player_error`.
- **`@discordjs/opus` fails to install** — You can swap it for `opusscript`
  (pure JS) by editing `package.json` and reinstalling, but `@discordjs/opus`
  ships prebuilt binaries for common platforms.
- **"Speaklone streamed an unexpected sample rate"** — the provider asks
  for `audio/l16; rate=24000; channels=1`. If Speaklone ever advertises a
  different rate, extend `SpeakloneStreamToDiscordPcm` in
  `src/audio/pipeline.ts` (the upsampler is hard-coded for 24 → 48 kHz).
- **Slash commands missing** — If you left `DISCORD_GUILD_ID` blank, global
  commands can take up to an hour. Set `DISCORD_GUILD_ID` for immediate
  updates during iteration.
- **`/join` times out with `Failed to join voice channel within 15s`** —
  Discord's newer voice servers require voice gateway `v=8` plus DAVE
  end-to-end encryption. `@discordjs/voice >= 0.19` ships that; older
  versions (0.18 and below) hardcode `v=4` and get kicked off mid-handshake.
  Run `npm install` to make sure you're on the pinned version.
- **`/listen` transcribes but never replies** — usually Ollama. Check
  `ollama list` for the model named in `OLLAMA_MODEL`, and `curl -N
  $OLLAMA_BASE_URL/api/chat -d '{"model":"<your-model>","messages":[{"role":"user","content":"hi"}],"stream":true}'`
  should stream NDJSON lines within a second. Bot logs `llm_request`,
  `llm_first_token`, `llm_done` on every turn — the stall point will
  be obvious.

## Known limitations

- Uses the default stream transport with `response_format=pcm` (raw chunked
  signed-16 PCM). `stream_format=ndjson` is not used here — the raw transport
  gets audio flowing sooner and the metadata events aren't needed to render
  playback.
- One-shot `/bench` runs the synthesis a second time right after (rather than
  splitting it from the playback pass). On the shared `GenerationQueue`
  server-side, this serializes cleanly; in absolute terms the numbers reflect
  sequential runs.
- No Discord `MESSAGE_CONTENT` intent — all interactions are slash commands.

## Extension ideas (out of scope for this prototype)

- Plug the same provider interface into an agent or automation tool that
  prefers streaming over voice-note attachments.
- Add voice-activity detection on the playback side so the bot can be part
  of a full-duplex agent (STT in, streaming TTS out).
- Expose a prom/openmetrics endpoint from `Metrics.summary()` for ongoing
  demo dashboards.
