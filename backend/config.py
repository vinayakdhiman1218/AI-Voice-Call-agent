"""Central configuration for the local-first AI voice calling agent.

Every value can be overridden with an environment variable, or by creating
``backend/.env`` (see ``backend/.env.example``). Nothing in this project needs
a paid API key: speech-to-text runs locally through faster-whisper, the brain
is a local Ollama model, and text-to-speech uses edge-tts (free) with a local
Piper fallback.
"""

from __future__ import annotations

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BASE_DIR.parent

try:  # python-dotenv is optional; the app still runs without a .env file.
    from dotenv import load_dotenv
except ImportError:  # pragma: no cover - only hit before dependencies install
    load_dotenv = None

if load_dotenv is not None:
    load_dotenv(BASE_DIR / ".env")
    load_dotenv(PROJECT_ROOT / ".env")


def _env_str(name: str, default: str) -> str:
    value = os.getenv(name)
    if value is None or not value.strip():
        return default
    return value.strip()


def _env_int(name: str, default: int) -> int:
    try:
        return int(str(os.getenv(name, "")).strip())
    except (TypeError, ValueError):
        return default


def _env_float(name: str, default: float) -> float:
    try:
        return float(str(os.getenv(name, "")).strip())
    except (TypeError, ValueError):
        return default


def _env_path(name: str, default: Path) -> Path:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    path = Path(raw).expanduser()
    if not path.is_absolute():
        path = (BASE_DIR / path).resolve()
    return path


def _env_bool(name: str, default: bool) -> bool:
    raw = (os.getenv(name) or "").strip().lower()
    if not raw:
        return default
    return raw in ("1", "true", "yes", "on")


# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
DB_PATH = _env_path("CALLS_DB_PATH", BASE_DIR / "data" / "calls.db")
FRONTEND_DIR = _env_path("FRONTEND_DIR", PROJECT_ROOT / "frontend")

# ---------------------------------------------------------------------------
# Web server
# ---------------------------------------------------------------------------
HOST = _env_str("HOST", "127.0.0.1")
PORT = _env_int("PORT", 8000)


# ---------------------------------------------------------------------------
# Local LLM (Ollama)
# ---------------------------------------------------------------------------
OLLAMA_URL = _env_str("OLLAMA_URL", "http://localhost:11434").rstrip("/")
# The model we prefer. If it is not installed, the app can fall back to one of
# the models below (see OLLAMA_FALLBACK_MODELS) instead of failing the call.
OLLAMA_MODEL = _env_str("OLLAMA_MODEL", "qwen2.5:3b")
OLLAMA_FALLBACK_MODELS = [
    name.strip()
    for name in _env_str(
        "OLLAMA_FALLBACK_MODELS",
        "llama3.2:3b,llama3.1:8b,qwen3.5:4b,gemma4:latest",
    ).split(",")
    if name.strip()
]
OLLAMA_TIMEOUT = _env_float("OLLAMA_TIMEOUT", 120.0)
LLM_TEMPERATURE = _env_float("LLM_TEMPERATURE", 0.6)
LLM_MAX_HISTORY_MESSAGES = _env_int("LLM_MAX_HISTORY_MESSAGES", 20)
# Voice replies should stay short, so cap the generated tokens per turn.
LLM_MAX_TOKENS = _env_int("LLM_MAX_TOKENS", 220)
# Thinking/reasoning models (qwen3, deepseek-r1, ...) spend their whole token
# budget "thinking" before answering, which is useless on a phone call. Keep
# this false unless you deliberately want reasoning output.
LLM_THINKING = _env_bool("LLM_THINKING", False)


# ---------------------------------------------------------------------------
# Speech-to-text (faster-whisper, 100% local)
# ---------------------------------------------------------------------------
WHISPER_MODEL = _env_str("WHISPER_MODEL", "base")  # tiny | base | small | medium
WHISPER_DEVICE = _env_str("WHISPER_DEVICE", "auto")  # auto | cpu | cuda
WHISPER_COMPUTE_TYPE = _env_str("WHISPER_COMPUTE_TYPE", "int8")
WHISPER_BEAM_SIZE = _env_int("WHISPER_BEAM_SIZE", 1)
# Empty string means "detect the language automatically" (works well for
# English, Hindi and Hinglish).
WHISPER_LANGUAGE = _env_str("WHISPER_LANGUAGE", "") or None
STT_SAMPLE_RATE = 16000
# Audio quieter than this (RMS of the loudest 20 ms frame) is treated as silence.
STT_SILENCE_THRESHOLD = _env_float("STT_SILENCE_THRESHOLD", 0.006)
# Utterances shorter/longer than these are ignored or trimmed by the voice loop.
MIN_UTTERANCE_SECONDS = _env_float("MIN_UTTERANCE_SECONDS", 0.35)
MAX_UTTERANCE_SECONDS = _env_float("MAX_UTTERANCE_SECONDS", 30.0)


# ---------------------------------------------------------------------------
# Text-to-speech (edge-tts, free; Piper as offline fallback)
# ---------------------------------------------------------------------------
VOICES = [
    {
        "id": "en-IN-NeerjaNeural",
        "name": "Neerja",
        "language": "English (India)",
        "gender": "Female",
    },
    {
        "id": "en-IN-PrabhatNeural",
        "name": "Prabhat",
        "language": "English (India)",
        "gender": "Male",
    },
    {
        "id": "hi-IN-SwaraNeural",
        "name": "Swara",
        "language": "Hindi",
        "gender": "Female",
    },
    {
        "id": "hi-IN-MadhurNeural",
        "name": "Madhur",
        "language": "Hindi",
        "gender": "Male",
    },
]
VOICE_IDS = [voice["id"] for voice in VOICES]

DEFAULT_VOICE = _env_str("DEFAULT_VOICE", "en-IN-NeerjaNeural")
# Prosody tweaks, e.g. "+10%" for faster speech. Keep the sign!
TTS_RATE = _env_str("TTS_RATE", "+0%")
TTS_VOLUME = _env_str("TTS_VOLUME", "+0%")

# Optional offline fallback. Install Piper + a voice model, then point this at
# the .onnx file, e.g. backend/voices/en_US-amy-medium.onnx
PIPER_BIN = _env_str("PIPER_BIN", "piper")
PIPER_MODEL_PATH = _env_str("PIPER_MODEL_PATH", "")


# ---------------------------------------------------------------------------
# Agent defaults (used to seed the dashboard on first run)
# ---------------------------------------------------------------------------
DEFAULT_AGENT_NAME = _env_str("DEFAULT_AGENT_NAME", "Neerja")

DEFAULT_FIRST_MESSAGE = _env_str(
    "DEFAULT_FIRST_MESSAGE",
    "Hi, this is Neerja from Acme Services. How can I help you today?",
)

DEFAULT_SYSTEM_PROMPT = _env_str(
    "DEFAULT_SYSTEM_PROMPT",
    """You are a friendly, professional AI voice assistant speaking with a customer on a live phone call.

Rules:
- Keep every reply short and natural: one to three sentences, like a real person talking.
- Speak in the same language the customer uses (English, Hindi or Hinglish). If they mix languages, mix them back.
- Never use markdown, bullet points, emojis, asterisks, links or anything that cannot be spoken aloud.
- Ask only one question at a time and wait for the answer.
- If the customer sounds confused, explain in simpler words instead of repeating the same sentence.
- If you did not understand something, ask them to repeat it once. If it is still unclear, offer to connect them to a human.
- Never invent prices, policies or availability. If you do not know something, say so honestly and offer to have someone follow up.
- Confirm important details (names, phone numbers, dates) by repeating them back.
- Stay on topic and help the customer with their request.
- When the customer says goodbye, reply with a short, warm goodbye.""",
)


# ---------------------------------------------------------------------------
# Small helpers used by the server and the dashboard
# ---------------------------------------------------------------------------
def public_settings() -> dict:
    """Settings that are safe to expose to the browser (no secrets exist)."""
    return {
        "voices": VOICES,
        "default_voice": DEFAULT_VOICE,
        "default_agent_name": DEFAULT_AGENT_NAME,
        "default_first_message": DEFAULT_FIRST_MESSAGE,
        "default_system_prompt": DEFAULT_SYSTEM_PROMPT,
        "stt_model": WHISPER_MODEL,
        "stt_sample_rate": STT_SAMPLE_RATE,
        "llm_model": OLLAMA_MODEL,
        "llm_url": OLLAMA_URL,
        "piper_fallback": bool(PIPER_MODEL_PATH),
    }
