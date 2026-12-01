"""The three AI services behind the voice agent, all free and local-first.

* :class:`SpeechToText` - faster-whisper running on this machine.
* :class:`LLMClient`    - Ollama's ``/api/chat`` with token streaming.
* :class:`TTSService`   - edge-tts (free Microsoft voices) with Piper fallback.

Run ``python ai_services.py`` for a quick self-test of Ollama + text-to-speech,
or ``python ai_services.py --stt`` to also load the Whisper model.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import shutil
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, AsyncIterator, Iterable, Sequence

import edge_tts
import httpx
import numpy as np

import config

logger = logging.getLogger(__name__)


class AIServiceError(RuntimeError):
    """A dependency is missing, unreachable, or returned unusable output."""


# ===========================================================================
# Speech-to-text: faster-whisper (local)
# ===========================================================================
_whisper_model: Any = None
_whisper_lock = threading.Lock()


def _get_whisper_model() -> Any:
    """Load the Whisper model once, on first use."""
    global _whisper_model
    if _whisper_model is not None:
        return _whisper_model

    with _whisper_lock:
        if _whisper_model is not None:
            return _whisper_model
        try:
            from faster_whisper import WhisperModel
        except ImportError as exc:  # pragma: no cover
            raise AIServiceError(
                "faster-whisper is not installed. Run: pip install -r requirements.txt"
            ) from exc

        started = time.perf_counter()
        logger.info(
            "Loading faster-whisper model %r (device=%s, compute_type=%s)...",
            config.WHISPER_MODEL,
            config.WHISPER_DEVICE,
            config.WHISPER_COMPUTE_TYPE,
        )
        try:
            model = WhisperModel(
                config.WHISPER_MODEL,
                device=config.WHISPER_DEVICE,
                compute_type=config.WHISPER_COMPUTE_TYPE,
            )
        except Exception as exc:
            raise AIServiceError(
                f"Could not load the Whisper model {config.WHISPER_MODEL!r}: {exc}. "
                "On Apple Silicon try WHISPER_DEVICE=cpu and WHISPER_COMPUTE_TYPE=int8."
            ) from exc

        _whisper_model = model
        logger.info(
            "faster-whisper ready in %.1fs.", time.perf_counter() - started
        )
        return _whisper_model


def stt_loaded() -> bool:
    """True once the Whisper model is resident in memory."""
    return _whisper_model is not None


def pcm16_to_float32(pcm: bytes) -> np.ndarray:
    """Convert little-endian 16-bit PCM bytes to float32 samples in [-1, 1]."""
    if not pcm:
        return np.zeros(0, dtype=np.float32)
    if len(pcm) % 2:
        pcm = pcm[:-1]
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
    return samples / 32768.0


def float32_to_pcm16(samples: np.ndarray) -> bytes:
    clipped = np.clip(samples, -1.0, 1.0)
    return (clipped * 32767.0).astype("<i2").tobytes()


def resample_linear(audio: np.ndarray, src_rate: int, dst_rate: int) -> np.ndarray:
    """Cheap linear resampler (good enough for speech at 8-48 kHz)."""
    if audio.size == 0 or src_rate <= 0 or dst_rate <= 0 or src_rate == dst_rate:
        return audio.astype(np.float32, copy=False)
    duration = audio.size / float(src_rate)
    target_len = max(1, int(round(duration * dst_rate)))
    old_grid = np.linspace(0.0, duration, num=audio.size, endpoint=False)
    new_grid = np.linspace(0.0, duration, num=target_len, endpoint=False)
    return np.interp(new_grid, old_grid, audio).astype(np.float32)


def is_silent(audio: np.ndarray, threshold: float | None = None, frame_ms: int = 20) -> bool:
    """True when no 20 ms window is louder than ``threshold``.

    Checking the loudest window (instead of the average) keeps short words such
    as "yes" from being thrown away.
    """
    if audio.size == 0:
        return True
    threshold = config.STT_SILENCE_THRESHOLD if threshold is None else threshold
    frame_len = max(1, int(config.STT_SAMPLE_RATE * frame_ms / 1000))
    usable = audio[: audio.size - (audio.size % frame_len)]
    if usable.size < frame_len:
        usable = audio
    frames = usable.reshape(-1, frame_len) if usable.size >= frame_len else usable.reshape(1, -1)
    rms = np.sqrt(np.mean(np.square(frames, dtype=np.float64), axis=1))
    return float(np.max(rms)) < threshold


class SpeechToText:
    """Thin async wrapper around a process-wide faster-whisper model."""

    def __init__(
        self,
        model_name: str | None = None,
        sample_rate: int = config.STT_SAMPLE_RATE,
    ) -> None:
        self.model_name = model_name or config.WHISPER_MODEL
        self.sample_rate = sample_rate

    async def preload(self) -> None:
        """Load the model in a worker thread so the event loop stays free."""
        await asyncio.to_thread(_get_whisper_model)

    def _transcribe_sync(
        self,
        audio: np.ndarray,
        language: str | None,
        initial_prompt: str | None = None,
    ) -> str:
        model = _get_whisper_model()
        segments, _info = model.transcribe(
            audio,
            language=language,
            beam_size=config.WHISPER_BEAM_SIZE,
            temperature=0.0,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 300},
            condition_on_previous_text=False,
            initial_prompt=initial_prompt,
        )
        parts = [segment.text.strip() for segment in segments if segment.text.strip()]
        return " ".join(parts).strip()

    async def transcribe(
        self,
        pcm16: bytes,
        sample_rate: int | None = None,
        language: str | None = None,
        initial_prompt: str | None = None,
    ) -> str:
        """Transcribe raw 16-bit mono PCM audio and return clean text."""
        sample_rate = sample_rate or self.sample_rate
        audio = pcm16_to_float32(pcm16)
        if audio.size == 0:
            return ""

        if sample_rate != config.STT_SAMPLE_RATE:
            audio = resample_linear(audio, sample_rate, config.STT_SAMPLE_RATE)

        if is_silent(audio):
            logger.debug("Skipping silent audio (%.2fs).", audio.size / config.STT_SAMPLE_RATE)
            return ""

        started = time.perf_counter()
        text = await asyncio.to_thread(
            self._transcribe_sync,
            audio,
            language if language is not None else config.WHISPER_LANGUAGE,
            initial_prompt,
        )
        logger.info(
            "Transcribed %.2fs of audio in %.2fs: %r",
            audio.size / config.STT_SAMPLE_RATE,
            time.perf_counter() - started,
            text,
        )
        return text


# ===========================================================================
# Brain: Ollama with streaming
# ===========================================================================
class LLMClient:
    """Minimal async client for Ollama's chat API."""

    def __init__(self, base_url: str | None = None, model: str | None = None) -> None:
        self.base_url = (base_url or config.OLLAMA_URL).rstrip("/")
        self.model = model or config.OLLAMA_MODEL
        self.temperature = config.LLM_TEMPERATURE
        self.timeout = config.OLLAMA_TIMEOUT
        self._resolved = False

    # -- diagnostics --------------------------------------------------------
    def _new_http_client(self, timeout: float | None = None) -> httpx.AsyncClient:
        total = self.timeout if timeout is None else timeout
        return httpx.AsyncClient(
            timeout=httpx.Timeout(total, connect=min(10.0, total)),
        )

    async def available_models(self, timeout: float | None = None) -> list[str]:
        try:
            async with self._new_http_client(timeout) as client:
                response = await client.get(f"{self.base_url}/api/tags")
                response.raise_for_status()
                payload = response.json()
        except httpx.HTTPError as exc:
            raise AIServiceError(
                f"Cannot reach Ollama at {self.base_url}. Start it with `ollama serve`."
            ) from exc
        except ValueError as exc:
            raise AIServiceError("Ollama returned an unexpected response.") from exc

        names: list[str] = []
        for entry in payload.get("models", []) or []:
            name = entry.get("name") or entry.get("model")
            if name:
                names.append(str(name))
        return names

    async def health(self) -> dict[str, Any]:
        """Non-throwing status used by the dashboard and startup logs."""
        result: dict[str, Any] = {
            "ok": False,
            "url": self.base_url,
            "model": self.model,
            "model_ready": False,
            "models": [],
        }
        try:
            models = await self.available_models(timeout=4.0)
        except AIServiceError as exc:
            result["error"] = str(exc)
            return result

        result["ok"] = True
        result["models"] = models
        result["model_ready"] = self._model_is_available(self.model, models)
        if not result["model_ready"]:
            exact = self._best_fallback(models)
            if exact:
                result["suggested_model"] = exact
        return result

    @staticmethod
    def _model_is_available(model: str, models: Sequence[str]) -> bool:
        if model in models:
            return True
        # "llama3.2" should match "llama3.2:latest"
        for candidate in models:
            if candidate.split(":")[0] == model.split(":")[0]:
                return True
        return False

    @staticmethod
    def _best_fallback(models: Sequence[str]) -> str | None:
        for preferred in config.OLLAMA_FALLBACK_MODELS:
            for candidate in models:
                if candidate == preferred or candidate.split(":")[0] == preferred.split(":")[0]:
                    return candidate
        return None

    async def resolve_model(self) -> str:
        """Pick an installed model, preferring ``self.model``.

        Keeps the app usable when the configured model was never pulled.
        """
        models = await self.available_models()
        if self._model_is_available(self.model, models):
            self._resolved = True
            return self.model
        fallback = self._best_fallback(models)
        if fallback is None:
            available = ", ".join(models) if models else "none"
            raise AIServiceError(
                f"Model {self.model!r} is not installed and no fallback was found "
                f"(installed: {available}). Run: ollama pull {self.model}"
            )
        logger.warning(
            "Model %r is not installed; using %r instead.", self.model, fallback
        )
        self.model = fallback
        self._resolved = True
        return self.model

    async def ensure_model(self) -> str:
        """Resolve the model once, so the first call does not pay for it."""
        if self._resolved:
            return self.model
        return await self.resolve_model()

    # -- chat --------------------------------------------------------------
    async def stream_chat(
        self,
        messages: Sequence[dict[str, str]],
        model: str | None = None,
        temperature: float | None = None,
    ) -> AsyncIterator[str]:
        """Yield assistant text token-by-token as Ollama produces it."""
        if model is None:
            await self.ensure_model()

        payload = {
            "model": model or self.model,
            "messages": list(messages),
            "stream": True,
            "think": config.LLM_THINKING,
            "keep_alive": "30m",
            "options": {
                "temperature": self.temperature if temperature is None else temperature,
                "top_p": 0.9,
                "num_predict": config.LLM_MAX_TOKENS,
                "repeat_penalty": 1.1,
            },
        }

        produced = False
        reasoned = False

        try:
            async with self._new_http_client() as client:
                async with client.stream(
                    "POST", f"{self.base_url}/api/chat", json=payload
                ) as response:
                    if response.status_code >= 400:
                        body = (await response.aread()).decode("utf-8", "ignore")
                        raise AIServiceError(self._format_http_error(response.status_code, body))

                    async for line in response.aiter_lines():
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            event = json.loads(line)
                        except json.JSONDecodeError:
                            logger.debug("Ignoring non-JSON Ollama line: %r", line[:120])
                            continue

                        error = event.get("error")
                        if error:
                            raise AIServiceError(self._format_api_error(str(error)))

                        message = event.get("message") or {}
                        if message.get("thinking"):
                            reasoned = True

                        piece = message.get("content") or ""
                        if piece:
                            produced = True
                            yield piece

                        if event.get("done"):
                            break

            if not produced and reasoned:
                raise AIServiceError(
                    f"Model {payload['model']!r} spent its whole reply on internal "
                    "reasoning. Use a non-thinking model such as qwen2.5:3b, or set "
                    "LLM_THINKING=false in backend/.env."
                )
        except httpx.ConnectError as exc:
            raise AIServiceError(
                f"Cannot reach Ollama at {self.base_url}. Start it with `ollama serve`."
            ) from exc
        except httpx.ReadTimeout as exc:
            raise AIServiceError(
                f"Ollama took longer than {self.timeout:.0f}s to respond. "
                "Try a smaller model or raise OLLAMA_TIMEOUT."
            ) from exc
        except httpx.HTTPError as exc:
            raise AIServiceError(f"Ollama request failed: {exc}") from exc

    async def chat(
        self,
        messages: Sequence[dict[str, str]],
        model: str | None = None,
        temperature: float | None = None,
    ) -> str:
        """Collect a full (non-streaming) reply - handy for tests."""
        chunks: list[str] = []
        async for piece in self.stream_chat(messages, model=model, temperature=temperature):
            chunks.append(piece)
        return "".join(chunks).strip()

    def _format_http_error(self, status_code: int, body: str) -> str:
        try:
            error = json.loads(body).get("error", "")
        except (ValueError, AttributeError):
            error = body.strip()[:300]
        if status_code == 404 or "not found" in str(error).lower():
            return (
                f"Ollama does not have the model {self.model!r}. "
                f"Run: ollama pull {self.model}"
            )
        return f"Ollama returned HTTP {status_code}: {error or 'unknown error'}"

    def _format_api_error(self, error: str) -> str:
        lowered = error.lower()
        if "not found" in lowered or "no such model" in lowered:
            return (
                f"Ollama does not have the model {self.model!r}. "
                f"Run: ollama pull {self.model}"
            )
        return f"Ollama error: {error}"


# ===========================================================================
# Voice: edge-tts (free) with a Piper fallback
# ===========================================================================
_MARKDOWN_LINK = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_URL = re.compile(r"https?://\S+|www\.\S+")
_EMOJI = re.compile(
    "[\U0001F000-\U0001FAFF\U00002600-\U000027BF\U0001F1E6-\U0001F1FF\uFE0F\u200D]"
)
_SPEAKER_PREFIX = re.compile(r"^\s*(assistant|agent|ai|bot)\s*:\s*", re.IGNORECASE)
_CODE_BLOCK = re.compile(r"```.*?```", re.DOTALL)
_INLINE_CODE = re.compile(r"`([^`]*)`")
_BOLD_ITALIC = re.compile(r"(\*\*|\*|__|_|~~)(.+?)\1")
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s*", re.MULTILINE)
_BULLET = re.compile(r"^\s{0,3}([-*+•]|\d+[.)])\s+", re.MULTILINE)
_MULTISPACE = re.compile(r"[ \t]+")
_MULTINEWLINE = re.compile(r"\n{3,}")


def clean_text_for_speech(text: str) -> str:
    """Strip markdown, links and emojis so the voice sounds natural."""
    if not text:
        return ""
    out = str(text)
    out = _CODE_BLOCK.sub(" ", out)
    out = _INLINE_CODE.sub(r"\1", out)
    out = _MARKDOWN_LINK.sub(r"\1", out)
    out = _URL.sub(" ", out)
    out = _BOLD_ITALIC.sub(r"\2", out)
    out = _HEADING.sub("", out)
    out = _BULLET.sub("", out)
    out = _SPEAKER_PREFIX.sub("", out)
    out = _EMOJI.sub("", out)
    out = out.replace("|", " ").replace("*", " ").replace("#", " ")
    out = _MULTISPACE.sub(" ", out)
    out = _MULTINEWLINE.sub("\n\n", out)
    return out.strip()


_BOUNDARY = re.compile(r"[.!?।]+[\"')\]]*\s+|\n+")


class SentenceBuffer:
    """Split a streaming LLM reply into speakable sentences.

    Waiting for a full sentence (instead of the whole reply) keeps the agent's
    voice latency under a second for most turns.
    """

    def __init__(self, min_chars: int = 18, max_chars: int = 240) -> None:
        self.buffer = ""
        self.min_chars = min_chars
        self.max_chars = max_chars

    def feed(self, text: str) -> list[str]:
        """Add streamed text, return every sentence that is now complete."""
        if text:
            self.buffer += text

        sentences: list[str] = []
        while True:
            cut = self._find_cut()
            if cut <= 0:
                break
            sentence = self.buffer[:cut].strip()
            self.buffer = self.buffer[cut:].lstrip()
            if sentence:
                sentences.append(sentence)
        return sentences

    def flush(self) -> list[str]:
        """Return whatever is left when the model stops streaming."""
        remainder = self.buffer.strip()
        self.buffer = ""
        return [remainder] if remainder else []

    def _find_cut(self) -> int:
        if len(self.buffer) < self.min_chars:
            return -1

        for match in _BOUNDARY.finditer(self.buffer):
            if match.end() >= self.min_chars:
                return match.end()

        if len(self.buffer) >= self.max_chars:
            window = self.buffer[: self.max_chars]
            cut = max(window.rfind(", "), window.rfind("; "), window.rfind(" "))
            return cut + 1 if cut > 0 else self.max_chars

        return -1


class TTSService:
    """edge-tts first, Piper when the network or Microsoft endpoint fails."""

    def __init__(self, default_voice: str | None = None) -> None:
        self.default_voice = default_voice or config.DEFAULT_VOICE

    def resolve_voice(self, voice: str | None) -> str:
        voice = (voice or "").strip()
        return voice if voice in config.VOICE_IDS else self.default_voice

    async def synthesize(
        self,
        text: str,
        voice: str | None = None,
    ) -> AsyncIterator[tuple[str, bytes]]:
        """Yield ``(mime_type, audio_bytes)`` chunks for one sentence.

        The mime type is fixed for the whole utterance: ``audio/mpeg`` for
        edge-tts, or ``audio/wav`` for the Piper fallback.
        """
        spoken = clean_text_for_speech(text)
        if not spoken:
            return

        voice = self.resolve_voice(voice)
        delivered = False

        try:
            async for chunk in self._edge_stream(spoken, voice):
                delivered = True
                yield "audio/mpeg", chunk
            if delivered:
                return
            logger.warning("edge-tts returned no audio for %r; using Piper.", spoken[:60])
        except Exception as exc:  # noqa: BLE001 - network errors vary by version
            if delivered:
                # Audio already started; a fallback would switch formats mid-play.
                logger.warning(
                    "edge-tts broke off after partial audio for %r: %s",
                    spoken[:60],
                    exc,
                )
                return
            logger.warning(
                "edge-tts failed for %r (%s); using Piper fallback.", spoken[:60], exc
            )

        wav_bytes = await self._piper_synthesize(spoken)
        yield "audio/wav", wav_bytes

    async def synthesize_bytes(
        self,
        text: str,
        voice: str | None = None,
    ) -> tuple[str, bytes]:
        """Return one complete audio clip as ``(mime_type, bytes)``."""
        mime = "audio/mpeg"
        buffer = bytearray()
        async for chunk_mime, chunk in self.synthesize(text, voice):
            mime = chunk_mime
            buffer.extend(chunk)
        if not buffer:
            raise AIServiceError("Text-to-speech produced no audio.")
        return mime, bytes(buffer)

    async def _edge_stream(self, text: str, voice: str) -> AsyncIterator[bytes]:
        communicate = edge_tts.Communicate(
            text,
            voice,
            rate=config.TTS_RATE,
            volume=config.TTS_VOLUME,
        )
        async for event in communicate.stream():
            if event.get("type") != "audio":
                continue
            data = event.get("data") or b""
            if data:
                yield data

    async def _piper_synthesize(self, text: str) -> bytes:
        model_path = config.PIPER_MODEL_PATH
        if not model_path or not Path(model_path).expanduser().exists():
            raise AIServiceError(
                "Text-to-speech failed: edge-tts is unreachable and no local Piper "
                "model is configured. Check your internet connection, or install "
                "Piper and set PIPER_MODEL_PATH in backend/.env."
            )

        binary = config.PIPER_BIN
        if not (Path(binary).exists() or shutil.which(binary)):
            raise AIServiceError(
                "Text-to-speech failed: edge-tts is unreachable and the `piper` "
                "binary was not found. Install Piper or restore internet access."
            )

        with tempfile.TemporaryDirectory(prefix="piper-") as temp_dir:
            out_path = Path(temp_dir) / "speech.wav"
            try:
                process = await asyncio.create_subprocess_exec(
                    binary,
                    "--model",
                    str(Path(model_path).expanduser()),
                    "--output_file",
                    str(out_path),
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
            except OSError as exc:
                raise AIServiceError(f"Could not start Piper: {exc}") from exc

            try:
                _stdout, stderr = await asyncio.wait_for(
                    process.communicate(text.encode("utf-8")), timeout=90
                )
            except asyncio.TimeoutError as exc:
                process.kill()
                await process.wait()
                raise AIServiceError("Piper took too long to synthesize audio.") from exc

            if process.returncode != 0 or not out_path.exists():
                detail = stderr.decode("utf-8", "ignore").strip()[:300]
                raise AIServiceError(f"Piper failed: {detail or 'unknown error'}")

            return out_path.read_bytes()


# ===========================================================================
# Chat prompt helpers
# ===========================================================================
def build_chat_messages(
    system_prompt: str,
    history: Iterable[dict[str, str]] | None = None,
    user_text: str | None = None,
    max_history: int | None = None,
) -> list[dict[str, str]]:
    """Assemble the Ollama message list for one turn.

    ``history`` may be the rows from :mod:`database` (``text``) or the usual
    chat shape (``content``); both are accepted.
    """
    limit = config.LLM_MAX_HISTORY_MESSAGES if max_history is None else max(0, max_history)
    messages: list[dict[str, str]] = [
        {
            "role": "system",
            "content": (system_prompt or config.DEFAULT_SYSTEM_PROMPT).strip(),
        }
    ]

    cleaned: list[dict[str, str]] = []
    for item in history or []:
        role = str(item.get("role") or "").strip()
        content = item.get("content", item.get("text", ""))
        content = str(content or "").strip()
        if role in ("user", "assistant") and content:
            cleaned.append({"role": role, "content": content})

    if limit > 0:
        cleaned = cleaned[-limit:]
    messages.extend(cleaned)

    if user_text and str(user_text).strip():
        messages.append({"role": "user", "content": str(user_text).strip()})

    return messages


# ===========================================================================
# Shared singletons (import these from main.py)
# ===========================================================================
stt = SpeechToText()
llm = LLMClient()
tts = TTSService()


# ===========================================================================
# Self-test: python ai_services.py [--stt]
# ===========================================================================
async def _self_test(check_stt: bool = False) -> None:
    print(f"Config: {config.DB_PATH}")
    print(f"Ollama: {config.OLLAMA_URL} (model {config.OLLAMA_MODEL})")

    health = await llm.health()
    if health["ok"]:
        print(f"  Ollama reachable. Installed models: {', '.join(health['models']) or 'none'}")
        if health["model_ready"]:
            print(f"  Model {config.OLLAMA_MODEL!r} is ready.")
        else:
            print(f"  Model {config.OLLAMA_MODEL!r} is NOT installed.")
            if health.get("suggested_model"):
                print(f"  Fallback available: {health['suggested_model']}")
            else:
                print(f"  Run: ollama pull {config.OLLAMA_MODEL}")
    else:
        print(f"  Ollama unavailable: {health.get('error')}")

    print(f"edge-tts voice: {config.DEFAULT_VOICE}")
    try:
        mime, audio = await tts.synthesize_bytes("Hello, this is a quick voice test.")
        out = config.BASE_DIR / "data" / "tts_test.mp3"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(audio)
        print(f"  TTS OK ({mime}, {len(audio)} bytes) -> {out}")
    except AIServiceError as exc:
        print(f"  TTS failed: {exc}")

    if check_stt:
        print(f"Loading Whisper ({config.WHISPER_MODEL})...")
        started = time.perf_counter()
        await stt.preload()
        print(f"  Whisper ready in {time.perf_counter() - started:.1f}s.")
        silence = np.zeros(config.STT_SAMPLE_RATE, dtype=np.float32)
        text = await stt.transcribe(float32_to_pcm16(silence))
        print(f"  Silence transcription check: {text!r} (expected '')")


if __name__ == "__main__":
    import sys

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    asyncio.run(_self_test("--stt" in sys.argv))
