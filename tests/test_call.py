import asyncio
import json

import pytest

from app import chat


class FakeChat:
    def __init__(self, reply="ठीक है। Your meeting is at ten. Anything else?", delay=0.0):
        self.reply = reply
        self.delay = delay
        self.calls: list[tuple[list, str]] = []

    async def stream(self, history, user_text, lang=""):
        self.calls.append((list(history), user_text))
        self.langs = getattr(self, "langs", []) + [lang]
        await asyncio.sleep(self.delay)
        for word in self.reply.split(" "):
            yield word + " "


def _pcm(ms=100):
    return b"\x00\x00" * (16 * ms)


def _collect_until(ws, pred, limit=200):
    out = []
    for _ in range(limit):
        m = ws.receive_json()
        out.append(m)
        if pred(m):
            return out
    raise AssertionError(f"condition not met in {out}")


@pytest.fixture()
def fake_chat(monkeypatch):
    fc = FakeChat()
    monkeypatch.setattr(chat, "engine", fc)
    return fc


async def _agen(items):
    for i in items:
        yield i


def test_sentence_splitter():
    async def run():
        deltas = _agen(["Hello the", "re. नमस्ते", " दोस्त। How", " are you?"])
        return [s async for s in chat.sentences(deltas)]

    assert asyncio.run(run()) == ["Hello there.", "नमस्ते दोस्त।", "How are you?"]


def test_features(client, fake_chat):
    assert client.get("/api/features").json() == {"call": True}


def test_call_requires_chat_engine(client):
    with client.websocket_connect("/ws/transcribe?engine=fake&mode=call") as ws:
        assert "Call mode" in ws.receive_json()["message"]


def test_call_mode_replies_in_sentences_and_saves_both_sides(client, fake_chat):
    with client.websocket_connect("/ws/transcribe?engine=fake&mode=call") as ws:
        assert ws.receive_json()["mode"] == "call"
        ws.send_bytes(_pcm())  # -> user final #1, then Bolt replies
        msgs = _collect_until(ws, lambda m: m["type"] == "reply_end")
        ws.send_text(json.dumps({"type": "stop"}))
        msgs += _collect_until(ws, lambda m: m["type"] == "saved")

    replies = [m["text"] for m in msgs if m["type"] == "reply"]
    assert replies == ["ठीक है।", "Your meeting is at ten.", "Anything else?"]
    assert fake_chat.calls[0][1] == "नमस्ते, मेरा नाम दीना है"

    saved = msgs[-1]["transcript"]
    assert saved["source"] == "call"
    assert saved["text"] == "नमस्ते, मेरा नाम दीना है"  # transcription stays user-only
    speakers = [s["speaker"] for s in saved["segments"]]
    assert speakers == ["user", "bolt"]
    assert saved["segments"][1]["text"] == "ठीक है। Your meeting is at ten. Anything else?"


def test_second_turn_sees_history(client, fake_chat):
    with client.websocket_connect("/ws/transcribe?engine=fake&mode=call") as ws:
        ws.receive_json()
        ws.send_bytes(_pcm())
        _collect_until(ws, lambda m: m["type"] == "reply_end")
        ws.send_bytes(_pcm())  # user final #2
        _collect_until(ws, lambda m: m["type"] == "reply_end")
        ws.send_text(json.dumps({"type": "stop"}))
        _collect_until(ws, lambda m: m["type"] == "saved")
    history, text = fake_chat.calls[1]
    assert text == "and this is a real time demo"
    assert [h["role"] for h in history] == ["user", "model"]
    assert fake_chat.langs == ["hi", "en"]  # per-turn language hint follows the latest utterance


def test_interrupt_cancels_reply(client, monkeypatch):
    slow = FakeChat(delay=5)
    monkeypatch.setattr(chat, "engine", slow)
    with client.websocket_connect("/ws/transcribe?engine=fake&mode=call") as ws:
        ws.receive_json()
        ws.send_bytes(_pcm())
        _collect_until(ws, lambda m: m["type"] == "reply_start")
        ws.send_text(json.dumps({"type": "interrupt"}))
        ws.send_text(json.dumps({"type": "stop"}))
        msgs = _collect_until(ws, lambda m: m["type"] == "saved")
    assert not any(m["type"] == "reply" for m in msgs)
    assert [s["speaker"] for s in msgs[-1]["transcript"]["segments"]] == ["user"]


def test_dictate_mode_unchanged(client, fake_chat):
    with client.websocket_connect("/ws/transcribe?engine=fake") as ws:
        ws.receive_json()
        ws.send_bytes(_pcm())
        msgs = _collect_until(ws, lambda m: m["type"] == "final")
        ws.send_text(json.dumps({"type": "stop"}))
        msgs += _collect_until(ws, lambda m: m["type"] == "saved")
    assert not any(m["type"].startswith("reply") for m in msgs)
    assert msgs[-1]["transcript"]["source"] == "live"
    assert fake_chat.calls == []
