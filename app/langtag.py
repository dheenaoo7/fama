"""Cheap, explainable language tagging for Hindi/English code-mixed text.

The recogniser writes Hindi in Devanagari and English in Latin script, so the
script mix is a good signal. Romanised Hindi ("kya haal hai") reads as Latin and
falls back to the engine's own language hint when it has one.
"""


def _counts(text: str) -> tuple[int, int]:
    """Count words written in Devanagari vs Latin script."""
    deva = latin = 0
    for word in text.split():
        if any("\u0900" <= ch <= "\u097f" for ch in word):
            deva += 1
        elif any(ch.isascii() and ch.isalpha() for ch in word):
            latin += 1
    return deva, latin


def tag(text: str, hint: str | None = None) -> str:
    deva, latin = _counts(text)
    total = deva + latin
    if total == 0:
        return _from_hint(hint) or "unknown"
    share = deva / total
    if 0.1 <= share <= 0.9:
        return "mixed"
    if share > 0.9:
        return "hi"
    hinted = _from_hint(hint)
    return hinted if hinted and hinted != "hi" else "en"


def combine(tags: list[str]) -> str:
    seen = {t for t in tags if t not in ("unknown", "")}
    if not seen:
        return "unknown"
    if "mixed" in seen or len(seen) > 1:
        return "mixed"
    return seen.pop()


def _from_hint(hint: str | None) -> str | None:
    if not hint:
        return None
    base = hint.lower().split("-")[0]
    if base in ("en", "hi"):
        return base
    return "other"
