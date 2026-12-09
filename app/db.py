from collections.abc import Iterator

from sqlalchemy import create_engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.config import get_settings


class Base(DeclarativeBase):
    pass


def _normalise(url: str) -> str:
    # Render/Neon hand out postgres:// URLs; SQLAlchemy wants an explicit driver.
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://"):]
    if url.startswith("postgresql://"):
        url = "postgresql+psycopg://" + url[len("postgresql://"):]
    return url


def make_engine(url: str):
    url = _normalise(url)
    kwargs: dict = {"pool_pre_ping": True}
    if url.startswith("sqlite"):
        kwargs["connect_args"] = {"check_same_thread": False}
    return create_engine(url, **kwargs)


engine = make_engine(get_settings().database_url)
SessionLocal = sessionmaker(bind=engine, expire_on_commit=False)


def ensure_schema(eng) -> None:
    """Tiny forward-only migration for columns added after the first release."""
    from sqlalchemy import inspect, text

    insp = inspect(eng)
    if "segments" in insp.get_table_names():
        cols = {c["name"] for c in insp.get_columns("segments")}
        if "speaker" not in cols:
            with eng.begin() as conn:
                conn.execute(text("ALTER TABLE segments ADD COLUMN speaker VARCHAR(8) NOT NULL DEFAULT 'user'"))


def get_db() -> Iterator[Session]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
