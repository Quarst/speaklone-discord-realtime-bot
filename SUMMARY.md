# Summary — Speaklone Discord Realtime Demo Bot (prototype)

## What was built

A standalone TypeScript/Node 22+ Discord bot under
`prototypes/discord-realtime-bot/` that pipes Speaklone's streaming local
TTS into a Discord voice channel. Does not touch any of the Speaklone
application code — the prototype only consumes the public local API
contract documented in `docs/openai-compatible-local-api.md`.

Slash commands shipped: `/join`, `/leave`, `/say`, `/stop`, `/bench`,
`/listen`, `/unlisten`, `/voice`, `/voices`.

## Architecture choices

- **Provider abstraction** (`src/providers/types.ts`) — `TTSProvider` is
  the seam. `SpeakloneOpenAICompatibleProvider` is the only implementation
  today; swapping in another streaming TTS (OpenAI, ElevenLabs) means
  writing one more class.
- **In-process 24kMono→48kStereoPCM transform** (`src/audio/pipeline.ts`,
  class `SpeakloneStreamToDiscordPcm`) — no ffmpeg, no subprocess, no
  native binary dependency. The provider asks Speaklone for
  `response_format=pcm` so the wire payload is raw signed-16 24 kHz mono
  with `Content-Type: audio/l16; rate=24000; channels=1` — no RIFF
  header to strip. A small Node `Transform` does the rest: upsample
  24 kHz → 48 kHz with a two-tap linear interpolator (exact 2× ratio
  means no filter math), and upmix mono → stereo by duplicating samples.
  The result goes to `createAudioResource` with `StreamType.Raw`, which
  hands it straight to `@discordjs/opus`.
- **Client-side idle-close** (`src/providers/speaklone.ts`) — Speaklone
  1.2.x keeps the HTTP socket open after the last audio bytes, so a
  naive `for-await` over the body stalls for many seconds past the real
  end of audio. The provider wraps the response body in a PassThrough
  that force-closes after 600 ms of inactivity, which is what the user
  actually wants for latency-sensitive playback.
- **Per-guild single-flight** (`src/sessions.ts`) — each `GuildSession`
  holds at most one active job. A new `/say` supersedes any prior one by
  aborting the fetch and calling `player.stop(true)`. `/stop` does the
  same. `/leave` cancels-then-disconnects.
- **Metrics as a monotonic timeline** (`src/metrics.ts`) —
  `performance.now()` stamps for `request_sent`, `first_byte`,
  `first_pcm_frame`, `first_discord_frame`, `stream_ended`,
  `playback_finished`. Deltas stay correct across wall-clock jumps.

## Verified against the running Speaklone local API

`npm run smoke:stream` runs Speaklone → `SpeakloneStreamToDiscordPcm` →
PCM, the exact pipeline upstream of Discord. Three consecutive warm runs
against Speaklone 1.2.1 on this machine:

| Run | TTFB (Speaklone) | First 48 kHz PCM frame | Total wall time | Audio duration |
|---|---|---|---|---|
| 1 | 652 ms | 656 ms | 2212 ms | 2.72 s |
| 2 | 617 ms | 621 ms | 2345 ms | 2.96 s |
| 3 | 618 ms | 623 ms | 2111 ms | 2.56 s |

The first PCM frame lands ~4 ms after TTFB — with raw PCM there is no
header to parse, so the transform forwards resampled samples essentially
immediately. (For reference, the earlier ffmpeg-based build of this
pipeline had a ~490 ms gap between TTFB and first PCM due to ffmpeg's
internal buffering, even with `-probesize 32 -analyzeduration 0`.)

One-shot baseline for the same text (`POST /v1/audio/speech` without
`stream=true`) measured with `curl`: **1507 ms** from request to first
byte (also last byte — it's buffered). That's the clip duration before
anything is playable.

Takeaway: streaming starts delivering the first audible frame **~400 ms
earlier than the one-shot path can even begin playing**, and Discord's
own ~100 ms buffer rides on top of that. `/bench` exposes these exact
numbers so a demo audience can see the gap rather than be told about it.

## Known limitations

- **Discord voice gateway v8 + DAVE required.** Newer Discord voice
  servers reject the legacy `v=4` handshake mid-negotiation (no OP2
  Ready, WebSocket closes ~50 ms after OP8 Hello). `@discordjs/voice
  0.19.2` is the first version to send `?v=8` and implement the DAVE
  (end-to-end encryption) protocol. The prototype was bumped from 0.18
  to 0.19.2 and verified live against a real guild: `/join` handshake
  transitions signalling → connecting → ready with `aead_aes256_gcm_rtpsize`
  and DAVE protocol version 1.
- **Server-side stream close bug on Speaklone 1.2.x.** Worked around
  client-side; when Speaklone ships a build that flushes the final
  chunked terminator, `DEFAULT_STREAM_IDLE_TIMEOUT_MS` in
  `src/providers/speaklone.ts` can drop to 0 or the wrapper removed.
- **Hard-wired to Speaklone's current PCM stream format** (24 kHz mono
  s16le, advertised as `audio/l16; rate=24000; channels=1`). The
  provider asserts the rate at stream open and throws a clear error if
  it ever changes — the upsampler is hard-coded for the 24 → 48 kHz
  ratio.
- **One /bench run does the one-shot and streaming passes
  back-to-back.** On the shared `GenerationQueue` server-side these
  serialize cleanly, but the numbers are sequential — not a
  side-by-side race.
- **Raw transport only.** We use the default `audio` stream transport
  with `response_format=pcm` (raw `audio/l16`); `stream_format=ndjson`
  and `sse` are not wired.

## Full-duplex agent mode (`/listen`)

Layered on top of the streaming-TTS demo — reuses all the same session /
cancellation machinery plus the Discord voice-receive API.

**New pieces:**

- `src/providers/asr.ts` — `SpeakloneASRProvider`: multipart POST to
  `/v1/audio/transcriptions`, uses `response_format=text` so the body is the
  bare transcript (no JSON parse overhead).
- `src/providers/llm.ts` — `OllamaProvider`: streams NDJSON from
  `POST /api/chat`, yields per-token deltas via `AsyncIterable`.
- `src/audio/receive.ts` — `UtteranceListener`: subscribes per-speaker via
  `connection.receiver.subscribe(userId, { end: EndBehaviorType.AfterSilence })`,
  decodes 48 kHz stereo Opus via prism-media, decimates to 16 kHz mono PCM,
  wraps in a 44-byte WAV header, emits one WAV buffer per utterance.
- `src/agent/chunker.ts` — `SentenceChunker`: buffers LLM deltas, flushes on
  `[.!?]` boundaries (or max-char fallback) so TTS starts a sentence as soon
  as the model finishes writing it.
- `src/agent/loop.ts` — `AgentLoop`: STT → Gemma → phrase chunks →
  Speaklone TTS, one at a time through a `SerialTtsQueue` so the TTS
  provider's `GenerationQueue` never has two jobs in flight.

**Barge-in semantics.** `UtteranceListener` also emits `speakingStart`;
`AgentLoop` aborts the in-flight response on that signal so a new utterance
takes priority without waiting for the prior reply to finish.

**`think: false` on Ollama.** Thinking-capable models (gemma4, qwen3,
deepseek-r1) otherwise prepend a hidden chain-of-thought pass to their
response — observed latency for the first audible token in testing dropped
from ~2.2 s to ~230 ms when disabled. Toggle via `disableThinking: false`
on `OllamaProvider` if you ever want it back.

**Voice control.** `/voice name:<id>` sets a sticky per-guild voice with
autocomplete from Speaklone's `/v1/voices` list; on an active `/listen`
session it hot-swaps the voice on the running `AgentLoop` without
interrupting playback or tearing down the Discord connection.

### Warm-state numbers on this machine (Speaklone 1.2.1 + Ollama + `gemma4:e2b-nvfp4`)

From `npm run smoke:agent -- "What's two plus two?"` after cold-load:

| Stage | Elapsed |
|---|---|
| TTS one-shot of prompt (stand-in for captured Discord audio) | 811 ms |
| ASR (16 kHz mono WAV → text) | 171 ms |
| Ollama first token | 269 ms |
| Ollama stream complete | 309 ms |
| First chunker-emitted phrase | 301 ms |
| Wall total (synthesize-then-understand-then-reply) | 1,292 ms |

The wall-clock reported here bundles a one-shot TTS that the real bot doesn't
pay — in the Discord flow that step is replaced by a user actually speaking,
which overlaps with ASR once `EndBehaviorType.AfterSilence` fires (700 ms of
silence). End-to-end observed latency from "user stops talking" to "bot
starts talking" should land around:

`silence-gate 700 ms + ASR 170 ms + LLM first-phrase 300 ms + Speaklone TTFB 620 ms + first-PCM 4 ms + Discord 100 ms ≈ 1.9 s`

## Extension options (out of scope here)

- **OpenClaw tool**: point an OpenClaw HTTP tool at the same
  `/v1/audio/speech` endpoint, but keep the streaming consumer in the
  tool runner so it plays incrementally the way this bot does, rather
  than saving a voice-note.
- **Full-duplex agent**: pair this playback path with a Discord voice
  receiver + Speaklone `/v1/audio/transcriptions`. The provider
  interface already has room for an STT counterpart.
- **Metrics export**: `Metrics.summary()` is already structured — an
  `/metrics` HTTP endpoint exposing a rolling histogram would make this
  a tidy benchmark harness for any streaming TTS provider, not just
  Speaklone.
- **Speaklone server**: fix the chunked-terminator hang so the
  client-side idle-close workaround can go away.

## Deliverables checklist

- [x] Working prototype bot code (`prototypes/discord-realtime-bot/src/`)
- [x] `README.md` (prereqs, Discord + Speaklone setup, run, troubleshoot)
- [x] `.env.example`
- [x] `DEMO.md` (2-3 minute live demo playbook + talking points)
- [x] `SUMMARY.md` (this file)
- [x] Provider abstraction for future backends
- [x] Streaming pipeline with metrics
- [x] Guild session manager with cancellation/supersede semantics
- [x] Offline smoke test validated against running Speaklone 1.2.1
