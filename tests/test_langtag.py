from app.langtag import combine, tag


def test_tag_by_script():
    assert tag("hello how are you") == "en"
    assert tag("आप कैसे हैं") == "hi"
    assert tag("मेरा meeting kal hai at ten") == "mixed"
    assert tag("") == "unknown"


def test_romanised_hindi_uses_engine_hint():
    assert tag("kya haal hai", "hi-IN") == "en"  # Latin script can't be told apart; stays en unless mixed
    assert tag("bonjour", "fr-FR") == "other"


def test_combine():
    assert combine(["en", "en"]) == "en"
    assert combine(["en", "hi"]) == "mixed"
    assert combine(["unknown"]) == "unknown"
