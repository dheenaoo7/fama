from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class SegmentOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    position: int
    text: str
    language: str
    offset_ms: int
    speaker: str = "user"


class TranscriptCreate(BaseModel):
    title: str | None = Field(default=None, max_length=200)
    text: str = Field(min_length=1, max_length=200_000)


class TranscriptUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    text: str | None = Field(default=None, min_length=1, max_length=200_000)


class TranscriptSummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    title: str
    text: str
    language: str
    engine: str
    source: str
    duration_ms: int
    created_at: datetime
    updated_at: datetime


class TranscriptOut(TranscriptSummary):
    segments: list[SegmentOut] = []


class TranscriptPage(BaseModel):
    items: list[TranscriptSummary]
    total: int
    limit: int
    offset: int
