"""Real-time transcription (and optional voice-call replies) over a websocket.

Protocol (browser <-> server):
  query: ?engine=gemini&language=&mode=dictate|call
  client -> binary frames: 16 kHz mono PCM16 LE, ~100 ms each
  client -> {"type": "stop"}             finish, flush and save
  client -> {"type": "interrupt"}        (call) user barged in: drop the rest of Bolt's reply
  server -> {"type": "ready", "engine", "mode"}
  server -> {"type": "interim", "text"}                          partial, may change
  server -> {"type": "final", "text", "language", "offset_ms"}   a finished user utterance
  (call mode only)
  server -> {"type": "reply_start", "turn"}
  server -> {"type": "reply", "turn", "text", "language"}        one speakable sentence
  server -> {"type": "reply_end", "turn", "text"}
  server -> {"type": "reply_error", "turn", "message"}
  server -> {"type": "saved", "transcript": {...} | null}
  server -> {"type": "error", "message"}
"""

import asyncio
import contextlib
import json
import logging

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from starlette.websockets import WebSocketState

from app import chat, langtag
from app.config import get_settings
from app.db import SessionLocal
from app.engines import registry
from app.models import Segment, Transcript
from app.routes_transcripts import default_title
from app.schemas import TranscriptOut

log = logging.getLogger(__name__)
router = APIRouter()

BYTES_PER_MS = 32  # 16 kHz * 2 bytes
FIRST_SENTENCE_TIMEOUT = 12.0
HISTORY_TURNS = 12


@router.get("/api/engines")
def list_engines():
    return [{"name": e.name, "label": e.label, "available": e.available()} for e in registry.values()]


@router.get("/api/features")
def features():
    return {"call": chat.engine is not None}


def save_transcript(segments: list[dict], engine: str, duration_ms: int) -> dict | None:
    segments = [s for s in segments if s["text"].strip()]
    user = [s for s in segments if s.get("speaker", "user") == "user"]
    if not user:
        return None
    # `text` stays the user's transcription; Bolt's replies live in the segments.
    text = " ".join(s["text"].strip() for s in user)
    with SessionLocal() as db:
        t = Transcript(
            title=default_title(text),
            text=text,
            language=langtag.combine([s["language"] for s in user]),
            engine=engine,
            source="call" if len(user) != len(segments) else "live",
            duration_ms=duration_ms,
            segments=[
                Segment(
                    position=i,
                    text=s["text"],
                    language=s["language"],
                    offset_ms=s["offset_ms"],
                    speaker=s.get("speaker", "user"),
                )
                for i, s in enumerate(segments)
            ],
        )
        db.add(t)
        db.commit()
        db.refresh(t)
        return TranscriptOut.model_validate(t).model_dump(mode="json")


class CallBrain:
    """Turns finished user utterances into streamed replies, one turn at a time."""

    def __init__(self, ws: WebSocket, segments: list[dict], clock):
        self.ws = ws
        self.segments = segments
        self.clock = clock  # -> current offset in ms
        self.history: list[dict] = []
        self.unanswered: list[str] = []
        self.task: asyncio.Task | None = None
        self.turn = 0
        self.spoke = False  # has the current turn sent any sentence yet?
        self.closing = False  # call is ending: don't start new replies

    def on_user_final(self, text: str) -> None:
        if self.closing:
            return
        self.unanswered.append(text)
        if self.task and not self.task.done():
            if self.spoke:
                return  # Bolt is already talking; this text is answered next turn
            self.task.cancel()  # user kept talking before Bolt said anything: re-plan
        self._start()

    def _start(self) -> None:
        self.turn += 1
        self.spoke = False
        self.task = asyncio.create_task(self._reply(self.turn, " ".join(self.unanswered)))

    async def interrupt(self) -> None:
        await self.cancel()

    async def cancel(self) -> None:
        if self.task and not self.task.done():
            self.task.cancel()
            with contextlib.suppress(BaseException):
                await self.task

    async def _reply(self, turn: int, user_text: str) -> None:
        said: list[str] = []
        started_at = self.clock()
        await _send(self.ws, {"type": "reply_start", "turn": turn})
        try:
            lang = langtag.tag(user_text)
            stream = chat.sentences(chat.engine.stream(self.history[-HISTORY_TURNS * 2:], user_text, lang))
            first = True
            while True:
                try:
                    nxt = stream.__anext__()
                    sentence = await (asyncio.wait_for(nxt, FIRST_SENTENCE_TIMEOUT) if first else nxt)
                except StopAsyncIteration:
                    break
                first = False
                if not self.spoke:
                    self.spoke = True
                    self.unanswered.clear()
                said.append(sentence)
                await _send(self.ws, {"type": "reply", "turn": turn, "text": sentence, "language": langtag.tag(sentence)})
            await _send(self.ws, {"type": "reply_end", "turn": turn, "text": " ".join(said)})
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning("reply failed: %s", exc)
            msg = (
                "Sorry, I'm a bit slow right now. Could you say that again?"
                if isinstance(exc, asyncio.TimeoutError)
                else _reply_error(exc)
            )
            await _send(self.ws, {"type": "reply_error", "turn": turn, "message": msg})
        finally:
            if said:
                full = " ".join(said)
                self.history += [{"role": "user", "text": user_text}, {"role": "model", "text": full}]
                self.segments.append({"text": full, "language": langtag.tag(full), "offset_ms": started_at, "speaker": "bolt"})


@router.websocket("/ws/transcribe")
async def transcribe(ws: WebSocket, engine: str = "gemini", language: str | None = None, mode: str = "dictate"):
    await ws.accept()
    eng = registry.get(engine)
    if eng is None or not eng.available():
        await ws.send_json({"type": "error", "message": f"Engine '{engine}' is not available"})
        await ws.close()
        return
    if mode == "call" and chat.engine is None:
        await ws.send_json({"type": "error", "message": "Call mode needs GEMINI_API_KEY on the server"})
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
    await ws.send_json({"type": "ready", "engine": eng.name, "mode": mode})

    segments: list[dict] = []
    received_bytes = 0
    limit_bytes = get_settings().max_session_seconds * 1000 * BYTES_PER_MS
    brain = CallBrain(ws, segments, lambda: received_bytes // BYTES_PER_MS) if mode == "call" else None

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
                    "speaker": "user",
                }
                segments.append(seg)
                await _send(ws, {"type": "final", **{k: seg[k] for k in ("text", "language", "offset_ms")}})
                if brain:
                    brain.on_user_final(ev.text)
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
                kind = json.loads(msg["text"]).get("type")
                if kind == "stop":
                    break
                if kind == "interrupt" and brain:
                    await brain.interrupt()
    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("live session failed")
    finally:
        if brain:
            brain.closing = True
        with contextlib.suppress(Exception):
            await session.finish()
        with contextlib.suppress(asyncio.TimeoutError, asyncio.CancelledError):
            await asyncio.wait_for(pump, timeout=8)
        if brain:
            await brain.cancel()
        segments.sort(key=lambda s: s["offset_ms"])
        saved = await asyncio.to_thread(save_transcript, segments, eng.name, received_bytes // BYTES_PER_MS)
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


def _reply_error(exc: Exception) -> str:
    text = str(exc)
    if "429" in text or "quota" in text.lower():
        return "I've hit my thinking limit for now. Your words are still being transcribed."
    return "Sorry, I lost my train of thought. Could you say that again?"
