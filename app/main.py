import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.config import get_settings
from app import chat
from app.db import Base, engine, ensure_schema
from app.engines.base import register
from app.engines.gemini import GeminiEngine
from app.engines.whisper import WhisperEngine
from app.routes_live import router as live_router
from app.routes_transcripts import router as transcripts_router

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

STATIC = Path(__file__).resolve().parent.parent / "static"

settings = get_settings()
vocab = [w.strip() for w in settings.custom_vocabulary.split(",") if w.strip()]
register(GeminiEngine(settings.gemini_api_key, settings.gemini_live_model, vocab))
if settings.gemini_api_key:
    chat.engine = chat.GeminiChat(settings.gemini_api_key, settings.chat_model)
register(WhisperEngine(settings.whisper_model, settings.whisper_compute_type, settings.whisper_device))


@asynccontextmanager
async def lifespan(_: FastAPI):
    Base.metadata.create_all(engine)
    ensure_schema(engine)
    yield


app = FastAPI(title="Speech to Text", version="1.0.0", lifespan=lifespan)


app.include_router(transcripts_router)
app.include_router(live_router)


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")
