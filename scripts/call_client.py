"""Simulate a voice call: speak a few PCM clips with pauses, print every event with timings.

Usage: uv run python scripts/call_client.py samples/hi.pcm samples/en.pcm
"""

import asyncio
import json
import sys
import time

import websockets

SILENCE = b"\x00\x00" * 1600  # 100 ms


async def main(paths, url="ws://127.0.0.1:8000"):
    async with websockets.connect(f"{url}/ws/transcribe?engine=gemini&mode=call", max_size=None) as ws:
        print(await ws.recv())
        t0 = time.time()
        marks = {}

        async def reader():
            async for raw in ws:
                m = json.loads(raw)
                t = time.time() - t0
                if m["type"] == "final":
                    marks["final"] = t
                if m["type"] == "reply" and "final" in marks and "first_reply" not in marks:
                    marks["first_reply"] = t
                    print(f"      >>> final -> first reply sentence: {t - marks['final']:.2f}s")
                if m["type"] == "reply_end":
                    marks.pop("final", None)
                    marks.pop("first_reply", None)
                if m["type"] == "interim":
                    continue
                if m["type"] == "saved":
                    tr = m["transcript"]
                    print(f"{t:6.2f}s saved source={tr['source']} segments:")
                    for s in tr["segments"]:
                        print(f"         [{s['speaker']:4}] {s['text']}")
                    return
                print(f"{t:6.2f}s {m}")

        r = asyncio.create_task(reader())
        for p in paths:
            pcm = open(p, "rb").read()
            for i in range(0, len(pcm), 3200):
                await ws.send(pcm[i : i + 3200])
                await asyncio.sleep(0.1)
            for _ in range(60):  # 6 s of silence: the user waits for Bolt
                await ws.send(SILENCE)
                await asyncio.sleep(0.1)
        await ws.send(json.dumps({"type": "stop"}))
        await r


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1:]))
