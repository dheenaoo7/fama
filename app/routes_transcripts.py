from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app import langtag
from app.db import get_db
from app.models import Transcript
from app.schemas import TranscriptCreate, TranscriptOut, TranscriptPage, TranscriptUpdate

router = APIRouter(prefix="/api/transcripts", tags=["transcripts"])


def default_title(text: str) -> str:
    words = text.split()
    title = " ".join(words[:8])
    return (title + "…") if len(words) > 8 else (title or "Untitled")


def _get(db: Session, transcript_id: int) -> Transcript:
    t = db.get(Transcript, transcript_id)
    if t is None:
        raise HTTPException(status_code=404, detail="Transcript not found")
    return t


@router.get("", response_model=TranscriptPage)
def list_transcripts(
    q: str | None = Query(default=None, max_length=200),
    language: str | None = Query(default=None, pattern="^(en|hi|mixed|other|unknown)$"),
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
):
    stmt = select(Transcript)
    if q:
        like = f"%{q.strip()}%"
        stmt = stmt.where(or_(Transcript.title.ilike(like), Transcript.text.ilike(like)))
    if language:
        stmt = stmt.where(Transcript.language == language)
    total = db.scalar(select(func.count()).select_from(stmt.subquery()))
    rows = db.scalars(stmt.order_by(Transcript.created_at.desc(), Transcript.id.desc()).limit(limit).offset(offset)).all()
    return TranscriptPage(items=rows, total=total or 0, limit=limit, offset=offset)


@router.post("", response_model=TranscriptOut, status_code=201)
def create_transcript(body: TranscriptCreate, db: Session = Depends(get_db)):
    text = body.text.strip()
    t = Transcript(
        title=(body.title or "").strip() or default_title(text),
        text=text,
        language=langtag.tag(text),
        engine="manual",
        source="manual",
    )
    db.add(t)
    db.commit()
    db.refresh(t)
    return t


@router.get("/{transcript_id}", response_model=TranscriptOut)
def get_transcript(transcript_id: int, db: Session = Depends(get_db)):
    return _get(db, transcript_id)


@router.patch("/{transcript_id}", response_model=TranscriptOut)
def update_transcript(transcript_id: int, body: TranscriptUpdate, db: Session = Depends(get_db)):
    t = _get(db, transcript_id)
    if body.title is not None:
        t.title = body.title.strip()
    if body.text is not None:
        t.text = body.text.strip()
        t.language = langtag.tag(t.text)
    db.commit()
    db.refresh(t)
    return t


@router.delete("/{transcript_id}", status_code=204)
def delete_transcript(transcript_id: int, db: Session = Depends(get_db)):
    db.delete(_get(db, transcript_id))
    db.commit()
    return Response(status_code=204)


@router.get("/{transcript_id}/export.txt")
def export_transcript(transcript_id: int, db: Session = Depends(get_db)):
    t = _get(db, transcript_id)
    body = f"{t.title}\n{t.created_at:%Y-%m-%d %H:%M} UTC | {t.language} | {t.engine}\n\n{t.text}\n"
    if any(s.speaker == "bolt" for s in t.segments):
        convo = "\n".join(f"{'Bolt' if s.speaker == 'bolt' else 'You'}: {s.text}" for s in t.segments)
        body += f"\n--- Conversation ---\n{convo}\n"
    return Response(
        content=body,
        media_type="text/plain; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="transcript-{t.id}.txt"'},
    )
