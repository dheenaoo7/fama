"""The 'brain' for call mode: streams a short spoken reply from a Gemini text model.

Replies are cut into sentences as they stream, so the browser can start speaking the
first sentence while the rest is still being generated.
"""

import logging
import re
from collections.abc import AsyncIterator
from typing import Protocol

from google import genai
from google.genai import types

log = logging.getLogger(__name__)

SYSTEM_PROMPT = """You are Bolt, a friendly little robot on a live voice call.
Your words are read aloud by text-to-speech, so:
- Reply in 1 to 3 short sentences (under 45 words) unless the user asks for more.
- Plain spoken text only: no markdown, lists, emojis or URLs.
- Match the language of the user's LATEST message (not earlier turns). If they mix Hindi
  and English, mix the same way.
- ALWAYS write Hindi words in Devanagari script and English words in Latin script
  (e.g. "कल की meeting के लिए slides ready रखना।"). Never write Hindi in Roman letters.
- Be warm and natural, like a helpful friend. If you didn't catch something, ask briefly."""

_SENTENCE_END = re.compile(r"(?<=[.!?।])\s+|\n+")

# Per-turn reminder appended to the latest user message (not stored in history):
# the model otherwise drifts toward the language of earlier turns, or romanised Hindi.
LANG_HINTS = {
    "en": "Reply in English only.",
    "hi": "Reply in Hindi, written in Devanagari script.",
    "mixed": "Reply in the same Hindi-English mix: Hindi words in Devanagari, English words in Latin script.",
}

# Set at startup when a Gemini key is configured; tests swap in a fake.
engine: "ChatEngine | None" = None


class ChatEngine(Protocol):
    def stream(self, history: list[dict], user_text: str, lang: str = "") -> AsyncIterator[str]: ...


class GeminiChat:
    def __init__(self, api_key: str, model: str):
        self.model = model
        self.client = genai.Client(api_key=api_key)

    async def stream(self, history: list[dict], user_text: str, lang: str = "") -> AsyncIterator[str]:
        contents = [
            types.Content(role="user" if h["role"] == "user" else "model", parts=[types.Part(text=h["text"])])
            for h in history
        ]
        hint = LANG_HINTS.get(lang, "")
        contents.append(types.Content(role="user", parts=[types.Part(text=user_text + (f"\n\n({hint})" if hint else ""))]))
        cfg = types.GenerateContentConfig(
            system_instruction=SYSTEM_PROMPT,
            max_output_tokens=200,
            temperature=0.7,
            thinking_config=types.ThinkingConfig(thinking_level="minimal"),
        )
        async for chunk in await self.client.aio.models.generate_content_stream(
            model=self.model, contents=contents, config=cfg
        ):
            if chunk.text:
                yield chunk.text


async def sentences(deltas: AsyncIterator[str], max_len: int = 160) -> AsyncIterator[str]:
    """Regroup streamed text into speakable sentences."""
    buf = ""
    async for d in deltas:
        buf += d
        while True:
            m = _SENTENCE_END.search(buf)
            if m:
                head, buf = buf[: m.start()].strip(), buf[m.end():]
                if head:
                    yield head
                continue
            if len(buf) > max_len:  # very long run-on: break at the last comma/space
                cut = max(buf.rfind(",", 0, max_len), buf.rfind(" ", 0, max_len))
                cut = cut if cut > 40 else max_len
                head, buf = buf[: cut + 1].strip(), buf[cut + 1:]
                if head:
                    yield head
                continue
            break
    if buf.strip():
        yield buf.strip()
