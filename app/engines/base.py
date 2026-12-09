import asyncio
from dataclasses import dataclass
from typing import Literal, Protocol


@dataclass
class EngineEvent:
    kind: Literal["interim", "final", "error"]
    text: str = ""
    language: str | None = None  # engine-reported code, e.g. "hi-IN"


class StreamSession(Protocol):
    """A live recognition session fed with 16 kHz mono PCM16 little-endian audio."""

    events: "asyncio.Queue[EngineEvent | None]"  # None marks the end of the stream

    async def start(self) -> None: ...
    async def send_audio(self, pcm: bytes) -> None: ...
    async def finish(self) -> None: ...
    async def close(self) -> None: ...


class Engine(Protocol):
    name: str
    label: str

    def available(self) -> bool: ...
    def open(self, language: str | None) -> StreamSession: ...


registry: dict[str, Engine] = {}


def register(engine: Engine) -> None:
    registry[engine.name] = engine
