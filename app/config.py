from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str = "sqlite:///./stt.db"
    gemini_api_key: str | None = None
    gemini_live_model: str = "gemini-3.5-transcribe-live"
    # Comma-separated names/terms to bias recognition toward (proper nouns, brands).
    custom_vocabulary: str = "Procucev,Gemini,FastAPI,PostgreSQL"
    # Text model that writes Bolt's replies in call mode.
    chat_model: str = "gemini-3.5-flash-lite"
    # Self-hosted open-source engine (faster-whisper). Set to "" to disable.
    whisper_model: str = "base"
    whisper_compute_type: str = "int8"
    whisper_device: str = "cpu"  # "mps" on Apple Silicon, "cuda" on NVIDIA
    max_session_seconds: int = 600


@lru_cache
def get_settings() -> Settings:
    return Settings()
