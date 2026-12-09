"""Real-time transcription over a websocket.

Protocol (browser <-> server):
  client -> binary frames: 16 kHz mono PCM16 LE, ~100 ms each
  client -> {"type": "stop"}            finish, flush and save
  server -> {"type": "ready", "engine": ...}
  server -> {"type": "interim", "text": ...}           partial, may change
  server -> {"type": "final", "text", "language", "offset_ms"}
  server -> {"type": "saved", "transcript": {...}}    or {"type": "saved", "transcript": null}
  server -> {"type": "error", "message": ...}
"""

import asyncio
import contextlib
import json
import logging

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from starlette.websockets import WebSocketState

from app import langtag
from app.config import get_settings
from app.db import SessionLocal
from app.engines import registry
from app.models import Segment, Transcript
from app.routes_transcripts import default_title
from app.schemas import TranscriptOut

log = logging.getLogger(__name__)
router = APIRouter()

BYTES_PER_MS = 32  # 16 kHz * 2 bytes


@router.get("/api/engines")
def list_engines():
    return [{"name": e.name, "label": e.label, "available": e.available()} for e in registry.values()]


def save_transcript(segments: list[dict], engine: str, duration_ms: int) -> dict | None:
    segments = [s for s in segments if s["text"].strip()]
    if not segments:
        return None
    text = " ".join(s["text"].strip() for s in segments)
    with SessionLocal() as db:
        t = Transcript(
            title=default_title(text),
            text=text,
            language=langtag.combine([s["language"] for s in segments]),
            engine=engine,
            source="live",
            duration_ms=duration_ms,
            segments=[
                Segment(position=i, text=s["text"], language=s["language"], offset_ms=s["offset_ms"])
                for i, s in enumerate(segments)
            ],
        )
        db.add(t)
        db.commit()
        db.refresh(t)
        return TranscriptOut.model_validate(t).model_dump(mode="json")


@router.websocket("/ws/transcribe")
async def transcribe(ws: WebSocket, engine: str = "gemini", language: str | None = None):
    await ws.accept()
    eng = registry.get(engine)
    if eng is None or not eng.available():
        await ws.send_json({"type": "error", "message": f"Engine '{engine}' is not available"})
        await ws.close()
        return

    session = eng.open(language or None)
    try:
        await session.start()
    except Exception as exc:
        log.warning("engine start failed: %s", exc)
        await ws.send_json({"type": "error", "message": _start_error(exc)})
        await ws.close()
        return
    await ws.send_json({"type": "ready", "engine": eng.name})

    finals: list[dict] = []
    received_bytes = 0
    limit_bytes = get_settings().max_session_seconds * 1000 * BYTES_PER_MS

    async def pump_events():
        while True:
            ev = await session.events.get()
            if ev is None:
                return
            if ev.kind == "final":
                seg = {
                    "text": ev.text,
                    "language": langtag.tag(ev.text, ev.language),
                    "offset_ms": received_bytes // BYTES_PER_MS,
                }
                finals.append(seg)
                await _send(ws, {"type": "final", **seg})
            elif ev.kind == "interim":
                await _send(ws, {"type": "interim", "text": ev.text})
            else:
                await _send(ws, {"type": "error", "message": ev.text})

    pump = asyncio.create_task(pump_events())
    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            if msg.get("bytes"):
                received_bytes += len(msg["bytes"])
                await session.send_audio(msg["bytes"])
                if received_bytes >= limit_bytes:
                    await _send(ws, {"type": "error", "message": "Session limit reached; saving."})
                    break
            elif msg.get("text"):
                if json.loads(msg["text"]).get("type") == "stop":
                    break
    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("live session failed")
    finally:
        with contextlib.suppress(Exception):
            await session.finish()
        with contextlib.suppress(asyncio.TimeoutError, asyncio.CancelledError):
            await asyncio.wait_for(pump, timeout=8)
        saved = await asyncio.to_thread(save_transcript, finals, eng.name, received_bytes // BYTES_PER_MS)
        await _send(ws, {"type": "saved", "transcript": saved})
        if ws.client_state == WebSocketState.CONNECTED:
            with contextlib.suppress(Exception):
                await ws.close()


async def _send(ws: WebSocket, payload: dict) -> None:
    if ws.client_state == WebSocketState.CONNECTED:
        with contextlib.suppress(Exception):
            await ws.send_json(payload)


def _start_error(exc: Exception) -> str:
    text = str(exc)
    if "credits are depleted" in text or "quota" in text.lower():
        return "Gemini quota/billing limit reached for this API key. Switch to the Whisper engine."
    return f"Could not start the recogniser: {text[:200]}"
