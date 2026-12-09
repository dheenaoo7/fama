import os
import tempfile

# Point the app at a throwaway database before it is imported. TEST_DATABASE_URL
# lets the same suite run against Postgres.
_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
os.environ["DATABASE_URL"] = os.environ.get("TEST_DATABASE_URL", f"sqlite:///{_db.name}")
os.environ["GEMINI_API_KEY"] = ""
os.environ["WHISPER_MODEL"] = ""

import asyncio  # noqa: E402

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.db import Base, engine  # noqa: E402
from app.engines.base import EngineEvent, register  # noqa: E402
from app.main import app  # noqa: E402


class FakeSession:
    """Turns every 100 ms of audio into a scripted utterance."""

    script = ["नमस्ते, मेरा नाम दीना है", "and this is a real time demo"]

    def __init__(self):
        self.events = asyncio.Queue()
        self.chunks = 0

    async def start(self):
        pass

    async def send_audio(self, pcm):
        await self.events.put(EngineEvent("interim", "…"))
        if self.chunks < len(self.script):
            await self.events.put(EngineEvent("final", self.script[self.chunks], None))
        self.chunks += 1

    async def finish(self):
        await self.events.put(None)

    async def close(self):
        await self.events.put(None)


class FakeEngine:
    name = "fake"
    label = "Fake"

    def available(self):
        return True

    def open(self, language):
        return FakeSession()


register(FakeEngine())


@pytest.fixture()
def client():
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    with TestClient(app) as c:
        yield c
