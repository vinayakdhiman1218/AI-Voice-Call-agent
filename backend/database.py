"""SQLite persistence for agent settings, calls and transcripts.

The database is a single file (``backend/data/calls.db``) so the whole app
stays local and dependency-free. Every public helper opens a short-lived
connection, which keeps things thread-safe under FastAPI/uvicorn without any
connection-pool machinery.
"""

from __future__ import annotations

import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator

import config

SCHEMA = """
CREATE TABLE IF NOT EXISTS agent_config (
    id            INTEGER PRIMARY KEY CHECK (id = 1),
    agent_name    TEXT NOT NULL,
    voice         TEXT NOT NULL,
    first_message TEXT NOT NULL,
    system_prompt TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS calls (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_name       TEXT NOT NULL,
    voice            TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'in_progress',
    started_at       TEXT NOT NULL,
    ended_at         TEXT,
    duration_seconds REAL NOT NULL DEFAULT 0,
    turn_count       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    call_id    INTEGER NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    text       TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_call ON messages(call_id, id);
CREATE INDEX IF NOT EXISTS idx_calls_started ON calls(started_at DESC);
"""

_init_lock = threading.Lock()
_initialised = False


# ---------------------------------------------------------------------------
# Time helpers (all timestamps are stored as UTC ISO-8601 strings)
# ---------------------------------------------------------------------------
def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime | None = None) -> str:
    return (moment or _utc_now()).replace(microsecond=0).isoformat()


def _parse(ts: str | None) -> datetime | None:
    if not ts:
        return None
    try:
        parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


# ---------------------------------------------------------------------------
# Connection + schema
# ---------------------------------------------------------------------------
@contextmanager
def connect() -> Iterator[sqlite3.Connection]:
    """Yield a configured SQLite connection and commit/rollback on exit."""
    config.DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(config.DB_PATH, timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    """Create tables if needed and seed the default agent settings."""
    global _initialised
    with _init_lock:
        with connect() as conn:
            conn.executescript(SCHEMA)
            row = conn.execute("SELECT COUNT(*) AS count FROM agent_config").fetchone()
            if row is None or row["count"] == 0:
                conn.execute(
                    """
                    INSERT INTO agent_config
                        (id, agent_name, voice, first_message, system_prompt, updated_at)
                    VALUES (1, ?, ?, ?, ?, ?)
                    """,
                    (
                        config.DEFAULT_AGENT_NAME,
                        config.DEFAULT_VOICE,
                        config.DEFAULT_FIRST_MESSAGE,
                        config.DEFAULT_SYSTEM_PROMPT,
                        _iso(),
                    ),
                )
        _initialised = True


def _ensure_db() -> None:
    if not _initialised:
        init_db()


# ---------------------------------------------------------------------------
# Text normalisation helpers
# ---------------------------------------------------------------------------
def _single_line(value: Any, limit: int, default: str = "") -> str:
    text = " ".join(str(value or "").split())
    if not text:
        return default
    return text[:limit]


def _multi_line(value: Any, limit: int, default: str = "") -> str:
    text = str(value or "").strip()
    if not text:
        return default
    return text[:limit]


def default_agent_config() -> dict[str, Any]:
    return {
        "agent_name": config.DEFAULT_AGENT_NAME,
        "voice": config.DEFAULT_VOICE,
        "first_message": config.DEFAULT_FIRST_MESSAGE,
        "system_prompt": config.DEFAULT_SYSTEM_PROMPT,
        "updated_at": None,
    }


def normalise_agent_config(
    payload: dict[str, Any] | None,
    base: dict[str, Any] | None = None,
) -> dict[str, str]:
    """Validate a partial settings payload, filling gaps from ``base``."""
    payload = payload or {}
    base = base or default_agent_config()

    agent_name = _single_line(
        payload.get("agent_name", base.get("agent_name")),
        80,
        config.DEFAULT_AGENT_NAME,
    )

    voice = _single_line(payload.get("voice", base.get("voice")), 80)
    if voice not in config.VOICE_IDS:
        voice = config.DEFAULT_VOICE

    first_message = _single_line(
        payload.get("first_message", base.get("first_message")),
        600,
        config.DEFAULT_FIRST_MESSAGE,
    )

    system_prompt = _multi_line(
        payload.get("system_prompt", base.get("system_prompt")),
        12000,
        config.DEFAULT_SYSTEM_PROMPT,
    )

    return {
        "agent_name": agent_name,
        "voice": voice,
        "first_message": first_message,
        "system_prompt": system_prompt,
    }


# ---------------------------------------------------------------------------
# Agent settings
# ---------------------------------------------------------------------------
def get_agent_config() -> dict[str, Any]:
    _ensure_db()
    with connect() as conn:
        row = conn.execute("SELECT * FROM agent_config WHERE id = 1").fetchone()
    if row is None:
        return default_agent_config()
    return dict(row)


def save_agent_config(payload: dict[str, Any]) -> dict[str, Any]:
    """Merge ``payload`` into the stored settings and return the result."""
    current = get_agent_config()
    merged = normalise_agent_config(payload, current)
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO agent_config
                (id, agent_name, voice, first_message, system_prompt, updated_at)
            VALUES (1, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                agent_name    = excluded.agent_name,
                voice         = excluded.voice,
                first_message = excluded.first_message,
                system_prompt = excluded.system_prompt,
                updated_at    = excluded.updated_at
            """,
            (
                merged["agent_name"],
                merged["voice"],
                merged["first_message"],
                merged["system_prompt"],
                _iso(),
            ),
        )
    return get_agent_config()


# ---------------------------------------------------------------------------
# Calls
# ---------------------------------------------------------------------------
def create_call(agent_name: str, voice: str) -> int:
    _ensure_db()
    with connect() as conn:
        cursor = conn.execute(
            """
            INSERT INTO calls (agent_name, voice, status, started_at)
            VALUES (?, ?, 'in_progress', ?)
            """,
            (
                _single_line(agent_name, 80, config.DEFAULT_AGENT_NAME),
                _single_line(voice, 80, config.DEFAULT_VOICE),
                _iso(),
            ),
        )
        return int(cursor.lastrowid)


def add_message(call_id: int, role: str, text: str) -> int | None:
    """Append a transcript line. Empty text or unknown roles are ignored."""
    _ensure_db()
    if role not in ("user", "assistant", "system"):
        raise ValueError(f"Unsupported message role: {role!r}")
    clean = str(text or "").strip()
    if not clean:
        return None
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO messages (call_id, role, text, created_at) VALUES (?, ?, ?, ?)",
            (call_id, role, clean[:8000], _iso()),
        )
        return int(cursor.lastrowid)


def end_call(
    call_id: int,
    duration_seconds: float | None = None,
    status: str = "completed",
) -> dict[str, Any] | None:
    """Close a call, store its duration and count its turns."""
    _ensure_db()
    with connect() as conn:
        row = conn.execute(
            "SELECT started_at, ended_at FROM calls WHERE id = ?", (call_id,)
        ).fetchone()
        if row is None:
            return None

        ended_at = row["ended_at"] or _iso()
        if duration_seconds is None:
            started = _parse(row["started_at"])
            ended = _parse(ended_at)
            if started and ended:
                duration_seconds = max(0.0, (ended - started).total_seconds())
            else:
                duration_seconds = 0.0

        turn_row = conn.execute(
            """
            SELECT COUNT(*) AS count FROM messages
            WHERE call_id = ? AND role IN ('user', 'assistant')
            """,
            (call_id,),
        ).fetchone()
        turn_count = int(turn_row["count"]) if turn_row else 0

        conn.execute(
            """
            UPDATE calls
               SET ended_at = ?, duration_seconds = ?, turn_count = ?, status = ?
             WHERE id = ?
            """,
            (
                ended_at,
                round(float(duration_seconds), 2),
                turn_count,
                _single_line(status, 20, "completed"),
                call_id,
            ),
        )
    return get_call_summary(call_id)


def get_call_summary(call_id: int) -> dict[str, Any] | None:
    _ensure_db()
    with connect() as conn:
        row = conn.execute(
            """
            SELECT c.*,
                   (SELECT COUNT(*) FROM messages m WHERE m.call_id = c.id) AS message_count
              FROM calls c
             WHERE c.id = ?
            """,
            (call_id,),
        ).fetchone()
    return dict(row) if row else None


def get_call(call_id: int) -> dict[str, Any] | None:
    """Return one call with its full transcript."""
    _ensure_db()
    with connect() as conn:
        row = conn.execute("SELECT * FROM calls WHERE id = ?", (call_id,)).fetchone()
        if row is None:
            return None
        message_rows = conn.execute(
            """
            SELECT role, text, created_at
              FROM messages
             WHERE call_id = ?
             ORDER BY id ASC
            """,
            (call_id,),
        ).fetchall()

    call = dict(row)
    messages = [dict(m) for m in message_rows]
    call["messages"] = messages
    call["transcript"] = "\n".join(
        f"{'Agent' if m['role'] == 'assistant' else 'Caller'}: {m['text']}"
        for m in messages
        if m["role"] in ("user", "assistant")
    )
    return call


def list_calls(limit: int = 50, offset: int = 0) -> list[dict[str, Any]]:
    """Newest-first call list for the dashboard sidebar."""
    _ensure_db()
    limit = max(1, min(int(limit), 200))
    offset = max(0, int(offset))
    with connect() as conn:
        rows = conn.execute(
            """
            SELECT c.*,
                   (SELECT COUNT(*) FROM messages m WHERE m.call_id = c.id) AS message_count,
                   (SELECT m.text FROM messages m WHERE m.call_id = c.id
                     ORDER BY m.id DESC LIMIT 1) AS last_message
              FROM calls c
             ORDER BY c.started_at DESC, c.id DESC
             LIMIT ? OFFSET ?
            """,
            (limit, offset),
        ).fetchall()
    return [dict(r) for r in rows]


def delete_call(call_id: int) -> bool:
    _ensure_db()
    with connect() as conn:
        cursor = conn.execute("DELETE FROM calls WHERE id = ?", (call_id,))
        return cursor.rowcount > 0


def delete_all_calls() -> int:
    _ensure_db()
    with connect() as conn:
        cursor = conn.execute("DELETE FROM calls")
        return cursor.rowcount


def finalize_stale_calls() -> int:
    """Close calls left open by a crash/restart so history stays consistent."""
    _ensure_db()
    now = _iso()
    with connect() as conn:
        cursor = conn.execute(
            """
            UPDATE calls
               SET status = 'interrupted',
                   ended_at = ?,
                   duration_seconds = MAX(
                       0,
                       ROUND((julianday(?) - julianday(started_at)) * 86400.0, 2)
                   ),
                   turn_count = (
                       SELECT COUNT(*) FROM messages m
                        WHERE m.call_id = calls.id
                          AND m.role IN ('user', 'assistant')
                   )
             WHERE ended_at IS NULL
            """,
            (now, now),
        )
        return int(cursor.rowcount)


def get_stats() -> dict[str, Any]:
    """Aggregate numbers shown at the top of the dashboard."""
    _ensure_db()
    with connect() as conn:
        row = conn.execute(
            """
            SELECT COUNT(*)                                  AS total_calls,
                   COALESCE(SUM(duration_seconds), 0)        AS total_seconds,
                   COALESCE(AVG(duration_seconds), 0)        AS avg_seconds,
                   COALESCE(SUM(turn_count), 0)              AS total_turns
              FROM calls
            """
        ).fetchone()
        today_row = conn.execute(
            "SELECT COUNT(*) AS count FROM calls WHERE started_at >= ?",
            (_iso(_utc_now().replace(hour=0, minute=0, second=0)),),
        ).fetchone()

    stats = dict(row) if row else {}
    stats["calls_today"] = int(today_row["count"]) if today_row else 0
    stats["total_minutes"] = round(float(stats.get("total_seconds", 0)) / 60.0, 2)
    stats["avg_seconds"] = round(float(stats.get("avg_seconds", 0)), 2)
    return stats


# ---------------------------------------------------------------------------
# Conversation history for the LLM
# ---------------------------------------------------------------------------
def messages_for_llm(call_id: int, limit: int | None = None) -> list[dict[str, str]]:
    """Return the conversation as Ollama-style chat messages."""
    _ensure_db()
    limit = config.LLM_MAX_HISTORY_MESSAGES if limit is None else max(0, int(limit))
    with connect() as conn:
        rows = conn.execute(
            """
            SELECT role, text
              FROM messages
             WHERE call_id = ? AND role IN ('user', 'assistant')
             ORDER BY id DESC
             LIMIT ?
            """,
            (call_id, limit),
        ).fetchall()
    history = [{"role": r["role"], "content": r["text"]} for r in reversed(rows)]
    return history


if __name__ == "__main__":  # quick sanity check: python database.py
    init_db()
    print(f"Database ready at: {config.DB_PATH}")
    cfg = get_agent_config()
    print(f"Agent: {cfg['agent_name']} | Voice: {cfg['voice']}")
    print(f"Saved calls: {len(list_calls(limit=200))}")
