# VoxDesk — local-first AI voice calling agent

A complete, working voice agent that runs entirely on your machine. Talk into
your browser microphone, and a local Whisper model transcribes you, a local
Ollama model answers, and a free Edge voice speaks the reply back. Every call,
transcript and duration is stored in SQLite and shown in the dashboard.

No cloud APIs, no API keys, no subscriptions.

```
Browser mic ──► 16 kHz PCM ──► faster-whisper ──► Ollama ──► Edge TTS ──► speaker
                                    │                        │
                                    └────── SQLite ◄─────────┘
```

## What you get

- **Live call simulator** — mic capture, voice-activity detection, barge-in
  (start talking to interrupt the agent mid-sentence), status indicator
  (Listening / Thinking / Speaking) and a live transcript.
- **Agent configuration** — name, voice, first message and system prompt, saved
  to SQLite and applied to the next call.
- **Call history** — every call with duration, turn count, status and the full
  transcript in a slide-over detail panel. Delete one or all.
- **Voice catalogue** — `en-IN-NeerjaNeural`, `en-IN-PrabhatNeural`,
  `hi-IN-SwaraNeural`, `hi-IN-MadhurNeural` via Edge TTS, with an optional
  Piper fallback.

## Requirements

- macOS / Linux, Python **3.12** (3.14 has no `faster-whisper` wheels yet)
- [Ollama](https://ollama.com) installed and running
- A microphone and a Chromium/Safari/Firefox browser

## Setup

```bash
cd "/Users/vinayakdhiman/Codes/AI Voice Call agent"

# 1. Python environment (once)
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt

# 2. A small local model (once)
ollama pull qwen2.5:3b        # ~2 GB; any installed model works

# 3. Start Ollama (once per boot, if it is not already running)
ollama serve
```

Optional: copy `backend/.env.example` to `backend/.env` to change the model,
Whisper size, host/port, voice or temperature. Every value has a default, so
the app runs without it.

## Run

```bash
cd backend
../.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8000
```

Open <http://127.0.0.1:8000>, press **Start call**, allow the microphone, and
speak. The first reply takes a few seconds while Whisper loads; later turns are
much faster.

If `qwen2.5:3b` is not installed, the backend automatically falls back to the
first installed model from `OLLAMA_FALLBACK_MODELS` (for example
`llama3.2:3b`, `qwen3.5:4b`, `gemma4:latest`) and logs a warning.

## Project layout

```
backend/
  config.py        settings, voice catalogue, defaults, env loading
  database.py      SQLite schema + config / calls / messages / stats
  ai_services.py   faster-whisper, Ollama streaming, Edge TTS, sentence buffer
  main.py          FastAPI app: REST API, /ws/call voice loop, security, static
  data/            calls.db (created on first run, git-ignored)
frontend/
  index.html       dashboard markup
  app.js           mic capture, VAD, WebSocket call loop, REST UI
  styles.css       hand-written design system (no CDN, no build step)
```

## How a call works

1. The browser opens `/ws/call`. The server creates the call row, speaks the
   configured first message and streams it back as MP3 audio.
2. The mic feeds 16 kHz mono PCM. Client-side voice-activity detection cuts an
   utterance after ~750 ms of silence and sends `{"type":"commit"}`.
3. The server transcribes the utterance, streams the LLM reply token by token,
   splits it into sentences and synthesises one MP3 per sentence so playback
   starts as soon as the first sentence is ready.
4. Talking while the agent speaks sends `{"type":"cancel"}`, which stops the
   current reply (barge-in) and returns to listening.
5. Hanging up finalises the row with duration, turn count and status.

### WebSocket messages

Client → server: binary PCM frames, `{"type":"commit"}`, `{"type":"cancel"}`,
`{"type":"hangup"}`, `{"type":"ping"}`.

Server → client: `ready`, `status` (`listening|thinking|speaking`),
`transcript`, `assistant_delta`, `audio_start` + binary frames + `audio_end`,
`error`, `call_ended`.

## REST API

| Method | Path             | Purpose                              |
| ------ | ---------------- | ------------------------------------ |
| GET    | `/api/meta`      | voices, defaults, limits             |
| GET    | `/api/health`    | Ollama / Whisper / TTS status        |
| GET    | `/api/config`    | current agent configuration          |
| PUT    | `/api/config`    | update agent configuration           |
| GET    | `/api/stats`     | totals, talk time, average, today    |
| GET    | `/api/calls`     | recent calls (with stats)            |
| GET    | `/api/calls/{id}`| one call with its transcript         |
| DELETE | `/api/calls/{id}`| delete one call                      |
| DELETE | `/api/calls`     | delete all calls                     |

Interactive API docs are deliberately disabled.

## Security

Designed for a single user on `127.0.0.1`:

- Strict CSP (`script-src 'self'`), no third-party scripts, no CDN.
- `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`,
  `Permissions-Policy` (microphone only), COOP/CORP, `no-store` on API routes.
- Host-header allowlist rejects DNS-rebinding requests while bound to loopback.
- WebSocket handshake requires a same-origin `Origin`.
- Pydantic models forbid unknown fields and bound every string length; voices
  are validated against the catalogue.
- Parameterised SQL throughout, per-utterance size caps, a commit cooldown, and
  a watchdog that closes calls left open for 30 minutes.
- All text is rendered with `textContent`; nothing from a call is parsed as HTML.

Do not expose this server to the internet. It has no authentication by design.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Ollama offline` pill | Start `ollama serve`. |
| `LLM model missing` | `ollama pull qwen2.5:3b`, or set `OLLAMA_MODEL` to an installed model. |
| `Microphone access was not granted` | Allow the mic in the browser's site settings for `127.0.0.1`, then start the call again. |
| First reply is slow | Whisper is loading the model, or the LLM is cold. Try a smaller `WHISPER_MODEL` or model. |
| No audio | Check the browser tab is not muted and the OS output device is correct. |
| Agent says nothing | Ensure the system prompt asks for short spoken answers; check the terminal log for LLM errors. |

## Notes

- `backend/data/calls.db` holds all configuration and history. Delete it to
  reset to defaults.
- Calls are stored with a status of `completed`, `in_progress`, `interrupted`,
  `timeout` or `failed`.
- Edge TTS needs internet access for the voice synthesis request; Whisper,
  Ollama and SQLite are fully offline.
