"""FastAPI server: REST API, WebSocket voice loop and the static dashboard.

Run from the ``backend`` folder::

    ../.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8000

The browser call flow is:

    mic PCM (16 kHz, 16-bit) -> WebSocket -> Whisper -> Ollama -> edge-tts
                                    ^                              |
                                    +-------- transcript ----------+

All processing is local; the only network call is edge-tts (free, no key)
with a local Piper fallback.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field

import ai_services
import config
import database
from ai_services import AIServiceError, SentenceBuffer

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger("voxdesk")

# ---------------------------------------------------------------------------
# Limits (also our first line of defence against a hostile browser tab)
# ---------------------------------------------------------------------------
MAX_CALL_SECONDS = 30 * 60
MAX_WS_TEXT_BYTES = 4_096
MAX_WS_BINARY_BYTES = 512 * 1024
MAX_UTTERANCE_BYTES = int(config.MAX_UTTERANCE_SECONDS * config.STT_SAMPLE_RATE * 2)
MIN_UTTERANCE_BYTES = int(config.MIN_UTTERANCE_SECONDS * config.STT_SAMPLE_RATE * 2)
COMMIT_COOLDOWN_SECONDS = 0.4
MAX_CALLS_PAGE = 200

FALLBACK_REPLY = (
    "Sorry, I'm having a little trouble right now. Could you please say that again?"
)
NO_SPEECH_REPLY = "Sorry, I didn't catch that. Could you say it again?"

CSP = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data:; "
    "media-src 'self' blob:; "
    "font-src 'self'; "
    "connect-src 'self' ws: wss:; "
    "object-src 'none'; "
    "base-uri 'none'; "
    "form-action 'self'; "
    "frame-ancestors 'none'"
)

LOOPBACK_BIND = config.HOST in ("127.0.0.1", "localhost", "::1")
LOOPBACK_NAMES = {"127.0.0.1", "localhost", "::1"}


def host_only(host_header: str | None) -> str:
    value = (host_header or "").strip().lower()
    if value.startswith("["):
        end = value.find("]")
        return value[1:end] if end != -1 else value
    return value.rsplit(":", 1)[0]


def host_is_allowed(host_header: str | None) -> bool:
    """Reject DNS-rebinding requests when the server is loopback-only.

    A hostile domain that resolves to 127.0.0.1 sends its own name in the Host
    header. Binding to localhost and accepting only loopback host names closes
    that hole for both HTTP and WebSocket.
    """
    host = host_only(host_header)
    if not host:
        return False
    if not LOOPBACK_BIND:
        return True
    return host in LOOPBACK_NAMES


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------
class AgentConfigUpdate(BaseModel):
    """Validated agent settings. Unknown fields are rejected outright."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    agent_name: str | None = Field(default=None, max_length=80)
    voice: str | None = Field(default=None, max_length=80)
    first_message: str | None = Field(default=None, max_length=600)
    system_prompt: str | None = Field(default=None, max_length=12_000)


# ---------------------------------------------------------------------------
# Lifespan: database + model warm-up
# ---------------------------------------------------------------------------
async def _warm_up() -> None:
    try:
        model = await ai_services.llm.resolve_model()
        logger.info("Ollama ready with model %r.", model)
    except AIServiceError as exc:
        logger.warning("Ollama is not ready yet: %s", exc)
    except Exception:  # noqa: BLE001 - never block startup
        logger.exception("Unexpected error while checking Ollama.")

    try:
        await ai_services.stt.preload()
    except AIServiceError as exc:
        logger.warning("Whisper is not ready yet: %s", exc)
    except Exception:  # noqa: BLE001
        logger.exception("Unexpected error while loading Whisper.")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    database.init_db()
    interrupted = database.finalize_stale_calls()
    if interrupted:
        logger.info("Marked %d unfinished call(s) as interrupted.", interrupted)
    logger.info("SQLite ready at %s", config.DB_PATH)
    if not (config.FRONTEND_DIR / "index.html").is_file():
        logger.warning("Dashboard index.html not found in %s", config.FRONTEND_DIR)

    warm_task = asyncio.create_task(_warm_up())
    try:
        yield
    finally:
        warm_task.cancel()
        with suppress(asyncio.CancelledError):
            await warm_task


app = FastAPI(
    title="VoxDesk — Local AI Voice Agent",
    version="1.0.0",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)


# ---------------------------------------------------------------------------
# Security headers
# ---------------------------------------------------------------------------
@app.middleware("http")
async def security_headers(request: Request, call_next):
    if not host_is_allowed(request.headers.get("host")):
        return JSONResponse(status_code=400, content={"detail": "Invalid Host header."})

    response: Response = await call_next(request)
    response.headers["Content-Security-Policy"] = CSP
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Permissions-Policy"] = (
        "microphone=(self), camera=(), geolocation=(), payment=()"
    )
    response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
    response.headers["X-Permitted-Cross-Domain-Policies"] = "none"

    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    elif request.method == "GET" and not request.url.path.startswith("/api/"):
        # The dashboard is tiny; avoid stale HTML/JS/CSS during development.
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    return response


# ---------------------------------------------------------------------------
# REST API
# ---------------------------------------------------------------------------
@app.get("/api/meta")
async def api_meta() -> dict[str, Any]:
    return {
        "app_name": "VoxDesk",
        **config.public_settings(),
        "sample_rate": config.STT_SAMPLE_RATE,
        "max_call_seconds": MAX_CALL_SECONDS,
    }


@app.get("/api/health")
async def api_health() -> dict[str, Any]:
    llm_health = await ai_services.llm.health()
    return {
        "ok": bool(llm_health.get("ok")),
        "llm": llm_health,
        "stt": {
            "model": config.WHISPER_MODEL,
            "loaded": ai_services.stt_loaded(),
            "language": config.WHISPER_LANGUAGE or "auto",
        },
        "tts": {
            "engine": "edge-tts",
            "voice": config.DEFAULT_VOICE,
            "piper_fallback": bool(config.PIPER_MODEL_PATH),
        },
    }


@app.get("/api/config")
def api_get_config() -> dict[str, Any]:
    return database.get_agent_config()


@app.put("/api/config")
def api_put_config(payload: AgentConfigUpdate) -> dict[str, Any]:
    update = payload.model_dump(exclude_none=True)
    if "voice" in update and update["voice"] not in config.VOICE_IDS:
        raise HTTPException(status_code=422, detail="Unknown voice.")
    return database.save_agent_config(update)


@app.get("/api/stats")
def api_stats() -> dict[str, Any]:
    return database.get_stats()


@app.get("/api/calls")
def api_calls(limit: int = 50, offset: int = 0) -> dict[str, Any]:
    limit = max(1, min(int(limit), MAX_CALLS_PAGE))
    offset = max(0, int(offset))
    return {
        "calls": database.list_calls(limit=limit, offset=offset),
        "stats": database.get_stats(),
    }


@app.get("/api/calls/{call_id}")
def api_call(call_id: int) -> dict[str, Any]:
    call = database.get_call(call_id)
    if call is None:
        raise HTTPException(status_code=404, detail="Call not found.")
    return call


@app.delete("/api/calls/{call_id}")
def api_delete_call(call_id: int) -> dict[str, Any]:
    if not database.delete_call(call_id):
        raise HTTPException(status_code=404, detail="Call not found.")
    return {"deleted": True, "id": call_id}


@app.delete("/api/calls")
def api_delete_all_calls() -> dict[str, Any]:
    return {"deleted": database.delete_all_calls()}


# ---------------------------------------------------------------------------
# WebSocket helpers
# ---------------------------------------------------------------------------
def origin_is_allowed(websocket: WebSocket) -> bool:
    """Only same-machine pages may open a call socket.

    Non-browser clients (no Origin header) are allowed, which keeps CLI tests
    working. A malicious website cannot forge an Origin header, so this stops
    cross-site WebSocket hijacking while the server stays bound to localhost.
    """
    origin = websocket.headers.get("origin")
    if not origin:
        return True
    try:
        parsed = urlparse(origin)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    origin_host = (parsed.hostname or "").lower()
    if not origin_host:
        return False
    request_host = host_only(websocket.headers.get("host"))
    return origin_host in {request_host, "localhost", "127.0.0.1", "::1"}


# ---------------------------------------------------------------------------
# One live call
# ---------------------------------------------------------------------------
class CallSession:
    """Drives a single browser call: greeting, turns, barge-in, teardown."""

    def __init__(self, websocket: WebSocket) -> None:
        self.ws = websocket
        self.agent: dict[str, Any] = {}
        self.voice = config.DEFAULT_VOICE
        self.call_id: int | None = None

        self.buffer = bytearray()
        self.turn_id = 0
        self.speech_token = 0
        self.audio_seq = 0
        self.turn_task: asyncio.Task | None = None

        self.send_lock = asyncio.Lock()
        self.turn_lock = asyncio.Lock()
        self.closed = False
        self.finished = False

        self.started = time.monotonic()
        self.last_commit = 0.0

    # -- lifecycle ---------------------------------------------------------
    async def run(self) -> None:
        await self.ws.accept()
        watchdog: asyncio.Task | None = None
        try:
            await self._boot()
            watchdog = asyncio.create_task(self._watchdog())
            await self._receive_loop()
        except WebSocketDisconnect:
            pass
        except Exception:  # noqa: BLE001 - a call must never crash the server
            logger.exception("Call %s crashed", self.call_id)
            with suppress(Exception):
                await self._send_error(
                    "Something went wrong on the server. Please start a new call."
                )
        finally:
            if watchdog is not None:
                watchdog.cancel()
                with suppress(asyncio.CancelledError):
                    await watchdog
            if self.turn_task is not None and not self.turn_task.done():
                self.turn_task.cancel()
                with suppress(asyncio.CancelledError, Exception):
                    await self.turn_task
            await self._finish()

    async def _boot(self) -> None:
        self.agent = database.get_agent_config()
        self.voice = self.agent["voice"]
        self.call_id = database.create_call(
            self.agent["agent_name"], self.agent["voice"]
        )

        await self._send_json(
            {
                "type": "ready",
                "call_id": self.call_id,
                "agent_name": self.agent["agent_name"],
                "voice": self.voice,
                "sample_rate": config.STT_SAMPLE_RATE,
                "max_call_seconds": MAX_CALL_SECONDS,
            }
        )

        greeting = (
            self.agent.get("first_message") or config.DEFAULT_FIRST_MESSAGE
        ).strip()
        if greeting:
            database.add_message(self.call_id, "assistant", greeting)
            await self._send_json(
                {"type": "transcript", "role": "assistant", "text": greeting}
            )
            await self._set_status("speaking")
            await self._speak(greeting)

        await self._set_status("listening")

    async def _finish(self, status: str = "completed") -> None:
        if self.finished:
            return
        self.finished = True
        self.speech_token += 1

        duration = round(max(0.0, time.monotonic() - self.started), 2)
        if self.call_id is not None:
            try:
                database.end_call(self.call_id, duration, status)
            except Exception:  # noqa: BLE001
                logger.exception("Could not close call %s", self.call_id)

        await self._send_json(
            {
                "type": "call_ended",
                "call_id": self.call_id,
                "duration_seconds": duration,
                "status": status,
            }
        )
        self.closed = True
        with suppress(Exception):
            await self.ws.close(code=1000)

    async def _watchdog(self) -> None:
        remaining = MAX_CALL_SECONDS - (time.monotonic() - self.started)
        await asyncio.sleep(max(1.0, remaining))
        if self.closed:
            return
        await self._send_error(
            "This call reached the maximum length and will now end.", fatal=True
        )
        await self._finish(status="timeout")

    # -- inbound -----------------------------------------------------------
    async def _receive_loop(self) -> None:
        while not self.closed:
            message = await self.ws.receive()
            if message.get("type") == "websocket.disconnect":
                break

            payload = message.get("bytes")
            if payload is not None:
                self._on_audio(payload)
                continue

            text = message.get("text")
            if text:
                await self._on_text(text)

    def _on_audio(self, payload: bytes) -> None:
        # Drop oversized frames and anything that would exceed one utterance.
        if not payload or len(payload) > MAX_WS_BINARY_BYTES:
            return
        if len(self.buffer) + len(payload) > MAX_UTTERANCE_BYTES:
            return
        self.buffer.extend(payload)

    async def _on_text(self, text: str) -> None:
        if len(text) > MAX_WS_TEXT_BYTES:
            return
        try:
            event = json.loads(text)
        except json.JSONDecodeError:
            return
        if not isinstance(event, dict):
            return

        kind = event.get("type")
        if kind == "commit":
            await self._handle_commit()
        elif kind == "cancel":
            # Barge-in: abandon the sentence currently being spoken *and* the
            # rest of the reply, then go back to listening.
            self.turn_id += 1
            self._interrupt_speech()
            self.buffer.clear()
            await self._set_status("listening")
        elif kind == "hangup":
            await self._finish()
        elif kind == "ping":
            await self._send_json({"type": "pong", "t": time.time()})

    async def _handle_commit(self) -> None:
        now = time.monotonic()
        if now - self.last_commit < COMMIT_COOLDOWN_SECONDS:
            self.buffer.clear()
            return
        self.last_commit = now

        pcm = bytes(self.buffer)
        self.buffer.clear()
        if len(pcm) < MIN_UTTERANCE_BYTES:
            self.turn_id += 1
            self._interrupt_speech()
            await self._set_status("listening")
            return

        self.turn_id += 1
        self._interrupt_speech()
        turn_id = self.turn_id

        if self.turn_task is not None and not self.turn_task.done():
            self.turn_task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await self.turn_task

        self.turn_task = asyncio.create_task(self._run_turn(turn_id, pcm))

    def _interrupt_speech(self) -> None:
        self.speech_token += 1

    # -- one conversation turn --------------------------------------------
    async def _run_turn(self, turn_id: int, pcm: bytes) -> None:
        async with self.turn_lock:
            if self.closed or turn_id != self.turn_id:
                return

            await self._set_status("thinking")
            try:
                text = await ai_services.stt.transcribe(pcm)
            except AIServiceError as exc:
                logger.warning("STT error: %s", exc)
                await self._send_error(str(exc)[:400])
                await self._set_status("listening")
                return
            except Exception:  # noqa: BLE001
                logger.exception("STT crashed")
                await self._send_error("Speech recognition failed. Please try again.")
                await self._set_status("listening")
                return

            if self.closed or turn_id != self.turn_id:
                return

            text = (text or "").strip()
            if not text:
                await self._speak_reply(NO_SPEECH_REPLY)
                await self._set_status("listening")
                return

            if self.call_id is not None:
                database.add_message(self.call_id, "user", text)
            await self._send_json({"type": "transcript", "role": "user", "text": text})

            history = (
                database.messages_for_llm(self.call_id) if self.call_id else []
            )
            messages = ai_services.build_chat_messages(
                self.agent.get("system_prompt", ""), history
            )

            sentence_buffer = SentenceBuffer()
            reply_parts: list[str] = []
            spoke = False

            try:
                async for piece in ai_services.llm.stream_chat(messages):
                    if self.closed or turn_id != self.turn_id:
                        return
                    reply_parts.append(piece)
                    await self._send_json({"type": "assistant_delta", "text": piece})

                    for sentence in sentence_buffer.feed(piece):
                        if self.closed or turn_id != self.turn_id:
                            return
                        if not spoke:
                            await self._set_status("speaking")
                            spoke = True
                        await self._speak(sentence)

                for sentence in sentence_buffer.flush():
                    if self.closed or turn_id != self.turn_id:
                        return
                    if not spoke:
                        await self._set_status("speaking")
                        spoke = True
                    await self._speak(sentence)
            except AIServiceError as exc:
                logger.warning("LLM error: %s", exc)
                await self._send_error(str(exc)[:400])
                if not reply_parts:
                    await self._speak_reply(FALLBACK_REPLY)
                await self._set_status("listening")
                return
            except Exception:  # noqa: BLE001
                logger.exception("LLM stream crashed")
                await self._send_error("The language model failed. Please try again.")
                if not reply_parts:
                    await self._speak_reply(FALLBACK_REPLY)
                await self._set_status("listening")
                return

            reply = "".join(reply_parts).strip()
            if not reply:
                await self._speak_reply(FALLBACK_REPLY)
            elif turn_id == self.turn_id:
                if self.call_id is not None:
                    database.add_message(self.call_id, "assistant", reply)
                await self._send_json(
                    {"type": "transcript", "role": "assistant", "text": reply}
                )

            await self._set_status("listening")

    async def _speak_reply(self, text: str) -> None:
        text = (text or "").strip()
        if not text or self.closed:
            return
        if self.call_id is not None:
            database.add_message(self.call_id, "assistant", text)
        await self._send_json({"type": "transcript", "role": "assistant", "text": text})
        await self._set_status("speaking")
        await self._speak(text)

    # -- outbound ----------------------------------------------------------
    async def _set_status(self, state: str) -> None:
        await self._send_json({"type": "status", "state": state})

    async def _send_error(self, message: str, fatal: bool = False) -> None:
        await self._send_json(
            {"type": "error", "message": str(message)[:500], "fatal": bool(fatal)}
        )

    async def _speak(self, text: str) -> None:
        """Synthesise one sentence and push it as an audio_start/…/audio_end clip."""
        if self.closed:
            return

        token = self.speech_token
        audio_id = f"a{self.audio_seq + 1}"
        self.audio_seq += 1
        stream = None

        try:
            stream = ai_services.tts.synthesize(text, self.voice)
            try:
                mime, first_chunk = await stream.__anext__()
            except StopAsyncIteration:
                return

            await self._send_json(
                {"type": "audio_start", "id": audio_id, "mime": mime}
            )
            try:
                if token == self.speech_token and not self.closed:
                    await self._send_bytes(first_chunk)

                async for _mime, chunk in stream:
                    if token != self.speech_token or self.closed:
                        break
                    await self._send_bytes(chunk)
            finally:
                with suppress(Exception):
                    await self._send_json({"type": "audio_end", "id": audio_id})

        except AIServiceError as exc:
            logger.warning("TTS error: %s", exc)
            await self._send_error(str(exc)[:400])
        except Exception:  # noqa: BLE001
            logger.exception("TTS crashed")
            await self._send_error("Text-to-speech failed for this sentence.")
        finally:
            if stream is not None:
                with suppress(Exception):
                    await stream.aclose()

    async def _send_json(self, payload: dict[str, Any]) -> None:
        if self.closed:
            return
        async with self.send_lock:
            try:
                await self.ws.send_text(json.dumps(payload, ensure_ascii=False))
            except Exception:  # noqa: BLE001 - client went away
                self.closed = True

    async def _send_bytes(self, payload: bytes) -> None:
        if self.closed or not payload:
            return
        async with self.send_lock:
            try:
                await self.ws.send_bytes(payload)
            except Exception:  # noqa: BLE001
                self.closed = True


# ---------------------------------------------------------------------------
# WebSocket endpoint
# ---------------------------------------------------------------------------
@app.websocket("/ws/call")
async def voice_call_socket(websocket: WebSocket) -> None:
    if not host_is_allowed(websocket.headers.get("host")):
        await websocket.close(code=1008)
        return
    if not origin_is_allowed(websocket):
        await websocket.close(code=1008)
        return
    session = CallSession(websocket)
    await session.run()


# ---------------------------------------------------------------------------
# Dashboard (mounted last so /api and /ws win)
# ---------------------------------------------------------------------------
if config.FRONTEND_DIR.is_dir():
    app.mount(
        "/",
        StaticFiles(directory=str(config.FRONTEND_DIR), html=True),
        name="dashboard",
    )
else:

    @app.get("/")
    async def frontend_missing() -> JSONResponse:
        return JSONResponse(
            status_code=503,
            content={"detail": "frontend/ folder not found. Phase 3 files are missing."},
        )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "main:app",
        host=config.HOST,
        port=config.PORT,
        reload=False,
        log_level="info",
    )
