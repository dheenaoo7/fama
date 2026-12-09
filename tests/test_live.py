import json


def _pcm(ms=100):
    return b"\x00\x00" * (16 * ms)


def test_live_session_streams_and_saves(client):
    with client.websocket_connect("/ws/transcribe?engine=fake") as ws:
        assert ws.receive_json() == {"type": "ready", "engine": "fake", "mode": "dictate"}
        ws.send_bytes(_pcm())
        ws.send_bytes(_pcm())
        msgs = []
        while len([m for m in msgs if m["type"] == "final"]) < 2:
            msgs.append(ws.receive_json())
        ws.send_text(json.dumps({"type": "stop"}))
        while msgs[-1]["type"] != "saved":
            msgs.append(ws.receive_json())

    finals = [m for m in msgs if m["type"] == "final"]
    assert [f["language"] for f in finals] == ["hi", "en"]
    assert any(m["type"] == "interim" for m in msgs)

    saved = msgs[-1]["transcript"]
    assert saved["language"] == "mixed"
    assert saved["source"] == "live" and saved["engine"] == "fake"
    assert saved["duration_ms"] == 200
    assert [s["text"] for s in saved["segments"]] == ["नमस्ते, मेरा नाम दीना है", "and this is a real time demo"]

    listed = client.get("/api/transcripts").json()
    assert listed["total"] == 1


def test_empty_session_saves_nothing(client):
    with client.websocket_connect("/ws/transcribe?engine=fake") as ws:
        ws.receive_json()
        ws.send_text(json.dumps({"type": "stop"}))
        assert ws.receive_json() == {"type": "saved", "transcript": None}
    assert client.get("/api/transcripts").json()["total"] == 0


def test_unknown_engine(client):
    with client.websocket_connect("/ws/transcribe?engine=nope") as ws:
        assert ws.receive_json()["type"] == "error"


def test_engines_endpoint(client):
    names = {e["name"]: e["available"] for e in client.get("/api/engines").json()}
    assert names["fake"] is True
    assert names["gemini"] is False  # no key in tests
