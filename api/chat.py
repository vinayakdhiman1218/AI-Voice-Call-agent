"""Vercel serverless proxy for the hosted VoxDesk demo.

The hosted demo keeps speech recognition and speech synthesis in the browser
(free, no server) and uses Google Gemini's free tier for the "brain". This
function hides the API key from the page and validates every request.

The key can arrive two ways:

    * `GEMINI_API_KEY` in the Vercel project (preferred for a shared demo);
    * a key the visitor pastes into the page, forwarded with each request and
      kept only in their browser (so a public deployment works out of the box).

Environment variables:
    GEMINI_API_KEY  optional
    GEMINI_MODEL    optional, comma separated fallback list
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler

MAX_BODY_BYTES = 64 * 1024
MAX_MESSAGES = 12
MAX_MESSAGE_CHARS = 2000
MAX_SYSTEM_CHARS = 8000

API_ROOT = "https://generativelanguage.googleapis.com/v1beta/models"
DEFAULT_MODELS = ("gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash")

SECURITY_HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}

# Google AI Studio keys look like "AIza..." and are 39 characters long. Accept a
# slightly wider range so a future format change does not break the page.
KEY_PATTERN = re.compile(r"^[A-Za-z0-9_\-]{20,80}$")


class ModelUnavailable(Exception):
    """Raised when Gemini does not know the requested model name."""


def configured_models() -> list[str]:
    raw = (os.environ.get("GEMINI_MODEL") or "").strip()
    if raw:
        return [part.strip() for part in raw.split(",") if part.strip()]
    return list(DEFAULT_MODELS)


def api_key() -> str:
    return (os.environ.get("GEMINI_API_KEY") or "").strip()


def visitor_key(payload: dict) -> str:
    """A key the browser sent with this request, if it looks plausible."""
    value = payload.get("api_key")
    if not isinstance(value, str):
        return ""
    value = value.strip()
    return value if KEY_PATTERN.match(value) else ""


def clean_system_prompt(value: object) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:MAX_SYSTEM_CHARS]


def clean_history(raw: object) -> list[dict]:
    """Convert our chat messages into Gemini `contents`, dropping junk."""
    if not isinstance(raw, list):
        return []
    contents: list[dict] = []
    for item in raw[-MAX_MESSAGES:]:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        text = item.get("text")
        if role not in ("user", "assistant") or not isinstance(text, str):
            continue
        text = text.strip()
        if not text:
            continue
        contents.append(
            {
                "role": "model" if role == "assistant" else "user",
                "parts": [{"text": text[:MAX_MESSAGE_CHARS]}],
            }
        )
    return contents


def generate(api_key_value: str, model: str, system: str, contents: list[dict]) -> str:
    payload: dict = {
        "contents": contents,
        "generationConfig": {
            "temperature": 0.6,
            "topP": 0.9,
            "maxOutputTokens": 320,
        },
    }
    if system:
        payload["systemInstruction"] = {"parts": [{"text": system}]}

    request = urllib.request.Request(
        f"{API_ROOT}/{model}:generateContent",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-goog-api-key": api_key_value,
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            data = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            raise ModelUnavailable(model) from exc
        detail = ""
        try:
            body = json.loads(exc.read().decode("utf-8"))
            detail = (body.get("error") or {}).get("message") or ""
        except Exception:  # noqa: BLE001 - the body is best effort only
            detail = ""
        detail = detail.strip().replace("\n", " ")[:200]
        if exc.code in (400, 403) and "api key" in detail.lower():
            raise RuntimeError(
                "That Gemini key was rejected. Create a new one at aistudio.google.com/apikey."
            ) from exc
        raise RuntimeError(f"Gemini returned {exc.code}. {detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError("Could not reach Gemini. Try again in a moment.") from exc
    except json.JSONDecodeError as exc:
        raise RuntimeError("Gemini sent an unreadable response.") from exc

    feedback = data.get("promptFeedback") or {}
    if feedback.get("blockReason"):
        return "Sorry, I cannot help with that. Is there something else I can do?"

    candidates = data.get("candidates") or []
    if not candidates:
        return "Sorry, I did not catch that. Could you say it again?"

    parts = ((candidates[0].get("content") or {}).get("parts")) or []
    text = "".join(part.get("text", "") for part in parts if isinstance(part, dict))
    text = " ".join(text.split()).strip()
    if not text:
        return "Sorry, I did not catch that. Could you say it again?"
    return text[:1200]


class handler(BaseHTTPRequestHandler):  # noqa: N801 - Vercel looks for this name
    """Vercel Python entry point."""

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for key, value in SECURITY_HEADERS.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:  # noqa: N802 - http.server API
        self.send_response(204)
        self.send_header("Allow", "GET, POST, OPTIONS")
        for key, value in SECURITY_HEADERS.items():
            self.send_header(key, value)
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        self._send(
            200,
            {
                "configured": bool(api_key()),
                "server_key": bool(api_key()),
                "model": configured_models()[0],
                "provider": "gemini",
            },
        )

    def do_POST(self) -> None:  # noqa: N802 - http.server API
        try:
            length = int(self.headers.get("content-length") or 0)
        except ValueError:
            length = 0

        if length <= 0:
            self._send(411, {"error": "missing_body", "message": "Empty request."})
            return
        if length > MAX_BODY_BYTES:
            self._send(413, {"error": "too_large", "message": "Request is too large."})
            return

        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send(400, {"error": "bad_json", "message": "Invalid JSON."})
            return

        if not isinstance(payload, dict):
            self._send(400, {"error": "bad_json", "message": "Invalid JSON."})
            return

        contents = clean_history(payload.get("messages"))
        if not contents or contents[-1]["role"] != "user":
            self._send(
                400,
                {"error": "bad_messages", "message": "A user message is required."},
            )
            return

        key = api_key() or visitor_key(payload)
        if not key:
            self._send(
                503,
                {
                    "error": "not_configured",
                    "message": "The AI brain has no key yet. Paste a free Gemini key in Agent setup.",
                },
            )
            return

        system = clean_system_prompt(payload.get("system_prompt"))
        last_error: Exception | None = None

        for model in configured_models():
            try:
                reply = generate(key, model, system, contents)
            except ModelUnavailable:
                continue
            except RuntimeError as exc:
                last_error = exc
                break
            self._send(200, {"reply": reply, "model": model})
            return

        message = str(last_error) if last_error else "No Gemini model is available."
        self._send(502, {"error": "upstream", "message": message})
