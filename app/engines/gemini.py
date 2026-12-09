"""Gemini Live (gemini-3.5-transcribe-live) streaming recogniser.

The browser never sees the API key: audio goes browser -> our websocket -> this
session -> Gemini, and transcripts come back the same way.
"""

import asyncio
import contextlib
import logging

from google import genai
from google.genai import types

from app.engines.base import EngineEvent

log = logging.getLogger(__name__)

AUDIO_MIME = "audio/pcm;rate=16000"


class GeminiEngine:
    name = "gemini"
    label = "Gemini Live (gemini-3.5-transcribe-live)"

    def __init__(self, api_key: str | None, model: str, vocabulary: list[str] | None = None):
        self.api_key = api_key
        self.model = model
        self.vocabulary = vocabulary or []
        self._client = genai.Client(api_key=api_key, http_options={"api_version": "v1beta"}) if api_key else None

    def available(self) -> bool:
        return self._client is not None

    def open(self, language: str | None) -> "GeminiSession":
        return GeminiSession(self._client, self.model, language, self.vocabulary)


class GeminiSession:
    def __init__(self, client: genai.Client, model: str, language: str | None, vocabulary: list[str]):
        self.client = client
        self.model = model
        self.vocabulary = vocabulary
        # Empty list = automatic detection, which also handles Hindi/English code-switching.
        self.language_codes = [language] if language else []
        self.events: asyncio.Queue[EngineEvent | None] = asyncio.Queue()
        self._cm = None
        self._session = None
        self._reader: asyncio.Task | None = None
        self._last_event = 0.0

    async def start(self) -> None:
        config = types.LiveConnectConfig(
            response_modalities=["TEXT"],
            input_audio_transcription=types.AudioTranscriptionConfig(
                language_codes=self.language_codes,
                custom_vocabulary=self.vocabulary or None,
            ),
        )
        self._cm = self.client.aio.live.connect(model=self.model, config=config)
        self._session = await self._cm.__aenter__()
        self._reader = asyncio.create_task(self._read())

    async def _read(self) -> None:
        loop = asyncio.get_running_loop()
        try:
            async for msg in self._session.receive():
                sc = msg.server_content
                if not sc:
                    continue
                if sc.interim_input_transcription and sc.interim_input_transcription.text:
                    self._last_event = loop.time()
                    await self.events.put(EngineEvent("interim", sc.interim_input_transcription.text))
                if sc.input_transcription and sc.input_transcription.text:
                    self._last_event = loop.time()
                    t = sc.input_transcription
                    await self.events.put(EngineEvent("final", t.text.strip(), t.language_code))
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # surface upstream failures (quota, auth) to the user
            log.warning("gemini live stream failed: %s", exc)
            await self.events.put(EngineEvent("error", _friendly(exc)))
        finally:
            await self.events.put(None)

    async def send_audio(self, pcm: bytes) -> None:
        await self._session.send_realtime_input(audio=types.Blob(data=pcm, mime_type=AUDIO_MIME))

    async def finish(self) -> None:
        """Flush: tell Gemini the stream ended, then wait for the trailing final."""
        if not self._session:
            return
        with contextlib.suppress(Exception):
            await self._session.send_realtime_input(audio_stream_end=True)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 6.0
        self._last_event = max(self._last_event, loop.time())
        while loop.time() < deadline and not self._reader.done():
            if loop.time() - self._last_event > 1.5:
                break
            await asyncio.sleep(0.1)
        await self.close()

    async def close(self) -> None:
        if self._reader and not self._reader.done():
            self._reader.cancel()
            with contextlib.suppress(BaseException):
                await self._reader
            await self.events.put(None)
        if self._cm:
            with contextlib.suppress(Exception):
                await self._cm.__aexit__(None, None, None)
            self._cm = None


def _friendly(exc: Exception) -> str:
    text = str(exc)
    if "credits are depleted" in text or "quota" in text.lower() or "429" in text:
        return "Gemini quota/billing limit reached for this API key. Try the open-source Whisper engine."
    if "API key" in text or "401" in text or "403" in text:
        return "Gemini rejected the API key."
    return "Gemini Live connection failed: " + text[:200]
