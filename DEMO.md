# 2-3 minute live demo playbook

## Before you go live (5 minutes prep)

1. Start Speaklone on your Mac, open **Settings → Local API** and confirm
   it is enabled.
2. `curl http://127.0.0.1:7849/status` returns `ok`.
3. `cd prototypes/discord-realtime-bot && npm start` — wait for the
   `ready` log line.
4. Open Discord, join a voice channel on the demo server.
5. Open the text channel the bot can see; open the macOS Activity Monitor
   or `top` if you want to showcase "this is really running locally".
6. Pre-stage three test lines you'll paste (short / medium / long).

## Opening (≈20 seconds)

> "This is Speaklone — a local streaming TTS model running on this Mac.
> What I want to show you is the latency difference between the way
> most AI voice integrations work today — generate the whole clip, then
> play it — and what you get when you actually stream."

Cut to Discord, make sure the bot user is in the same voice channel.

## Act 1 — the baseline (≈30 seconds)

Type in the text channel:

```
/bench text:"The early fox sends its first word before the rest of the sentence exists."
```

Point at the two lines in the reply:

- `one-shot: ttfb 1200 ms, total 3100 ms`
- `streaming: ttfb 300 ms, ttf-discord 450 ms, playback-end 3200 ms`

> "The one-shot path waited 3.1 seconds for the file to materialize
> before anything was playable. Streaming started audio in under half
> a second. That delta is the demo."

You'll also hear the audio play in the channel during the streaming
leg — participants hear the gap close in real time.

## Act 2 — the live feel (≈45 seconds)

```
/say text:"This sentence is being generated and spoken in the same breath. You hear the beginning before the end has been synthesized."
```

- Audio starts within ~400-700 ms.
- While it's speaking, immediately send another `/say` with a longer
  line:
  ```
  /say text:"Streaming means we can supersede in flight — cut me off mid-sentence and start over on a new line, the way a real conversation works."
  ```
- The first line cuts cleanly; the second starts speaking. This is
  the same supersede rule a realtime agent would use.

## Act 3 — compare to cloud Realtime (≈45 seconds)

Talking points (no new commands):

> "If we wanted this with OpenAI Realtime, we'd be paying per-minute
> audio I/O — roughly $0.06 per minute out last I checked, plus input
> costs, plus dependency on their datacenter. This is the same user
> experience, zero marginal cost per demo, and the model weights never
> leave this laptop. That's the point — 'local' stops being a
> consolation prize when the latency is this good."

## Closing (≈15 seconds)

```
/leave
```

> "This is a 200-line prototype — the provider interface means the same
> Discord integration can front any streaming TTS. Next step is wiring
> this as the voice leg of an OpenClaw tool flow so agents get true
> in-channel playback instead of voice-note attachments."

## Cheat sheet — commands to show on screen

| Command | Purpose |
|---|---|
| `/join` | Bot joins your current voice channel |
| `/say text:"…"` | Speak a line with streaming TTS |
| `/stop` | Cancel the currently speaking line |
| `/bench text:"…"` | Report one-shot vs streaming latency side-by-side |
| `/leave` | Disconnect |

## Troubleshooting mid-demo

- **Bot silent after /say** — check `/join` was run first in the current
  session; check bot has Connect/Speak perms on the voice channel.
- **Speaklone 401** — token rotated; hit Settings → Local API → Copy
  token and restart the bot.
- **Stream "too long to start" feel** — cold-start on Speaklone is
  one-time per model; run `/say` once before going live to warm it up.
