"""Self-hosted, open-source recogniser built on faster-whisper.

Whisper is not a streaming model, so this does the usual trick: keep a rolling
window of uncommitted audio, re-decode it about once a second for interim text,
and commit it as a final segment when the speaker pauses (simple energy VAD) or
the window gets long.
"""

import asyncio
import logging
import threading

import numpy as np

from app.engines.base import EngineEvent

log = logging.getLogger(__name__)

SR = 16_000
INTERIM_EVERY = 1.0  # seconds of new audio between interim decodes
SILENCE_TAIL = 0.7  # this much trailing quiet ends an utterance
MAX_WINDOW = 12.0  # force a commit so the window never grows unbounded
SILENCE_RMS = 0.012


class WhisperEngine:
    name = "whisper"
    label = "Whisper (self-hosted, open source)"

    def __init__(self, model_size: str, compute_type: str = "int8", device: str = "cpu"):
        self.model_size = model_size
        self.compute_type = compute_type
        self.device = device
        self._model = None
        self._load_lock = threading.Lock()
        self.decode_lock = threading.Lock()  # one decode at a time on a small box

    def available(self) -> bool:
        if not self.model_size:
            return False
        try:
            import faster_whisper  # noqa: F401
        except ImportError:
            return False
        return True

    def model(self):
        with self._load_lock:
            if self._model is None:
                from faster_whisper import WhisperModel

                log.info("loading faster-whisper model %s", self.model_size)
                self._model = WhisperModel(self.model_size, device=self.device, compute_type=self.compute_type)
            return self._model

    def transcribe(self, audio: np.ndarray, language: str | None) -> tuple[str, str | None]:
        with self.decode_lock:
            segments, info = self.model().transcribe(
                audio,
                language=language,
                beam_size=1,
                temperature=0.0,  # no fallback retries: they multiply latency on CPU
                condition_on_previous_text=False,
                without_timestamps=True,
                max_new_tokens=400,  # bounded (Whisper max is 448) so repetition loops cannot run away
                no_repeat_ngram_size=3,
            )
            text = " ".join(s.text.strip() for s in segments).strip()
        return text, info.language

    def open(self, language: str | None) -> "WhisperSession":
        return WhisperSession(self, language.split("-")[0] if language else None)


class WhisperSession:
    def __init__(self, engine: WhisperEngine, language: str | None):
        self.engine = engine
        self.language = language
        self.events: asyncio.Queue[EngineEvent | None] = asyncio.Queue()
        self._window = np.zeros(0, dtype=np.float32)
        self._since_interim = 0.0
        self._task: asyncio.Task | None = None

    async def start(self) -> None:
        await asyncio.to_thread(self.engine.model)  # load (and cache) before audio arrives

    async def send_audio(self, pcm: bytes) -> None:
        """Never blocks on a decode: audio keeps buffering while Whisper works."""
        chunk = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        self._window = np.concatenate([self._window, chunk])
        self._since_interim += len(chunk) / SR
        if self._task and not self._task.done():
            return
        dur = len(self._window) / SR
        if dur >= MAX_WINDOW or (dur > 1.0 and self._ends_in_silence() and self._has_speech()):
            self._task = asyncio.create_task(self._decode("final", self._take()))
        elif self._since_interim >= INTERIM_EVERY and self._has_speech():
            self._since_interim = 0.0
            self._task = asyncio.create_task(self._decode("interim", self._window.copy()))
        elif not self._has_speech() and dur > 3.0:
            self._window = self._window[-int(0.5 * SR):]  # drop long silence

    def _take(self) -> np.ndarray:
        audio, self._window = self._window, np.zeros(0, dtype=np.float32)
        self._since_interim = 0.0
        return audio

    async def _decode(self, kind: str, audio: np.ndarray) -> None:
        try:
            text, lang = await asyncio.to_thread(self.engine.transcribe, audio, self.language)
        except Exception as exc:
            log.exception("whisper decode failed")
            await self.events.put(EngineEvent("error", f"Whisper failed: {exc}"))
            return
        if text:
            await self.events.put(EngineEvent(kind, text, lang))  # type: ignore[arg-type]

    def _rms(self, audio: np.ndarray) -> float:
        return float(np.sqrt(np.mean(audio**2))) if len(audio) else 0.0

    def _ends_in_silence(self) -> bool:
        return self._rms(self._window[-int(SILENCE_TAIL * SR):]) < SILENCE_RMS

    def _has_speech(self) -> bool:
        frame = int(0.03 * SR)
        n = len(self._window) // frame
        if n == 0:
            return False
        frames = self._window[: n * frame].reshape(n, frame)
        return bool((np.sqrt((frames**2).mean(axis=1)) > SILENCE_RMS * 2).sum() >= 5)

    async def finish(self) -> None:
        if self._task:
            await self._task
        if self._has_speech():
            await self._decode("final", self._take())
        await self.events.put(None)

    async def close(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()
        await self.events.put(None)
