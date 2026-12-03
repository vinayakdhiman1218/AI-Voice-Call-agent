# VoxDesk — local-first AI voice calling agent UNDER DEVELOPMENT

A complete, working voice agent that runs entirely on your machine. Talk into
your browser microphone, and a local Whisper model transcribes you, a local
Ollama model answers, and a free Edge voice speaks the reply back. Every call,
transcript and duration is stored in SQLite and shown in the dashboard.

No cloud APIs, no API keys, no subscriptions.

A hosted version for Vercel is included as well (browser speech + Gemini free
tier, no key in the page); see [Hosted demo on Vercel](#hosted-demo-on-vercel).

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
.venv/bin/pip install -r backend/requirements.txt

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
backend/           local app: Whisper + Ollama + Edge TTS + SQLite (offline)
  config.py        settings, voice catalogue, defaults, env loading
  database.py      SQLite schema + config / calls / messages / stats
  ai_services.py   faster-whisper, Ollama streaming, Edge TTS, sentence buffer
  main.py          FastAPI app: REST API, /ws/call voice loop, security, static
  requirements.txt local dependencies
  data/            calls.db (created on first run, git-ignored)
frontend/          local dashboard served by FastAPI
  index.html       dashboard markup
  app.js           mic capture, VAD, WebSocket call loop, REST UI
  styles.css       hand-written design system (no CDN, no build step)
web/               hosted dashboard served by Vercel (browser speech + Gemini)
api/chat.py        Vercel serverless function, stdlib only, keeps the key safe
vercel.json        static output + security headers
```

## Hosted demo on Vercel

Vercel cannot run Ollama, Whisper or WebSockets, so the hosted demo swaps the
backend for pieces the browser already provides:

| Local app | Hosted demo |
| --- | --- |
| faster-whisper | Browser speech recognition (Chrome/Edge/Safari) |
| Ollama | Gemini free tier via `api/chat.py` |
| Edge TTS | Browser speech synthesis |
| SQLite | `localStorage` in your browser |

The live call, transcript, agent settings, history and transcript drawer all
work the same way. The trade-off: browser speech is not offline, and history is
per browser rather than per server.

### One-time setup (for the visitor, about a minute)

1. Open the deployment URL.
2. Scroll to **Agent setup → AI brain**, paste a free Gemini key from
   <https://aistudio.google.com/apikey> and press **Save key**.

The key is stored in that browser only, and is forwarded to this site's own
`/api/chat` endpoint, which talks to Google. Nothing else is needed: no build
step, no dashboard setting, no card.

### Making it work for everyone (optional)

Instead of each visitor bringing a key, the site owner can set one once:

1. Create a free key at <https://aistudio.google.com/apikey>.
2. Vercel → project → **Settings → Environment Variables** → add
   `GEMINI_API_KEY` for Production → **Deployments → Redeploy**.

When a server key exists the in-page field can be left empty; requests are then
served with the server key and the page shows "Site key active".

Optional environment variables: `GEMINI_MODEL` (default `gemini-2.5-flash`, can be
a comma separated fallback list).

### Project settings

Root Directory must be empty (repository root), framework "Other". `vercel.json`
sets the static output to `web/` and the security headers, so no dashboard build
configuration is required.

### Browser support

Speech recognition needs Chrome, Edge or Safari on desktop, and the page must be
served over HTTPS (all Vercel deployments are). Firefox can read the transcript
but cannot start a call.

### CLI deploy

```bash
vercel deploy --prod
```

`api/chat.py` uses only the Python standard library, so the function installs no
packages and stays small.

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
